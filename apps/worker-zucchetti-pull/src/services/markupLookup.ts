import { logger } from '@archelia/core';
import { prisma } from '@archelia/database';
import {
  resolveMarkupRule,
  isZucchettiPriceRowActive,
  getTodayRomeIsoDate,
  type ArticleMarkupContext,
  type MarkupRuleRecord,
  type ResolvedMarkupRule,
  type SkuPriceLockRecord,
} from '@archelia/zucchetti';

export interface ElmarkDualKeyEntry {
  sku?: string | null;
  elmarkCode?: string | null;
  discardedSku?: string | null;
  purchasePrice?: number | null;
  lastSyncedPurchasePrice?: number | null;
}

export interface UnitPriceAndCostSources {
  /** Prezzi di vendita attivi oggi (scaglione base `liquanti === 0`, espressi in `arunmis1`) */
  unitArc?: number;
  unitVaelk?: number;
  unitLve?: number;
  unitB2b?: number;
  /** Prezzi/costi d'acquisto attivi oggi (`today BETWEEN lidatatt AND lidatdis`, `liquanti === 0`) */
  unitNett?: number;
  unitElk?: number;
  unitGbt?: number;
  unitMap?: number;
  unitIsi?: number;
  /** Ultimo costo d'acquisto a magazzino (`slvaluca`, prioritizzato su magazzino fiscale `PR`) */
  unitSlvaluca?: number;
  /** Costo d'acquisto fallback da `ElmarkProcessedProduct` (solo se assenti fonti ERP dirette) */
  elmarkFallbackUnitCost?: number;
}

export interface ExistingDbProductSnapshot {
  barcode?: string | null;
  price?: number | null;
  priceList?: string | null;
  priceB2b?: number | null;
  priceListB2b?: string | null;
  isFlashPromoLock?: boolean | null;
  productGroup?: string | null;
  family?: string | null;
  category?: string | null;
  brand?: string | null;
}

export interface ResolveSyncedPricesInput {
  article: ArticleMarkupContext & {
    arunmis2?: string | null;
    armoltip?: string | number | null;
  };
  sources: UnitPriceAndCostSources;
  lookup: MarkupRegistryLookup;
  existingDbProduct?: ExistingDbProductSnapshot | null;
  /**
   * Nel sync differenziale (`syncPricing`), se la riga `B2B` non era nel delta `pcpupdtms`
   * ma sul DB era già salvato un `priceListB2b === 'B2B'` esplicito, lo proteggiamo dal ribasso.
   */
  preserveExistingExplicitDbB2b?: boolean;
}

export interface ResolvedSyncedPricesResult {
  price: number;
  priceList: string | null;
  priceB2b: number;
  priceListB2b: string | null;
  unitCost: number;
  costSource: string | null;
  kB2b: number;
  effectiveMoltip: number;
  rule: ResolvedMarkupRule;
  isB2bLocked: boolean;
  isRetailLocked: boolean;
}

export interface MarkupRegistryLookup {
  readonly rulesCount: number;
  readonly locksCount: number;
  readonly discardedSkusCount: number;
  readonly todayIso: string;
  isDiscardedSku(sku?: string | null): boolean;
  getElmarkPurchaseCost(sku?: string | null): number;
  resolveForArticle(article: ArticleMarkupContext): ResolvedMarkupRule;
}

function normKey(val?: string | null): string {
  if (!val) return '';
  return String(val).trim().toUpperCase();
}

function roundTo(val: number, decimals: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round((val + Number.EPSILON) * factor) / factor;
}

export function formatRegistryPriceListTag(kB2b: number): string {
  const cleanK = Number(kB2b.toFixed(2));
  return `REGISTRY_X${cleanK}`;
}

/**
 * Verifica che una riga listino di `zzna_art_sal` sia:
 * 1) sullo scaglione base unitario (`liquanti === 0`, ignorando scaglioni volume es. 50/100 pz);
 * 2) attiva alla data odierna (`todayIso >= lidatatt && todayIso <= lidatdis`),
 *    così le vecchie righe `nett` o `B2B` scadute (es. 2025) non sporcano mai né costi né listini.
 */
