import { resolveZucchettiApplicationId } from './boClientV36.js';
import {
  escapeXml,
  formatNum18_5,
  getTodayRomeIsoDate,
  normalizeErpDate,
  ZUCCHETTI_CONSOLIDATION_DATE,
  ZUCCHETTI_XSI_NS,
} from './adhocPrezziXml.js';

export const FISCAL_SALDI_PR_ERROR_MESSAGE =
  'VIETATO: ADHOC_SALDI non ammesso su magazzino fiscale PR; usare ADHOC_DOCUMENTI_LOGISTICA';

/** Causali ufficiali `ADHOC_DOCUMENTI_LOGISTICA` (Documento Tecnico V3.6 sez. 1.2.7 p.30) */
export type ZucchettiLogisticaCausale = 'CAR' | 'CRELM' | (string & {});

export interface AdhocLogisticaRowInput {
  /** Codice articolo `MMCODICE` (`Char(20)`) */
  sku: string;
  /** Quantità movimentata `MMQTAMOV` (`Num(8)`, deve essere `> 0`) */
  quantity: number;
  /** Costo netto unitario d'acquisto `MMPREZZO` (`Num(18,5)`) */
  unitNetPrice: number;
  /** Unità di misura articolo `MMUNIMIS` (`Char(3)`, default `'PZ'`) */
  unit?: string;
  /** Codice magazzino `MMCODMAG` (`Char(5)`, default `'PR'` per `CAR`, `'EK'` per `CRELM`) */
  warehouse?: string;
  /** Codice ubicazione carico `MTCODUBC` (`Char(20)`, default uguale a `warehouse`, es. `'PR'`) */
  locationCode?: string;
  /** Se false, omette il sotto-blocco ubicazione `<BO_ADHOC_DOCUMENTI_LOGISTICA_00001>` (default: true su `PR`) */
  includeLocationBlock?: boolean;
  /** Riferimento DDT specifico di riga (opzionale, arricchisce la nota testata) */
  referencedDdtNumber?: string;
}

export interface AdhocDocumentiLogisticaInput {
  /** Seriale univoco documento `MMSERIAL_K` (`Char(10)`). Se omesso viene generato deterministicamente. */
  serial?: string;
  /** Causale magazzino `MMTCAMAG`: `'CAR'` (carico fisico PR) o `'CRELM'` (valore acquisti Elmark) */
  causale?: ZucchettiLogisticaCausale;
  /** Data registrazione `MMDATREG` (`YYYY-MM-DD`, default oggi `Europe/Rome`) */
  registrationDate?: string | Date;
  /** Data documento/bolla `MMDATDOC` (`YYYY-MM-DD`, opzionale) */
  documentDate?: string | Date;
  /** Numero documento/DDT fornitore (se numerico popola anche `MMNUMDOC`, altrimenti va in `MMDESSUP`) */
  documentNumber?: string;
  /** Riferimenti DDT collegati (es. da `<DatiDDT>` SDI) */
  ddtReferences?: string[];
  /** Nome fornitore per arricchimento `MMDESSUP` */
  supplierName?: string;
  /** Codice conto fornitore `MMCODCON` (`Char(15)`, opzionale; per `CAR` non richiesto da Zucchetti) */
  supplierAccountCode?: string;
  /** Note testata `MMDESSUP` (`Char(254)`) */
  headerNotes?: string;
  /** Righe movimento manuale logistica */
  rows: AdhocLogisticaRowInput[];
  company?: string;
  applicationId?: string;
}

export interface AdhocLogisticaBuildResult {
  xmlPayload: string;
  serial: string;
  causale: string;
  rowsCount: number;
}

export interface AdhocSaldiEntryInput {
  /** Codice articolo `SLCODICE_K` (`Char(20)`) */
  sku: string;
  /** Codice magazzino NON fiscale `SLCODMAG_K` (es. `'EK'`; `'PR'` è VIETATO via codice!) */
  warehouse: string;
  /** Quantità disponibile `SLQTAPER` (`Num(8)`) */
  quantity: number;
}

