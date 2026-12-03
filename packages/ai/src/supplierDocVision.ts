import { GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import {
  computeCascadeNetUnitCost,
  normalizeDdtNumber,
  normalizeSupplierVat,
  type ParsedDdtReference,
  type ParsedSupplierDocument,
  type ParsedSupplierDocumentRow,
  type SupplierDocType,
  type SupplierDocumentSourceType,
} from './sdiInvoiceParser.js';

// ============================================================================
// TIPI INPUT / OUTPUT PER GEMINI VISION & RICONCILIAZIONE SKU FORNITORE
// ============================================================================

export interface ParseSupplierDocumentVisionInput {
  bufferBase64: string;
  mimeType: string;
  fileName?: string;
  /** Alias tollerato se il chiamante passa contentBase64 */
  contentBase64?: string;
}

export interface SupplierMapEntry {
  supplierSku: string;
  zucchettiSku: string;
  packMultiplier: number;
}

export interface CatalogCandidate {
  sku: string;
  elmarkCode?: string | null;
  barcode?: string | null;
  name: string;
  brand?: string | null;
  um1?: string | null;
  armoltip?: number | null;
}

export interface ReconcileSupplierRowsContext {
  supplierMaps: SupplierMapEntry[];
  catalogCandidates: CatalogCandidate[];
  /** Soglia minima per il match fuzzy tokenizzato (default: 0.60) */
  fuzzyThreshold?: number;
  /** Numero massimo di candidati suggeriti per riga (default: 5) */
  maxSuggestions?: number;
}

export type SupplierRowMatchMethod =
  | 'SUPPLIER_MAP'
  | 'EXACT_SKU'
  | 'ELMARK_CODE'
  | 'BARCODE_EAN'
  | 'FUZZY_TOKEN'
  | 'FREIGHT_SKIP'
  | 'NONE';

export type ReconciledRowStatus =
  | 'MATCHED'
  | 'UNMATCHED'
  | 'FREIGHT_OR_ACCESSORY';

export interface ReconciledCandidateSuggestion {
  sku: string;
  name: string;
  brand?: string | null;
  elmarkCode?: string | null;
  barcode?: string | null;
  um1?: string | null;
  armoltip?: number | null;
  score: number;
}

export interface ReconciledSupplierDocumentRow extends ParsedSupplierDocumentRow {
  zucchettiSku: string | null;
  matchedProductName: string | null;
  matchedProductBrand: string | null;
  matchedProductUm1: string | null;
  matchedProductArmoltip: number | null;
  matchConfidence: number;
  /** Alias diretto di `matchConfidence` (`1.0` | `0.95` | `0.60..0.85` | `0`) */
  confidence: number;
  matchMethod: SupplierRowMatchMethod;
  needsReview: boolean;
  packMultiplier: number;
  quantityNormalized: number;
  effectiveUnitCost: number;
  rowStatus: ReconciledRowStatus;
  suggestions: ReconciledCandidateSuggestion[];
}

// ============================================================================
// CLIENT GEMINI LAZY + SCHEMA JSON STRUTTURATO PER DDT / FATTURE FORNITORE
// ============================================================================

let cachedGenAI: GoogleGenerativeAI | null = null;
let cachedApiKey: string | null = null;

function getGenAIClient(): GoogleGenerativeAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY non configurata sul server: impossibile analizzare PDF/Immagini con Gemini Vision.'
    );
  }
  if (!cachedGenAI || cachedApiKey !== apiKey) {
    cachedGenAI = new GoogleGenerativeAI(apiKey);
    cachedApiKey = apiKey;
  }
  return cachedGenAI;
}

const SupplierVisionResponseSchema = {
  type: SchemaType.OBJECT,
  description:
    'Estrazione strutturata di Bolla di Trasporto (DDT), Fattura Fornitore o Nota di Credito da PDF o immagine/scansione',
  properties: {
    supplierVat: {
      type: SchemaType.STRING,
      description:
        'Partita IVA o Codice Fiscale del FORNITORE/EMITTENTE (MAI il cliente destinatario Izzo / I.S.I. S.r.l.). Es. "01234567890" o "BG123456789".',
    },
    supplierCountry: {
      type: SchemaType.STRING,
      description: 'Codice ISO Paese del fornitore a 2 lettere (es. "IT", "BG", "DE").',
    },
    supplierName: {
      type: SchemaType.STRING,
      description:
        'Ragione sociale completa del FORNITORE/CEDENTE che emette il documento (MAI Izzo Distribuzione o I.S.I. S.r.l.).',
    },
    docType: {
      type: SchemaType.STRING,
      enum: ['DDT', 'INVOICE_IMMEDIATE', 'INVOICE_DEFERRED', 'CREDIT_NOTE'],
      description:
        "Tipo documento: 'DDT' per Documento di Trasporto/Bolla/Delivery Note; 'INVOICE_DEFERRED' per Fattura Differita o Riepilogativa con riferimenti a DDT precedenti; 'INVOICE_IMMEDIATE' per Fattura Immediata/Accompagnatoria; 'CREDIT_NOTE' per Nota di Credito.",
    },
    docNumber: {
      type: SchemaType.STRING,
      description: 'Numero del documento emesso dal fornitore (es. "1245/2026" o "FT-892").',
    },
    docDate: {
      type: SchemaType.STRING,
      description: 'Data del documento normalizzata in formato ISO YYYY-MM-DD.',
    },
    referencedDdtNumbers: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
      description:
        'Elenco di tutti i numeri DDT citati nel documento (es. in Fattura Differita "Rif. DDT n. 1245 del 10/11/2026" -> ["1245"]). Vuoto se non ci sono riferimenti a DDT pregressi.',
    },
    footerFreightCost: {
      type: SchemaType.NUMBER,
      description:
        'Spese di trasporto/spedizione/imballo/porto assegnato indicate solo nel piede/riepilogo del documento (NON ripetere qui importi già presenti come riga in rows). 0 se assenti.',
    },
    totalNetAmount: {
      type: SchemaType.NUMBER,
      description:
        'Totale imponibile netto del documento (IVA esclusa). 0 se si tratta di un DDT non valorizzato senza prezzi.',
    },
    rows: {
      type: SchemaType.ARRAY,
      description: 'Tutte le righe del corpo documento in ordine di apparizione.',
      items: {
        type: SchemaType.OBJECT,
        properties: {
          lineNumber: {
            type: SchemaType.NUMBER,
            description: 'Numero riga progressivo a partire da 1.',
          },
          supplierSku: {
            type: SchemaType.STRING,
            description:
              'Codice articolo del fornitore/produttore esatto come stampato (stringa vuota "" se assente).',
          },
          barcode: {
            type: SchemaType.STRING,
            description:
              'Eventuale codice EAN/GTIN (8-14 cifre) se stampato sulla riga, altrimenti "".',
          },
          description: {
            type: SchemaType.STRING,
            description: 'Descrizione completa articolo o voce di spesa.',
          },
          quantityRaw: {
            type: SchemaType.NUMBER,
            description: 'Quantità numerica della riga (usa il punto per i decimali).',
          },
          unitRaw: {
            type: SchemaType.STRING,
            description: 'Unità di misura (es. "PZ", "NR", "CF", "SC", "MT", "KG").',
          },
          unitPriceGross: {
            type: SchemaType.NUMBER,
            description:
              'Prezzo unitario lordo prima degli sconti (IVA esclusa). 0 se DDT senza prezzi.',
          },
          discounts: {
            type: SchemaType.ARRAY,
            items: { type: SchemaType.NUMBER },
            description:
              'Array degli sconti percentuali in cascata sulla riga: es. sconto "40+10+3" -> [40, 10, 3]; maggiorazione "+5%" -> [-5]; nessuno sconto -> [].',
          },
          discountText: {
            type: SchemaType.STRING,
            description:
              'Stringa grezza della colonna sconti se presente (es. "40+10+3" o "35%"), altrimenti "".',
          },
          netUnitCost: {
            type: SchemaType.NUMBER,
            description:
              'Prezzo unitario netto dopo gli sconti in cascata (IVA esclusa). 0 se DDT senza prezzi.',
          },
          lineTotalNet: {
            type: SchemaType.NUMBER,
            description: 'Importo totale netto della riga (IVA esclusa). 0 se DDT senza prezzi.',
          },
          vatRate: {
            type: SchemaType.NUMBER,
            description: 'Aliquota IVA percentuale della riga (es. 22), 0 se non indicata.',
          },
          referencedDdtNumber: {
            type: SchemaType.STRING,
            description:
              'Eventuale numero DDT specifico a cui appartiene questa riga (nelle fatture differite multi-DDT), altrimenti "".',
          },
          isFreightOrAccessoryLine: {
            type: SchemaType.BOOLEAN,
            description:
              'True se la riga riguarda spese di trasporto, spedizione, corriere, porto, imballo, pallet, CONAI, spese incasso/RIBA o bollo; false per normali articoli merce.',
          },
        },
        required: [
          'lineNumber',
          'supplierSku',
          'description',
          'quantityRaw',
          'unitRaw',
          'unitPriceGross',
          'discounts',
          'netUnitCost',
          'isFreightOrAccessoryLine',
        ],
      },
    },
  },
  required: [
    'supplierVat',
    'supplierName',
    'docType',
    'docNumber',
    'docDate',
    'referencedDdtNumbers',
    'footerFreightCost',
    'totalNetAmount',
    'rows',
  ],
};

