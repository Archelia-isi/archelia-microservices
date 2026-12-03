import React from 'react';
import { soundEngine } from '../../utils/SoundEngine';
import './SegmentedControl.css';

export interface SegmentedOption {
  value: string;
  label: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  tone?: 'default' | 'warning' | 'success';
  disabled?: boolean;
}

export interface SegmentedControlProps {
  options: SegmentedOption[];
  value: string;
  onChange: (value: string) => void;
  variant?: 'inline' | 'cards';
  disabled?: boolean;
  className?: string;
}

export default function SegmentedControl({
  options,
  value,
  onChange,
  variant = 'inline',
  disabled = false,
  className = '',
}: SegmentedControlProps) {
  const handleSelect = (nextValue: string, optDisabled?: boolean) => {
    if (disabled || optDisabled || nextValue === value) return;
    soundEngine.playClick();
    onChange(nextValue);
  };

  if (variant === 'cards') {
    return (
      <div className={`ui-segmented-cards ${className}`}>
        {options.map((opt) => {
          const isActive = opt.value === value;
          return (
            <button
              type="button"
              key={opt.value}
              className={`ui-segmented-card tone-${opt.tone || 'default'} ${
                isActive ? 'is-active' : ''
              }`}
              disabled={disabled || opt.disabled}
              onClick={() => handleSelect(opt.value, opt.disabled)}
            >
              <div className="ui-segmented-card-top">
                <span className="ui-segmented-card-title">
                  {opt.icon}
                  <span>{opt.label}</span>
                </span>
                {opt.badge}
              </div>
              {opt.description && (
                <span className="ui-segmented-card-desc">{opt.description}</span>
              )}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className={`ui-segmented-inline ${className}`}>
      {options.map((opt) => {
        const isActive = opt.value === value;
        return (
          <button
            type="button"
            key={opt.value}
            className={`ui-segmented-btn ${isActive ? 'is-active' : ''}`}
            disabled={disabled || opt.disabled}
            onClick={() => handleSelect(opt.value, opt.disabled)}
          >
            {opt.icon}
            <span>{opt.label}</span>
            {opt.badge}
          </button>
        );
      })}
    </div>
  );
}