/**
 * Guardia tassativa contro l'uso di `ADHOC_SALDI` sul magazzino fiscale `PR`.
 * Lancia immediatamente l'errore richiesto dalle regole di sicurezza (`AGENTS.md` / Sez. 4).
 */
export function assertNonFiscalSaldiWarehouse(warehouse: string): string {
  const clean = String(warehouse || '').trim().toUpperCase();
  if (!clean) {
    throw new Error('[AdhocLogisticaXml] Codice magazzino obbligatorio per ADHOC_SALDI');
  }
  if (clean === 'PR') {
    throw new Error(FISCAL_SALDI_PR_ERROR_MESSAGE);
  }
  if (clean.length > 5) {
    throw new Error(`[AdhocLogisticaXml] SLCODMAG_K supera Char(5): "${clean}"`);
  }
  return clean;
}

/**
 * Genera un seriale `MMSERIAL_K` conforme a `Char(10)` (es. `CARM8A2F91` o basato su ID documento).
 */
export function generateLogisticsSerial(
  prefix: 'CAR' | 'CRELM' | string = 'CAR',
  seed?: string
): string {
  const cleanPrefix = prefix.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 4) || 'CARM';
  const remainingLen = 10 - cleanPrefix.length;

  if (seed && seed.trim().length > 0) {
    const alnum = seed.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (alnum.length > 0) {
      // Hash FNV-1a compatto in base36 per garantire unicità anche su CUID lunghi
      let hash = 2166136261;
      for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const hashStr = (hash >>> 0).toString(36).toUpperCase().padStart(remainingLen, '0');
      return `${cleanPrefix}${hashStr.slice(-remainingLen)}`.slice(0, 10);
    }
  }

  const tsPart = Date.now().toString(36).toUpperCase();
  return `${cleanPrefix}${tsPart.slice(-remainingLen).padStart(remainingLen, '0')}`.slice(0, 10);
}

function formatQuantityNum8(qty: number, sku: string): string {
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error(
      `[AdhocLogisticaXml] Quantità MMQTAMOV deve essere > 0 per SKU "${sku}" (ricevuto ${String(qty)})`
    );
  }
  const fixed4 = qty.toFixed(4);
  const trimmedDec = fixed4.split('.')[1].replace(/0+$/, '');
  if (trimmedDec.length <= 2) {
    return qty.toFixed(2);
  }
  return `${fixed4.split('.')[0]}.${trimmedDec}`;
}

function formatSaldiQuantity(qty: number, sku: string): string {
  if (!Number.isFinite(qty) || qty < 0) {
    throw new Error(
      `[AdhocLogisticaXml] Quantità SLQTAPER non valida per SKU "${sku}" (ricevuto ${String(qty)})`
    );
  }
  return Math.max(0, qty).toFixed(2);
}

function composeHeaderDescription(input: AdhocDocumentiLogisticaInput): string {
  const parts: string[] = [];
  if (input.headerNotes && input.headerNotes.trim()) {
    parts.push(input.headerNotes.trim());
  }
  if (input.supplierName && input.supplierName.trim()) {
    parts.push(`Forn: ${input.supplierName.trim()}`);
  }
  if (input.documentNumber && input.documentNumber.trim()) {
    parts.push(`Doc: ${input.documentNumber.trim()}`);
  }

  const ddtSet = new Set<string>();
  for (const d of input.ddtReferences || []) {
    if (d && d.trim()) ddtSet.add(d.trim());
  }
  for (const r of input.rows || []) {
    if (r.referencedDdtNumber && r.referencedDdtNumber.trim()) {
      ddtSet.add(r.referencedDdtNumber.trim());
    }
  }
  if (ddtSet.size > 0) {
    parts.push(`DDT: ${Array.from(ddtSet).join(',')}`);
  }

  const joined = parts.join(' | ') || `Carico Archelia OS (${input.causale || 'CAR'})`;
  return joined.slice(0, 254);
}

