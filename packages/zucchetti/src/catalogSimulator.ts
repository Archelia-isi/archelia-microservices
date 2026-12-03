import {
  B2B_MAX_DISCOUNT_RETENTION,
  BUILT_IN_GLOBAL_DEFAULT_RULE,
  BUILT_IN_OFFICIAL_MARKUP_RULES,
  DEFAULT_STANDARD_K_B2B,
  ITALY_VAT_MULTIPLIER,
  SKIP_HIGHER_EXISTING_REASON,
  evaluateArticlePricing,
  normalizePriceListCode,
  resolveMarkupRule,
  roundTo,
  type CommercialRoundingEnding,
  type GuardrailCode,
  type MarkupRuleRecord,
  type PriceEvaluationAction,
  type ResolvedMarkupSource,
  type SingleListPriceEvaluation,
  type SkuPriceLockRecord,
  type ZucchettiSalesPriceListCode,
} from './pricingEngine.js';
import {
  aggregateVqrArtSalRows,
  type VqrAggregatedArticle,
  type ZznaArtSalRawRow,
} from './vqrArtSalReader.js';

// ============================================================================
// Costanti Ufficiali Simulatore Catalogo & Codici Anomalia
// ============================================================================

export const CATALOG_SIMULATOR_CORE_LISTS = [
  'B2B',
  'LVE',
  'ARC',
  'SRAP',
  'VAELK',
  'isi',
] as const;

export type CatalogSimulatorCoreListCode = (typeof CATALOG_SIMULATOR_CORE_LISTS)[number];

export const CATALOG_ANOMALY_CODES = [
  'ANOMALY_MATASSA_MULTIPLIER',
  'BLOCKED_UNDERCOST',
  'QUARANTINE_JUMP',
  'MISSING_ZUCCHETTI_B2B',
] as const;

export type CatalogAnomalyCode = (typeof CATALOG_ANOMALY_CODES)[number];

export const MATASSA_APPARENT_RATIO_THRESHOLD = 20 as const;

export const UNMAPPED_CATEGORY_BADGE_LABEL = '⚠️ Categorie da verificare' as const;

export const CATALOG_ACTION_STATUS_LABELS: Readonly<Record<PriceEvaluationAction, string>> =
  Object.freeze({
    SKIP_HIGHER_EXISTING: '✅ Listino esistente già più alto — Non toccato',
    UPDATE: '⬆️ Da aggiornare al rialzo',
    INSERT: '🆕 Nuovo inserimento listino',
    LOCKED: '🔒 Bloccato da Price Lock / Promo Flash',
    QUARANTINE_JUMP: '⚠️ Quarantena sbalzo > +20% (Da approvare)',
    BLOCKED_UNDERCOST: '🛑 Blocco Rischio Sottocosto B2B',
    NOISE_SKIP: '➖ Variazione minima anti-rumore (< 0,05€ / 0,5%)',
  });

/**
 * SKU disattivati permanentemente sul portale B2B (`sync.ts`).
 * Esposti in simulazione con flag `isB2bDisabledSku = true` per rispettare il blocco.
 */
const B2B_DISABLED_SKUS_UPPER = new Set<string>([
  'IL216.HG570',
  'IL217.HG577',
  'IL218.HG585',
  'IL219.HG572',
  'IL220.HG586',
  'IL226.HG577',
  'IL227.HG585',
]);

// ============================================================================
// Interfacce di Input Strutturali (Compatibili con Prisma Product / Elmark / VQR)
// ============================================================================

export interface CatalogDbProductInput {
  id?: string;
  sku: string;
  zucchettiCode?: string | null;
  title?: string | null;
  originalName?: string | null;
  brand?: string | null;
  productGroup?: string | null;
  family?: string | null;
  category?: string | null;
  unit?: string | null;
  unit2?: string | null;
  unitMultiplier?: number | null;
  price?: number | null;
  priceList?: string | null;
  priceB2b?: number | null;
  priceListB2b?: string | null;
  stock?: number | null;
  stockEk?: number | null;
  isFlashPromoLock?: boolean | null;
  publishedOnWeb?: boolean | null;
  publishedOnB2b?: boolean | null;
  length?: number | null;
  width?: number | null;
  height?: number | null;
  netWeight?: number | null;
  grossWeight?: number | null;
}

export interface CatalogElmarkProductInput {
  id?: string;
  sku: string;
  elmarkCode?: string | null;
  title?: string | null;
  originalName?: string | null;
  brand?: string | null;
  productGroup?: string | null;
  family?: string | null;
  category?: string | null;
  unit?: string | null;
  unit2?: string | null;
  unitMultiplier?: number | null;
  /** Prezzo pubblico fornitore Elmark (IVA esclusa) */
  price?: number | null;
  /** Costo netto live fornitore Elmark (`price * (1 - discount)`) */
  purchasePrice?: number | null;
  /** Ultimo prezzo `VAELK` sincronizzato verso Zucchetti */
  lastSyncedPrice?: number | null;
  /** Ultimo costo d'acquisto sincronizzato verso Zucchetti */
  lastSyncedPurchasePrice?: number | null;
  discountPct?: number | null;
  discgroup?: string | null;
  priceList?: string | null;
  stock?: number | null;
  stockEk?: number | null;
  isFlashPromoLock?: boolean | null;
  discardedSku?: string | null;
  length?: number | null;
  width?: number | null;
  height?: number | null;
}

export type EffectiveCostSource =
  | 'EXPLICIT_OVERRIDE'
  | 'ELMARK_LIVE_FEED'
  | 'ELMARK_LAST_SYNCED'
  | 'ZUCCHETTI_NETT_ACTIVE'
  | 'ZUCCHETTI_SUPPLIER_LIST_ACTIVE'
  | 'ZUCCHETTI_SLVALUCA'
  | 'VAELK_DIV_3_5'
  | 'ZUCCHETTI_ISI_DIV_1_2'
  | 'DB_B2B_DERIVED'
  | 'DB_ARC_DERIVED'
  | 'NONE';

export interface SimulateCatalogPricingBatchParams {
  /** Prodotti da tabella `Product` su Neon DB (`v2-development`) */
  products?: ReadonlyArray<CatalogDbProductInput> | null;
  /** Prodotti elaborati Elmark da `ElmarkProcessedProduct` (indicizzati sia per `sku` sia per `elmarkCode`) */
  elmarkProducts?: ReadonlyArray<CatalogElmarkProductInput> | null;
  /** Righe grezze VQR `zzna_art_sal` (42 colonne) — se fornite vengono aggregate automaticamente per SKU */
  vqrRows?: ReadonlyArray<ZznaArtSalRawRow> | null;
  /** Articoli VQR già aggregati da `vqrArtSalReader` (`items` oppure `Map<sku, VqrAggregatedArticle>`) */
  vqrArticles?: ReadonlyArray<VqrAggregatedArticle> | ReadonlyMap<string, VqrAggregatedArticle> | null;
  /** Regole del Registro dei Ricarichi (`ZucchettiPriceListRule[]`, con fallback built-in se vuoto) */
  rules?: ReadonlyArray<MarkupRuleRecord> | null;
  /** Blocchi manuali per singolo SKU (`ZucchettiSkuPriceLock[]`) */
  locks?: ReadonlyArray<SkuPriceLockRecord> | null;
  /** Eventuali costi netti espliciti per SKU (es. simulazione custom o override da UI) */
  explicitCostsBySku?: Readonly<Record<string, number>> | null;
  /** Eventuali prezzi manuali per SKU e listino (`{ [sku]: { B2B: 12.5 } }`) */
  manualOverridePricesBySku?: Readonly<Record<string, Record<string, number>>> | null;

  // --- Filtri di ricerca e faccette (Tab 1 & Tab 3) ---
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  brand?: string | null;
  brandCode?: string | null;
  /** Ricerca testuale libera su SKU, codice Elmark, titolo, marca o categoria (`search` o `q`) */
  search?: string | null;
  q?: string | null;
  /** Filtro opzionale per lista esatta di SKU */
  skus?: ReadonlyArray<string> | null;
  /** Se `true`, include solo articoli collegati a Elmark o a marchio `EK`/`ELMARK` */
  onlyElmark?: boolean;
  /** Se `true`, restituisce solo righe con almeno un'anomalia, quarantena o blocco sottocosto */
  onlyAnomalies?: boolean;
  /** Se `true`, restituisce solo righe con almeno un listino in `UPDATE` o `INSERT` (`shouldWriteErp = true`) */
  onlyUpgrades?: boolean;
  /** Se `true`, restituisce solo articoli la cui regola risolta applica un rincaro B2B > 3.00 (`× 3.20` / `× 3.50`) */
  onlyHigherMarkup?: boolean;
  /** Se `true`, include anche articoli a costo zero non calcolabili (default `false`) */
  includeZeroCostSkus?: boolean;