export function isActiveBaseTierPriceRow(
  row: {
    lidatatt?: string | null;
    lidatdis?: string | null;
    liquanti?: string | number | null;
  },
  todayIso: string = getTodayRomeIsoDate()
): boolean {
  const rawQty = row.liquanti;
  if (rawQty !== null && rawQty !== undefined && String(rawQty).trim() !== '') {
    const qty = typeof rawQty === 'number' ? rawQty : parseFloat(String(rawQty).replace(',', '.'));
    if (Number.isFinite(qty) && qty > 0) {
      return false;
    }
  }
  return isZucchettiPriceRowActive(row.lidatatt ?? null, row.lidatdis ?? null, todayIso);
}

/**
 * Costruisce un indice ad alte prestazioni in memoria per:
 * - regole `ZucchettiPriceListRule` (con fallback built-in alle 50 regole ufficiali Archelia OS),
 * - blocchi `ZucchettiSkuPriceLock` (indicizzati sia su `sku` sia su `elmarkCode` — Regola 2 `AGENTS.md`),
 * - prodotti Elmark scartati e costi d'acquisto Elmark (doppia chiave `sku` + `elmarkCode`).
 */
export function buildMarkupRegistryLookup(params: {
  rules?: ReadonlyArray<MarkupRuleRecord> | null;
  locks?: ReadonlyArray<SkuPriceLockRecord> | null;
  elmarkProducts?: ReadonlyArray<ElmarkDualKeyEntry> | null;
  todayIso?: string;
}): MarkupRegistryLookup {
  const todayIso = params.todayIso || getTodayRomeIsoDate();
  const activeRules = (params.rules ?? []).filter((r) => r && r.isActive !== false);
  const rawLocks = (params.locks ?? []).filter((l) => l && l.isActive !== false);
  const elmarkProducts = params.elmarkProducts ?? [];

  const discardedSkusUpper = new Set<string>();
  const elmarkCostByKey = new Map<string, number>();
  const twinKeyMap = new Map<string, string>();

  // Regola Critica AGENTS.md #2: registrare SEMPRE entrambe le chiavi (`ep.sku` ed `ep.elmarkCode`)
  for (const ep of elmarkProducts) {
    const skuNorm = normKey(ep.sku);
    const elmNorm = normKey(ep.elmarkCode);
    const discNorm = normKey(ep.discardedSku);

    if (discNorm) {
      discardedSkusUpper.add(discNorm);
    }

    if (skuNorm && elmNorm && skuNorm !== elmNorm) {
      twinKeyMap.set(skuNorm, elmNorm);
      twinKeyMap.set(elmNorm, skuNorm);
    }

    const bestElmCost =
      ep.lastSyncedPurchasePrice && ep.lastSyncedPurchasePrice > 0
        ? ep.lastSyncedPurchasePrice
        : ep.purchasePrice && ep.purchasePrice > 0
          ? ep.purchasePrice
          : 0;

    if (bestElmCost > 0) {
      if (skuNorm) elmarkCostByKey.set(skuNorm, bestElmCost);
      if (elmNorm) elmarkCostByKey.set(elmNorm, bestElmCost);
    }
  }

  // Indicizza gli SKU Price Lock sia per chiave diretta sia per eventuale codice gemello Elmark
  const lockBySkuUpper = new Map<string, SkuPriceLockRecord>();
  for (const lock of rawLocks) {
    const k = normKey(lock.sku);
    if (!k) continue;
    lockBySkuUpper.set(k, lock);
    const twin = twinKeyMap.get(k);
    if (twin && !lockBySkuUpper.has(twin)) {
      lockBySkuUpper.set(twin, { ...lock, sku: twin });
    }
  }

  // Cache per combinazione tassonomica (Livelli 2..5) quando lo SKU non ha Price Lock dedicato
  const taxonomyRuleCache = new Map<string, ResolvedMarkupRule>();

  const resolveForArticle = (article: ArticleMarkupContext): ResolvedMarkupRule => {
    const skuNorm = normKey(article.sku);
    const matchedLock = skuNorm ? lockBySkuUpper.get(skuNorm) : undefined;

    if (matchedLock) {
      return resolveMarkupRule(
        article,
        activeRules,
        [{ ...matchedLock, sku: article.sku }],
        { includeBuiltInFallbackRules: true }
      );
    }

    const g = normKey(article.groupCode ?? article.productGroup ?? article.argruppo);
    const f = normKey(article.familyCode ?? article.family ?? article.arfamigl);
    const c = normKey(article.categoryCode ?? article.category ?? article.arcatego);
    const b = normKey(article.brandCode ?? article.brand ?? article.armarca);
    const s = normKey(article.supplierCode);
    const ric = article.arcodric !== null && article.arcodric !== undefined ? String(article.arcodric).trim() : '';
    const cacheKey = `${g}|${f}|${c}|${b}|${s}|${ric}`;

    const cached = taxonomyRuleCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const resolved = resolveMarkupRule(article, activeRules, [], {
      includeBuiltInFallbackRules: true,
    });
    taxonomyRuleCache.set(cacheKey, resolved);
    return resolved;
  };

  return {
    rulesCount: activeRules.length,
    locksCount: rawLocks.length,
    discardedSkusCount: discardedSkusUpper.size,
    todayIso,
    isDiscardedSku(sku?: string | null): boolean {
      const k = normKey(sku);
      return k !== '' && discardedSkusUpper.has(k);
    },
    getElmarkPurchaseCost(sku?: string | null): number {
      const k = normKey(sku);
      if (!k) return 0;
      return elmarkCostByKey.get(k) ?? 0;
    },
    resolveForArticle,
  };
}