/**
 * Genera l'XML V3.6 per `ADHOC_DOCUMENTI_LOGISTICA` (Sez. 1.2.7 Documento Tecnico V3.6 p.28–30).
 * Supporta causale `CAR` (carico magazzino fiscale `PR` con sotto-blocco ubicazione `MTCODUBC="PR"`),
 * causale `CRELM` (carico valore acquisti Elmark), e riferimenti DDT/Fattura.
 */
export function buildAdhocDocumentiLogisticaXml(
  input: AdhocDocumentiLogisticaInput
): AdhocLogisticaBuildResult {
  if (!input.rows || input.rows.length === 0) {
    throw new Error('[AdhocLogisticaXml] Almeno una riga articolo è obbligatoria per ADHOC_DOCUMENTI_LOGISTICA');
  }
  if (input.rows.length > 9999) {
    throw new Error(`[AdhocLogisticaXml] Superato limite CPROWNUM Num(4) (max 9999 righe): ${input.rows.length}`);
  }

  const causale = String(input.causale || 'CAR').trim().toUpperCase();
  if (!causale || causale.length > 5) {
    throw new Error(`[AdhocLogisticaXml] MMTCAMAG non valido (Char(5)): "${causale}"`);
  }

  const rawSerial = input.serial ? input.serial.trim() : generateLogisticsSerial(causale, input.documentNumber);
  if (!rawSerial || rawSerial.length > 10) {
    throw new Error(`[AdhocLogisticaXml] MMSERIAL_K supera Char(10): "${rawSerial}"`);
  }

  const regDate = normalizeErpDate(input.registrationDate, getTodayRomeIsoDate());
  const docDate = input.documentDate ? normalizeErpDate(input.documentDate) : undefined;
  const headerDesc = composeHeaderDescription(input);
  const appId = resolveZucchettiApplicationId(input.company, input.applicationId);

  const headerAttrs: string[] = [
    `MMDATREG="${escapeXml(regDate)}"`,
  ];

  if (docDate) {
    headerAttrs.push(`MMDATDOC="${escapeXml(docDate)}"`);
  }

  // MMNUMDOC in Zucchetti è Numero(15): lo popoliamo solo se il numero documento è puramente numerico <= 15 cifre
  if (input.documentNumber) {
    const cleanDocNum = input.documentNumber.trim();
    if (/^\d{1,15}$/.test(cleanDocNum)) {
      headerAttrs.push(`MMNUMDOC="${cleanDocNum}"`);
    }
  }

  if (input.supplierAccountCode && input.supplierAccountCode.trim()) {
    const cleanAcc = input.supplierAccountCode.trim().slice(0, 15);
    headerAttrs.push(`MMCODCON="${escapeXml(cleanAcc)}"`);
  }

  headerAttrs.push(`MMDESSUP="${escapeXml(headerDesc)}"`);
  headerAttrs.push(`MMSERIAL_K="${escapeXml(rawSerial)}"`);
  headerAttrs.push(`MMTCAMAG="${escapeXml(causale)}"`);

  const defaultWarehouse = causale === 'CRELM' ? 'EK' : 'PR';

  const detailRowsXml = input.rows
    .map((row, index) => {
      const cleanSku = String(row.sku || '').trim();
      if (!cleanSku || cleanSku.length > 20) {
        throw new Error(`[AdhocLogisticaXml] MMCODICE non valido alla riga ${index + 1}: "${cleanSku}"`);
      }

      const warehouse = String(row.warehouse || defaultWarehouse).trim().toUpperCase();
      if (!warehouse || warehouse.length > 5) {
        throw new Error(`[AdhocLogisticaXml] MMCODMAG non valido alla riga ${index + 1}: "${warehouse}"`);
      }

      const unit = String(row.unit || 'PZ').trim().toUpperCase().slice(0, 3) || 'PZ';
      const qtyStr = formatQuantityNum8(row.quantity, cleanSku);
      const priceStr = formatNum18_5(row.unitNetPrice);
      const rowNum = index + 1;

      const shouldIncludeLocation =
        row.includeLocationBlock !== undefined ? row.includeLocationBlock : warehouse === 'PR';
      const locationCode = String(row.locationCode || warehouse).trim().slice(0, 20);

      const locationSubBlock = shouldIncludeLocation
        ? `<BO_ADHOC_DOCUMENTI_LOGISTICA_00001><ADHOC_DOCUMENTI_LOGISTICA_00001><CPROWNUM1_K>1</CPROWNUM1_K><MTCODUBC>${escapeXml(locationCode)}</MTCODUBC><MTQTAMOV>${escapeXml(qtyStr)}</MTQTAMOV></ADHOC_DOCUMENTI_LOGISTICA_00001></BO_ADHOC_DOCUMENTI_LOGISTICA_00001>`
        : '';

      return `<ADHOC_DOCUMENTI_LOGISTICA_d><CPROWNUM_K>${rowNum}</CPROWNUM_K><MMNUMRIF_K>-10</MMNUMRIF_K><MMCODICE>${escapeXml(cleanSku)}</MMCODICE><MMCODMAG>${escapeXml(warehouse)}</MMCODMAG><MMUNIMIS>${escapeXml(unit)}</MMUNIMIS><MMQTAMOV>${escapeXml(qtyStr)}</MMQTAMOV><MMPREZZO>${escapeXml(priceStr)}</MMPREZZO>${locationSubBlock}</ADHOC_DOCUMENTI_LOGISTICA_d>`;
    })
    .join('');

  const xmlPayload = `<?xml version="1.0" encoding="UTF-8" standalone="no"?><ADHOC_DOCUMENTI_LOGISTICA xmlns:xsi="${ZUCCHETTI_XSI_NS}" ConsolidationDate="${ZUCCHETTI_CONSOLIDATION_DATE}" applicationId="${escapeXml(appId)}"><Add_ADHOC_DOCUMENTI_LOGISTICA ${headerAttrs.join(' ')}><BO_ADHOC_DOCUMENTI_LOGISTICA_d>${detailRowsXml}</BO_ADHOC_DOCUMENTI_LOGISTICA_d></Add_ADHOC_DOCUMENTI_LOGISTICA></ADHOC_DOCUMENTI_LOGISTICA>`;

  return {
    xmlPayload,
    serial: rawSerial,
    causale,
    rowsCount: input.rows.length,
  };
}