// ============================================================================
// UTILITY DI NORMALIZZAZIONE E PARSING DETERMINISTICO POST-OCR
// ============================================================================

function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function toFiniteNumber(val: unknown, fallback = 0): number {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : fallback;
  }
  if (typeof val === 'string') {
    let s = val.trim().replace(/[€$£%\s]/g, '');
    if (!s) return fallback;
    // Gestisce formato italiano "1.234,56" vs internazionale "1,234.56"
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma !== -1 && lastDot !== -1) {
      if (lastComma > lastDot) {
        s = s.replace(/\./g, '').replace(',', '.');
      } else {
        s = s.replace(/,/g, '');
      }
    } else if (lastComma !== -1) {
      s = s.replace(',', '.');
    }
    const parsed = Number(s);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function normalizeVisionIsoDate(raw: unknown): string {
  const fallback = new Date().toISOString().slice(0, 10);
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const s = raw.trim();

  const isoMatch = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }

  const itMatch = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (itMatch) {
    const [, d, m, rawY] = itMatch;
    const y = rawY.length === 2 ? `20${rawY}` : rawY;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }

  return fallback;
}

/**
 * Estrae una catena di sconti numerici da array o da testo tipo `"40+10+3"` / `"40% + 10%"` / `"50-10"`.
 */
export function parseDiscountChain(rawDiscounts: unknown, discountText?: unknown): number[] {
  const fromArray: number[] = [];
  if (Array.isArray(rawDiscounts)) {
    for (const item of rawDiscounts) {
      if (typeof item === 'number' && Number.isFinite(item) && item !== 0) {
        fromArray.push(roundTo(item, 4));
      } else if (typeof item === 'string' && item.trim()) {
        const sub = parseDiscountTextString(item);
        fromArray.push(...sub);
      }
    }
  }
  if (fromArray.length > 0) {
    return fromArray;
  }
  if (typeof discountText === 'string' && discountText.trim()) {
    return parseDiscountTextString(discountText);
  }
  return [];
}

function parseDiscountTextString(text: string): number[] {
  const cleaned = text.trim();
  if (!cleaned || /^0+([.,]0+)?%?$/.test(cleaned)) return [];

  // Nelle bolle/fatture italiane "40+10+3" o "40 + 10 + 3%" o "-40 -10" indica sconti in cascata
  const parts = cleaned.split(/[+;/|]+|\s+/);
  const result: number[] = [];
  for (const part of parts) {
    const token = part.replace(/%/g, '').replace(',', '.').trim();
    if (!token) continue;
    // Se una colonna riporta "50-10" come doppia scontistica
    if (/^\d+(?:\.\d+)?-\d+(?:\.\d+)?/.test(token)) {
      for (const sub of token.split('-')) {
        const n = Number(sub);
        if (Number.isFinite(n) && n > 0 && n < 100) {
          result.push(roundTo(n, 4));
        }
      }
      continue;
    }
    const num = Number(token);
    if (!Number.isFinite(num) || num === 0) continue;
    // Sconto scritto come "-35%" in colonna sconto -> +35% di sconto
    const normalizedPct = Math.abs(num);
    if (normalizedPct > 0 && normalizedPct <= 100) {
      result.push(roundTo(normalizedPct, 4));
    }
  }
  return result;
}

const VISION_FREIGHT_SKU_REGEX =
  /^(TRASP|TRASPORTO|SPED|SPEDIZIONE|IMBALLO|IMBALLAGGIO|IMB|CONAI|SPESE[_\s-]*INC[A-Z]*|BOLLO|PORTO|CORRIERE|CONTRASSEGNO)$/i;

const VISION_FREIGHT_DESC_REGEX =
  /\b(spese\s+(?:di\s+)?trasporto|costo\s+(?:di\s+)?trasporto|contributo\s+(?:di\s+|spese\s+)?trasporto|trasporto\s+(?:su\s+fattura|a\s+mezzo|merce|corriere)|addebito\s+trasporto|spese\s+(?:di\s+)?spedizione|contributo\s+(?:di\s+)?spedizione|porto\s+assegnato|spese\s+(?:di\s+)?imballo|contributo\s+imballo|trasporto\s+e\s+imballo|imballo\s+e\s+trasporto|addebito\s+(?:imballo|pallet|pedana)|contributo\s+conai|conai\s+su\s+imballaggi|spese\s+(?:di\s+)?incasso|spese\s+riba|spese\s+bancarie|commissioni\s+incasso|imposta\s+di\s+bollo|bollo\s+(?:virtuale|su\s+fattura)|contributo\s+(?:minimo\s+ordine|ordine\s+minimo|gestione\s+ordine)|spese\s+(?:amministrative|contrassegno)|diritti\s+di\s+contrassegno)\b/i;

const DDT_HEADER_PSEUDO_LINE_REGEX =
  /^(?:rif\.?\s*|vs\.?\s*|ns\.?\s*)?(?:ddt|d\.d\.t\.|bolla|documento\s+di\s+trasporto)\s*(?:n\.?|nr\.?|num\.?)?\s*([A-Za-z0-9/_-]+)(?:\s+del\s+(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}))?/i;

function isFreightOrAccessoryVisionRow(
  flaggedByAi: boolean,
  supplierSku: string,
  description: string
): boolean {
  if (flaggedByAi) return true;
  if (supplierSku && VISION_FREIGHT_SKU_REGEX.test(supplierSku.trim())) return true;
  if (VISION_FREIGHT_DESC_REGEX.test(description)) return true;
  if (
    !supplierSku.trim() &&
    /^(trasporto|spedizione|corriere|imballo|imballaggio|conai|spese\s+varie|porto\s+assegnato)\b/i.test(
      description.trim()
    )
  ) {
    return true;
  }
  return false;
}

function normalizeDocType(
  rawType: unknown,
  referencedDdtNumbers: string[]
): SupplierDocType {
  const upper = typeof rawType === 'string' ? rawType.trim().toUpperCase() : '';
  if (upper === 'DDT' || upper.includes('TRASPORTO') || upper.includes('BOLLA')) {
    return 'DDT';
  }
  if (upper === 'CREDIT_NOTE' || upper.includes('CREDITO') || upper.includes('TD04')) {
    return 'CREDIT_NOTE';
  }
  if (
    upper === 'INVOICE_DEFERRED' ||
    upper.includes('DIFFERITA') ||
    upper.includes('TD24') ||
    upper.includes('TD25')
  ) {
    return 'INVOICE_DEFERRED';
  }
  if (upper === 'INVOICE_IMMEDIATE') {
    return referencedDdtNumbers.length > 0 ? 'INVOICE_DEFERRED' : 'INVOICE_IMMEDIATE';
  }
  return referencedDdtNumbers.length > 0 ? 'INVOICE_DEFERRED' : 'INVOICE_IMMEDIATE';
}

