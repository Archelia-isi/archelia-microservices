import React from 'react';
import GlassPanel from './GlassPanel';
import './AppShell.css';

export interface AppShellProps {
  isReady: boolean;
  header?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export default function AppShell({
  isReady,
  header,
  children,
  className = '',
}: AppShellProps) {
  return (
    <div
      className={`ui-app-shell ${isReady ? 'is-ready' : 'is-loading eq-splash-active'} ${className}`}
    >
      {header}
      <div className="ui-app-shell-body">{children}</div>
    </div>
  );
}

export interface AppToolbarProps {
  navigation: React.ReactNode;
  actions?: React.ReactNode;
}

export function AppToolbar({ navigation, actions }: AppToolbarProps) {
  return (
    <div className="ui-app-toolbar">
      {navigation}
      {actions && <div className="ui-app-toolbar-actions">{actions}</div>}
    </div>
  );
}

export function KpiGrid({ children }: { children: React.ReactNode }) {
  return <div className="ui-kpi-grid">{children}</div>;
}

export interface AppSectionProps {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  padding?: 'none' | 'sm' | 'md' | 'lg';
  variant?: 'light' | 'heavy' | 'solid';
  children: React.ReactNode;
  className?: string;
}

export function AppSection({
  title,
  subtitle,
  icon,
  badge,
  actions,
  padding = 'md',
  variant = 'light',
  children,
  className = '',
}: AppSectionProps) {
  return (
    <GlassPanel variant={variant} padding={padding} radius="lg" className={className}>
      {(title || subtitle || actions || badge) && (
        <div className="ui-section-header">
          <div className="ui-section-heading-group">
            {(title || badge) && (
              <div className="ui-section-title-row">
                {title && (
                  <h3 className="ui-section-title">
                    {icon}
                    <span>{title}</span>
                  </h3>
                )}
                {badge}
              </div>
            )}
            {subtitle && <p className="ui-section-subtitle">{subtitle}</p>}
          </div>
          {actions && <div className="ui-section-actions">{actions}</div>}
        </div>
      )}
      {children}
    </GlassPanel>
  );
}

export interface FieldBlockProps {
  label?: React.ReactNode;
  grow?: boolean;
  children: React.ReactNode;
  className?: string;
}

export function FieldBlock({ label, grow = false, children, className = '' }: FieldBlockProps) {
  return (
    <div className={`ui-field-block ${grow ? 'grow' : ''} ${className}`}>
      {label && <span className="ui-field-label">{label}</span>}
      {children}
    </div>
  );
}
