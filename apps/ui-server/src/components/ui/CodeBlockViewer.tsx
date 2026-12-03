import React from 'react';
import { Copy, Check } from 'lucide-react';
import Button from './Button';
import Badge from './Badge';
import './CodeBlockViewer.css';

export interface CodeBlockViewerProps {
  title?: React.ReactNode;
  languageBadge?: string;
  code: string;
  maxHeight?: number | string;
}

export default function CodeBlockViewer({
  title = 'Payload XML',
  languageBadge = 'XML V3.6',
  code,
  maxHeight = 440,
}: CodeBlockViewerProps) {
  const [copied, setCopied] = React.useState(false);

  const handleCopy = () => {
    if (!code) return;
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="ui-code-viewer">
      <div className="ui-code-viewer-header">
        <span className="ui-code-viewer-title">
          <span>{title}</span>
          {languageBadge && (
            <Badge variant="primary" size="sm">
              {languageBadge}
            </Badge>
          )}
        </span>
        <Button
          variant="secondary"
          size="sm"
          icon={copied ? <Check size={13} /> : <Copy size={13} />}
          onClick={handleCopy}
        >
          {copied ? 'Copiato' : 'Copia XML'}
        </Button>
      </div>
      <pre className="ui-code-viewer-pre" style={{ maxHeight }}>
        {code || '<!-- Nessun tracciato XML disponibile -->'}
      </pre>
    </div>
  );
}