/**
 * Genera l'XML V3.6 per `ADHOC_SALDI` (Sez. 1.2.3 p.16) — AMMESSO ESCLUSIVAMENTE SU MAGAZZINI NON FISCALI (es. `EK`).
 * Lancia immediatamente `Error('VIETATO: ADHOC_SALDI non ammesso su magazzino fiscale PR; usare ADHOC_DOCUMENTI_LOGISTICA')`
 * se qualsiasi voce punta al magazzino `PR`.
 */
export function buildAdhocSaldiXml(
  entries: AdhocSaldiEntryInput | AdhocSaldiEntryInput[],
  options?: {
    company?: string;
    applicationId?: string;
  }
): string {
  const list = Array.isArray(entries) ? entries : [entries];
  if (list.length === 0) {
    throw new Error('[AdhocLogisticaXml] Nessuna riga fornita per ADHOC_SALDI');
  }

  const appId = resolveZucchettiApplicationId(options?.company, options?.applicationId);
  const nodes = list.map((entry) => {
    const safeWarehouse = assertNonFiscalSaldiWarehouse(entry.warehouse);
    const cleanSku = String(entry.sku || '').trim();
    if (!cleanSku || cleanSku.length > 20) {
      throw new Error(`[AdhocLogisticaXml] SLCODICE_K non valido in ADHOC_SALDI: "${cleanSku}"`);
    }
    const qtyStr = formatSaldiQuantity(entry.quantity, cleanSku);
    return `<Add_ADHOC_SALDI SLCODICE_K="${escapeXml(cleanSku)}" SLCODMAG_K="${escapeXml(safeWarehouse)}" SLQTAPER="${escapeXml(qtyStr)}"/>`;
  });

  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?><ADHOC_SALDI xmlns:xsi="${ZUCCHETTI_XSI_NS}" ConsolidationDate="${ZUCCHETTI_CONSOLIDATION_DATE}" applicationId="${escapeXml(appId)}">${nodes.join('')}</ADHOC_SALDI>`;
}