/**
 * Normalizza e valida matematicamente l'output JSON grezzo estratto da Gemini Vision,
 * riallineando sconti in cascata, riferimenti DDT, righe trasporto e importi netti.
 */
export function normalizeVisionRawPayload(
  raw: any,
  sourceType: SupplierDocumentSourceType = 'PDF_VISION'
): ParsedSupplierDocument {
  const supplierCountry =
    typeof raw?.supplierCountry === 'string' && raw.supplierCountry.trim()
      ? raw.supplierCountry.trim().toUpperCase()
      : null;

  const supplierVat = normalizeSupplierVat(raw?.supplierVat, supplierCountry);
  const supplierName =
    (typeof raw?.supplierName === 'string' ? raw.supplierName.replace(/\s+/g, ' ').trim() : '') ||
    'Fornitore Sconosciuto';

  const docNumber = typeof raw?.docNumber === 'string' ? raw.docNumber.trim() : '';
  const docDate = normalizeVisionIsoDate(raw?.docDate);

  const referencedDdtNumbers: string[] = [];
  const seenDdtNorm = new Set<string>();
  const registerDdt = (ddtCandidate: unknown) => {
    if (typeof ddtCandidate !== 'string') return;
    const trimmed = ddtCandidate.trim();
    if (!trimmed) return;
    const norm = normalizeDdtNumber(trimmed);
    // Evita di registrare il numero del documento stesso se è già un DDT
    if (String(raw?.docType || '').toUpperCase() === 'DDT' && norm === normalizeDdtNumber(docNumber)) {
      return;
    }
    if (norm && !seenDdtNorm.has(norm)) {
      seenDdtNorm.add(norm);
      referencedDdtNumbers.push(trimmed);
    }
  };

  if (Array.isArray(raw?.referencedDdtNumbers)) {
    for (const d of raw.referencedDdtNumbers) {
      registerDdt(d);
    }
  }

  const rawRows: any[] = Array.isArray(raw?.rows) ? raw.rows : [];
  const rows: ParsedSupplierDocumentRow[] = [];
  let activeSectionDdt: string | null = null;
  let rowsFreightTotal = 0;
  let sumLinesNet = 0;

  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i] || {};
    const supplierSku = typeof r.supplierSku === 'string' ? r.supplierSku.trim() : '';
    const description =
      typeof r.description === 'string' ? r.description.replace(/\s+/g, ' ').trim() : '';
    const rawQty = toFiniteNumber(r.quantityRaw, 0);
    const grossRaw = Math.max(0, toFiniteNumber(r.unitPriceGross, 0));
    const netRaw = Math.max(0, toFiniteNumber(r.netUnitCost, 0));
    const lineTotalRaw = Math.max(0, toFiniteNumber(r.lineTotalNet, 0));

    // Intercetta righe di pura intestazione sezione DDT ("Rif. DDT n. 1245 del 10/11/2026") senza articolo né importo
    const ddtBannerMatch = !supplierSku ? description.match(DDT_HEADER_PSEUDO_LINE_REGEX) : null;
    if (ddtBannerMatch && rawQty === 0 && grossRaw === 0 && netRaw === 0 && lineTotalRaw === 0) {
      const extractedDdt = ddtBannerMatch[1]?.trim();
      if (extractedDdt) {
        activeSectionDdt = extractedDdt;
        registerDdt(extractedDdt);
      }
      continue;
    }

    // Scarta righe completamente vuote o note puramente descrittive prive di SKU, quantità e prezzo
    if (!supplierSku && !description) {
      continue;
    }
    if (!supplierSku && rawQty <= 0 && grossRaw === 0 && netRaw === 0 && lineTotalRaw === 0) {
      continue;
    }

    const quantityRaw = rawQty > 0 ? roundTo(rawQty, 4) : 1;
    const unitRaw =
      typeof r.unitRaw === 'string' && r.unitRaw.trim()
        ? r.unitRaw.trim().toUpperCase()
        : null;

    const discounts = parseDiscountChain(r.discounts, r.discountText);

    let unitPriceGross = roundTo(grossRaw, 5);
    let netUnitCost = roundTo(netRaw, 5);

    if (unitPriceGross > 0 && discounts.length > 0) {
      const cascadeNet = computeCascadeNetUnitCost(unitPriceGross, discounts);
      // Usa il calcolo esatto in cascata a 5 decimali se OCR ha lasciato il lordo, 0, o un arrotondamento compatibile
      if (
        netUnitCost <= 0 ||
        Math.abs(netUnitCost - unitPriceGross) < 0.0001 ||
        Math.abs(netUnitCost - cascadeNet) <= Math.max(0.03, cascadeNet * 0.01)
      ) {
        netUnitCost = cascadeNet;
      }
    } else if (unitPriceGross > 0 && netUnitCost <= 0 && discounts.length === 0) {
      netUnitCost = unitPriceGross;
    } else if (unitPriceGross <= 0 && netUnitCost > 0) {
      unitPriceGross = netUnitCost;
    } else if (unitPriceGross <= 0 && netUnitCost <= 0 && lineTotalRaw > 0 && quantityRaw > 0) {
      netUnitCost = roundTo(lineTotalRaw / quantityRaw, 5);
      unitPriceGross = netUnitCost;
    }

    // Verifica coerenza con lineTotalNet se presente (come in sdiInvoiceParser)
    if (lineTotalRaw > 0 && quantityRaw > 0 && netUnitCost > 0) {
      const impliedUnit = lineTotalRaw / quantityRaw;
      const diff = Math.abs(netUnitCost - impliedUnit);
      const tolerance = Math.max(0.03, netUnitCost * 0.01);
      if (diff > tolerance && discounts.length === 0 && Math.abs(unitPriceGross - netUnitCost) < 0.0001) {
        // Probabile sconto non catturato nella colonna sconti ma presente nel totale riga
        netUnitCost = roundTo(impliedUnit, 5);
      }
    }

    const isFreightOrAccessoryLine = isFreightOrAccessoryVisionRow(
      Boolean(r.isFreightOrAccessoryLine),
      supplierSku,
      description
    );

    const effectiveLineTotal =
      lineTotalRaw > 0 && Math.abs(lineTotalRaw - netUnitCost * quantityRaw) <= 0.05
        ? roundTo(lineTotalRaw, 2)
        : roundTo(netUnitCost * quantityRaw, 2);

    sumLinesNet += effectiveLineTotal;
    if (isFreightOrAccessoryLine && effectiveLineTotal > 0) {
      rowsFreightTotal += effectiveLineTotal;
    }

    const explicitRowDdt =
      typeof r.referencedDdtNumber === 'string' && r.referencedDdtNumber.trim()
        ? r.referencedDdtNumber.trim()
        : null;
    if (explicitRowDdt) {
      registerDdt(explicitRowDdt);
    }

    const rowDdt =
      explicitRowDdt ||
      (!isFreightOrAccessoryLine && activeSectionDdt
        ? activeSectionDdt
        : !isFreightOrAccessoryLine && referencedDdtNumbers.length === 1
          ? referencedDdtNumbers[0]
          : null);

    const rawBarcode =
      typeof r.barcode === 'string' && r.barcode.trim()
        ? r.barcode.replace(/\s+/g, '')
        : null;

    const vatRate = toFiniteNumber(r.vatRate, 0);

    rows.push({
      lineNumber: rows.length + 1,
      supplierSku,
      barcode: rawBarcode || null,
      description: description || supplierSku,
      quantityRaw,
      unitRaw,
      unitPriceGross,
      discounts,
      netUnitCost,
      lineTotalNet: effectiveLineTotal,
      vatRate: vatRate > 0 ? vatRate : undefined,
      referencedDdtNumber: rowDdt,
      isFreightOrAccessoryLine,
    });
  }

  const docType = normalizeDocType(raw?.docType, referencedDdtNumbers);
  const footerFreightCost = Math.max(0, toFiniteNumber(raw?.footerFreightCost, 0));
  const detectedFreightCost = roundTo(
    rowsFreightTotal > 0 ? rowsFreightTotal : footerFreightCost,
    2
  );

  const rawTotalNet = Math.max(0, toFiniteNumber(raw?.totalNetAmount, 0));
  const computedTotalWithFooter = roundTo(
    sumLinesNet + (rowsFreightTotal === 0 ? footerFreightCost : 0),
    2
  );
  const totalNetAmount =
    computedTotalWithFooter > 0
      ? rawTotalNet > 0 && Math.abs(rawTotalNet - computedTotalWithFooter) <= Math.max(1.0, computedTotalWithFooter * 0.03)
        ? roundTo(rawTotalNet, 2)
        : computedTotalWithFooter
      : roundTo(rawTotalNet, 2);

  const ddtReferences: ParsedDdtReference[] = referencedDdtNumbers.map((ddtNumber) => ({
    ddtNumber,
    ddtDate: null,
    referencedLineNumbers: rows
      .filter((row) => normalizeDdtNumber(row.referencedDdtNumber) === normalizeDdtNumber(ddtNumber))
      .map((row) => row.lineNumber),
  }));

  return {
    sourceType,
    supplierCountry,
    supplierVat,
    supplierName,
    docType,
    docNumber,
    docDate,
    totalNetAmount,
    referencedDdtNumbers,
    ddtReferences,
    detectedFreightCost,
    rows,
  };
}

