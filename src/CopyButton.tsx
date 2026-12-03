import { useState } from 'react';

interface CopyButtonProps {
    buttonText: string,
    copiedText: string,
    copiedTitle?: string,
    resetTimeout?: number,
    style?: React.CSSProperties,
    textToCopy: string,
    title?: string,
}

export function CopyButton({ buttonText = 'Copy', copiedText = 'Copied!', copiedTitle = 'Copied to clipboard.', resetTimeout = 2000, style, textToCopy, title = 'Copy to clipboard.', }: CopyButtonProps) {
    const [copied, setCopied] = useState(false);

    const handleCopy = async () => {
        try {
            await navigator.clipboard.writeText(textToCopy);
            setCopied(true);
            setTimeout(() => setCopied(false), resetTimeout);
        } catch (err) {
            console.error('Failed to copy text:', err);
        }
    };

    return (
        <button onClick={handleCopy} style={{ ...style }} title={copied ? copiedTitle : title} type="button">
            {copied ? copiedText : buttonText}
        </button>
    );
}
