import { resolveZucchettiApplicationId } from './boClientV36.js';

export const ZUCCHETTI_OPEN_END_DATE = '2900-12-31';
export const ZUCCHETTI_CONSOLIDATION_DATE = '01-01-1900';
export const ZUCCHETTI_XSI_NS = 'http://www.w3.org/2001/XMLSchema-instance';

/**
 * Modalità di sostituzione prezzo su `ADHOC_PREZZI`:
 * - `MODE_A` (Sovrascrittura diretta): `<Update_ADHOC_PREZZI>` sul `CPROWNUM_K` attivo.
 * - `MODE_B` (Storicizzata nativa Zucchetti): chiude la vecchia riga a ieri (`LIDATDIS = ieri`)
 *   e inserisce una nuova riga `CPROWNUM_K = maxRowNum + 1`, `LIDATATT = oggi`, `LIDATDIS = 2900-12-31`.
 */
export type AdhocPrezziReplaceMode = 'MODE_A' | 'MODE_B';

export interface AdhocPrezziTierInput {
  /** Quantità minima scaglione (`LIQUANTI_K`, default `0` -> `"0.00"`) */
  minQty?: number;
  /** Alias esplicito Zucchetti per `minQty` */
  liquanti?: number;
  /** Prezzo unitario imponibile (o ivato su ARC/VAELK) `Num(18,5)` */
  price: number;
}

export interface AdhocPrezziInsertParams {
  /** Codice articolo `LICODART_K` (`Char(20)`) */
  sku: string;
  /** Codice listino `LICODLIS` (`Char(5)`, es. `B2B`, `LVE`, `ARC`, `SRAP`, `VAELK`, `isi`, `nous`, `LISPR`) */
  listCode: string;
  /** Prezzo base scaglione `0.00` (usato se `tiers` non è specificato o non include `0`) */
  price?: number;
  /** Scaglioni quantità multipli (`LIQUANTI_K` crescenti) */
  tiers?: AdhocPrezziTierInput[];
  /** `CPROWNUM_K` esplicito; se omesso viene calcolato come `(maxCprownum ?? 0) + 1` */
  cprownum?: number;
  /** Massimo `cprownum` storico dell'articolo letto da `zzna_art_sal` */
  maxCprownum?: number;
  /** Data inizio validità `LIDATATT` (`YYYY-MM-DD`, default oggi `Europe/Rome`) */
  validFrom?: string | Date;
  /** Data fine validità `LIDATDIS` (`YYYY-MM-DD`, default `2900-12-31`) */
  validTo?: string | Date;
  /** Se true, aggiunge `useMappingDirect="S"` (utile se `sku` è il GUID `arcodart`) */
  useMappingDirect?: boolean;
  company?: string;
  applicationId?: string;
}

export interface AdhocPrezziReplaceParams {
  /** Codice articolo `LICODART_K` (`Char(20)`) */
  sku: string;
  /** Codice listino `LICODLIS` (`Char(5)`) */
  listCode: string;
  /** `CPROWNUM_K` della riga attualmente attiva su Zucchetti */
  activeCprownum: number;
  /** Nuovo prezzo base (scaglione `0.00`) */
  newPrice?: number;
  /** Nuovi scaglioni quantità (se presenti) */
  newTiers?: AdhocPrezziTierInput[];
  /** Modalità sostituzione: `'MODE_A'` (Update diretto) oppure `'MODE_B'` (Storicizzata a ieri + nuova riga) */
  replaceMode?: AdhocPrezziReplaceMode;
  /** Necessario per `MODE_B`: massimo `cprownum` su tutte le righe dell'articolo (`>= activeCprownum`) */
  maxCprownum?: number;
  /** Data inizio originaria della riga attiva (`LIDATATT` esistente, preservata in `MODE_B` e opzionale in `MODE_A`) */
  existingValidFrom?: string | Date;
  /** Prezzo originario della riga attiva (preservato nella chiusura storica di `MODE_B`) */
  existingPrice?: number;
  /** Scaglioni originari della riga attiva (preservati nella chiusura storica di `MODE_B`) */
  existingTiers?: AdhocPrezziTierInput[];
  /** Data di attivazione del nuovo prezzo (`YYYY-MM-DD`, default oggi `Europe/Rome`) */
  validFrom?: string | Date;
  /** Data fine validità del nuovo prezzo (`YYYY-MM-DD`, default `2900-12-31`) */
  validTo?: string | Date;
  useMappingDirect?: boolean;
  company?: string;
  applicationId?: string;
}

