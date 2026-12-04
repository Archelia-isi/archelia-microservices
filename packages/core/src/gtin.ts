/**
 * Validazione rigorosa GS1 Modulo-10 per codici a barre commerciali (EAN-8, UPC-A, EAN-13, GTIN-14).
 *
 * Regole Google Merchant Center & Catalogo Meta:
 * - Solo cifre numeriche di lunghezza standard GS1: 8 (EAN-8), 12 (UPC-A), 13 (EAN-13), 14 (GTIN-14).
 * - Rifiuta stringhe vuote, SKU alfanumerici, sequenze di soli zeri e prefissi GS1 ad uso interno (200-299 su EAN-13).
 * - Verifica la cifra di controllo finale tramite algoritmo ufficiale GS1 Modulo-10.
 * - Restituisce `null` se mancante o non valido (così Shopify dichiara `identifier_exists = false`).
 */
export function sanitizeValidGtin(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const clean = String(raw).replace(/[\s-]/g, '').trim();
  if (!clean) return null;

  // Solo cifre, lunghezze standard GS1: EAN-8 (8), UPC-A (12), EAN-13 (13), GTIN-14 (14)
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(clean)) return null;

  // Escludi tutti zeri e prefissi GS1 riservati ad uso interno (200-299 su EAN-13)
  if (/^0+$/.test(clean)) return null;
  if (clean.length === 13 && /^2\d{2}/.test(clean)) return null;

  // Verifica Check Digit standard GS1 Modulo-10
  const digits = clean.split('').map(Number);
  const checkDigit = digits.pop()!;
  let sum = 0;
  digits.reverse().forEach((d, idx) => {
    sum += d * (idx % 2 === 0 ? 3 : 1);
  });
  const expected = (10 - (sum % 10)) % 10;
  return checkDigit === expected ? clean : null;
}

/**
 * Estrae un eventuale codice EAN/GTIN esplicitamente dichiarato in una stringa tecnica
 * (es. `ardessup`: `"EAN: 8053340477195;"`), validandolo sempre con GS1 Modulo-10.
 */
export function extractValidGtinFromText(text?: string | null): string | null {
  if (!text) return null;
  const regex = /(?:^|[;,\n\r|])\s*(?:ean(?:[\s-]*13|[\s-]*8)?|gtin(?:[\s-]*14)?|barcode|codice\s*a\s*barre)\s*[:=\-]\s*([0-9\s-]{8,18})/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const valid = sanitizeValidGtin(match[1]);
    if (valid) return valid;
  }
  return null;
}

export interface UnitBarcodeCandidate {
  barcode?: string | null;
  uom?: string | null;
  isPrimaryUnit?: boolean;
}

const SINGLE_UNIT_UOM_CODES = new Set(['PZ', 'PCS', 'NR', 'N', 'PC', 'PCE', '1PZ', 'UN', 'EA']);

/**
 * Seleziona il miglior codice GTIN valido dando priorità assoluta all'unità di vendita singola (`1 pz` / `arunmis1`)
 * rispetto ad eventuali codici EAN di confezione multipla / master carton (`arunmis2`).
 */
export function pickPreferredUnitGtin(
  candidates: UnitBarcodeCandidate[],
  primaryUnit?: string | null,
  secondaryPackUnit?: string | null
): string | null {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  const normPrimary = String(primaryUnit || '').trim().toUpperCase();
  const normSecondary = String(secondaryPackUnit || '').trim().toUpperCase();

  let bestScore = -1;
  let bestGtin: string | null = null;

  for (const c of candidates) {
    const valid = sanitizeValidGtin(c?.barcode);
    if (!valid) continue;

    const uom = String(c?.uom || '').trim().toUpperCase();
    let score = 10;

    if (c?.isPrimaryUnit === true) {
      score += 100;
    } else if (c?.isPrimaryUnit === false) {
      score -= 50;
    }

    if (normPrimary && uom && uom === normPrimary) {
      score += 60;
    } else if (uom && SINGLE_UNIT_UOM_CODES.has(uom)) {
      score += 40;
    } else if (!uom) {
      score += 20;
    }

    if (normSecondary && normSecondary !== normPrimary && uom === normSecondary) {
      // Scarta o penalizza EAN esplicitamente legati alla 2a unità di misura (master carton/confezione multipla)
      continue;
    }

    // A parità di unità singola, preferisci EAN-13 standard europeo
    if (valid.length === 13) score += 5;

    if (score > bestScore) {
      bestScore = score;
      bestGtin = valid;
    }
  }

  return bestGtin;
}