/**
 * Carica in batch dal DB `v2-development` tutte le regole attive del Registro dei Ricarichi,
 * tutti i Price Lock SKU attivi e la mappa dual-key `ElmarkProcessedProduct`.
 */
export async function loadMarkupRegistryContext(): Promise<MarkupRegistryLookup> {
  const [rules, locks, elmarkProducts] = await Promise.all([
    prisma.zucchettiPriceListRule.findMany({
      where: { isActive: true },
      orderBy: { priority: 'desc' },
    }),
    prisma.zucchettiSkuPriceLock.findMany({
      where: { isActive: true },
    }),
    prisma.elmarkProcessedProduct.findMany({
      select: {
        sku: true,
        elmarkCode: true,
        discardedSku: true,
        purchasePrice: true,
        lastSyncedPurchasePrice: true,
      },
    }),
  ]);

  const lookup = buildMarkupRegistryLookup({
    rules,
    locks,
    elmarkProducts,
  });

  logger.info(
    {
      module: 'worker-zucchetti-pull',
      activeRules: lookup.rulesCount,
      activeLocks: lookup.locksCount,
      discardedSkus: lookup.discardedSkusCount,
      todayIso: lookup.todayIso,
    },
    `📐 Registro Ricarichi caricato: ${lookup.rulesCount} regole attive, ${lookup.locksCount} SKU lock attivi`
  );

  return lookup;
}

/**
 * Determina il miglior costo netto unitario (`arunmis1`) attivo per l'articolo,
 * ignorando qualsiasi vecchia riga scaduta (già filtrata a monte da `isActiveBaseTierPriceRow`).
 */
