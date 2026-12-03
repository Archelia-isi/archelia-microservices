import './PriceComparisonCell.css';

export type PriceActionCode =
  | 'SKIP_HIGHER_EXISTING'
  | 'UPDATE'
  | 'INSERT'
  | 'LOCKED'
  | 'QUARANTINE_JUMP'
  | 'BLOCKED_UNDERCOST'
  | 'NOISE_SKIP'
  | 'ANOMALY_MATASSA_MULTIPLIER'
  | 'MISSING_ZUCCHETTI_B2B'
  | 'B2B_EXCEEDS_RETAIL_NET'
  | 'ONLY_STOCK_SKIP'
  | string;

export function formatEuroPrice(value: number | null | undefined, precision?: number): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  const num = Number(value);
  const decimals = precision ?? (num > 0 && num < 1 ? 4 : 2);
  return new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(num);
}

export function PriceActionBadge({
  action,
  compact = false,
}: {
  action?: PriceActionCode | null;
  compact?: boolean;
}) {
  if (!action) {
    return <span className="ui-price-action-badge tone-neutral">—</span>;
  }

  switch (action) {
    case 'SKIP_HIGHER_EXISTING':
      return (
        <span className="ui-price-action-badge tone-protected">
          {compact
            ? '✅ Già più alto — Non toccato'
            : '✅ Listino esistente già più alto — Non toccato'}
        </span>
      );
    case 'UPDATE':
      return <span className="ui-price-action-badge tone-upgrade">⬆️ Da aggiornare</span>;
    case 'INSERT':
      return <span className="ui-price-action-badge tone-upgrade">🆕 Nuovo inserimento</span>;
    case 'LOCKED':
      return <span className="ui-price-action-badge tone-neutral">🔒 Price Lock attivo</span>;
    case 'QUARANTINE_JUMP':
      return <span className="ui-price-action-badge tone-warning">⚠️ Quarantena (+20%)</span>;
    case 'BLOCKED_UNDERCOST':
      return <span className="ui-price-action-badge tone-danger">🛑 Blocco Sottocosto</span>;
    case 'ANOMALY_MATASSA_MULTIPLIER':
      return (
        <span className="ui-price-action-badge tone-warning">⚠️ Anomalia Multiplo/Matassa</span>
      );
    case 'MISSING_ZUCCHETTI_B2B':
      return <span className="ui-price-action-badge tone-neutral">ℹ️ B2B assente in ERP</span>;
    case 'B2B_EXCEEDS_RETAIL_NET':
      return <span className="ui-price-action-badge tone-warning">⚠️ B2B &gt; Retail netto</span>;
    case 'ONLY_STOCK_SKIP':
      return <span className="ui-price-action-badge tone-neutral">📦 Solo Giacenza PR</span>;
    case 'UNMATCHED':
      return <span className="ui-price-action-badge tone-warning">❓ SKU da abbinare</span>;
    case 'NOISE_SKIP':
      return <span className="ui-price-action-badge tone-neutral">≈ Scarto minimo ignorato</span>;
    default:
      return <span className="ui-price-action-badge tone-neutral">{action}</span>;
  }
}

export function MultiplierPill({
  k,
  showPercent = true,
}: {
  k: number | null | undefined;
  showPercent?: boolean;
}) {
  if (k === null || k === undefined || Number.isNaN(Number(k))) {
    return <span className="ui-multiplier-pill">—</span>;
  }
  const val = Number(k);
  const pct = Math.round((val - 1) * 100);
  let tierClass = '';
  if (val >= 3.45) tierClass = 'tier-350';
  else if (val >= 3.15) tierClass = 'tier-320';
  else if (val >= 2.95) tierClass = 'tier-standard';

  return (
    <span className={`ui-multiplier-pill ${tierClass}`}>
      <span>× {val.toFixed(2).replace('.', ',')}</span>
      {showPercent && <span className="ui-multiplier-pct">(+{pct}%)</span>}
    </span>
  );
}

