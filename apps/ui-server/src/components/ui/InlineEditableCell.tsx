import React, { useState, useEffect } from 'react';
import './InlineEditableCell.css';

export interface InlineEditableCellProps {
  value: string | number;
  type?: 'text' | 'number';
  step?: string | number;
  min?: number;
  prefix?: React.ReactNode;
  suffix?: React.ReactNode;
  placeholder?: string;
  width?: number | string;
  align?: 'left' | 'right';
  disabled?: boolean;
  onCommit: (nextValue: string) => void;
}

export default function InlineEditableCell({
  value,
  type = 'text',
  step = 'any',
  min,
  prefix,
  suffix,
  placeholder,
  width = 88,
  align = 'left',
  disabled = false,
  onCommit,
}: InlineEditableCellProps) {
  const [draft, setDraft] = useState<string>(String(value ?? ''));

  useEffect(() => {
    setDraft(String(value ?? ''));
  }, [value]);

  const commitIfChanged = () => {
    const trimmed = draft.trim();
    if (trimmed !== String(value ?? '')) {
      onCommit(trimmed);
    }
  };

  return (
    <div className="ui-inline-edit-wrap">
      {prefix && <span className="ui-inline-edit-affix">{prefix}</span>}
      <input
        type={type}
        step={type === 'number' ? step : undefined}
        min={type === 'number' ? min : undefined}
        value={draft}
        placeholder={placeholder}
        disabled={disabled}
        style={{ width }}
        className={`ui-inline-edit-input align-${align}`}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commitIfChanged}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            setDraft(String(value ?? ''));
            e.currentTarget.blur();
          }
        }}
      />
      {suffix && <span className="ui-inline-edit-affix">{suffix}</span>}
    </div>
  );
}
