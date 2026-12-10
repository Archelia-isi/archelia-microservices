/**
 * Filtro deterministico conforme alla Direttiva Omnibus (Art. 17-bis D.Lgs. 26/2023 / Codice del Consumo)
 * per i testi promozionali generati dall'AI o da fallback statici.
 * Rimuove tag interni (`[FLASH]`, `[ID:...]`) e sostituisce claim ingannevoli o vietati.
 */

export const OMNIBUS_FORBIDDEN_CLAIMS = [
  'a metà prezzo',
  'prezzo folle',
  'prezzo choc',
  'prezzo shock',
  'a costo zero',
  '10 bestseller',
] as const;

interface SanitizationRule {
  pattern: RegExp;
  replacement: string;
}

const OMNIBUS_RULES: SanitizationRule[] = [
  // Tag interni di sistema mai mostrati al cliente
  { pattern: /\[FLASH\]/gi, replacement: '' },
  { pattern: /\[ID:[^\]]*\]/gi, replacement: '' },
  // Claim vietati / non conformi Omnibus Art. 17-bis
  { pattern: /\ba\s+met[àa]\s+prezzo\b/gi, replacement: 'in promozione' },
  { pattern: /\bmet[àa]\s+prezzo\b/gi, replacement: 'in promozione' },
  { pattern: /\bprezz[oi]\s+foll[ei]\b/gi, replacement: 'prezzo promozionale' },
  { pattern: /\bprezz[oi]\s+choc\b/gi, replacement: 'prezzo promozionale' },
  { pattern: /\bprezz[oi]\s+shock\b/gi, replacement: 'prezzo promozionale' },
  { pattern: /\ba\s+costo\s+zero\b/gi, replacement: 'in promozione' },
  { pattern: /\bcosto\s+zero\b/gi, replacement: 'in promozione' },
  { pattern: /\b10\s+best[-\s]?seller\b/gi, replacement: 'selezione della settimana' },
];

export function sanitizeOmnibusText(rawText: string | null | undefined): string {
  let text = String(rawText ?? '');
  for (const rule of OMNIBUS_RULES) {
    text = text.replace(rule.pattern, rule.replacement);
  }

  return text
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-:|–—]+/, '')
    .replace(/[\s\-:|–—]+$/, '')
    .trim();
}

export function sanitizeOmnibusSlogan(
  copy: { titolo?: string | null; desc?: string | null },
  discount?: number
): { titolo: string; desc: string } {
  const cleanTitolo = sanitizeOmnibusText(copy?.titolo);
  const cleanDesc = sanitizeOmnibusText(copy?.desc);

  const defaultTitolo =
    typeof discount === 'number' && Number.isFinite(discount) && discount > 0
      ? `Selezione della Settimana -${Math.round(discount)}%`
      : 'Selezione della Settimana';

  const defaultDesc = 'Scopri gli articoli selezionati validi per questa settimana.';

  return {
    titolo: cleanTitolo.length > 0 ? cleanTitolo : defaultTitolo,
    desc: cleanDesc.length > 0 ? cleanDesc : defaultDesc,
  };
}