export interface AdhocPrezziOperationInput {
  operation: 'INSERT' | 'REPLACE';
  sku: string;
  listCode: string;
  price?: number;
  tiers?: AdhocPrezziTierInput[];
  /** Per INSERT o MODE_B: massimo `cprownum` attuale sull'articolo */
  maxCprownum?: number;
  /** Per INSERT: override esplicito `CPROWNUM_K`; per REPLACE: `CPROWNUM_K` della riga attiva */
  activeCprownum?: number;
  replaceMode?: AdhocPrezziReplaceMode;
  existingValidFrom?: string | Date;
  existingPrice?: number;
  existingTiers?: AdhocPrezziTierInput[];
  validFrom?: string | Date;
  validTo?: string | Date;
  useMappingDirect?: boolean;
}

export interface AdhocPrezziBuildResult {
  xmlPayload: string;
  operationsCount: number;
  nextMaxCprownumBySku: Record<string, number>;
}

/**
 * Escape XML rigoroso per attributi e nodi testuali, rimuovendo caratteri di controllo XML 1.0 illegali.
 */
export function escapeXml(value: unknown): string {
  if (value === null || value === undefined) return '';
  const cleaned = String(value).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Formattazione numerica rigorosa `Num(18,5)` per `<LIPREZZO>` (5 cifre decimali fisse, max 13 intere).
 */
export function formatNum18_5(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`[AdhocPrezziXml] Prezzo Num(18,5) non valido: ${String(value)}`);
  }
  const rounded = Math.round((value + Number.EPSILON) * 100000) / 100000;
  const formatted = rounded.toFixed(5);
  const [intPart] = formatted.split('.');
  if (intPart.length > 13) {
    throw new Error(`[AdhocPrezziXml] Overflow parte intera Num(18,5): ${formatted}`);
  }
  return formatted;
}

/**
 * Formattazione numerica `Num(20,8)` per `<LIQUANTI_K>`.
 * Per scaglione base restituisce esattamente `"0.00"` come da specifica V3.6 p.31.
 */
export function formatLiquanti(value?: number): string {
  const num = value === undefined || value === null ? 0 : Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`[AdhocPrezziXml] Quantità scaglione LIQUANTI_K non valida: ${String(value)}`);
  }
  if (num === 0) return '0.00';

  const fixed8 = num.toFixed(8);
  const [intPart, decPart] = fixed8.split('.');
  if (intPart.length > 12) {
    throw new Error(`[AdhocPrezziXml] Overflow parte intera Num(20,8): ${fixed8}`);
  }
  const trimmedDec = decPart.replace(/0+$/, '');
  if (trimmedDec.length <= 2) {
    return num.toFixed(2);
  }
  return `${intPart}.${trimmedDec}`;
}

/**
 * Data odierna in fuso `Europe/Rome` nel formato `YYYY-MM-DD`.
 */
export function getTodayRomeIsoDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  if (y && m && d) return `${y}-${m}-${d}`;
  return now.toISOString().slice(0, 10);
}

/**
 * Normalizza una data `YYYY-MM-DD` (accetta `Date`, `YYYY-MM-DD`, `DD/MM/YYYY` o ISO timestamp).
 */
export function normalizeErpDate(input?: string | Date | null, fallback?: string): string {
  if (!input) {
    return fallback ?? getTodayRomeIsoDate();
  }
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      throw new Error('[AdhocPrezziXml] Oggetto Date non valido');
    }
    return getTodayRomeIsoDate(input);
  }
  const raw = String(input).trim();
  if (!raw) {
    return fallback ?? getTodayRomeIsoDate();
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw;
  }
  const isoPrefix = raw.match(/^(\d{4}-\d{2}-\d{2})[T\s]/);
  if (isoPrefix) {
    return isoPrefix[1];
  }
  const itMatch = raw.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  if (itMatch) {
    return `${itMatch[3]}-${itMatch[2]}-${itMatch[1]}`;
  }
  throw new Error(`[AdhocPrezziXml] Formato data ERP non riconosciuto: "${raw}" (atteso YYYY-MM-DD)`);
}