export function computeEffectiveUnitCost(
  sources: UnitPriceAndCostSources,
  rule: ResolvedMarkupRule
): { unitCost: number; costSource: string | null } {
  if (sources.unitNett && sources.unitNett > 0) {
    return { unitCost: sources.unitNett, costSource: 'nett' };
  }
  if (sources.unitElk && sources.unitElk > 0) {
    return { unitCost: sources.unitElk, costSource: 'ELK' };
  }
  if (sources.unitGbt && sources.unitGbt > 0) {
    return { unitCost: sources.unitGbt, costSource: 'GBT' };
  }
  if (sources.unitMap && sources.unitMap > 0) {
    return { unitCost: sources.unitMap, costSource: 'map' };
  }
  if (sources.unitSlvaluca && sources.unitSlvaluca > 0) {
    return { unitCost: sources.unitSlvaluca, costSource: 'slvaluca' };
  }
  if (sources.unitIsi && sources.unitIsi > 0) {
    const kIsi = rule.kIsi > 0 ? rule.kIsi : 1.2;
    return { unitCost: roundTo(sources.unitIsi / kIsi, 5), costSource: 'isi' };
  }
  if (sources.unitVaelk && sources.unitVaelk > 0) {
    const kVaelk = rule.kVaelk > 0 ? rule.kVaelk : 3.5;
    return { unitCost: roundTo(sources.unitVaelk / kVaelk, 5), costSource: 'VAELK' };
  }
  if (sources.elmarkFallbackUnitCost && sources.elmarkFallbackUnitCost > 0) {
    return { unitCost: sources.elmarkFallbackUnitCost, costSource: 'ELMARK_DB' };
  }
  return { unitCost: 0, costSource: null };
}

/**
 * Calcola i prezzi finali E-Commerce (`price`) e B2B (`priceB2b`) per un articolo durante il sync Zucchetti:
 * - Applica dinamicamente il moltiplicatore `kB2b` del Registro dei Ricarichi di Archelia OS (`3.50`, `3.20`, `3.00`, ...);
 * - Rispetta sempre i `ZucchettiSkuPriceLock` (e `isFlashPromoLock` sul Retail);
 * - Rispetta rigorosamente la **Regola Solo al Rialzo** rispetto al listino `B2B` esplicito attivo su Zucchetti
 *   (`Math.max(activeZucchettiB2b ?? 0, calculatedB2b)` senza mai abbassare un listino `B2B` già più alto).
 */