  // --- Opzioni motore regole & guardrail ---
  /** Listini da simulare (default: `['B2B', 'LVE', 'ARC', 'SRAP', 'VAELK', 'isi']`) */
  targetLists?: ReadonlyArray<ZucchettiSalesPriceListCode | string>;
  referenceDate?: string | Date;
  approveQuarantine?: boolean;
  forceManualDowngrade?: boolean;
  preserveHistoricalMargin?: boolean;
  enableNoiseFilter?: boolean;
  commercialEndingRetail?: CommercialRoundingEnding;
  step005Imponibili?: boolean;
  blockOnB2bExceedsRetail?: boolean;
  includeBuiltInFallbackRules?: boolean;

  // --- Mappe opzionali etichette tassonomiche ---
  groupNames?: Readonly<Record<string, string>> | null;
  familyNames?: Readonly<Record<string, string>> | null;
  categoryNames?: Readonly<Record<string, string>> | null;

  // --- Paginazione ---
  offset?: number;
  limit?: number;
}

// ============================================================================
// Interfacce di Output Tipizzate (`simulateCatalogPricingBatch`)
// ============================================================================

export interface CatalogAppliedRuleSummary {
  ruleId: string | null;
  name: string;
  scopeType: ResolvedMarkupSource;
  underlyingScopeType: Exclude<ResolvedMarkupSource, 'SKU_LOCK'>;
  matchedLevel: 1 | 2 | 3 | 4 | 5;
  kB2b: number;
  kLve: number;
  kArc: number;
  kSrap: number;
  kVaelk: number;
  kIsi: number;
  kNous: number;
  kLispr: number;
  zucchettiClassCode: string;
  minNetMarginB2b: number;
  isHigherMarkupB2b: boolean;
}

export interface CatalogSimulatedListAction {
  listCode: ZucchettiSalesPriceListCode;
  action: PriceEvaluationAction;
  statusLabel: string;
  existingPrice: number | null;
  calculatedPrice: number;
  proposedPrice: number;
  finalPrice: number;
  /** Differenza algebrica `calculatedPrice - existingPrice` (in `€`) */
  deltaAmount: number;
  /** Valore assoluto `|calculatedPrice - existingPrice|` (in `€`) */
  deltaAbs: number;
  /** Variazione percentuale espressa in punti percentuali (es. `+16.77` per `+16,77%`, `null` su `INSERT`) */
  deltaPct: number | null;
  /** Variazione frazionaria grezza da `pricingEngine` (es. `0.1677`) */
  deltaPctFraction: number | null;
  multiplierApplied: number;
  shouldWriteErp: boolean;
  /** `CPROWNUM_K` attivo letto da `zzna_art_sal` se disponibile (`null` se solo DB o listino assente) */
  cprownum: number | null;
  guardrailsTriggered: GuardrailCode[];
  warnings: string[];
  reason: string;
}

export interface CatalogAnomalyDetail {
  code: CatalogAnomalyCode;
  severity: 'critical' | 'warning' | 'info';
  message: string;
  apparentRatio?: number;
  armoltip?: number;
  listCode?: string;
}

export interface CatalogSimulatedSkuRow {
  sku: string;
  zucchettiCode: string | null;
  elmarkCode: string | null;
  title: string;
  name: string;
  originalName: string | null;
  brand: string | null;
  groupCode: string | null;
  familyCode: string | null;
  categoryCode: string | null;
  groupName: string | null;
  familyName: string | null;
  categoryName: string | null;
  unit: string;
  unit2: string | null;
  unitMultiplier: number;
  arcodric: string | null;
  maxCprownum: number;
  stockPr: number;
  stockEk: number;
  isFlashPromoLock: boolean;
  isB2bDisabledSku: boolean;
  hasExplicitZucchettiB2b: boolean;

  /** Costo netto unitario base (`arunmis1`) risolto secondo la gerarchia ufficiale */
  effectiveCost: number;
  costSource: EffectiveCostSource;
  /** Costo live Elmark se presente (utile per confronto diretto col costo storico Zucchetti) */
  elmarkLiveCost: number | null;
  /** Costo netto attivo Zucchetti (`nett` / `slvaluca`) se presente */
  zucchettiActiveCost: number | null;

  ruleApplied: CatalogAppliedRuleSummary;

  /** Prezzi attivi esistenti per listino (`B2B`, `LVE`, `ARC`, `SRAP`, `VAELK`, `isi`, ...) in unità base `arunmis1` */
  existingPrices: Record<ZucchettiSalesPriceListCode, number | null>;
  /** Prezzi teorici calcolati dal motore regole (`effectiveCost * K`) prima del filtro Solo-al-Rialzo */
  calculatedPrices: Record<ZucchettiSalesPriceListCode, number>;
  /** Prezzi finali effettivi dopo applicazione rigorosa della Regola Solo-al-Rialzo e dei 5 Guardrail */
  finalPrices: Record<ZucchettiSalesPriceListCode, number>;
  /** Dettaglio completo azione/stato per singolo listino (compatibile 1:1 con `api-gateway` e UI) */
  priceActions: Record<ZucchettiSalesPriceListCode, CatalogSimulatedListAction>;
  /** Mappa compatta `{ [listCode]: PriceEvaluationAction }` */
  actionCodes: Record<ZucchettiSalesPriceListCode, PriceEvaluationAction>;
  /** Prezzi confezione/matassa (`arunmis2`, moltiplicati per `armoltip`) quando `armoltip > 1` */
  packFinalPrices: Partial<Record<ZucchettiSalesPriceListCode, number>> | null;

  /** Azione primaria della riga (guidata dal canale `B2B`, o dal primo listino target richiesto) */
  status: PriceEvaluationAction;
  primaryAction: PriceEvaluationAction;
  statusLabel: string;
  isLocked: boolean;
  lockedLists: ZucchettiSalesPriceListCode[];
  lockReason: string | null;
  shouldWriteErp: boolean;
  listsToWriteErp: ZucchettiSalesPriceListCode[];

  /** Codici anomalia rilevati automaticamente sull'articolo */
  anomalies: CatalogAnomalyCode[];
  anomalyDetails: CatalogAnomalyDetail[];
  guardrailsTriggered: GuardrailCode[];
  warnings: string[];
}

export interface CatalogPricingSimulationSummary {
  totalCatalogCandidates: number;
  totalEvaluated: number;
  totalMatchingFilters: number;
  totalReturned: number;
  skipHigherExistingCount: number;
  updateCount: number;
  insertCount: number;
  quarantineCount: number;
  blockedUndercostCount: number;
  lockedCount: number;
  noiseSkipCount: number;
  anomalyMatassaCount: number;
  missingZucchettiB2bCount: number;
  higherMarkupSkusCount: number;
  withErpWritesCount: number;
}

export interface CatalogPricingSimulationBatchResult {
  summary: CatalogPricingSimulationSummary;
  rows: CatalogSimulatedSkuRow[];
}

// ============================================================================
// Interfacce Rilevatore Categorie Non Mappate (`detectUnmappedZucchettiCategories`)
// ============================================================================

export interface TaxonomyProbeItemInput {
  sku?: string | null;
  arcodar2?: string | null;
  arcodart?: string | null;
  groupCode?: string | null;
  productGroup?: string | null;
  argrumer?: string | null;
  argruppo?: string | null;
  familyCode?: string | null;
  family?: string | null;
  arcodfam?: string | null;
  arfamigl?: string | null;
  categoryCode?: string | null;
  category?: string | null;
  arcatomo?: string | null;
  arcatego?: string | null;
  /** Supporta anche righe pre-raggruppate (`prisma.product.groupBy`) */
  skuCount?: number | null;
  count?: number | null;
  _count?: { _all?: number | null } | null;
}

export interface DetectUnmappedCategoriesOptions {
  groupNames?: Readonly<Record<string, string>> | null;
  familyNames?: Readonly<Record<string, string>> | null;
  categoryNames?: Readonly<Record<string, string>> | null;
  /** Se `true`, include anche articoli privi di qualsiasi gruppo/famiglia/categoria (default `false`) */
  includeEmptyTaxonomy?: boolean;
  /** Numero massimo di SKU di esempio conservati per combinazione (default `5`) */
  maxSampleSkus?: number;
}