export function RuleScopeBadge({ scopeType }: { scopeType: string }) {
  switch (scopeType) {
    case 'SKU_LOCK':
      return <span className="ui-price-action-badge tone-danger">🔒 SKU Lock</span>;
    case 'EXACT_PATH':
      return <span className="ui-price-action-badge tone-upgrade">🎯 Percorso Esatto</span>;
    case 'CATEGORY_CODE':
      return <span className="ui-price-action-badge tone-warning">🧩 Cat. Trasversale</span>;
    case 'ARCODRIC':
    case 'ZUCCHETTI_ARCODRIC':
      return <span className="ui-price-action-badge tone-protected">🏷️ Classe Zucchetti</span>;
    case 'GROUP_FAMILY':
      return <span className="ui-price-action-badge tone-neutral">📂 Gruppo + Famiglia</span>;
    case 'GROUP':
      return <span className="ui-price-action-badge tone-neutral">🌐 Gruppo</span>;
    case 'GLOBAL_DEFAULT':
      return <span className="ui-price-action-badge tone-neutral">⚙️ Default Aziendale</span>;
    default:
      return <span className="ui-price-action-badge tone-neutral">{scopeType}</span>;
  }
}

export interface PriceComparisonCellProps {
  existingPrice?: number | null;
  calculatedPrice?: number | null;
  finalPrice?: number | null;
  action?: PriceActionCode | null;
  multiplierK?: number | null;
  align?: 'left' | 'right';
  showBadge?: boolean;
  compactBadge?: boolean;
}

export default function PriceComparisonCell({
  existingPrice,
  calculatedPrice,
  finalPrice,
  action,
  multiplierK,
  align = 'right',
  showBadge = false,
  compactBadge = true,
}: PriceComparisonCellProps) {
  const hasExisting = existingPrice !== null && existingPrice !== undefined && existingPrice > 0;
  const keepExistingWhenNoFinal =
    hasExisting &&
    (action === 'SKIP_HIGHER_EXISTING' ||
      action === 'LOCKED' ||
      action === 'NOISE_SKIP' ||
      action === 'ONLY_STOCK_SKIP');
  const resolvedFinal =
    finalPrice !== null && finalPrice !== undefined
      ? finalPrice
      : keepExistingWhenNoFinal
        ? existingPrice
        : calculatedPrice;
  const isReplaced = action === 'UPDATE' || action === 'QUARANTINE_JUMP';
  const isProtected = action === 'SKIP_HIGHER_EXISTING';
  const isDanger = action === 'BLOCKED_UNDERCOST';

  return (
    <div className={`ui-price-cell align-${align}`}>
      <div className="ui-price-row-main">
        {hasExisting && isReplaced && (
          <>
            <span className="ui-price-existing is-replaced">
              {formatEuroPrice(existingPrice)}
            </span>
            <span className="ui-price-arrow">→</span>
          </>
        )}
        <span
          className={`ui-price-final ${isReplaced || action === 'INSERT' ? 'is-upgrade' : ''} ${
            isProtected ? 'is-protected' : ''
          } ${isDanger ? 'is-danger' : ''}`}
        >
          {formatEuroPrice(resolvedFinal ?? existingPrice)}
        </span>
      </div>
      {(calculatedPrice !== undefined || multiplierK !== undefined) && (
        <div className="ui-price-subtext">
          {isProtected && calculatedPrice !== null && calculatedPrice !== undefined && (
            <span>Calc: {formatEuroPrice(calculatedPrice)}</span>
          )}
          {!hasExisting && action === 'INSERT' && <span>Assente in ERP</span>}
          {multiplierK !== null && multiplierK !== undefined && (
            <span>(×{Number(multiplierK).toFixed(2).replace('.', ',')})</span>
          )}
        </div>
      )}
      {showBadge && action && <PriceActionBadge action={action} compact={compactBadge} />}
    </div>
  );
}