// ============================================================================
// PREPARAZIONE INPUT BINARIO / MIME E CHIAMATA GEMINI VISION
// ============================================================================

async function prepareInlineMediaForGemini(input: ParseSupplierDocumentVisionInput): Promise<{
  base64Data: string;
  mimeType: string;
  sourceType: SupplierDocumentSourceType;
}> {
  let rawB64 = (input.bufferBase64 || input.contentBase64 || '').trim();
  if (!rawB64) {
    throw new Error('Contenuto base64 del documento PDF/Immagine mancante.');
  }

  let detectedMime = (input.mimeType || '').trim().toLowerCase();

  // Rimuove eventuale prefisso Data URL ("data:application/pdf;base64,...")
  const dataUrlMatch = rawB64.match(/^data:([^;]+);base64,([\s\S]+)$/i);
  if (dataUrlMatch) {
    if (!detectedMime || detectedMime === 'application/octet-stream') {
      detectedMime = dataUrlMatch[1].trim().toLowerCase();
    }
    rawB64 = dataUrlMatch[2];
  }

  rawB64 = rawB64.replace(/\s+/g, '');
  const buffer = Buffer.from(rawB64, 'base64');
  if (buffer.length === 0) {
    throw new Error('Buffer decodificato dal documento base64 vuoto.');
  }

  // Ispezione magic bytes + estensione fileName per MIME mancante o generico
  if (!detectedMime || detectedMime === 'application/octet-stream') {
    const ext = (input.fileName || '').toLowerCase();
    if (buffer.subarray(0, 4).toString('ascii') === '%PDF' || ext.endsWith('.pdf')) {
      detectedMime = 'application/pdf';
    } else if (
      buffer.length >= 4 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      detectedMime = 'image/png';
    } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      detectedMime = 'image/jpeg';
    } else if (ext.endsWith('.png')) {
      detectedMime = 'image/png';
    } else if (ext.endsWith('.webp')) {
      detectedMime = 'image/webp';
    } else if (ext.endsWith('.heic')) {
      detectedMime = 'image/heic';
    } else if (ext.endsWith('.heif')) {
      detectedMime = 'image/heif';
    } else if (ext.endsWith('.tif') || ext.endsWith('.tiff')) {
      detectedMime = 'image/tiff';
    } else if (ext.endsWith('.bmp')) {
      detectedMime = 'image/bmp';
    } else {
      detectedMime = 'image/jpeg';
    }
  }

  if (detectedMime === 'image/jpg') {
    detectedMime = 'image/jpeg';
  }

  if (detectedMime === 'application/pdf') {
    return {
      base64Data: rawB64,
      mimeType: 'application/pdf',
      sourceType: 'PDF_VISION',
    };
  }

  // Converte formati scanner non supportati nativamente da Gemini inlineData (TIFF, BMP, GIF, AVIF) in PNG nitido
  const nativelySupportedImages = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/heic',
    'image/heif',
  ]);

  if (!nativelySupportedImages.has(detectedMime)) {
    const sharpMod = await import('sharp');
    const sharpFn: any = (sharpMod as any).default ?? sharpMod;
    const convertedPng: Buffer = await sharpFn(buffer).png().toBuffer();
    return {
      base64Data: convertedPng.toString('base64'),
      mimeType: 'image/png',
      sourceType: 'IMAGE_VISION',
    };
  }

  return {
    base64Data: rawB64,
    mimeType: detectedMime,
    sourceType: 'IMAGE_VISION',
  };
}

function stripJsonFences(text: string): string {
  let cleaned = text.trim();
  if (cleaned.startsWith('```json')) {
    cleaned = cleaned.slice(7);
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned.slice(3);
  }
  if (cleaned.endsWith('```')) {
    cleaned = cleaned.slice(0, -3);
  }
  return cleaned.trim();
}

/**
 * Estrae in modo strutturato una Bolla di Trasporto (DDT), Fattura Fornitore o Nota di Credito
 * da un PDF digitale o da una foto/scansione tramite Gemini Vision (`@google/generative-ai`).
 */