export interface UnmappedZucchettiCategoryItem {
  /** Chiave canonica `groupCode|familyCode|categoryCode` */
  pathKey: string;
  /** Percorso leggibile `groupCode > familyCode > categoryCode` */
  displayPath: string;
  groupCode: string | null;
  familyCode: string | null;
  categoryCode: string | null;
  groupName: string | null;
  familyName: string | null;
  categoryName: string | null;
  skuCount: number;
  sampleSkus: string[];
  fallbackScopeType: 'GLOBAL_DEFAULT';
  fallbackKB2b: number;
  fallbackKLve: number;
  badgeLabel: typeof UNMAPPED_CATEGORY_BADGE_LABEL;
}

// ============================================================================
// Helper Interni Normalizzazione & Indicizzazione Veloce O(N)
// ============================================================================

function cleanTrim(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function cleanCodeUpper(value: unknown): string {
  const s = cleanTrim(value);
  return s ? s.toUpperCase() : '';
}

function toPositiveNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function stripLeadingSkuPrefix(sku: string): string {
  const trimmed = sku.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx > 0 && dotIdx < trimmed.length - 1) {
    return trimmed.slice(dotIdx + 1).trim();
  }
  return '';
}

/**
 * Costruisce una mappa veloce per i prodotti Elmark indicizzando SEMPRE
 * sia `ep.sku` sia `ep.elmarkCode` (`AGENTS.md` Regola Critica #2 Elmark).
 */
function buildElmarkDualLookupMap(
  elmarkProducts?: ReadonlyArray<CatalogElmarkProductInput> | null
): {
  byKeyUpper: Map<string, CatalogElmarkProductInput>;
  discardedSkusUpper: Set<string>;
} {
  const byKeyUpper = new Map<string, CatalogElmarkProductInput>();
  const discardedSkusUpper = new Set<string>();

  if (!elmarkProducts) {
    return { byKeyUpper, discardedSkusUpper };
  }

  for (const ep of elmarkProducts) {
    if (!ep) continue;
    const discarded = cleanCodeUpper(ep.discardedSku);
    if (discarded) {
      discardedSkusUpper.add(discarded);
    }

    const skuKey = cleanCodeUpper(ep.sku);
    if (skuKey) {
      byKeyUpper.set(skuKey, ep);
    }

    const elmKey = cleanCodeUpper(ep.elmarkCode);
    if (elmKey) {
      byKeyUpper.set(elmKey, ep);
    }
  }

  return { byKeyUpper, discardedSkusUpper };
}

function lookupElmarkForSku(
  sku: string,
  byKeyUpper: Map<string, CatalogElmarkProductInput>
): CatalogElmarkProductInput | null {
  if (byKeyUpper.size === 0) return null;
  const upper = cleanCodeUpper(sku);
  const direct = byKeyUpper.get(upper);
  if (direct) return direct;

  const stripped = cleanCodeUpper(stripLeadingSkuPrefix(sku));
  if (stripped) {
    return byKeyUpper.get(stripped) ?? null;
  }
  return null;
}

function buildVqrLookupMap(
  vqrArticles?: ReadonlyArray<VqrAggregatedArticle> | ReadonlyMap<string, VqrAggregatedArticle> | null,
  vqrRows?: ReadonlyArray<ZznaArtSalRawRow> | null,
  referenceDate?: string | Date
): Map<string, VqrAggregatedArticle> {
  const mapUpper = new Map<string, VqrAggregatedArticle>();

  if (vqrArticles) {
    if (vqrArticles instanceof Map) {
      for (const [k, art] of vqrArticles.entries()) {
        const key = cleanCodeUpper(art?.sku || k);
        if (key && art) mapUpper.set(key, art);
      }
    } else if (Array.isArray(vqrArticles)) {
      for (const art of vqrArticles) {
        const key = cleanCodeUpper(art?.sku);
        if (key && art) mapUpper.set(key, art);
      }
    }
  }

  if (mapUpper.size === 0 && vqrRows && vqrRows.length > 0) {
    const snapshot = aggregateVqrArtSalRows([...vqrRows], { referenceDate });
    for (const art of snapshot.items) {
      const key = cleanCodeUpper(art.sku);
      if (key) mapUpper.set(key, art);
    }
  }

  return mapUpper;
}

/**
 * Determina `effectiveCost` (in unità base `arunmis1`) secondo la priorità tassativa:
 * 1. Override esplicito chiamante (`EXPLICIT_OVERRIDE`)
 * 2. Costo live fornitore Elmark (`purchasePrice` -> `lastSyncedPurchasePrice`)
 * 3. `nett` attivo su Zucchetti (`nett` -> listini acquisto attivi `ELK` / `GBT` / `map`)
 * 4. `slvaluca` (Ultimo Costo d'Acquisto registrato su magazzino `PR` / Zucchetti)
 * 5. `VAELK / 3.5` (da `VAELK` attivo VQR, o `Elmark.lastSyncedPrice / 3.5`, o DB `Product` in modalità DB-only)
 */