export function resolveSyncedArticlePrices(
  input: ResolveSyncedPricesInput
): ResolvedSyncedPricesResult {
  const { article, sources, lookup, existingDbProduct, preserveExistingExplicitDbB2b } = input;

  const mergedContext: ArticleMarkupContext = {
    sku: article.sku,
    groupCode: article.groupCode ?? article.productGroup ?? existingDbProduct?.productGroup ?? null,
    familyCode: article.familyCode ?? article.family ?? existingDbProduct?.family ?? null,
    categoryCode: article.categoryCode ?? article.category ?? existingDbProduct?.category ?? null,
    brandCode: article.brandCode ?? article.brand ?? existingDbProduct?.brand ?? null,
    supplierCode: article.supplierCode ?? null,
    arcodric: article.arcodric ?? null,
  };

  const rule = lookup.resolveForArticle(mergedContext);

  const rawMoltip =
    article.armoltip !== null && article.armoltip !== undefined
      ? parseFloat(String(article.armoltip))
      : 1;
  const moltip = Number.isFinite(rawMoltip) && rawMoltip > 0 ? rawMoltip : 1;
  const hasUm2 = Boolean(article.arunmis2 && String(article.arunmis2).trim() !== '');
  const effectiveMoltip = hasUm2 && moltip !== 1 ? moltip : 1;

  const scalePrice = (unitVal: number): number => {
    if (!Number.isFinite(unitVal) || unitVal <= 0) return 0;
    return effectiveMoltip !== 1
      ? roundTo(unitVal * effectiveMoltip, 2)
      : roundTo(unitVal, 5);
  };

  // 1. Prezzo Retail E-Commerce (`ARC` / `VAELK`)
  let unitRetail = 0;
  let retailList: string | null = null;
  if ((sources.unitArc ?? 0) > 0) {
    unitRetail = sources.unitArc!;
    retailList = 'ARC';
  }
  if ((sources.unitVaelk ?? 0) > unitRetail) {
    unitRetail = sources.unitVaelk!;
    retailList = 'VAELK';
  }

  let finalRetailPrice = scalePrice(unitRetail);
  let finalRetailPriceList = retailList;

  const isRetailLocked = Boolean(
    existingDbProduct?.isFlashPromoLock ||
      (rule.isSkuLocked &&
        (rule.lockedLists.includes('ARC') ||
          rule.lockedLists.includes('VAELK') ||
          rule.lockedLists.includes('LVE')))
  );

  if (isRetailLocked && existingDbProduct?.price && existingDbProduct.price > 0) {
    finalRetailPrice = existingDbProduct.price;
    finalRetailPriceList = existingDbProduct.priceList ?? retailList ?? 'LOCKED';
  }

  // 2. Costo Netto Base (`costoBase`) e Prezzo B2B Calcolato dal Registro Ricarichi (`costoBase * kB2b`)
  const elmarkRawCost = lookup.getElmarkPurchaseCost(article.sku);
  const elmarkNormalizedUnitCost =
    elmarkRawCost > 0 && effectiveMoltip === 1 ? elmarkRawCost : 0;

  const { unitCost, costSource } = computeEffectiveUnitCost(
    {
      ...sources,
      elmarkFallbackUnitCost: sources.elmarkFallbackUnitCost ?? elmarkNormalizedUnitCost,
    },
    rule
  );

  const scaledActiveZucchettiB2b = scalePrice(sources.unitB2b ?? 0);

  let scaledCalculatedB2b = 0;
  if (unitCost > 0) {
    scaledCalculatedB2b = scalePrice(unitCost * rule.kB2b);
  } else if (scaledActiveZucchettiB2b <= 0) {
    // Fallback solo per eventuali articoli storici con solo LVE o ARC e nessun costo registrato
    if ((sources.unitLve ?? 0) > 0) {
      const kLve = rule.kLve > 0 ? rule.kLve : 3.0;
      scaledCalculatedB2b = scalePrice((sources.unitLve! / kLve) * rule.kB2b);
    } else if ((sources.unitArc ?? 0) > 0) {
      const inferredLve = sources.unitArc! / 1.22;
      const kLve = rule.kLve > 0 ? rule.kLve : 3.0;
      scaledCalculatedB2b = scalePrice((inferredLve / kLve) * rule.kB2b);
    }
  }

  // 3. Verifica Livello 1: `ZucchettiSkuPriceLock` sul listino `B2B`
  const isB2bLocked = Boolean(rule.isSkuLocked && rule.lockedLists.includes('B2B'));
  if (isB2bLocked) {
    if (existingDbProduct?.priceB2b && existingDbProduct.priceB2b > 0) {
      return {
        price: finalRetailPrice,
        priceList: finalRetailPriceList,
        priceB2b: existingDbProduct.priceB2b,
        priceListB2b: existingDbProduct.priceListB2b || 'LOCKED',
        unitCost,
        costSource,
        kB2b: rule.kB2b,
        effectiveMoltip,
        rule,
        isB2bLocked: true,
        isRetailLocked,
      };
    }
    const initialLockedB2b =
      scaledActiveZucchettiB2b > 0 ? scaledActiveZucchettiB2b : scaledCalculatedB2b;
    return {
      price: finalRetailPrice,
      priceList: finalRetailPriceList,
      priceB2b: initialLockedB2b,
      priceListB2b: initialLockedB2b > 0 ? 'LOCKED' : null,
      unitCost,
      costSource,
      kB2b: rule.kB2b,
      effectiveMoltip,
      rule,
      isB2bLocked: true,
      isRetailLocked,
    };
  }

  // 4. Regola Tassativa "Solo al Rialzo" rispetto al prezzo B2B esplicito attivo Zucchetti
  const preservedExplicitDbB2b =
    preserveExistingExplicitDbB2b &&
    existingDbProduct?.priceListB2b === 'B2B' &&
    existingDbProduct.priceB2b &&
    existingDbProduct.priceB2b > 0
      ? existingDbProduct.priceB2b
      : 0;

  const effectiveExplicitB2b = Math.max(scaledActiveZucchettiB2b, preservedExplicitDbB2b);

  let finalPriceB2b = 0;
  let finalPriceListB2b: string | null = null;

  if (effectiveExplicitB2b > 0 && effectiveExplicitB2b >= scaledCalculatedB2b) {
    // Il listino B2B esplicito attivo su Zucchetti è già più alto o uguale: NON si abbassa mai!
    finalPriceB2b = effectiveExplicitB2b;
    finalPriceListB2b = 'B2B';
  } else if (scaledCalculatedB2b > 0) {
    finalPriceB2b = Math.max(effectiveExplicitB2b, scaledCalculatedB2b);
    finalPriceListB2b =
      unitCost > 0 ? formatRegistryPriceListTag(rule.kB2b) : 'LVE';
  } else if (effectiveExplicitB2b > 0) {
    finalPriceB2b = effectiveExplicitB2b;
    finalPriceListB2b = 'B2B';
  }

  return {
    price: finalRetailPrice,
    priceList: finalRetailPriceList,
    priceB2b: finalPriceB2b,
    priceListB2b: finalPriceListB2b,
    unitCost,
    costSource,
    kB2b: rule.kB2b,
    effectiveMoltip,
    rule,
    isB2bLocked: false,
    isRetailLocked,
  };
}

