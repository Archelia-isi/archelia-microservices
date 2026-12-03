import React from 'react';
import Loader from './Loader';
import './DataTable.css';

export type DataTableRowTone = 'default' | 'success' | 'warning' | 'danger' | 'muted';

export interface DataTableColumn<T> {
  key: string;
  header: React.ReactNode;
  width?: string | number;
  align?: 'left' | 'center' | 'right';
  stickyRight?: boolean;
  render: (row: T, index: number) => React.ReactNode;
}

export interface DataTableProps<T> {
  columns: DataTableColumn<T>[];
  data: T[];
  rowKey: (row: T, index: number) => string;
  loading?: boolean;
  loadingText?: string;
  emptyIcon?: React.ReactNode;
  emptyTitle?: string;
  emptySubtitle?: string;
  emptyAction?: React.ReactNode;
  density?: 'comfortable' | 'compact';
  maxHeight?: number | string;
  selectable?: boolean;
  selectedKeys?: Set<string>;
  isRowSelectable?: (row: T) => boolean;
  onToggleRow?: (key: string, row: T, checked: boolean) => void;
  onToggleAll?: (checked: boolean, selectableRows: T[]) => void;
  onRowClick?: (row: T) => void;
  getRowTone?: (row: T) => DataTableRowTone;
  footer?: React.ReactNode;
  className?: string;
}

export default function DataTable<T>({
  columns,
  data,
  rowKey,
  loading = false,
  loadingText = 'Caricamento dati...',
  emptyIcon,
  emptyTitle = 'Nessun elemento disponibile',
  emptySubtitle,
  emptyAction,
  density = 'comfortable',
  maxHeight,
  selectable = false,
  selectedKeys,
  isRowSelectable,
  onToggleRow,
  onToggleAll,
  onRowClick,
  getRowTone,
  footer,
  className = '',
}: DataTableProps<T>) {
  const selectableRows = selectable
    ? data.filter((r) => (isRowSelectable ? isRowSelectable(r) : true))
    : [];
  const allSelected =
    selectable &&
    selectableRows.length > 0 &&
    selectableRows.every((r, idx) => selectedKeys?.has(rowKey(r, idx)));

  return (
    <div className={`ui-datatable-wrapper ${className}`}>
      {loading ? (
        <div className="ui-datatable-loading">
          <Loader size="md" text={loadingText} />
        </div>
      ) : data.length === 0 ? (
        <div className="ui-datatable-empty">
          {emptyIcon && <div className="ui-datatable-empty-icon">{emptyIcon}</div>}
          <div className="ui-datatable-empty-title">{emptyTitle}</div>
          {emptySubtitle && <div className="ui-datatable-empty-subtitle">{emptySubtitle}</div>}
          {emptyAction}
        </div>
      ) : (
        <div className="ui-datatable-scroll" style={maxHeight ? { maxHeight } : undefined}>
          <table className={`ui-datatable density-${density}`}>
            <thead>
              <tr>
                {selectable && (
                  <th style={{ width: 40 }} className="align-center">
                    <input
                      type="checkbox"
                      className="ui-datatable-checkbox"
                      checked={Boolean(allSelected)}
                      disabled={selectableRows.length === 0}
                      onChange={(e) => onToggleAll?.(e.target.checked, selectableRows)}
                    />
                  </th>
                )}
                {columns.map((col) => (
                  <th
                    key={col.key}
                    style={col.width ? { width: col.width } : undefined}
                    className={`align-${col.align || 'left'} ${col.stickyRight ? 'sticky-right' : ''}`}
                  >
                    {col.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.map((row, idx) => {
                const key = rowKey(row, idx);
                const isSelected = Boolean(selectedKeys?.has(key));
                const canSelect = isRowSelectable ? isRowSelectable(row) : true;
                const tone = getRowTone ? getRowTone(row) : 'default';

                return (
                  <tr
                    key={key}
                    className={`tone-${tone} ${isSelected ? 'is-selected' : ''} ${
                      onRowClick ? 'is-clickable' : ''
                    }`}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                  >
                    {selectable && (
                      <td
                        className="align-center"
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                      >
                        <input
                          type="checkbox"
                          className="ui-datatable-checkbox"
                          checked={isSelected}
                          disabled={!canSelect}
                          onChange={(e) => onToggleRow?.(key, row, e.target.checked)}
                        />
                      </td>
                    )}
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        className={`align-${col.align || 'left'} ${
                          col.stickyRight ? 'sticky-right' : ''
                        }`}
                      >
                        {col.render(row, idx)}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {footer && <div className="ui-datatable-footer">{footer}</div>}
    </div>
  );
}