function resolveEffectiveCatalogCost(params: {
  skuUpper: string;
  explicitCostsUpper: Map<string, number>;
  elmark: CatalogElmarkProductInput | null;
  vqr: VqrAggregatedArticle | null;
  dbProduct: CatalogDbProductInput | null;
  dbPackDivisor: number;
}): {
  effectiveCost: number;
  costSource: EffectiveCostSource;
  elmarkLiveCost: number | null;
  zucchettiActiveCost: number | null;
} {
  const { skuUpper, explicitCostsUpper, elmark, vqr, dbProduct, dbPackDivisor } = params;

  const elmarkLive =
    toPositiveNumber(elmark?.purchasePrice) ??
    toPositiveNumber(elmark?.lastSyncedPurchasePrice) ??
    null;

  let zucchettiActiveCost: number | null = null;
  if (vqr) {
    const ap = vqr.activePriceValues;
    zucchettiActiveCost =
      toPositiveNumber(ap.nett) ??
      toPositiveNumber(ap.ELK) ??
      toPositiveNumber(ap.GBT) ??
      toPositiveNumber(ap.map) ??
      toPositiveNumber(vqr.slvaluca) ??
      null;
  }

  // 0. Costo esplicito passato dal chiamante
  const explicit = explicitCostsUpper.get(skuUpper);
  if (explicit !== undefined && explicit > 0) {
    return {
      effectiveCost: roundTo(explicit, 5),
      costSource: 'EXPLICIT_OVERRIDE',
      elmarkLiveCost: elmarkLive !== null ? roundTo(elmarkLive, 5) : null,
      zucchettiActiveCost: zucchettiActiveCost !== null ? roundTo(zucchettiActiveCost, 5) : null,
    };
  }

  // 1. Costo live fornitore Elmark
  const epLive = toPositiveNumber(elmark?.purchasePrice);
  if (epLive !== null) {
    return {
      effectiveCost: roundTo(epLive, 5),
      costSource: 'ELMARK_LIVE_FEED',
      elmarkLiveCost: roundTo(epLive, 5),
      zucchettiActiveCost: zucchettiActiveCost !== null ? roundTo(zucchettiActiveCost, 5) : null,
    };
  }

  const epSyncedCost = toPositiveNumber(elmark?.lastSyncedPurchasePrice);
  if (epSyncedCost !== null) {
    return {
      effectiveCost: roundTo(epSyncedCost, 5),
      costSource: 'ELMARK_LAST_SYNCED',
      elmarkLiveCost: roundTo(epSyncedCost, 5),
      zucchettiActiveCost: zucchettiActiveCost !== null ? roundTo(zucchettiActiveCost, 5) : null,
    };
  }

  // 2. `nett` attivo su Zucchetti (e listini costo fornitore attivi)
  if (vqr) {
    const ap = vqr.activePriceValues;
    const nett = toPositiveNumber(ap.nett);
    if (nett !== null) {
      return {
        effectiveCost: roundTo(nett, 5),
        costSource: 'ZUCCHETTI_NETT_ACTIVE',
        elmarkLiveCost: null,
        zucchettiActiveCost: roundTo(nett, 5),
      };
    }

    const supplierListCost =
      toPositiveNumber(ap.ELK) ?? toPositiveNumber(ap.GBT) ?? toPositiveNumber(ap.map);
    if (supplierListCost !== null) {
      return {
        effectiveCost: roundTo(supplierListCost, 5),
        costSource: 'ZUCCHETTI_SUPPLIER_LIST_ACTIVE',
        elmarkLiveCost: null,
        zucchettiActiveCost: roundTo(supplierListCost, 5),
      };
    }

    // 3. `slvaluca` (Ultimo Costo d'Acquisto registrato su Zucchetti)
    const uca = toPositiveNumber(vqr.slvaluca);
    if (uca !== null) {
      return {
        effectiveCost: roundTo(uca, 5),
        costSource: 'ZUCCHETTI_SLVALUCA',
        elmarkLiveCost: null,
        zucchettiActiveCost: roundTo(uca, 5),
      };
    }

    // 4a. `VAELK / 3.5` da riga `VAELK` attiva su Zucchetti
    const vqrVaelk = toPositiveNumber(ap.VAELK);
    if (vqrVaelk !== null) {
      return {
        effectiveCost: roundTo(vqrVaelk / 3.5, 5),
        costSource: 'VAELK_DIV_3_5',
        elmarkLiveCost: null,
        zucchettiActiveCost: null,
      };
    }

    // 4b. `isi / 1.2` se presente su Zucchetti
    const vqrIsi = toPositiveNumber(ap.isi);
    if (vqrIsi !== null) {
      return {
        effectiveCost: roundTo(vqrIsi / 1.2, 5),
        costSource: 'ZUCCHETTI_ISI_DIV_1_2',
        elmarkLiveCost: null,
        zucchettiActiveCost: null,
      };
    }
  }

  // 4c. `VAELK / 3.5` da Elmark `lastSyncedPrice`
  const epLastVaelk = toPositiveNumber(elmark?.lastSyncedPrice);
  if (epLastVaelk !== null) {
    return {
      effectiveCost: roundTo(epLastVaelk / 3.5, 5),
      costSource: 'VAELK_DIV_3_5',
      elmarkLiveCost: null,
      zucchettiActiveCost,
    };
  }

  // 4d. Fallback in modalità DB-only (quando `vqrRows`/`vqrArticles` non è fornito)
  if (dbProduct) {
    const dbRetailRaw = toPositiveNumber(dbProduct.price);
    const dbRetailList = cleanCodeUpper(dbProduct.priceList);
    const dbB2bRaw = toPositiveNumber(dbProduct.priceB2b);
    const dbB2bList = cleanCodeUpper(dbProduct.priceListB2b);

    const dbRetailUnit =
      dbRetailRaw !== null ? roundTo(dbRetailRaw / dbPackDivisor, 5) : null;
    const dbB2bUnit =
      dbB2bRaw !== null ? roundTo(dbB2bRaw / dbPackDivisor, 5) : null;

    if (dbRetailUnit !== null && dbRetailList === 'VAELK') {
      return {
        effectiveCost: roundTo(dbRetailUnit / 3.5, 5),
        costSource: 'VAELK_DIV_3_5',
        elmarkLiveCost: null,
        zucchettiActiveCost: null,
      };
    }

    if (dbB2bUnit !== null && dbB2bList === 'VAELK_X3') {
      return {
        effectiveCost: roundTo(dbB2bUnit / 3.0, 5),
        costSource: 'VAELK_DIV_3_5',
        elmarkLiveCost: null,
        zucchettiActiveCost: null,
      };
    }

    if (dbB2bUnit !== null) {
      return {
        effectiveCost: roundTo(dbB2bUnit / 3.0, 5),
        costSource: 'DB_B2B_DERIVED',
        elmarkLiveCost: null,
        zucchettiActiveCost: null,
      };
    }

    if (dbRetailUnit !== null) {
      return {
        effectiveCost: roundTo(dbRetailUnit / 3.66, 5),
        costSource: 'DB_ARC_DERIVED',
        elmarkLiveCost: null,
        zucchettiActiveCost: null,
      };
    }
  }

  return {
    effectiveCost: 0,
    costSource: 'NONE',
    elmarkLiveCost: null,
    zucchettiActiveCost,
  };
}

// ============================================================================
// 1. Simulatore Batch Catalogo / Elmark & Rilevatore Automatico Anomalie
// ============================================================================

/**
 * Incrocia ad alte prestazioni (hash-join `O(N)` in memoria) i prodotti DB
 * (`Product` + `ElmarkProcessedProduct`) e/o lo snapshot live `zzna_art_sal` (`vqrArtSalReader`)
 * con il Registro dei Ricarichi (`ZucchettiPriceListRule`) e i blocchi SKU (`ZucchettiSkuPriceLock`).
 *
 * Calcola per ogni SKU e per ciascun listino (`B2B`, `LVE`, `ARC`, `SRAP`, `VAELK`, `isi`, + `nous`/`LISPR`):
 * - `effectiveCost` (priorità: costo live Elmark / `nett` attivo / `slvaluca` / `VAELK / 3.5`);
 * - `ruleApplied` (`name`, `scopeType`, `kB2b`, `kLve`, `zucchettiClassCode`);
 * - `existingPrices` vs `calculatedPrices` vs `finalPrices` applicando rigorosamente la **Regola Solo al Rialzo**
 *   (`SKIP_HIGHER_EXISTING` ogni volta che `existing >= calculated`);
 * - rilevamento automatico anomalie: `ANOMALY_MATASSA_MULTIPLIER`, `BLOCKED_UNDERCOST`, `QUARANTINE_JUMP`, `MISSING_ZUCCHETTI_B2B`.
 */
