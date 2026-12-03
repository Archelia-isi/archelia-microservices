import React from 'react';
import './AlertBanner.css';

export interface AlertBannerProps {
  variant?: 'info' | 'success' | 'warning' | 'danger';
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}

export default function AlertBanner({
  variant = 'info',
  icon,
  title,
  description,
  actions,
  className = '',
}: AlertBannerProps) {
  return (
    <div className={`ui-alert-banner variant-${variant} ${className}`}>
      <div className="ui-alert-banner-main">
        {icon && <div className="ui-alert-banner-icon">{icon}</div>}
        <div className="ui-alert-banner-texts">
          <div className="ui-alert-banner-title">{title}</div>
          {description && <div className="ui-alert-banner-desc">{description}</div>}
        </div>
      </div>
      {actions && <div className="ui-alert-banner-actions">{actions}</div>}
    </div>
  );
}