/**
 * Calcola il giorno precedente (`YYYY-MM-DD`) in aritmetica calendario pura UTC (immune da DST).
 */
export function computeYesterdayIsoDate(dateIso: string): string {
  const normalized = normalizeErpDate(dateIso);
  const [y, m, d] = normalized.split('-').map((x) => parseInt(x, 10));
  const utc = new Date(Date.UTC(y, m - 1, d));
  utc.setUTCDate(utc.getUTCDate() - 1);
  return utc.toISOString().slice(0, 10);
}

function validateSkuAndList(sku: string, listCode: string): { cleanSku: string; cleanList: string } {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) {
    throw new Error('[AdhocPrezziXml] LICODART_K (SKU) obbligatorio');
  }
  if (cleanSku.length > 20) {
    throw new Error(`[AdhocPrezziXml] LICODART_K supera Char(20): "${cleanSku}"`);
  }

  const cleanList = String(listCode || '').trim();
  if (!cleanList) {
    throw new Error(`[AdhocPrezziXml] LICODLIS obbligatorio per SKU "${cleanSku}"`);
  }
  if (cleanList.length > 5) {
    throw new Error(`[AdhocPrezziXml] LICODLIS supera Char(5): "${cleanList}"`);
  }

  return { cleanSku, cleanList };
}

function validateCprownum(cprownum: number, sku: string): number {
  const rowInt = Math.trunc(cprownum);
  if (!Number.isFinite(rowInt) || rowInt < 1 || rowInt > 99999) {
    throw new Error(
      `[AdhocPrezziXml] CPROWNUM_K Num(5) fuori range (1..99999) per SKU "${sku}": ${String(cprownum)}`
    );
  }
  return rowInt;
}

function normalizeAndValidateTiers(
  price?: number,
  tiers?: AdhocPrezziTierInput[],
  skuForErr?: string
): Array<{ liquantiFormatted: string; liquantiNum: number; liprezzoFormatted: string }> {
  const rawList: AdhocPrezziTierInput[] = [];

  if (tiers && tiers.length > 0) {
    rawList.push(...tiers);
    const hasZeroBase = tiers.some((t) => (t.liquanti ?? t.minQty ?? 0) === 0);
    if (!hasZeroBase && price !== undefined && price > 0) {
      rawList.unshift({ minQty: 0, price });
    }
  } else if (price !== undefined) {
    rawList.push({ minQty: 0, price });
  }

  if (rawList.length === 0) {
    throw new Error(`[AdhocPrezziXml] Nessun prezzo o scaglione fornito per SKU "${skuForErr || ''}"`);
  }

  const mapped = rawList.map((tier) => {
    const qtyNum = tier.liquanti ?? tier.minQty ?? 0;
    if (!Number.isFinite(tier.price) || tier.price <= 0) {
      throw new Error(
        `[AdhocPrezziXml] LIPREZZO deve essere > 0 per SKU "${skuForErr || ''}" (ricevuto ${String(tier.price)})`
      );
    }
    return {
      liquantiNum: qtyNum,
      liquantiFormatted: formatLiquanti(qtyNum),
      liprezzoFormatted: formatNum18_5(tier.price),
    };
  });

  mapped.sort((a, b) => a.liquantiNum - b.liquantiNum);

  const seenQty = new Set<string>();
  for (const item of mapped) {
    if (seenQty.has(item.liquantiFormatted)) {
      throw new Error(
        `[AdhocPrezziXml] Scaglione LIQUANTI_K duplicato (${item.liquantiFormatted}) per SKU "${skuForErr || ''}"`
      );
    }
    seenQty.add(item.liquantiFormatted);
  }

  return mapped;
}