export function simulateCatalogPricingBatch(
  params: SimulateCatalogPricingBatchParams
): CatalogPricingSimulationBatchResult {
  const {
    products,
    elmarkProducts,
    vqrRows,
    vqrArticles,
    rules,
    locks,
    explicitCostsBySku,
    manualOverridePricesBySku,
    onlyElmark = false,
    onlyAnomalies = false,
    onlyUpgrades = false,
    onlyHigherMarkup = false,
    includeZeroCostSkus = false,
    approveQuarantine = false,
    forceManualDowngrade = false,
    preserveHistoricalMargin = false,
    enableNoiseFilter = true,
    commercialEndingRetail = 'NONE',
    step005Imponibili = false,
    blockOnB2bExceedsRetail = false,
    includeBuiltInFallbackRules = true,
    groupNames,
    familyNames,
    categoryNames,
  } = params;

  const targetListsInput =
    params.targetLists && params.targetLists.length > 0
      ? params.targetLists
      : CATALOG_SIMULATOR_CORE_LISTS;

  const normalizedTargetLists: ZucchettiSalesPriceListCode[] = [];
  for (const rawCode of targetListsInput) {
    const c = normalizePriceListCode(rawCode);
    if (c && !normalizedTargetLists.includes(c)) {
      normalizedTargetLists.push(c);
    }
  }
  if (normalizedTargetLists.length === 0) {
    normalizedTargetLists.push(...CATALOG_SIMULATOR_CORE_LISTS);
  }

  // 1. Indicizzazione veloce O(N) di tutte le sorgenti
  const { byKeyUpper: elmarkByKeyUpper, discardedSkusUpper } =
    buildElmarkDualLookupMap(elmarkProducts);

  const vqrBySkuUpper = buildVqrLookupMap(vqrArticles, vqrRows, params.referenceDate);

  const dbBySkuUpper = new Map<string, CatalogDbProductInput>();
  if (products) {
    for (const p of products) {
      const k = cleanCodeUpper(p?.sku);
      if (k && p) {
        dbBySkuUpper.set(k, p);
      }
    }
  }

  const explicitCostsUpper = new Map<string, number>();
  if (explicitCostsBySku) {
    for (const [skuKey, val] of Object.entries(explicitCostsBySku)) {
      const k = cleanCodeUpper(skuKey);
      const n = toPositiveNumber(val);
      if (k && n !== null) explicitCostsUpper.set(k, n);
    }
  }

  const manualOverridesUpper = new Map<string, Record<string, number>>();
  if (manualOverridePricesBySku) {
    for (const [skuKey, mapVal] of Object.entries(manualOverridePricesBySku)) {
      const k = cleanCodeUpper(skuKey);
      if (k && mapVal && typeof mapVal === 'object') {
        manualOverridesUpper.set(k, mapVal);
      }
    }
  }

  const requestedSkusUpper: Set<string> | null =
    params.skus && params.skus.length > 0
      ? new Set(params.skus.map((s) => cleanCodeUpper(s)).filter(Boolean))
      : null;

  // Unione ordinata di tutti gli SKU candidati (VQR -> DB Product -> Elmark non già inclusi)
  const orderedCandidateKeysUpper: string[] = [];
  const canonicalSkuDisplay = new Map<string, string>();
  const seenCandidateUpper = new Set<string>();

  const registerCandidate = (rawSku?: string | null) => {
    const trimmed = cleanTrim(rawSku);
    if (!trimmed) return;
    const upper = trimmed.toUpperCase();
    if (seenCandidateUpper.has(upper)) return;
    if (discardedSkusUpper.has(upper) && (!requestedSkusUpper || !requestedSkusUpper.has(upper))) {
      return;
    }
    if (requestedSkusUpper && !requestedSkusUpper.has(upper)) {
      return;
    }
    seenCandidateUpper.add(upper);
    orderedCandidateKeysUpper.push(upper);
    canonicalSkuDisplay.set(upper, trimmed);
  };

  for (const vqrItem of vqrBySkuUpper.values()) {
    registerCandidate(vqrItem.sku);
  }
  if (products) {
    for (const p of products) {
      registerCandidate(p?.sku);
    }
  }
  // Se non ci sono né VQR né Product (es. simulazione pura su tabella ElmarkProcessedProduct), includi Elmark
  if (orderedCandidateKeysUpper.length === 0 && elmarkProducts) {
    for (const ep of elmarkProducts) {
      registerCandidate(ep?.sku || ep?.elmarkCode);
    }
  }

  // Normalizzazione filtri ricerca
  const filterGroup = cleanCodeUpper(params.groupCode);
  const filterFamily = cleanCodeUpper(params.familyCode);
  const filterCategory = cleanCodeUpper(params.categoryCode);
  const filterBrand = cleanCodeUpper(params.brand ?? params.brandCode);
  const searchNeedle = cleanTrim(params.search ?? params.q).toLowerCase();

  const totalCatalogCandidates = orderedCandidateKeysUpper.length;
  let totalEvaluated = 0;
  let skipHigherExistingCount = 0;
  let updateCount = 0;
  let insertCount = 0;
  let quarantineCount = 0;
  let blockedUndercostCount = 0;
  let lockedCount = 0;
  let noiseSkipCount = 0;
  let anomalyMatassaCount = 0;
  let missingZucchettiB2bCount = 0;
  let higherMarkupSkusCount = 0;
  let withErpWritesCount = 0;

  const matchedRows: CatalogSimulatedSkuRow[] = [];

  for (const skuUpper of orderedCandidateKeysUpper) {
    const sku = canonicalSkuDisplay.get(skuUpper) || skuUpper;
    const vqr = vqrBySkuUpper.get(skuUpper) ?? null;
    const dbProduct = dbBySkuUpper.get(skuUpper) ?? null;
    const elmark = lookupElmarkForSku(sku, elmarkByKeyUpper);

    const groupCodeRaw = cleanCodeUpper(
      vqr?.groupCode ?? dbProduct?.productGroup ?? elmark?.productGroup
    );
    const familyCodeRaw = cleanCodeUpper(
      vqr?.familyCode ?? dbProduct?.family ?? elmark?.family
    );
    const categoryCodeRaw = cleanCodeUpper(
      vqr?.categoryCode ?? dbProduct?.category ?? elmark?.category
    );
    const brandCodeRaw = cleanCodeUpper(
      vqr?.brandCode ?? dbProduct?.brand ?? elmark?.brand
    );

    const isElmarkLinked =
      elmark !== null || brandCodeRaw === 'EK' || brandCodeRaw === 'ELMARK';
    if (onlyElmark && !isElmarkLinked) {
      continue;
    }

    // Applicazione filtri tassonomici rapidi prima del calcolo matematico
    if (filterGroup && groupCodeRaw !== filterGroup) continue;
    if (filterFamily && familyCodeRaw !== filterFamily) continue;
    if (filterCategory && categoryCodeRaw !== filterCategory) continue;
    if (filterBrand && brandCodeRaw !== filterBrand) continue;

    const title =
      cleanTrim(dbProduct?.title) ||
      cleanTrim(vqr?.armetatitle) ||
      cleanTrim(vqr?.ardesart) ||
      cleanTrim(elmark?.title) ||
      cleanTrim(dbProduct?.originalName) ||
      cleanTrim(elmark?.originalName) ||
      sku;

    const originalName =
      cleanTrim(vqr?.ardesart) ||
      cleanTrim(dbProduct?.originalName) ||
      cleanTrim(elmark?.originalName) ||
      null;

    const elmarkCode = cleanTrim(elmark?.elmarkCode) || null;

    if (searchNeedle) {
      const matchesSearch =
        sku.toLowerCase().includes(searchNeedle) ||
        (elmarkCode !== null && elmarkCode.toLowerCase().includes(searchNeedle)) ||
        title.toLowerCase().includes(searchNeedle) ||
        (originalName !== null && originalName.toLowerCase().includes(searchNeedle)) ||
        brandCodeRaw.toLowerCase().includes(searchNeedle) ||
        categoryCodeRaw.toLowerCase().includes(searchNeedle);
      if (!matchesSearch) continue;
    }

    // Unità di misura e moltiplicatore confezione/matassa (`armoltip`)
    const unit1 =
      cleanCodeUpper(vqr?.arunmis1 ?? dbProduct?.unit ?? elmark?.unit) || 'PZ';
    const unit2Raw = cleanCodeUpper(vqr?.arunmis2 ?? dbProduct?.unit2 ?? elmark?.unit2);
    const unit2 = unit2Raw || null;
    const rawMoltip =
      toPositiveNumber(vqr?.armoltip) ??
      toPositiveNumber(dbProduct?.unitMultiplier) ??
      toPositiveNumber(elmark?.unitMultiplier) ??
      1;
    const unitMultiplier = rawMoltip > 0 ? rawMoltip : 1;
    const dbPackDivisor = unit2 !== null && unitMultiplier > 1 ? unitMultiplier : 1;

    // Calcolo `effectiveCost` secondo la catena di priorità
    const costInfo = resolveEffectiveCatalogCost({
      skuUpper,
      explicitCostsUpper,
      elmark,
      vqr,
      dbProduct,
      dbPackDivisor,
    });

    if (costInfo.effectiveCost <= 0 && !includeZeroCostSkus) {
      continue;
    }

    const effectiveCost = costInfo.effectiveCost;

    // Estrazione prezzi esistenti attivi (in unità base `arunmis1`) e verifica anomalia matassa `> ×20`
    const existingUnitPricesInput: Partial<Record<ZucchettiSalesPriceListCode, number | null>> = {};
    const cprownumByList: Partial<Record<ZucchettiSalesPriceListCode, number>> = {};

    const rawDbB2b = toPositiveNumber(dbProduct?.priceB2b);
    const rawDbRetail = toPositiveNumber(dbProduct?.price);
    const dbRetailListCode = cleanCodeUpper(dbProduct?.priceList);
    const dbB2bListCode = cleanCodeUpper(dbProduct?.priceListB2b);

    let hasExplicitZucchettiB2b = false;

    if (vqr) {
      hasExplicitZucchettiB2b = toPositiveNumber(vqr.activePriceValues.B2B) !== null;
      for (const code of ['B2B', 'LVE', 'ARC', 'SRAP', 'VAELK', 'isi', 'nous', 'LISPR'] as const) {
        const activeInfo = vqr.activePrices[code];
        const val = toPositiveNumber(vqr.activePriceValues[code] ?? activeInfo?.price);
        existingUnitPricesInput[code] = val;
        if (activeInfo && activeInfo.cprownum > 0) {
          cprownumByList[code] = activeInfo.cprownum;
        }
      }
    } else {
      // Modalità DB-only (anteprima istantanea da Neon senza query live VQR)
      hasExplicitZucchettiB2b = dbB2bListCode === 'B2B' && rawDbB2b !== null;

      // Se in DB `priceB2b` era stato moltiplicato da `sync.ts` per `armoltip` (`arunmis2` presente e rapporto > 20),
      // normalizziamo il prezzo unitario base `arunmis1` per il confronto equo pur segnalando `ANOMALY_MATASSA_MULTIPLIER`!
      const shouldUnpackDbB2b =
        dbPackDivisor > 1 &&
        rawDbB2b !== null &&
        effectiveCost > 0 &&
        rawDbB2b / effectiveCost > MATASSA_APPARENT_RATIO_THRESHOLD;

      const shouldUnpackDbRetail =
        dbPackDivisor > 1 &&
        rawDbRetail !== null &&
        effectiveCost > 0 &&
        rawDbRetail / effectiveCost > MATASSA_APPARENT_RATIO_THRESHOLD;

      const unitDbB2b =
        rawDbB2b !== null
          ? roundTo(shouldUnpackDbB2b ? rawDbB2b / dbPackDivisor : rawDbB2b, 4)
          : null;

      const unitDbRetail =
        rawDbRetail !== null
          ? roundTo(shouldUnpackDbRetail ? rawDbRetail / dbPackDivisor : rawDbRetail, 4)
          : null;

      existingUnitPricesInput.B2B = unitDbB2b;

      if (dbRetailListCode === 'VAELK') {
        existingUnitPricesInput.VAELK =
          unitDbRetail ?? toPositiveNumber(elmark?.lastSyncedPrice);
        existingUnitPricesInput.ARC = null;
        existingUnitPricesInput.LVE = null;
      } else if (unitDbRetail !== null) {
        existingUnitPricesInput.ARC = unitDbRetail;
        existingUnitPricesInput.LVE = roundTo(
          unitDbRetail / ITALY_VAT_MULTIPLIER,
          unit1 === 'MT' || unitDbRetail / ITALY_VAT_MULTIPLIER < 1 ? 4 : 2
        );
        existingUnitPricesInput.VAELK = toPositiveNumber(elmark?.lastSyncedPrice);
      } else {
        existingUnitPricesInput.VAELK = toPositiveNumber(elmark?.lastSyncedPrice);
      }
    }

    const arcodric = cleanTrim(vqr?.arcodric) || null;
    const isFlashPromoLock = Boolean(
      dbProduct?.isFlashPromoLock || elmark?.isFlashPromoLock
    );

    // 2. Valutazione tramite `pricingEngine.ts` (5 livelli + Regola Solo al Rialzo + 5 Guardrail)
    const engineEval = evaluateArticlePricing({
      article: {
        sku,
        groupCode: groupCodeRaw || null,
        familyCode: familyCodeRaw || null,
        categoryCode: categoryCodeRaw || null,
        brandCode: brandCodeRaw || null,
        arcodric,
      },
      netCost: effectiveCost,
      previousUnitCost: costInfo.zucchettiActiveCost,
      existingPrices: existingUnitPricesInput,
      rules,
      locks,
      targetLists: normalizedTargetLists,
      unit: unit1,
      commercialEndingRetail,
      step005Imponibili,
      preserveHistoricalMargin,
      manualOverridePrices: manualOverridesUpper.get(skuUpper) ?? null,
      forceManualDowngrade,
      approveQuarantine,
      isFlashPromoLock,
      enableNoiseFilter,
      blockOnB2bExceedsRetail,
      includeBuiltInFallbackRules,
    });

    const isHigherMarkupB2b =
      engineEval.ruleApplied.kB2b > DEFAULT_STANDARD_K_B2B + 1e-6;
    if (onlyHigherMarkup && !isHigherMarkupB2b) {
      continue;
    }

    // 3. Rilevamento Automatico Anomalie Ufficiali
    const anomalySet = new Set<CatalogAnomalyCode>();
    const anomalyDetails: CatalogAnomalyDetail[] = [];

    // 3A. `ANOMALY_MATASSA_MULTIPLIER`: rapporto apparente > × 20 per mancata divisione `armoltip`
    if (effectiveCost > 0) {
      let maxApparentRatio = 0;
      let matassaSourceList = '';

      for (const checkList of ['B2B', 'LVE', 'ARC', 'VAELK'] as const) {
        const exPrice = engineEval.existingPrices[checkList];
        if (exPrice !== null && exPrice > 0) {
          const ratio = exPrice / effectiveCost;
          if (ratio > maxApparentRatio) {
            maxApparentRatio = ratio;
            matassaSourceList = checkList;
          }
        }
      }

      if (rawDbB2b !== null) {
        const dbRatio = rawDbB2b / effectiveCost;
        if (dbRatio > maxApparentRatio) {
          maxApparentRatio = dbRatio;
          matassaSourceList = 'DB_B2B';
        }
      }

      if (rawDbRetail !== null) {
        const dbRetRatio = rawDbRetail / effectiveCost;
        if (dbRetRatio > maxApparentRatio) {
          maxApparentRatio = dbRetRatio;
          matassaSourceList = 'DB_RETAIL';
        }
      }

      // Caso inverso: costo di confezione/matassa non diviso rispetto al prezzo esistente al metro/pezzo
      const existingB2bCheck = engineEval.existingPrices.B2B;
      const calcB2bCheck = engineEval.calculatedPrices.B2B;
      const inversePackRatio =
        unitMultiplier > 1 && existingB2bCheck !== null && existingB2bCheck > 0
          ? calcB2bCheck / existingB2bCheck
          : 0;

      if (maxApparentRatio > MATASSA_APPARENT_RATIO_THRESHOLD) {
        const roundedRatio = roundTo(maxApparentRatio, 2);
        anomalySet.add('ANOMALY_MATASSA_MULTIPLIER');
        anomalyDetails.push({
          code: 'ANOMALY_MATASSA_MULTIPLIER',
          severity: 'critical',
          listCode: matassaSourceList,
          apparentRatio: roundedRatio,
          armoltip: unitMultiplier,
          message: `Rapporto apparente ×${roundedRatio} (> ×${MATASSA_APPARENT_RATIO_THRESHOLD}) su ${matassaSourceList}: verificare divisione multiplo matassa/confezione (UM1=${unit1}, UM2=${unit2 ?? '-'}, armoltip=${unitMultiplier})`,
        });
      } else if (inversePackRatio > MATASSA_APPARENT_RATIO_THRESHOLD) {
        const roundedInv = roundTo(inversePackRatio, 2);
        anomalySet.add('ANOMALY_MATASSA_MULTIPLIER');
        anomalyDetails.push({
          code: 'ANOMALY_MATASSA_MULTIPLIER',
          severity: 'critical',
          listCode: 'B2B',
          apparentRatio: roundedInv,
          armoltip: unitMultiplier,
          message: `Costo apparente moltiplicato ×${roundedInv} (> ×${MATASSA_APPARENT_RATIO_THRESHOLD}): verificare se il costo fornitore è riferito alla matassa/confezione (armoltip=${unitMultiplier})`,
        });
      }
    }

    // 3B. `BLOCKED_UNDERCOST`: B2B post sconto massimo `50%+10%` (`× 0.45`) sotto costo netto / margine minimo
    const existingB2bVal = engineEval.existingPrices.B2B;
    const finalB2bVal = engineEval.finalPrices.B2B;
    const existingIsBelowRawCost =
      effectiveCost > 0 &&
      existingB2bVal !== null &&
      existingB2bVal > 0 &&
      roundTo(existingB2bVal * B2B_MAX_DISCOUNT_RETENTION, 5) < roundTo(effectiveCost, 5);
    const finalIsBelowSafeMargin =
      effectiveCost > 0 &&
      finalB2bVal > 0 &&
      roundTo(finalB2bVal * B2B_MAX_DISCOUNT_RETENTION, 5) <=
        roundTo(effectiveCost * (1 + engineEval.ruleApplied.minNetMarginB2b), 5);

    if (
      engineEval.hasBlockedUndercost ||
      existingIsBelowRawCost ||
      finalIsBelowSafeMargin
    ) {
      anomalySet.add('BLOCKED_UNDERCOST');
      const refPrice = finalB2bVal > 0 ? finalB2bVal : existingB2bVal ?? 0;
      const netRealized = roundTo(refPrice * B2B_MAX_DISCOUNT_RETENTION, 4);
      anomalyDetails.push({
        code: 'BLOCKED_UNDERCOST',
        severity: 'critical',
        listCode: 'B2B',
        message: existingIsBelowRawCost
          ? `Prezzo B2B attuale sottocosto post 50%+10%: ${existingB2bVal}€ × 0,45 = ${roundTo((existingB2bVal ?? 0) * B2B_MAX_DISCOUNT_RETENTION, 4)}€ < costo netto ${roundTo(effectiveCost, 4)}€`
          : `Listino B2B (${refPrice}€ × 0,45 = ${netRealized}€) sotto la soglia minima anti-sottocosto per costo ${roundTo(effectiveCost, 4)}€`,
      });
    }

    // 3C. `QUARANTINE_JUMP`: sbalzo > ±20% rispetto al listino attivo
    const quarantineLists = normalizedTargetLists.filter(
      (code) => engineEval.evaluations[code].action === 'QUARANTINE_JUMP'
    );
    if (quarantineLists.length > 0) {
      anomalySet.add('QUARANTINE_JUMP');
      const primaryQ = engineEval.evaluations[quarantineLists[0]];
      const pctStr =
        primaryQ.deltaPct !== null
          ? `${primaryQ.deltaPct >= 0 ? '+' : ''}${roundTo(primaryQ.deltaPct * 100, 1)}%`
          : '>20%';
      anomalyDetails.push({
        code: 'QUARANTINE_JUMP',
        severity: 'warning',
        listCode: quarantineLists.join(','),
        message: `Sbalzo prezzo ${pctStr} (> ±20%) su [${quarantineLists.join(', ')}] — Messo in quarantena per verifica umana`,
      });
    }

    // 3D. `MISSING_ZUCCHETTI_B2B`: articolo privo di riga listino `B2B` esplicita attiva su Zucchetti
    if (!hasExplicitZucchettiB2b) {
      anomalySet.add('MISSING_ZUCCHETTI_B2B');
      anomalyDetails.push({
        code: 'MISSING_ZUCCHETTI_B2B',
        severity: 'info',
        listCode: 'B2B',
        message:
          'Listino B2B esplicito non presente su Zucchetti (oggi gestito solo tramite fallback o assente)',
      });
    }

    const anomalies = Array.from(anomalySet);

    // Costruzione oggetto dettagliato `priceActions` per ogni listino
    const priceActions = {} as Record<ZucchettiSalesPriceListCode, CatalogSimulatedListAction>;
    for (const listCode of [
      'B2B',
      'LVE',
      'ARC',
      'SRAP',
      'VAELK',
      'isi',
      'nous',
      'LISPR',
    ] as const) {
      const ev: SingleListPriceEvaluation = engineEval.evaluations[listCode];
      const deltaAmount =
        ev.existingPrice !== null
          ? roundTo(ev.calculatedPrice - ev.existingPrice, 4)
          : roundTo(ev.calculatedPrice, 4);
      const deltaPct =
        ev.deltaPct !== null ? roundTo(ev.deltaPct * 100, 2) : null;

      priceActions[listCode] = {
        listCode,
        action: ev.action,
        statusLabel:
          ev.action === 'SKIP_HIGHER_EXISTING'
            ? CATALOG_ACTION_STATUS_LABELS.SKIP_HIGHER_EXISTING
            : CATALOG_ACTION_STATUS_LABELS[ev.action],
        existingPrice: ev.existingPrice,
        calculatedPrice: ev.calculatedPrice,
        proposedPrice: ev.proposedPrice,
        finalPrice: ev.finalPrice,
        deltaAmount,
        deltaAbs: roundTo(ev.deltaAbs, 4),
        deltaPct,
        deltaPctFraction: ev.deltaPct,
        multiplierApplied: ev.multiplierApplied,
        shouldWriteErp: ev.shouldWriteErp,
        cprownum: cprownumByList[listCode] ?? null,
        guardrailsTriggered: ev.guardrailsTriggered,
        warnings: ev.warnings,
        reason:
          ev.action === 'SKIP_HIGHER_EXISTING'
            ? SKIP_HIGHER_EXISTING_REASON
            : ev.reason,
      };
    }

    const primaryListCode = normalizedTargetLists.includes('B2B')
      ? 'B2B'
      : normalizedTargetLists[0];
    const primaryStatus: PriceEvaluationAction = priceActions[primaryListCode].action;
    const statusLabel = CATALOG_ACTION_STATUS_LABELS[primaryStatus];

    const isUpgradeRow =
      engineEval.hasAnyErpWrite ||
      primaryStatus === 'UPDATE' ||
      primaryStatus === 'INSERT';

    // `onlyAnomalies`: filtra sulle anomalie critiche/operative (`MATASSA`, `UNDERCOST`, `QUARANTINE`, o warning B2B>Retail);
    // se non ci sono altre anomalie ma manca `B2B` su categoria a rincaro maggiorato, include anche quelle.
    const hasActionableAnomaly =
      anomalySet.has('ANOMALY_MATASSA_MULTIPLIER') ||
      anomalySet.has('BLOCKED_UNDERCOST') ||
      anomalySet.has('QUARANTINE_JUMP') ||
      engineEval.hasB2bAboveRetailWarning ||
      (anomalySet.has('MISSING_ZUCCHETTI_B2B') && isHigherMarkupB2b);

    // Aggiornamento contatori globali sugli articoli valutati (prima di `onlyAnomalies`/`onlyUpgrades`? No: dopo i filtri richiesta!)
    totalEvaluated++;

    if (onlyAnomalies && !hasActionableAnomaly) {
      continue;
    }
    if (onlyUpgrades && !isUpgradeRow) {
      continue;
    }

    // Statistiche di riepilogo sul set filtrato
    switch (primaryStatus) {
      case 'SKIP_HIGHER_EXISTING':
        skipHigherExistingCount++;
        break;
      case 'UPDATE':
        updateCount++;
        break;
      case 'INSERT':
        insertCount++;
        break;
      case 'QUARANTINE_JUMP':
        quarantineCount++;
        break;
      case 'BLOCKED_UNDERCOST':
        blockedUndercostCount++;
        break;
      case 'LOCKED':
        lockedCount++;
        break;
      case 'NOISE_SKIP':
        noiseSkipCount++;
        break;
    }

    if (anomalySet.has('ANOMALY_MATASSA_MULTIPLIER')) anomalyMatassaCount++;
    if (anomalySet.has('MISSING_ZUCCHETTI_B2B')) missingZucchettiB2bCount++;
    if (isHigherMarkupB2b) higherMarkupSkusCount++;
    if (engineEval.hasAnyErpWrite) withErpWritesCount++;

    // Calcolo opzionale prezzi confezione/matassa (`arunmis2`) per doppia visualizzazione UI (Sez. 2.4.1)
    let packFinalPrices: Partial<Record<ZucchettiSalesPriceListCode, number>> | null = null;
    if (unit2 !== null && unitMultiplier > 1) {
      packFinalPrices = {};
      for (const lc of normalizedTargetLists) {
        packFinalPrices[lc] = roundTo(engineEval.finalPrices[lc] * unitMultiplier, 2);
      }
    }

    const stockPr =
      vqr?.warehouses.PR?.availableStock ??
      (typeof dbProduct?.stock === 'number' ? dbProduct.stock : 0);
    const stockEk =
      vqr?.warehouses.EK?.availableStock ??
      (typeof dbProduct?.stockEk === 'number'
        ? dbProduct.stockEk
        : typeof elmark?.stockEk === 'number'
          ? elmark.stockEk
          : 0);

    matchedRows.push({
      sku,
      zucchettiCode: cleanTrim(vqr?.arcodart ?? dbProduct?.zucchettiCode) || null,
      elmarkCode,
      title,
      name: title,
      originalName,
      brand: brandCodeRaw || null,
      groupCode: groupCodeRaw || null,
      familyCode: familyCodeRaw || null,
      categoryCode: categoryCodeRaw || null,
      groupName: groupCodeRaw ? groupNames?.[groupCodeRaw] ?? groupCodeRaw : null,
      familyName: familyCodeRaw ? familyNames?.[familyCodeRaw] ?? familyCodeRaw : null,
      categoryName: categoryCodeRaw ? categoryNames?.[categoryCodeRaw] ?? categoryCodeRaw : null,
      unit: unit1,
      unit2,
      unitMultiplier,
      arcodric,
      maxCprownum: vqr?.maxCprownum ?? 0,
      stockPr,
      stockEk,
      isFlashPromoLock,
      isB2bDisabledSku: B2B_DISABLED_SKUS_UPPER.has(skuUpper),
      hasExplicitZucchettiB2b,

      effectiveCost: roundTo(effectiveCost, 5),
      costSource: costInfo.costSource,
      elmarkLiveCost: costInfo.elmarkLiveCost,
      zucchettiActiveCost: costInfo.zucchettiActiveCost,

      ruleApplied: {
        ruleId: engineEval.ruleApplied.ruleId,
        name: engineEval.ruleApplied.name,
        scopeType: engineEval.ruleApplied.scopeType,
        underlyingScopeType: engineEval.ruleApplied.underlyingScopeType,
        matchedLevel: engineEval.ruleApplied.matchedLevel,
        kB2b: engineEval.ruleApplied.kB2b,
        kLve: engineEval.ruleApplied.kLve,
        kArc: engineEval.ruleApplied.kArc,
        kSrap: engineEval.ruleApplied.kSrap,
        kVaelk: engineEval.ruleApplied.kVaelk,
        kIsi: engineEval.ruleApplied.kIsi,
        kNous: engineEval.ruleApplied.kNous,
        kLispr: engineEval.ruleApplied.kLispr,
        zucchettiClassCode: engineEval.ruleApplied.zucchettiClassCode,
        minNetMarginB2b: engineEval.ruleApplied.minNetMarginB2b,
        isHigherMarkupB2b,
      },

      existingPrices: engineEval.existingPrices,
      calculatedPrices: engineEval.calculatedPrices,
      finalPrices: engineEval.finalPrices,
      priceActions,
      actionCodes: engineEval.priceActions,
      packFinalPrices,

      status: primaryStatus,
      primaryAction: primaryStatus,
      statusLabel,
      isLocked: engineEval.ruleApplied.isSkuLocked,
      lockedLists: engineEval.ruleApplied.lockedLists,
      lockReason: engineEval.ruleApplied.lockReason,
      shouldWriteErp: engineEval.hasAnyErpWrite,
      listsToWriteErp: engineEval.listsToWriteErp,

      anomalies,
      anomalyDetails,
      guardrailsTriggered: engineEval.guardrailsTriggered,
      warnings: engineEval.warnings,
    });
  }

  const safeOffset =
    params.offset !== undefined && Number.isFinite(params.offset) && params.offset > 0
      ? Math.trunc(params.offset)
      : 0;
  const safeLimit =
    params.limit !== undefined && Number.isFinite(params.limit) && params.limit > 0
      ? Math.trunc(params.limit)
      : matchedRows.length;

  const paginatedRows = matchedRows.slice(safeOffset, safeOffset + safeLimit);

  return {
    summary: {
      totalCatalogCandidates,
      totalEvaluated,
      totalMatchingFilters: matchedRows.length,
      totalReturned: paginatedRows.length,
      skipHigherExistingCount,
      updateCount,
      insertCount,
      quarantineCount,
      blockedUndercostCount,
      lockedCount,
      noiseSkipCount,
      anomalyMatassaCount,
      missingZucchettiB2bCount,
      higherMarkupSkusCount,
      withErpWritesCount,
    },
    rows: paginatedRows,
  };
}