/**
 * Parametro di salvaguardia per singolo brand (Task S2 Piano Operativo 14/12/2026):
 * permette di alzare in 1 minuto il moltiplicatore minimo di un marchio se richiesto dal produttore.
 */
export const MIN_MULTIPLIER_BY_BRAND: Record<string, number> = {};

export interface PianoOperativoPriceResult {
  listPrice: number;
  multiplier: number;
  maxKitDiscountPct: number;
  minNetProfitPct: number;
}

/**
 * Calcola il prezzo di listino IVA inclusa con pavimento rigoroso >= +15,00% netto
 * dopo IVA 22%, PayPal 2,8% sull'incasso scontato e massimo sconto Kit previsto dalla fascia.
 */
export function computePianoOperativoListPrice(params: {
  effectiveCostEur: number;
  brandCode?: string | null;
  isSingoloMixReparto?: boolean;
}): PianoOperativoPriceResult {
  const cost = Number(params.effectiveCostEur || 0);
  if (!Number.isFinite(cost) || cost <= 0) {
    return { listPrice: 0, multiplier: 0, maxKitDiscountPct: 0, minNetProfitPct: 0 };
  }

  const brandKey = String(params.brandCode || '').trim().toUpperCase();
  const isMapamOrMix = brandKey === 'MM' || brandKey === 'MAPAM' || Boolean(params.isSingoloMixReparto);

  let baseMult = 1.62;
  let maxDiscount = 0.10;
  if (isMapamOrMix) {
    baseMult = 1.77;
    maxDiscount = 0.18;
  } else if (Math.round(cost * 1.65 * 100) / 100 <= 20.0) {
    baseMult = 1.71;
    maxDiscount = 0.15;
  } else if (Math.round(cost * 1.65 * 100) / 100 <= 40.0) {
    baseMult = 1.65;
    maxDiscount = 0.12;
  }

  const brandOverride = brandKey ? Number(MIN_MULTIPLIER_BY_BRAND[brandKey] || 0) : 0;
  const multiplier = Math.max(baseMult, brandOverride);

  // Micro-ceil centesimale per garantire utile netto post-sconto >= +15,00% senza scarti di arrotondamento
  let listPrice = Math.ceil(cost * multiplier * 100) / 100;
  const computeNetPct = (p: number) => {
    const disc = Math.round(p * (1 - maxDiscount) * 100) / 100;
    const paypal = Math.round(disc * 0.028 * 100) / 100;
    const net = disc / 1.22 - cost - paypal;
    return (net / cost) * 100;
  };

  while (computeNetPct(listPrice) < 15.0) {
    listPrice = Math.round((listPrice + 0.01) * 100) / 100;
  }

  return {
    listPrice,
    multiplier,
    maxKitDiscountPct: Math.round(maxDiscount * 100),
    minNetProfitPct: Math.round(computeNetPct(listPrice) * 100) / 100,
  };
}