function renderPrezziActionNode(params: {
  tagPrefix: 'Add' | 'Update';
  cprownum: number;
  sku: string;
  listCode: string;
  validFrom: string;
  validTo: string;
  tiers: Array<{ liquantiFormatted: string; liprezzoFormatted: string }>;
  useMappingDirect?: boolean;
}): string {
  const tagName = `${params.tagPrefix}_ADHOC_PREZZI`;
  const mappingAttr = params.useMappingDirect ? ` useMappingDirect="S"` : '';
  const tiersXml = params.tiers
    .map(
      (t) =>
        `<ADHOC_PREZZI_00001><LIQUANTI_K>${escapeXml(t.liquantiFormatted)}</LIQUANTI_K><LIPREZZO>${escapeXml(t.liprezzoFormatted)}</LIPREZZO></ADHOC_PREZZI_00001>`
    )
    .join('');

  return `<${tagName} CPROWNUM_K="${params.cprownum}" LICODART_K="${escapeXml(params.sku)}" LICODLIS="${escapeXml(params.listCode)}" LIDATATT="${escapeXml(params.validFrom)}" LIDATDIS="${escapeXml(params.validTo)}"${mappingAttr}><BO_ADHOC_PREZZI_00001>${tiersXml}</BO_ADHOC_PREZZI_00001></${tagName}>`;
}