// ============================================================================
// 2. Rilevatore Categorie Zucchetti Non Mappate (`detectUnmappedZucchettiCategories`)
// ============================================================================

/**
 * Analizza i prodotti DB, le righe `zzna_art_sal` o le combinazioni `groupBy` del catalogo
 * ed elenca tutte le combinazioni `groupCode | familyCode | categoryCode` che non hanno
 * alcuna regola specifica (`EXACT_PATH`, `CATEGORY_CODE`, `GROUP_FAMILY` o `GROUP`)
 * e cadono quindi esclusivamente sul `GLOBAL_DEFAULT`, con conteggio esatto degli SKU unici.
 * Usato dalla UI per accendere il badge `⚠️ Categorie da verificare`.
 */
export function detectUnmappedZucchettiCategories(
  productsOrVqrRows: ReadonlyArray<TaxonomyProbeItemInput> | null | undefined,
  rules?: ReadonlyArray<MarkupRuleRecord> | null,
  options?: DetectUnmappedCategoriesOptions
): UnmappedZucchettiCategoryItem[] {
  if (!productsOrVqrRows || productsOrVqrRows.length === 0) {
    return [];
  }

  const maxSamples = Math.max(1, Math.trunc(options?.maxSampleSkus ?? 5));

  // Se `rules` è `null`/`undefined`, usa la matrice ufficiale built-in;
  // se `rules` è un array esplicito, valuta strettamente rispetto alle regole attive fornite
  // (con il solo `BUILT_IN_GLOBAL_DEFAULT_RULE` come ancora di livello 5c se `rules` non lo include).
  let rulesForProbe: ReadonlyArray<MarkupRuleRecord>;
  if (rules === null || rules === undefined) {
    rulesForProbe = BUILT_IN_OFFICIAL_MARKUP_RULES;
  } else {
    const activeProvided = rules.filter((r) => r && r.isActive !== false);
    const hasGlobal = activeProvided.some(
      (r) => cleanCodeUpper(r.scopeType) === 'GLOBAL_DEFAULT'
    );
    rulesForProbe = hasGlobal
      ? activeProvided
      : [...activeProvided, BUILT_IN_GLOBAL_DEFAULT_RULE];
  }

  interface ComboBucket {
    groupCode: string | null;
    familyCode: string | null;
    categoryCode: string | null;
    seenSkus: Set<string>;
    aggregatedCountWithoutSku: number;
    sampleSkus: string[];
  }

  const buckets = new Map<string, ComboBucket>();

  for (const item of productsOrVqrRows) {
    if (!item) continue;

    const g = cleanCodeUpper(
      item.groupCode ?? item.productGroup ?? item.argrumer ?? item.argruppo
    );
    const f = cleanCodeUpper(
      item.familyCode ?? item.family ?? item.arcodfam ?? item.arfamigl
    );
    const c = cleanCodeUpper(
      item.categoryCode ?? item.category ?? item.arcatomo ?? item.arcatego
    );

    if (!g && !f && !c && !options?.includeEmptyTaxonomy) {
      continue;
    }

    const pathKey = `${g}|${f}|${c}`;
    let bucket = buckets.get(pathKey);
    if (!bucket) {
      bucket = {
        groupCode: g || null,
        familyCode: f || null,
        categoryCode: c || null,
        seenSkus: new Set<string>(),
        aggregatedCountWithoutSku: 0,
        sampleSkus: [],
      };
      buckets.set(pathKey, bucket);
    }

    const rawSku = cleanTrim(item.sku ?? item.arcodar2 ?? item.arcodart);
    if (rawSku) {
      const skuUpper = rawSku.toUpperCase();
      if (!bucket.seenSkus.has(skuUpper)) {
        bucket.seenSkus.add(skuUpper);
        if (bucket.sampleSkus.length < maxSamples) {
          bucket.sampleSkus.push(rawSku);
        }
      }
    } else {
      const explicitCount =
        toPositiveNumber(item.skuCount) ??
        toPositiveNumber(item.count) ??
        toPositiveNumber(item._count?._all) ??
        1;
      bucket.aggregatedCountWithoutSku += Math.trunc(explicitCount);
    }
  }

  const unmapped: UnmappedZucchettiCategoryItem[] = [];

  for (const [pathKey, bucket] of buckets.entries()) {
    const skuCount = bucket.seenSkus.size + bucket.aggregatedCountWithoutSku;
    if (skuCount <= 0) continue;

    const probeResolved = resolveMarkupRule(
      {
        sku: '__TAXONOMY_PROBE__',
        groupCode: bucket.groupCode,
        familyCode: bucket.familyCode,
        categoryCode: bucket.categoryCode,
        brandCode: null,
        supplierCode: null,
        arcodric: null,
      },
      rulesForProbe,
      [],
      { includeBuiltInFallbackRules: false }
    );

    if (probeResolved.underlyingScopeType === 'GLOBAL_DEFAULT') {
      const gCode = bucket.groupCode;
      const fCode = bucket.familyCode;
      const cCode = bucket.categoryCode;
      const parts = [gCode || '—', fCode || '—', cCode || '—'];

      unmapped.push({
        pathKey,
        displayPath: parts.join(' > '),
        groupCode: gCode,
        familyCode: fCode,
        categoryCode: cCode,
        groupName: gCode ? options?.groupNames?.[gCode] ?? gCode : null,
        familyName: fCode ? options?.familyNames?.[fCode] ?? fCode : null,
        categoryName: cCode ? options?.categoryNames?.[cCode] ?? cCode : null,
        skuCount,
        sampleSkus: bucket.sampleSkus,
        fallbackScopeType: 'GLOBAL_DEFAULT',
        fallbackKB2b: probeResolved.kB2b,
        fallbackKLve: probeResolved.kLve,
        badgeLabel: UNMAPPED_CATEGORY_BADGE_LABEL,
      });
    }
  }

  unmapped.sort(
    (a, b) => b.skuCount - a.skuCount || a.pathKey.localeCompare(b.pathKey)
  );

  return unmapped;
}