export async function parseSupplierDocumentWithVision(input: {
  bufferBase64: string;
  mimeType: string;
  fileName?: string;
  contentBase64?: string;
}): Promise<ParsedSupplierDocument> {
  const { logger } = await import('@archelia/core');
  const genAI = getGenAIClient();
  const { base64Data, mimeType, sourceType } = await prepareInlineMediaForGemini(input);

  const prompt = `Sei uno specialista contabile e logistico B2B per un distributore italiano di materiale elettrico, illuminazione, ferramenta e idrotermosanitario (Izzo Distribuzione / I.S.I. S.r.l.).
Analizza con precisione assoluta il documento allegato (${input.fileName ? `file: "${input.fileName}", ` : ''}tipo media: ${mimeType}) ed estrai tutti i dati nel formato JSON richiesto dallo schema.

REGOLE TASSATIVE DI ESTRAZIONE:
1. FORNITORE vs CLIENTE (CRITICO):
   - Il destinatario/cliente/cessionario del documento è la nostra azienda ("I.S.I. S.r.l.", "Izzo Distribuzione", "Salvatore Izzo").
   - NON inserire MAI i dati di I.S.I. S.r.l. / Izzo Distribuzione come fornitore!
   - Estrai in \`supplierName\` e \`supplierVat\` ESCLUSIVAMENTE i dati del FORNITORE / CEDENTE / EMITTENTE che ha emesso la bolla o fattura (rimuovi il prefisso "IT" dalla P.IVA italiana se presente, lasciando le 11 cifre).
2. CLASSIFICAZIONE \`docType\` E RIFERIMENTI DDT (\`referencedDdtNumbers\`):
   - Usa \`'DDT'\` per Documenti di Trasporto, Bolle di accompagnamento, Packing List o Delivery Note.
   - Usa \`'INVOICE_DEFERRED'\` per Fatture Differite / Riepilogative (TD24) o qualsiasi fattura che riporti riferimenti a DDT/Bolle precedenti (es. "Rif. DDT n. 1245 del 12/11/2026"): inserisci tutti i numeri DDT citati in \`referencedDdtNumbers\` e, se le righe sono raggruppate per DDT, compila anche \`referencedDdtNumber\` su ciascuna riga senza trasformare l'intestazione "Rif. DDT..." in una riga merce.
   - Usa \`'INVOICE_IMMEDIATE'\` per Fatture Immediate o Fatture Accompagnatorie senza DDT pregressi separati.
   - Usa \`'CREDIT_NOTE'\` per Note di Credito / Note di Accredito.
3. RIGHE ARTICOLO, CODICI E SCONTI IN CASCATA:
   - Trascrivi fedelmente ogni riga articolo in \`rows\`: \`supplierSku\` (codice articolo fornitore esatto, senza spazi spuri), eventuale \`barcode\` EAN (8-14 cifre), \`description\`, \`quantityRaw\`, \`unitRaw\` (es. PZ, NR, CF, SC, MT, KG).
   - Converti sempre i numeri dal formato europeo/italiano (es. "1.250,50" -> 1250.5, "5,238" -> 5.238).
   - SCONTI IN CASCATA (\`discounts\`): se sulla riga sono presenti sconti multipli (es. "40+10+3", "40% + 10%", colonne Sc.1 / Sc.2 / Sc.3), restituiscili nell'array \`discounts\` nell'ordine esatto (es. [40, 10, 3]) e calcola/estrai il costo unitario netto scontato in \`netUnitCost\`.
   - Se il documento è un DDT non valorizzato (senza prezzi), imposta \`unitPriceGross: 0\`, \`discounts: []\`, \`netUnitCost: 0\`, \`totalNetAmount: 0\`.
4. SPESE DI TRASPORTO E ACCESSORIE:
   - Se nel corpo tabella c'è una riga per trasporto, spedizione, corriere, porto assegnato, imballo, pallet, CONAI, spese incasso/RIBA o bollo, imposta \`isFreightOrAccessoryLine: true\`.
   - Se invece le spese di trasporto/imballo compaiono solo nel riepilogo finale/piede del documento (fuori dalle righe), inseriscile in \`footerFreightCost\` (altrimenti lascia \`footerFreightCost: 0\`).`;

  const candidateModels = Array.from(
    new Set([
      process.env.GEMINI_VISION_MODEL?.trim() || 'gemini-2.5-flash',
      'gemini-2.0-flash',
    ])
  );

  let lastError: unknown = null;

  for (const modelName of candidateModels) {
    const model = genAI.getGenerativeModel({
      model: modelName,
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: SupplierVisionResponseSchema as any,
        temperature: 0.05,
      },
    });

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        logger.info(
          {
            module: 'ai-doc-vision',
            model: modelName,
            mimeType,
            fileName: input.fileName || null,
            attempt,
          },
          `[SupplierDocVision] Avvio estrazione documento fornitore con Gemini Vision (${modelName})`
        );

        const result = await model.generateContent([
          {
            inlineData: {
              data: base64Data,
              mimeType,
            },
          },
          { text: prompt },
        ]);

        const rawText = stripJsonFences(result.response.text());
        const parsedRaw = JSON.parse(rawText);
        const normalizedDoc = normalizeVisionRawPayload(parsedRaw, sourceType);

        logger.info(
          {
            module: 'ai-doc-vision',
            supplierName: normalizedDoc.supplierName,
            supplierVat: normalizedDoc.supplierVat,
            docType: normalizedDoc.docType,
            docNumber: normalizedDoc.docNumber,
            rowsCount: normalizedDoc.rows.length,
            referencedDdtNumbers: normalizedDoc.referencedDdtNumbers,
            detectedFreightCost: normalizedDoc.detectedFreightCost,
          },
          `[SupplierDocVision] Estrazione completata: ${normalizedDoc.docType} #${normalizedDoc.docNumber} (${normalizedDoc.rows.length} righe)`
        );

        return normalizedDoc;
      } catch (err: any) {
        lastError = err;
        const msg = String(err?.message || err);
        const isModelNotFound = msg.includes('404') || msg.toLowerCase().includes('not found');
        const isTransient =
          msg.includes('503') ||
          msg.includes('429') ||
          msg.includes('500') ||
          msg.toLowerCase().includes('overloaded');

        if (isModelNotFound) {
          logger.warn(
            `[SupplierDocVision] Modello ${modelName} non disponibile (${msg}), provo modello fallback...`
          );
          break;
        }

        if (isTransient && attempt < 3) {
          const delayMs = 1500 * Math.pow(2, attempt - 1);
          logger.warn(
            `[SupplierDocVision] Errore temporaneo Gemini (${msg}) tentativo ${attempt}/3, attendo ${delayMs}ms...`
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }

        throw err;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Estrazione Gemini Vision fallita: ${String(lastError)}`);
}

// ============================================================================
// RICONCILIATORE INTELLIGENTE A 3 LIVELLI: RIGHE FORNITORE <-> CATALOGO ZUCCHETTI
// ============================================================================

const ITALIAN_STOPWORDS = new Set([
  'di',
  'del',
  'della',
  'dello',
  'dei',
  'degli',
  'delle',
  'da',
  'in',
  'con',
  'su',
  'per',
  'tra',
  'fra',
  'il',
  'lo',
  'la',
  'i',
  'gli',
  'le',
  'un',
  'uno',
  'una',
  'ed',
  'et',
  'ad',
  'al',
  'allo',
  'alla',
  'ai',
  'agli',
  'alle',
  'art',
  'articolo',
  'cod',
  'codice',
  'pz',
  'nr',
  'cf',
  'conf',
  'confezione',
  'sc',
  'scatola',
  'tipo',
  'mod',
  'modello',
  'serie',
]);

function normalizeExactCodeKey(code: string | null | undefined): string {
  if (!code) return '';
  return code.trim().toUpperCase();
}

function normalizeCompactCodeKey(code: string | null | undefined): string {
  if (!code) return '';
  return code
    .trim()
    .toUpperCase()
    .replace(/[\s]+/g, '');
}

function normalizeAlnumCode(code: string | null | undefined): string {
  if (!code) return '';
  return code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/**
 * Estrae la parte codice produttore dopo il primo punto `.` dai codici Zucchetti
 * (es. `"E123.562012"` -> `"562012"`, `"IL216.HG570"` -> `"HG570"`, `"ED2. 500352"` -> `"500352"`).
 */
function extractAfterFirstDot(code: string | null | undefined): string {
  if (!code) return '';
  const dotIdx = code.indexOf('.');
  if (dotIdx === -1 || dotIdx >= code.length - 1) return '';
  return normalizeCompactCodeKey(code.slice(dotIdx + 1));
}

function stripKnownVendorPrefix(code: string): string {
  return code.replace(/^(?:ELMARK|ELM|EK)[-._\s]+/i, '').trim();
}

function normalizeBarcodeDigits(raw: string | null | undefined): string {
  if (!raw) return '';
  const digits = raw.trim().replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 14) return '';
  return digits;
}

function tokenizeForFuzzyMatch(text: string | null | undefined): string[] {
  if (!text) return [];
  const normalized = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Unifica decimali tecnici italiani (es. 3x1,5 -> 3x1.5)
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/\bmm2\b/g, 'mmq')
    .replace(/\bwatt\b/g, 'w')
    .replace(/\bvolt\b/g, 'v')
    .replace(/\bkelvin\b/g, 'k')
    .replace(/[^a-z0-9.x]+/g, ' ')
    .trim();

  if (!normalized) return [];

  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const rawTok of normalized.split(/\s+/)) {
    const tok = rawTok.replace(/^\.+|\.+$/g, '');
    if (tok.length < 2) continue;
    if (ITALIAN_STOPWORDS.has(tok)) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }
  return tokens;
}

function isTechnicalSpecToken(token: string): boolean {
  return /\d/.test(token);
}

interface TechnicalSpecsSignature {
  watts: Set<string>;
  kelvins: Set<string>;
  amps: Set<string>;
  ips: Set<string>;
}

function extractTechnicalSpecs(tokens: string[]): TechnicalSpecsSignature {
  const watts = new Set<string>();
  const kelvins = new Set<string>();
  const amps = new Set<string>();
  const ips = new Set<string>();

  for (const t of tokens) {
    const wMatch = t.match(/^(\d+(?:\.\d+)?)w$/);
    if (wMatch) watts.add(wMatch[1]);

    const kMatch = t.match(/^(\d{4})k$/);
    if (kMatch) kelvins.add(kMatch[1]);

    const aMatch = t.match(/^(\d+(?:\.\d+)?)a$/);
    if (aMatch) amps.add(aMatch[1]);

    const ipMatch = t.match(/^ip(\d{2})$/);
    if (ipMatch) ips.add(ipMatch[1]);
  }

  return { watts, kelvins, amps, ips };
}

function hasConflictingSpecSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const val of a) {
    if (b.has(val)) return false;
  }
  return true;
}

function countSpecConflicts(rowSpecs: TechnicalSpecsSignature, candSpecs: TechnicalSpecsSignature): number {
  let conflicts = 0;
  if (hasConflictingSpecSet(rowSpecs.watts, candSpecs.watts)) conflicts++;
  if (hasConflictingSpecSet(rowSpecs.kelvins, candSpecs.kelvins)) conflicts++;
  if (hasConflictingSpecSet(rowSpecs.amps, candSpecs.amps)) conflicts++;
  if (hasConflictingSpecSet(rowSpecs.ips, candSpecs.ips)) conflicts++;
  return conflicts;
}

interface IndexedCatalogCandidate {
  idx: number;
  raw: CatalogCandidate;
  exactSku: string;
  compactSku: string;
  alnumSku: string;
  dotSuffix: string;
  alnumDotSuffix: string;
  compactElmark: string;
  alnumElmark: string;
  elmarkDotSuffix: string;
  barcodeDigits: string;
  brandLower: string;
  tokens: string[];
  tokenSet: Set<string>;
  totalTokenWeight: number;
  specs: TechnicalSpecsSignature;
}

function computeTokenWeight(tok: string): number {
  if (isTechnicalSpecToken(tok)) return 2.0;
  if (tok.length >= 5) return 1.5;
  return 1.0;
}

function toSuggestion(cand: CatalogCandidate, score: number): ReconciledCandidateSuggestion {
  return {
    sku: cand.sku,
    name: cand.name,
    brand: cand.brand ?? null,
    elmarkCode: cand.elmarkCode ?? null,
    barcode: cand.barcode ?? null,
    um1: cand.um1 ?? null,
    armoltip: cand.armoltip ?? null,
    score: roundTo(score, 2),
  };
}

function pickBestAmongExactCodeMatches(
  matches: IndexedCatalogCandidate[],
  rowTokens: string[],
  rowDescLower: string
): IndexedCatalogCandidate {
  if (matches.length === 1) return matches[0];
  let best = matches[0];
  let bestTieScore = -1;
  for (const m of matches) {
    let tieScore = 0;
    if (m.brandLower && rowDescLower.includes(m.brandLower)) tieScore += 3;
    for (const tok of rowTokens) {
      if (m.tokenSet.has(tok)) tieScore += computeTokenWeight(tok);
    }
    if (tieScore > bestTieScore) {
      bestTieScore = tieScore;
      best = m;
    }
  }
  return best;
}

/**
 * Riconcilia le righe estratte da una bolla/fattura fornitore verso il catalogo Zucchetti
 * con pipeline gerarchica a 3 livelli:
 * 1) `SupplierProductMap` deterministico (`confidence = 1.0`, applicando `packMultiplier` a quantità e costo netto);
 * 2) Codice esatto Zucchetti / Codice Elmark (`E123.562...` vs `562...`) / EAN (`confidence = 0.95`);
 * 3) Match fuzzy tokenizzato su codice parziale + descrizione tecnica (`confidence = 0.60..0.85`),
 *    lasciando `UNMATCHED` sotto soglia per la conferma umana assistita in UI.
 */
export function reconcileSupplierRowsToCatalog(
  rows: ParsedSupplierDocumentRow[],
  context: ReconcileSupplierRowsContext
): ReconciledSupplierDocumentRow[] {
  const fuzzyThreshold = context.fuzzyThreshold ?? 0.6;
  const maxSuggestions = context.maxSuggestions ?? 5;

  // 1. Indicizzazione veloce di SupplierProductMap
  const supplierMapExact = new Map<string, SupplierMapEntry>();
  const supplierMapCompact = new Map<string, SupplierMapEntry>();
  for (const entry of context.supplierMaps || []) {
    const exactKey = normalizeExactCodeKey(entry.supplierSku);
    const compactKey = normalizeCompactCodeKey(entry.supplierSku);
    if (exactKey && !supplierMapExact.has(exactKey)) {
      supplierMapExact.set(exactKey, entry);
    }
    if (compactKey && compactKey.length >= 2 && !supplierMapCompact.has(compactKey)) {
      supplierMapCompact.set(compactKey, entry);
    }
  }

  // 2. Indicizzazione in memoria dei candidati catalogo (O(N) singolo passaggio)
  const indexedCandidates: IndexedCatalogCandidate[] = [];
  const byExactSku = new Map<string, IndexedCatalogCandidate[]>();
  const byCompactSku = new Map<string, IndexedCatalogCandidate[]>();
  const byElmarkCode = new Map<string, IndexedCatalogCandidate[]>();
  const byDotSuffix = new Map<string, IndexedCatalogCandidate[]>();
  const byBarcode = new Map<string, IndexedCatalogCandidate[]>();
  const invertedTokenIndex = new Map<string, number[]>();

  const pushMulti = (map: Map<string, IndexedCatalogCandidate[]>, key: string, val: IndexedCatalogCandidate) => {
    if (!key) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(val);
  };

  const candidatesInput = context.catalogCandidates || [];
  for (let idx = 0; idx < candidatesInput.length; idx++) {
    const c = candidatesInput[idx];
    if (!c || !c.sku) continue;

    const exactSku = normalizeExactCodeKey(c.sku);
    const compactSku = normalizeCompactCodeKey(c.sku);
    const alnumSku = normalizeAlnumCode(c.sku);
    const dotSuffix = extractAfterFirstDot(c.sku);
    const alnumDotSuffix = normalizeAlnumCode(dotSuffix);
    const compactElmark = normalizeCompactCodeKey(c.elmarkCode);
    const alnumElmark = normalizeAlnumCode(c.elmarkCode);
    const elmarkDotSuffix = extractAfterFirstDot(c.elmarkCode);
    const barcodeDigits = normalizeBarcodeDigits(c.barcode);
    const brandLower = (c.brand || '').trim().toLowerCase();

    const tokens = tokenizeForFuzzyMatch(`${c.name || ''} ${c.brand || ''}`);
    const tokenSet = new Set(tokens);
    let totalTokenWeight = 0;
    for (const tok of tokens) {
      totalTokenWeight += computeTokenWeight(tok);
    }

    const item: IndexedCatalogCandidate = {
      idx,
      raw: c,
      exactSku,
      compactSku,
      alnumSku,
      dotSuffix,
      alnumDotSuffix,
      compactElmark,
      alnumElmark,
      elmarkDotSuffix,
      barcodeDigits,
      brandLower,
      tokens,
      tokenSet,
      totalTokenWeight,
      specs: extractTechnicalSpecs(tokens),
    };

    indexedCandidates.push(item);

    pushMulti(byExactSku, exactSku, item);
    pushMulti(byCompactSku, compactSku, item);

    if (compactElmark && compactElmark.length >= 3) {
      pushMulti(byElmarkCode, compactElmark, item);
    }
    if (elmarkDotSuffix && elmarkDotSuffix.length >= 3 && elmarkDotSuffix !== compactElmark) {
      pushMulti(byElmarkCode, elmarkDotSuffix, item);
    }
    if (dotSuffix && dotSuffix.length >= 3) {
      pushMulti(byDotSuffix, dotSuffix, item);
    }
    if (barcodeDigits) {
      pushMulti(byBarcode, barcodeDigits, item);
      if (barcodeDigits.length === 12) {
        pushMulti(byBarcode, `0${barcodeDigits}`, item);
      } else if (barcodeDigits.length === 13 && barcodeDigits.startsWith('0')) {
        pushMulti(byBarcode, barcodeDigits.slice(1), item);
      }
    }

    const indexableTokens = new Set<string>(tokens);
    if (dotSuffix.length >= 3) indexableTokens.add(dotSuffix.toLowerCase());
    if (compactElmark.length >= 3) indexableTokens.add(compactElmark.toLowerCase());

    for (const tok of indexableTokens) {
      let posting = invertedTokenIndex.get(tok);
      if (!posting) {
        posting = [];
        invertedTokenIndex.set(tok, posting);
      }
      posting.push(item.idx);
    }
  }

  // Lookup veloce di un candidato per SKU Zucchetti già noto
  const findCandidateByZucchettiSku = (zSku: string): IndexedCatalogCandidate | undefined => {
    const exact = byExactSku.get(normalizeExactCodeKey(zSku));
    if (exact && exact.length > 0) return exact[0];
    const compact = byCompactSku.get(normalizeCompactCodeKey(zSku));
    return compact?.[0];
  };

  // 3. Riconciliazione riga per riga
  return (rows || []).map((row): ReconciledSupplierDocumentRow => {
    const safeQtyRaw = Number.isFinite(row.quantityRaw) && row.quantityRaw > 0 ? row.quantityRaw : 1;
    const safeNetCost = Number.isFinite(row.netUnitCost) && row.netUnitCost >= 0 ? row.netUnitCost : 0;

    // Esclusione righe di trasporto / spese accessorie dal matching catalogo
    if (row.isFreightOrAccessoryLine) {
      return {
        ...row,
        zucchettiSku: null,
        matchedProductName: null,
        matchedProductBrand: null,
        matchedProductUm1: null,
        matchedProductArmoltip: null,
        matchConfidence: 0,
        confidence: 0,
        matchMethod: 'FREIGHT_SKIP',
        needsReview: false,
        packMultiplier: 1.0,
        quantityNormalized: roundTo(safeQtyRaw, 5),
        effectiveUnitCost: roundTo(safeNetCost, 5),
        rowStatus: 'FREIGHT_OR_ACCESSORY',
        suggestions: [],
      };
    }

    const rowExactSku = normalizeExactCodeKey(row.supplierSku);
    const rowCompactSku = normalizeCompactCodeKey(row.supplierSku);
    const rowStrippedVendorSku = normalizeCompactCodeKey(stripKnownVendorPrefix(row.supplierSku || ''));
    const rowDotSuffix = extractAfterFirstDot(row.supplierSku);
    const rowAlnumSku = normalizeAlnumCode(stripKnownVendorPrefix(row.supplierSku || ''));
    const rowDescLower = (row.description || '').toLowerCase();
    const rowTokens = tokenizeForFuzzyMatch(row.description);

    // ------------------------------------------------------------------------
    // LIVELLO 1: Match deterministico al 100% (confidence = 1.0) su SupplierProductMap
    // ------------------------------------------------------------------------
    const mappedEntry =
      (rowExactSku ? supplierMapExact.get(rowExactSku) : undefined) ??
      (rowCompactSku ? supplierMapCompact.get(rowCompactSku) : undefined) ??
      (rowStrippedVendorSku ? supplierMapCompact.get(rowStrippedVendorSku) : undefined);

    if (mappedEntry && mappedEntry.zucchettiSku) {
      const packMultiplier =
        Number.isFinite(mappedEntry.packMultiplier) && mappedEntry.packMultiplier > 0
          ? mappedEntry.packMultiplier
          : 1.0;
      const quantityNormalized = roundTo(safeQtyRaw * packMultiplier, 5);
      const effectiveUnitCost = roundTo(safeNetCost / packMultiplier, 5);
      const matchedCatalog = findCandidateByZucchettiSku(mappedEntry.zucchettiSku);

      return {
        ...row,
        zucchettiSku: mappedEntry.zucchettiSku,
        matchedProductName: matchedCatalog?.raw.name ?? null,
        matchedProductBrand: matchedCatalog?.raw.brand ?? null,
        matchedProductUm1: matchedCatalog?.raw.um1 ?? null,
        matchedProductArmoltip: matchedCatalog?.raw.armoltip ?? null,
        matchConfidence: 1.0,
        confidence: 1.0,
        matchMethod: 'SUPPLIER_MAP',
        needsReview: false,
        packMultiplier,
        quantityNormalized,
        effectiveUnitCost,
        rowStatus: 'MATCHED',
        suggestions: matchedCatalog ? [toSuggestion(matchedCatalog.raw, 1.0)] : [],
      };
    }

    // ------------------------------------------------------------------------
    // LIVELLO 2: Match Codice Esatto / Codice Elmark (E123.562... vs 562...) / EAN (0.95)
    // ------------------------------------------------------------------------

    // 2A) Match esatto su SKU Zucchetti completo
    const exactSkuHits =
      (rowExactSku ? byExactSku.get(rowExactSku) : undefined) ??
      (rowCompactSku ? byCompactSku.get(rowCompactSku) : undefined);

    if (exactSkuHits && exactSkuHits.length > 0) {
      const chosen = pickBestAmongExactCodeMatches(exactSkuHits, rowTokens, rowDescLower);
      return {
        ...row,
        zucchettiSku: chosen.raw.sku,
        matchedProductName: chosen.raw.name,
        matchedProductBrand: chosen.raw.brand ?? null,
        matchedProductUm1: chosen.raw.um1 ?? null,
        matchedProductArmoltip: chosen.raw.armoltip ?? null,
        matchConfidence: 0.95,
        confidence: 0.95,
        matchMethod: 'EXACT_SKU',
        needsReview: false,
        packMultiplier: 1.0,
        quantityNormalized: roundTo(safeQtyRaw, 5),
        effectiveUnitCost: roundTo(safeNetCost, 5),
        rowStatus: 'MATCHED',
        suggestions: exactSkuHits.slice(0, maxSuggestions).map((m) => toSuggestion(m.raw, 0.95)),
      };
    }

    // 2B) Match su elmarkCode o su suffisso dopo il primo punto (es. E123.562012 <-> 562012)
    const codeKeysToTry = Array.from(
      new Set(
        [rowCompactSku, rowStrippedVendorSku, rowDotSuffix].filter((k) => k && k.length >= 3)
      )
    );

    for (const key of codeKeysToTry) {
      const elmarkHits = byElmarkCode.get(key) ?? byDotSuffix.get(key);
      if (elmarkHits && elmarkHits.length > 0) {
        const chosen = pickBestAmongExactCodeMatches(elmarkHits, rowTokens, rowDescLower);
        return {
          ...row,
          zucchettiSku: chosen.raw.sku,
          matchedProductName: chosen.raw.name,
          matchedProductBrand: chosen.raw.brand ?? null,
          matchedProductUm1: chosen.raw.um1 ?? null,
          matchedProductArmoltip: chosen.raw.armoltip ?? null,
          matchConfidence: 0.95,
          confidence: 0.95,
          matchMethod: 'ELMARK_CODE',
          needsReview: false,
          packMultiplier: 1.0,
          quantityNormalized: roundTo(safeQtyRaw, 5),
          effectiveUnitCost: roundTo(safeNetCost, 5),
          rowStatus: 'MATCHED',
          suggestions: elmarkHits.slice(0, maxSuggestions).map((m) => toSuggestion(m.raw, 0.95)),
        };
      }
    }

    // 2C) Match su codice EAN / GTIN (colonna barcode, allArticleCodes SDI, supplierSku numerico o EAN in descrizione)
    const barcodeCandidates = new Set<string>();
    const addBarcode = (val: string | null | undefined) => {
      const digits = normalizeBarcodeDigits(val);
      if (digits) barcodeCandidates.add(digits);
    };
    addBarcode(row.barcode);
    addBarcode(row.supplierSku);
    if (Array.isArray(row.allArticleCodes)) {
      for (const ac of row.allArticleCodes) {
        addBarcode(ac.value);
      }
    }
    const descEanMatch = (row.description || '').match(/\b(\d{13})\b/);
    if (descEanMatch) {
      addBarcode(descEanMatch[1]);
    }

    for (const bCode of barcodeCandidates) {
      const eanHits = byBarcode.get(bCode);
      if (eanHits && eanHits.length > 0) {
        const chosen = pickBestAmongExactCodeMatches(eanHits, rowTokens, rowDescLower);
        return {
          ...row,
          zucchettiSku: chosen.raw.sku,
          matchedProductName: chosen.raw.name,
          matchedProductBrand: chosen.raw.brand ?? null,
          matchedProductUm1: chosen.raw.um1 ?? null,
          matchedProductArmoltip: chosen.raw.armoltip ?? null,
          matchConfidence: 0.95,
          confidence: 0.95,
          matchMethod: 'BARCODE_EAN',
          needsReview: false,
          packMultiplier: 1.0,
          quantityNormalized: roundTo(safeQtyRaw, 5),
          effectiveUnitCost: roundTo(safeNetCost, 5),
          rowStatus: 'MATCHED',
          suggestions: eanHits.slice(0, maxSuggestions).map((m) => toSuggestion(m.raw, 0.95)),
        };
      }
    }

    // ------------------------------------------------------------------------
    // LIVELLO 3: Match Fuzzy Tokenizzato su Codice Parziale + Descrizione (0.60 .. 0.85)
    // ------------------------------------------------------------------------
    const candidateIdxSet = new Set<number>();
    for (const tok of rowTokens) {
      const posting = invertedTokenIndex.get(tok);
      if (posting) {
        for (const cIdx of posting) candidateIdxSet.add(cIdx);
      }
    }

    // Aggiunge candidati che condividono sottostringa codice >= 4 caratteri anche se la descrizione usa sinonimi diversi
    if (rowAlnumSku.length >= 4) {
      for (const item of indexedCandidates) {
        if (
          (item.alnumDotSuffix.length >= 4 &&
            (item.alnumDotSuffix.includes(rowAlnumSku) || rowAlnumSku.includes(item.alnumDotSuffix))) ||
          (item.alnumElmark.length >= 4 &&
            (item.alnumElmark.includes(rowAlnumSku) || rowAlnumSku.includes(item.alnumElmark))) ||
          (item.alnumSku.length >= 4 && item.alnumSku.includes(rowAlnumSku))
        ) {
          candidateIdxSet.add(item.idx);
        }
      }
    }

    let rowTotalWeight = 0;
    for (const tok of rowTokens) {
      rowTotalWeight += computeTokenWeight(tok);
    }
    const rowSpecs = extractTechnicalSpecs(rowTokens);

    // Eventuali codici modello alfanumerici citati dentro la descrizione (es. "Faretto HG570 10W")
    const descModelCodes = rowTokens
      .map((t) => normalizeAlnumCode(t))
      .filter((t) => t.length >= 4 && /[A-Z]/.test(t) && /\d/.test(t));

    const scoredCandidates: Array<{ item: IndexedCatalogCandidate; score: number }> = [];

    for (const cIdx of candidateIdxSet) {
      const item = indexedCandidates[cIdx];
      if (!item) continue;

      // A. Punteggio codice parziale (0 .. 0.52)
      let codeScore = 0;
      if (rowAlnumSku.length >= 4) {
        const codeTargets = [item.alnumDotSuffix, item.alnumElmark, item.alnumSku].filter(
          (t) => t.length >= 4
        );
        for (const target of codeTargets) {
          if (target === rowAlnumSku) {
            codeScore = Math.max(codeScore, 0.52);
          } else if (target.startsWith(rowAlnumSku) || rowAlnumSku.startsWith(target)) {
            const ratio = Math.min(target.length, rowAlnumSku.length) / Math.max(target.length, rowAlnumSku.length);
            codeScore = Math.max(codeScore, 0.4 + 0.12 * ratio);
          } else if (target.includes(rowAlnumSku) || rowAlnumSku.includes(target)) {
            const ratio = Math.min(target.length, rowAlnumSku.length) / Math.max(target.length, rowAlnumSku.length);
            codeScore = Math.max(codeScore, 0.36 + 0.12 * ratio);
          }
        }
      }

      if (codeScore === 0 && descModelCodes.length > 0) {
        for (const mc of descModelCodes) {
          if (
            (item.alnumDotSuffix && item.alnumDotSuffix === mc) ||
            (item.alnumElmark && item.alnumElmark === mc)
          ) {
            codeScore = 0.46;
            break;
          }
        }
      }

      // B. Punteggio overlap semantico/tecnico tokenizzato (0 .. 0.68)
      let matchedWeight = 0;
      let sharedTokenCount = 0;
      for (const tok of rowTokens) {
        if (item.tokenSet.has(tok)) {
          matchedWeight += computeTokenWeight(tok);
          sharedTokenCount++;
        } else if (tok.length >= 5) {
          // Match radice morfologica italiana (es. "plafoniere" <-> "plafoniera", "canaline" <-> "canalina")
          const stem = tok.slice(0, -1);
          for (const candTok of item.tokens) {
            if (candTok.length >= 5 && candTok.slice(0, -1) === stem) {
              matchedWeight += computeTokenWeight(tok) * 0.85;
              sharedTokenCount++;
              break;
            }
          }
        }
      }

      let descScore = 0;
      if (matchedWeight > 0 && rowTotalWeight > 0 && item.totalTokenWeight > 0) {
        const recallRow = matchedWeight / rowTotalWeight;
        const recallCand = matchedWeight / item.totalTokenWeight;
        const fBlend = 0.58 * recallRow + 0.42 * recallCand;
        // Richiede almeno 2 token significativi condivisi se non c'è alcun riscontro di codice
        if (codeScore > 0 || sharedTokenCount >= 2) {
          descScore = fBlend * 0.68;
        } else {
          descScore = fBlend * 0.35;
        }
      }

      // C. Bonus brand + penalità conflitto specifiche tecniche (W / K / A / IP)
      const brandBonus =
        item.brandLower.length >= 2 && rowDescLower.includes(item.brandLower) ? 0.08 : 0;
      const conflicts = countSpecConflicts(rowSpecs, item.specs);
      const conflictPenalty = conflicts * 0.25;

      const rawCombined = codeScore + descScore + brandBonus - conflictPenalty;
      if (rawCombined > 0.22) {
        scoredCandidates.push({
          item,
          score: rawCombined,
        });
      }
    }

    scoredCandidates.sort((a, b) => b.score - a.score);

    const suggestions: ReconciledCandidateSuggestion[] = scoredCandidates
      .slice(0, maxSuggestions)
      .map((sc) => toSuggestion(sc.item.raw, Math.min(0.85, sc.score)));

    const bestFuzzy = scoredCandidates[0];
    if (bestFuzzy && bestFuzzy.score >= fuzzyThreshold) {
      const clampedConfidence = roundTo(Math.min(0.85, Math.max(0.6, bestFuzzy.score)), 2);
      return {
        ...row,
        zucchettiSku: bestFuzzy.item.raw.sku,
        matchedProductName: bestFuzzy.item.raw.name,
        matchedProductBrand: bestFuzzy.item.raw.brand ?? null,
        matchedProductUm1: bestFuzzy.item.raw.um1 ?? null,
        matchedProductArmoltip: bestFuzzy.item.raw.armoltip ?? null,
        matchConfidence: clampedConfidence,
        confidence: clampedConfidence,
        matchMethod: 'FUZZY_TOKEN',
        needsReview: true,
        packMultiplier: 1.0,
        quantityNormalized: roundTo(safeQtyRaw, 5),
        effectiveUnitCost: roundTo(safeNetCost, 5),
        rowStatus: 'MATCHED',
        suggestions,
      };
    }

    // Sotto soglia -> UNMATCHED per conferma umana assistita in UI (con suggerimenti pronti)
    return {
      ...row,
      zucchettiSku: null,
      matchedProductName: null,
      matchedProductBrand: null,
      matchedProductUm1: null,
      matchedProductArmoltip: null,
      matchConfidence: 0,
      confidence: 0,
      matchMethod: 'NONE',
      needsReview: true,
      packMultiplier: 1.0,
      quantityNormalized: roundTo(safeQtyRaw, 5),
      effectiveUnitCost: roundTo(safeNetCost, 5),
      rowStatus: 'UNMATCHED',
      suggestions,
    };
  });
}