function wrapAdhocPrezziEnvelope(innerNodesXml: string, company?: string, applicationId?: string): string {
  const appId = resolveZucchettiApplicationId(company, applicationId);
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?><ADHOC_PREZZI xmlns:xsi="${ZUCCHETTI_XSI_NS}" ConsolidationDate="${ZUCCHETTI_CONSOLIDATION_DATE}" applicationId="${escapeXml(appId)}">${innerNodesXml}</ADHOC_PREZZI>`;
}

/**
 * Genera l'XML V3.6 per primo inserimento (o promo a tempo / nuovo progressivo) su `ADHOC_PREZZI`.
 */
export function buildAdhocPrezziInsertXml(params: AdhocPrezziInsertParams): string {
  const { cleanSku, cleanList } = validateSkuAndList(params.sku, params.listCode);
  const targetRow = validateCprownum(
    params.cprownum ?? (Math.max(0, Math.trunc(params.maxCprownum ?? 0)) + 1),
    cleanSku
  );
  const validFrom = normalizeErpDate(params.validFrom);
  const validTo = normalizeErpDate(params.validTo, ZUCCHETTI_OPEN_END_DATE);
  if (validTo < validFrom) {
    throw new Error(
      `[AdhocPrezziXml] LIDATDIS (${validTo}) precedente a LIDATATT (${validFrom}) per SKU "${cleanSku}"`
    );
  }

  const tiers = normalizeAndValidateTiers(params.price, params.tiers, cleanSku);
  const nodeXml = renderPrezziActionNode({
    tagPrefix: 'Add',
    cprownum: targetRow,
    sku: cleanSku,
    listCode: cleanList,
    validFrom,
    validTo,
    tiers,
    useMappingDirect: params.useMappingDirect,
  });

  return wrapAdhocPrezziEnvelope(nodeXml, params.company, params.applicationId);
}

/**
 * Genera l'XML V3.6 per la sostituzione di un prezzo esistente su `ADHOC_PREZZI`:
 * - `MODE_A` (default diretto): `<Update_ADHOC_PREZZI>` sul `CPROWNUM_K` attivo.
 * - `MODE_B` (storicizzato nativo Zucchetti): chiude la vecchia riga a `LIDATDIS = ieri`
 *   e inserisce una nuova riga `CPROWNUM_K = maxCprownum + 1`, `LIDATATT = oggi`, `LIDATDIS = 2900-12-31`.
 */
export function buildAdhocPrezziReplaceXml(params: AdhocPrezziReplaceParams): string {
  const res = buildAdhocPrezziBatchXml(
    [
      {
        operation: 'REPLACE',
        sku: params.sku,
        listCode: params.listCode,
        activeCprownum: params.activeCprownum,
        price: params.newPrice,
        tiers: params.newTiers,
        replaceMode: params.replaceMode ?? 'MODE_A',
        maxCprownum: params.maxCprownum,
        existingValidFrom: params.existingValidFrom,
        existingPrice: params.existingPrice,
        existingTiers: params.existingTiers,
        validFrom: params.validFrom,
        validTo: params.validTo,
        useMappingDirect: params.useMappingDirect,
      },
    ],
    {
      company: params.company,
      applicationId: params.applicationId,
    }
  );
  return res.xmlPayload;
}

/**
 * Genera un payload atomico `<ADHOC_PREZZI>` per 1 o più operazioni (anche su più listini dello stesso SKU),
 * incrementando automaticamente `maxCprownum` per ogni nuova riga aggiunta sullo stesso articolo.
 */
export function buildAdhocPrezziBatchXml(
  operations: AdhocPrezziOperationInput[],
  options?: {
    company?: string;
    applicationId?: string;
    defaultReplaceMode?: AdhocPrezziReplaceMode;
  }
): AdhocPrezziBuildResult {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error('[AdhocPrezziXml] Nessuna operazione fornita a buildAdhocPrezziBatchXml');
  }

  const maxRowTracker = new Map<string, number>();
  for (const op of operations) {
    const skuKey = String(op.sku || '').trim();
    if (!skuKey) continue;
    const candidateMax = Math.max(
      maxRowTracker.get(skuKey) ?? 0,
      Math.trunc(op.maxCprownum ?? 0),
      Math.trunc(op.activeCprownum ?? 0)
    );
    maxRowTracker.set(skuKey, candidateMax);
  }

  const xmlNodes: string[] = [];

  for (const op of operations) {
    const { cleanSku, cleanList } = validateSkuAndList(op.sku, op.listCode);
    const validFrom = normalizeErpDate(op.validFrom);
    const validTo = normalizeErpDate(op.validTo, ZUCCHETTI_OPEN_END_DATE);
    if (validTo < validFrom) {
      throw new Error(
        `[AdhocPrezziXml] LIDATDIS (${validTo}) precedente a LIDATATT (${validFrom}) su ${cleanSku}/${cleanList}`
      );
    }

    const newTiers = normalizeAndValidateTiers(op.price, op.tiers, cleanSku);

    if (op.operation === 'INSERT') {
      const currentMax = maxRowTracker.get(cleanSku) ?? 0;
      const nextRow = op.activeCprownum
        ? validateCprownum(op.activeCprownum, cleanSku)
        : validateCprownum(currentMax + 1, cleanSku);
      maxRowTracker.set(cleanSku, Math.max(currentMax, nextRow));

      xmlNodes.push(
        renderPrezziActionNode({
          tagPrefix: 'Add',
          cprownum: nextRow,
          sku: cleanSku,
          listCode: cleanList,
          validFrom,
          validTo,
          tiers: newTiers,
          useMappingDirect: op.useMappingDirect,
        })
      );
      continue;
    }

    // operation === 'REPLACE'
    if (op.activeCprownum === undefined || op.activeCprownum === null) {
      throw new Error(
        `[AdhocPrezziXml] activeCprownum obbligatorio per REPLACE su ${cleanSku}/${cleanList}`
      );
    }
    const activeRow = validateCprownum(op.activeCprownum, cleanSku);
    const mode = op.replaceMode ?? options?.defaultReplaceMode ?? 'MODE_A';

    if (mode === 'MODE_A') {
      const effectiveFrom = op.existingValidFrom
        ? normalizeErpDate(op.existingValidFrom)
        : validFrom;
      if (validTo < effectiveFrom) {
        throw new Error(
          `[AdhocPrezziXml] MODE_A: LIDATDIS (${validTo}) precedente a LIDATATT (${effectiveFrom}) su ${cleanSku}/${cleanList}`
        );
      }

      xmlNodes.push(
        renderPrezziActionNode({
          tagPrefix: 'Update',
          cprownum: activeRow,
          sku: cleanSku,
          listCode: cleanList,
          validFrom: effectiveFrom,
          validTo,
          tiers: newTiers,
          useMappingDirect: op.useMappingDirect,
        })
      );
    } else {
      // MODE_B: storicizzazione nativa Zucchetti (chiusura vecchia riga a ieri + nuova riga maxRowNum + 1 da oggi)
      const yesterday = computeYesterdayIsoDate(validFrom);
      const oldValidFrom = op.existingValidFrom
        ? normalizeErpDate(op.existingValidFrom)
        : yesterday;
      // Se la vecchia riga era stata aperta oggi stesso (oldValidFrom > yesterday), chiudiamo a oldValidFrom per evitare LIDATDIS < LIDATATT
      const closeValidTo = oldValidFrom > yesterday ? oldValidFrom : yesterday;

      const historicalTiers =
        (op.existingTiers && op.existingTiers.length > 0) || (op.existingPrice && op.existingPrice > 0)
          ? normalizeAndValidateTiers(op.existingPrice, op.existingTiers, cleanSku)
          : newTiers;

      xmlNodes.push(
        renderPrezziActionNode({
          tagPrefix: 'Update',
          cprownum: activeRow,
          sku: cleanSku,
          listCode: cleanList,
          validFrom: oldValidFrom,
          validTo: closeValidTo,
          tiers: historicalTiers,
          useMappingDirect: op.useMappingDirect,
        })
      );

      const currentMax = Math.max(maxRowTracker.get(cleanSku) ?? 0, activeRow);
      const newRowNum = validateCprownum(currentMax + 1, cleanSku);
      maxRowTracker.set(cleanSku, newRowNum);

      xmlNodes.push(
        renderPrezziActionNode({
          tagPrefix: 'Add',
          cprownum: newRowNum,
          sku: cleanSku,
          listCode: cleanList,
          validFrom,
          validTo,
          tiers: newTiers,
          useMappingDirect: op.useMappingDirect,
        })
      );
    }
  }

  const nextMaxCprownumBySku: Record<string, number> = {};
  for (const [k, v] of maxRowTracker.entries()) {
    nextMaxCprownumBySku[k] = v;
  }

  return {
    xmlPayload: wrapAdhocPrezziEnvelope(xmlNodes.join(''), options?.company, options?.applicationId),
    operationsCount: xmlNodes.length,
    nextMaxCprownumBySku,
  };
}

/**
 * Helper XML per allineare la Classe di Ricarico (`ARCODRIC`, es. `'200'`, `'220'`, `'250'`, `'275'`, `'300'`)
 * sull'anagrafica articolo Zucchetti tramite il Business Object `ADHOC_ARTICOLI`.
 */
export function buildAdhocArticoliArcodricXml(
  sku: string,
  arcodric: string,
  options?: {
    company?: string;
    applicationId?: string;
    useMappingDirect?: boolean;
  }
): string {
  return buildAdhocArticoliArcodricBatchXml([{ sku, arcodric, useMappingDirect: options?.useMappingDirect }], options);
}

/**
 * Versione batch per aggiornare `ARCODRIC` su più articoli in un singolo invio `ADHOC_ARTICOLI`.
 */
export function buildAdhocArticoliArcodricBatchXml(
  items: Array<{ sku: string; arcodric: string; useMappingDirect?: boolean }>,
  options?: {
    company?: string;
    applicationId?: string;
  }
): string {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('[AdhocPrezziXml] Nessun articolo fornito a buildAdhocArticoliArcodricBatchXml');
  }

  const appId = resolveZucchettiApplicationId(options?.company, options?.applicationId);
  const nodes = items.map((item) => {
    const cleanSku = String(item.sku || '').trim();
    const cleanArcodric = String(item.arcodric || '').trim();
    if (!cleanSku || cleanSku.length > 20) {
      throw new Error(`[AdhocPrezziXml] ARCODART_K non valido: "${cleanSku}"`);
    }
    if (!cleanArcodric || cleanArcodric.length > 5) {
      throw new Error(`[AdhocPrezziXml] ARCODRIC non valido (Char(5)): "${cleanArcodric}" su SKU "${cleanSku}"`);
    }
    const mappingAttr = item.useMappingDirect ? ` useMappingDirect="S"` : '';
    return `<Update_ADHOC_ARTICOLI ARCODART_K="${escapeXml(cleanSku)}" ARCODRIC="${escapeXml(cleanArcodric)}"${mappingAttr}/>`;
  });

  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?><ADHOC_ARTICOLI xmlns:xsi="${ZUCCHETTI_XSI_NS}" ConsolidationDate="${ZUCCHETTI_CONSOLIDATION_DATE}" applicationId="${escapeXml(appId)}">${nodes.join('')}</ADHOC_ARTICOLI>`;
}
