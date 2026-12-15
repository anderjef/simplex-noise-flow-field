import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import './App.css'
// External simplex-noise dependency instead of internal/custom implementation due to ultimately wanting to convert to spherical geometry.
import { createNoise3D } from 'simplex-noise';
import Particle from './Particle.ts';
import mulberry32 from './mulberry32.ts';
import { useSearchParams } from 'react-router-dom';
import { CopyButton } from './CopyButton.tsx';

const CANVAS_WIDTH = Math.min(800, screen.availWidth);
const CANVAS_HEIGHT = Math.min(800, screen.availHeight);
// Number of particles determined by experimentation.
const NUM_PARTICLES = CANVAS_WIDTH * CANVAS_HEIGHT / 40;
const COLOR_CAP = 16;

function App() {
  const [isDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameCountRef = useRef(0);
  const lastFrameCountRef = useRef(0);
  const lastFrameEndRef = useRef<number>(null);
  const lastStatsUpdateRef = useRef<number>(null);
  const [frameCount, setFrameCount] = useState(0);
  const [fps, setFps] = useState(0);
  // const minAlphaRef = useRef(Number.MAX_SAFE_INTEGER);
  // const [minAlpha, setMinAlpha] = useState(Number.MAX_SAFE_INTEGER);
  const particlesRef = useRef<Particle[]>([]);
  const [particlesCount, setParticlesCount] = useState(0);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const requestRef = useRef<number>(null);
  const mouseCoords = useRef({ x: 0, y: 0, });
  const dimensions = useRef({ width: 0, height: 0, });

  const [searchParams] = useSearchParams();
  const URI_SEED = Number.parseInt(searchParams.get('seed') || '');
  const [SEED] = useState(() => Number.isNaN(URI_SEED) ? Math.round(Math.random() * (2 ** 32 - 1)) : URI_SEED);
  const seededRandom = mulberry32(SEED);

  const randomColorAboveFloor = useMemo(() => (() => {
    const numShades = 255 - COLOR_CAP;
    const randomNumber = Math.floor(seededRandom() * numShades ** 3);
    return ((Math.floor(randomNumber / (numShades ** 2)) % (numShades + 1)) + (isDark ? COLOR_CAP : 0)) * 256 ** 2 +
      ((Math.floor(randomNumber / (numShades ** 1)) % (numShades + 1)) + (isDark ? COLOR_CAP : 0)) * 256 ** 1 +
      ((Math.floor(randomNumber / (numShades ** 0)) % (numShades + 1)) + (isDark ? COLOR_CAP : 0)) * 256 ** 0;
  }), [isDark, seededRandom]);

  // Simplex-noise values.
  // One simplex noise per axis to circumvent limitations mapping the bounded line of noise values onto a circle of angles.
  // TODO: Resolve "flow shock" and "temperature shock" when particles cross canvas boundaries by converting to spherical geometry.
  const simplexNoiseX = useMemo(() => createNoise3D(mulberry32(Math.round(seededRandom() * (2 ** 32 - 1)))), [seededRandom]);
  const simplexNoiseY = useMemo(() => createNoise3D(mulberry32(Math.round(seededRandom() * (2 ** 32 - 1)))), [seededRandom]);
  const simplexNoiseTemperature = useMemo(() => createNoise3D(mulberry32(Math.round(seededRandom() * (2 ** 32 - 1)))), [seededRandom]);
  // X and Y flow components' x and y delta determined by experimentation.
  const delta = 0.005;
  // X and Y flow components' time delta determined by experimentation.
  const deltaT = delta / 2;

  // Optimizing performance by moving CPU-to-GPU pixel readbacks off of the CPU entirely causes the fade rate to determine the floor of RGB values due to pixel-value rounding (where Math.round(color * (1 - fadeRate / 255)) === Math.round(color)).
  // The fade rate is thus set to generate the longest particle tails that fade to a darkness that users are not expected not to really notice (experimentally determined to be RGB 0x0f0f0f) relative to complete black (RGB 0x000000).
  const fadeRate = Math.ceil(255 * (1 - (COLOR_CAP - 0.5) / COLOR_CAP));

  const handleMouseLeave = () => {
    mouseCoords.current = {
      x: dimensions.current.width / 2,
      y: dimensions.current.height / 2,
    };
  };

  const handleMouseMove = (event: { currentTarget: { getBoundingClientRect: () => any; }; clientX: number; clientY: number; }) => {
    const rect = event.currentTarget.getBoundingClientRect();
    mouseCoords.current = {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  };

  const colorChannelToHex = (colorChannelValue: number) => {
    return colorChannelValue.toString().padStart(2, '0');
  }

  const incrementParticlesCount = () => {
    setParticlesCount(previousParticlesCount => previousParticlesCount + 1);
  }

  const togglePause = () => {
    pausedRef.current = !pausedRef.current;
    setPaused(pausedRef.current);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      switch (event.key) {
        case ' ':
          event.preventDefault();
          togglePause();
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas) {
      const context = canvas.getContext("2d");
      if (context) {
        context.fillStyle = !isDark ? `#${colorChannelToHex((255 - COLOR_CAP))}${colorChannelToHex((255 - COLOR_CAP))}${colorChannelToHex((255 - COLOR_CAP))}` : `#${colorChannelToHex(COLOR_CAP)}${colorChannelToHex(COLOR_CAP)}${colorChannelToHex(COLOR_CAP)}`;
        context.fillRect(0, 0, canvas.width, canvas.height);

        // React's <StrictMode> runs effects multiple times in development, so ensure the particles list is cleared.
        particlesRef.current = [];
        setParticlesCount(() => 0);

        // Poisson-disk distribution values.
        // The radius is chosen as the maximal value for which all of the particles can fit in the canvas, working backward from a target grid length of NUM_PARTICLES.
        const sideLength = Math.sqrt((canvas.width * canvas.height) / NUM_PARTICLES);
        // The integer ceiling is taken to ensure there are enough grid cells to fit all of the particles and the grid entirely covers the canvas.
        // Some of the grid cells may thus spill outside the canvas, but particles are prevented from spawning outside the canvas and the probability that a particle will spawn in the remainder of that cell is proportional to the area of the cell within the canvas.
        const columns = Math.ceil(canvas.width / sideLength);
        // The integer ceiling is taken to ensure there are enough grid cells to fit all of the particles and the grid entirely covers the canvas.
        // Some of the grid cells may thus spill outside the canvas, but particles are prevented from spawning outside the canvas and the probability that a particle will spawn in the remainder of that cell is proportional to the area of the cell within the canvas.
        const rows = Math.ceil(canvas.height / sideLength);
        // Two dimensions.
        const radius = sideLength * Math.sqrt(2);
        Particle.randomNumberCallback = seededRandom;
        const grid = new Array<Particle | null>(columns * rows).fill(null);
        const numSampleAttempts = 30;
        const actives: Particle[] = [];

        // Poisson-disk distribution.
        // TODO: Alternatively color particles based on a new simplex-noise field or their Poisson-disk--distribution generation order.
        actives.push(new Particle({ x: seededRandom() * canvas.width, y: seededRandom() * canvas.height, }, randomColorAboveFloor(), canvas.width, canvas.height, 0, 0, context));
        grid[Math.floor(actives[0].position.x / sideLength) + Math.floor(actives[0].position.y / sideLength) * columns] = actives[0];
        particlesRef.current.push(actives[0]);
        incrementParticlesCount();
        while (actives.length && particlesRef.current.length < NUM_PARTICLES) {
          const activesIndex = Math.floor(seededRandom() * actives.length);
          const active = actives[activesIndex];
          let found = false;
          for (let i = 0; i < numSampleAttempts; i++) {
            const angle = seededRandom() * Math.PI * 2;
            const distance = seededRandom() * radius + radius;
            const x = active.position.x + Math.cos(angle) * distance;
            if (x < 0 || x >= canvas.width) {
              continue;
            }
            const y = active.position.y + Math.sin(angle) * distance;
            if (y < 0 || y >= canvas.height) {
              continue;
            }
            const position = { x: x, y: y, };
            const currentGridColumn = Math.floor(position.x / sideLength);
            if (currentGridColumn < 0 || currentGridColumn >= columns) {
              break;
            }
            const currentGridRow = Math.floor(position.y / sideLength);
            if (currentGridRow < 0 || currentGridRow >= rows) {
              break;
            }
            const currentGridIndex = currentGridColumn + currentGridRow * columns;
            let tooClose = false;
            for (let j = -1; j <= 1 && !tooClose; j++) {
              for (let k = -1; k <= 1 && !tooClose; k++) {
                const neighborGridColumn = currentGridColumn + j;
                if (neighborGridColumn < 0 || neighborGridColumn >= columns) {
                  continue;
                }
                const neighborGridRow = currentGridRow + k;
                if (neighborGridRow < 0 || neighborGridRow >= rows) {
                  continue;
                }
                const neighbor = grid[neighborGridColumn + neighborGridRow * columns];
                if (neighbor !== null) {
                  tooClose = Math.sqrt(Math.abs(position.x ** 2 - neighbor.position.x ** 2) + Math.abs(position.y ** 2 - neighbor.position.y ** 2)) < radius;
                }
              }
            }
            if (!tooClose) {
              if (!grid[currentGridIndex]) {
                const newParticle = new Particle(position, randomColorAboveFloor(), canvas.width, canvas.height, 0, 0, context);
                actives.push(newParticle);
                grid[currentGridIndex] = newParticle;
                particlesRef.current.push(newParticle);
                incrementParticlesCount();
                found = true;
                if (particlesRef.current.length === NUM_PARTICLES) {
                  break;
                }
              }
            }
          }
          if (!found) {
            actives.splice(activesIndex, 1);
          }
        }

        lastFrameCountRef.current = frameCountRef.current;
        const renderStart = performance.now();
        lastStatsUpdateRef.current = renderStart;
        lastFrameEndRef.current = renderStart;

        const render = async () => {
          if (!pausedRef.current) {
            const frameStart = performance.now();
            frameCountRef.current += 1;
            // Update stats at most once per second.
            const updateStats = frameStart - lastStatsUpdateRef.current! >= 1000;
            if (updateStats) {
              setFrameCount(frameCountRef.current);
              setFps((frameCountRef.current - lastFrameCountRef.current) / ((lastFrameEndRef.current! - lastStatsUpdateRef.current!) / 1000));
              lastFrameCountRef.current = frameCountRef.current;
              lastStatsUpdateRef.current = frameStart;
            }

            // Debug-like coloring of canvas to indicate flow direction, where red indicates flow at 30 degrees, blue indicates flow at 150 degrees, and green indicates flow at 270 degrees.
            // const imgData = context.getImageData(0, 0, canvas.width, canvas.height);
            // const data = imgData.data;
            // for (let y = 0; y < canvas.height; y++) {
            //   for (let x = 0; x < canvas.width; x++) {
            //     const i = y * canvas.width + x;
            //     const angleX = Math.PI / 2 * (simplexNoiseX(x * delta, y * delta, frameCountRef.current * deltaT) + 1);
            //     const angleY = Math.PI / 2 * simplexNoiseY(x * delta, y * delta, frameCountRef.current * deltaT);
            //     const flowX = Math.cos(angleX);
            //     // Negative because canvas y-direction is inverted from mathematical convention.
            //     const flowY = -Math.sin(angleY);
            //     const angle = Math.atan2(flowY, flowX);
            //     // Red indicates flow at at 30 degrees.
            //     data[i * 4 + 0] = (Math.PI * 3 / 2 < angle ? (1 - Math.abs((angle - Math.PI * 2) - Math.PI * 1 / 6) / (Math.PI * 2 / 3)) : (angle < Math.PI * 2 / 3 ? (1 - Math.abs(angle - Math.PI * 1 / 6) / (Math.PI * 2 / 3)) : 0)) * 255;
            //     // Green indicates flow at at 270 degrees.
            //     data[i * 4 + 1] = (angle < Math.PI * 1 / 3 ? (1 - Math.abs((angle + Math.PI * 2) - Math.PI * 3 / 2) / (Math.PI * 2 / 3)) : (Math.PI * 5 / 6 < angle ? (1 - Math.abs(angle - Math.PI * 3 / 2) / (Math.PI * 2 / 3)) : 0)) * 255;
            //     // Blue indicates flow at at 150 degrees.
            //     data[i * 4 + 2] = (Math.PI * 1 / 6 < angle && angle < Math.PI * 3 / 2 ? (1 - Math.abs(angle - Math.PI * 5 / 6) / (Math.PI * 2 / 3)) : 0) * 255;
            //     data[i * 4 + 3] = 255;
            //   }
            // }
            // context.putImageData(imgData, 0, 0);

            for (let i = 0; i < particlesRef.current.length; i++) {
              const particle = particlesRef.current[i];
              const angleX = Math.PI / 2 * (simplexNoiseX(particle.position.x * delta, particle.position.y * delta, frameCountRef.current * deltaT) + 1);
              // Y coordinate (and not additionally the X coordinate) in simplexNoiseY is offset slightly from simplexNoiseX to avoid shared zero points (points at startup that consistently push, pull, or swirl particles initially across runs) between the independent simplex fields.
              // Any of the simplexNoiseX.x, simplexNoiseY.x, simplexNoiseY.x, or simplexNoiseY.y coordinates could have been offset, but simplexNoiseY.y was thought to be the least impacting on readability.
              const angleY = Math.PI / 2 * simplexNoiseY(particle.position.x * delta, particle.position.y * delta + 1, frameCountRef.current * deltaT);
              const flowX = Math.cos(angleX);
              const flowY = Math.sin(angleY);
              // Temperature range of particles determined by experimentation.
              // Particle temperatures are offset from each other within the temperature field by an amount large enough to keep particle temperatures independent without generating a separate noise field for each.
              const temperature = 1.5 * (simplexNoiseTemperature(i * canvas.width * canvas.height + particle.position.x * delta, i * canvas.width * canvas.height + particle.position.y * delta, frameCountRef.current * deltaT) + 1);
              particle.update(canvas.width, canvas.height, temperature, flowX, flowY, context);
            }

            context.fillStyle = `#${!isDark ? 'ffffff' : '000000'}${colorChannelToHex(fadeRate)}`;
            context.fillRect(0, 0, canvas.width, canvas.height);

            // Test-mode check of approximate particle convergence.
            // let alphaSum = 0;
            // const imgData = context.getImageData(0, 0, canvas.width, canvas.height);
            // const data = imgData.data;
            // for (let i = 0; i < data.length; i += 4) {
            //   alphaSum += data[i + 3];
            // }
            // context.putImageData(imgData, 0, 0);
            // if (frameCountRef.current > Math.ceil(255 / fadeRate)) {
            //   minAlphaRef.current = Math.min(minAlphaRef.current, alphaSum);
            //   if (updateStats) {
            //     setMinAlpha(() => Math.floor(minAlphaRef.current / (canvasRef.current!.width * canvasRef.current!.height)));
            //   }
            // }

            lastFrameEndRef.current = performance.now();
          }
          requestRef.current = requestAnimationFrame(render);
        };

        requestRef.current = requestAnimationFrame(render);
      }
    }
    return () => {
      if (requestRef.current !== null) {
        cancelAnimationFrame(requestRef.current)
      }
    };
  }, [isDark, randomColorAboveFloor, seededRandom, simplexNoiseX, simplexNoiseY, simplexNoiseTemperature, deltaT, fadeRate]);

  useLayoutEffect(() => {
    if (!canvasRef.current) {
      return;
    }
    const resizeObserver = new ResizeObserver((entries) => {
      for (let entry of entries) {
        const { inlineSize: width, blockSize: height } = entry.borderBoxSize[0];
        dimensions.current = { width: width, height: height };
        mouseCoords.current.x = width / 2;
        mouseCoords.current.y = height / 2;
      }
    });
    resizeObserver.observe(canvasRef.current);
    return () => resizeObserver.disconnect();
  }, []);

  return (
    <>
      <h1>Simplex-Noise Flow Field</h1>
      <canvas ref={canvasRef}
        width={CANVAS_WIDTH}
        height={CANVAS_HEIGHT}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
      />
      <p>{Math.floor(fps)} fps</p>
      <p>Frame: {frameCount}</p>
      <p>{CANVAS_WIDTH}x{CANVAS_HEIGHT}</p>
      <p>Particles: {particlesCount}</p>
      <button onClick={togglePause} style={{ alignSelf: "center", width: 35, }}>{paused ? '\u23F5' : '\u23F8'}</button>
      <p>Seed: {SEED} <CopyButton buttonText={'\u{1F4CB}'} copiedText={'\u2713'} style={{ minWidth: 35, }} textToCopy={`${window.location.origin}${window.location.pathname}?seed=${SEED}${window.location.hash}`} title={'Copy link to this seed.'} /></p>
      {/* <p>Min alpha: {minAlpha === Number.MAX_SAFE_INTEGER ? "-" : minAlpha} / pixel</p> */}
    </>
  )
}

export default App
