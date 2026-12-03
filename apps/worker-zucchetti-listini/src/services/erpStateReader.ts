import { prisma, type Product, type ElmarkProcessedProduct } from '@archelia/database';
import {
  vqrArtSalReader,
  type VqrAggregatedArticle,
  type VqrActivePriceInfo,
} from '@archelia/zucchetti';
import { workerLog } from './workerLogger.js';

export interface ResolvedErpArticleState {
  sku: string;
  vqrReachable: boolean;
  existsInVqr: boolean;
  groupCode: string;
  familyCode: string;
  categoryCode: string;
  brandCode: string;
  um1: string;
  um2: string;
  armoltip: number;
  arcodric: string;
  maxCprownum: number;
  /** Prezzi attivi su Zucchetti (o fallback DB normalizzato a UM1) */
  activePriceValues: Record<string, number>;
  /** Metadati completi riga attiva Zucchetti (`cprownum`, `lidatatt`, `lidatdis`, `tiers`) */
  activePricesMeta: Record<string, VqrActivePriceInfo>;
  /** Giacenza contabile attuale sul magazzino fiscale `PR` */
  stockPr: number;
  /** Ultimo costo netto d'acquisto noto (da VQR `nett`/`ELK`/`slvaluca` o fallback DB `Elmark`/`SupplierMap`) */
  bestKnownNetCost: number | null;
  isFlashPromoLock: boolean;
  dbProduct?: Product;
  dbElmark?: ElmarkProcessedProduct;
  vqrArticle?: VqrAggregatedArticle;
}

export interface ErpBatchReadResult {
  vqrReachable: boolean;
  vqrFallbackReason?: string;
  bySku: Map<string, ResolvedErpArticleState>;
}

const VQR_SNAPSHOT_CACHE_TTL_MS = 45_000;
const VQR_OFFLINE_CIRCUIT_TTL_MS = 20_000;

let cachedVqrByKey: {
  key: string;
  expiresAt: number;
  bySkuUpper: Map<string, VqrAggregatedArticle>;
} | null = null;

let vqrOfflineState: {
  expiresAt: number;
  reason: string;
} | null = null;

/**
 * Legge lo stato attivo corrente di un insieme di SKU interrogando `zzna_art_sal` (`vqrArtSalReader`),
 * con cache breve in-memory (45s sullo snapshot catalogo `zzna_art_sal`) e fallback automatico e sicuro
 * su Neon DB (`Product` + `ElmarkProcessedProduct` + `SupplierProductMap`) qualora la VPN / endpoint Zucchetti
 * non sia raggiungibile in ambiente di sviluppo.
 */
export async function readErpAndCatalogStateForSkus(
  rawSkus: string[],
  options?: {
    useSandboxTest?: boolean;
    timeoutMs?: number;
    forceFreshVqr?: boolean;
    skipLiveVqr?: boolean;
  }
): Promise<ErpBatchReadResult> {
  const uniqueSkus = Array.from(
    new Set(rawSkus.map((s) => String(s || '').trim()).filter(Boolean))
  );

  const bySku = new Map<string, ResolvedErpArticleState>();
  if (uniqueSkus.length === 0) {
    return { vqrReachable: true, bySku };
  }

  // 1. Carica dal DB v2-development prima ElmarkProcessedProduct (sia per sku sia per elmarkCode!),
  //    espandendo gli SKU con ep.sku così Product e SupplierProductMap trovano SEMPRE l'articolo anche se il caller ha passato solo elmarkCode!
  const dbElmarkProducts = await prisma.elmarkProcessedProduct.findMany({
    where: {
      OR: [{ sku: { in: uniqueSkus } }, { elmarkCode: { in: uniqueSkus } }],
    },
  });

  const expandedProductSkus = Array.from(
    new Set([
      ...uniqueSkus,
      ...dbElmarkProducts.map((ep) => String(ep.sku || '').trim()).filter(Boolean),
    ])
  );

  const [dbProducts, supplierMaps] = await Promise.all([
    prisma.product.findMany({
      where: { sku: { in: expandedProductSkus } },
    }),
    prisma.supplierProductMap.findMany({
      where: { zucchettiSku: { in: expandedProductSkus } },
      orderBy: { updatedAt: 'desc' },
    }),
  ]);

  const productBySkuUpper = new Map<string, Product>();
  for (const p of dbProducts) {
    productBySkuUpper.set(p.sku.trim().toUpperCase(), p);
  }

  // REGOLA CRITICA #2 ELMARK (AGENTS.md): indicizzare SEMPRE sia ep.sku sia ep.elmarkCode
  const elmarkByCodeUpper = new Map<string, ElmarkProcessedProduct>();
  for (const ep of dbElmarkProducts) {
    elmarkByCodeUpper.set(ep.sku.trim().toUpperCase(), ep);
    if (ep.elmarkCode) {
      elmarkByCodeUpper.set(ep.elmarkCode.trim().toUpperCase(), ep);
    }
  }

  const lastSupplierCostBySkuUpper = new Map<string, number>();
  for (const sm of supplierMaps) {
    const key = sm.zucchettiSku.trim().toUpperCase();
    if (
      !lastSupplierCostBySkuUpper.has(key) &&
      typeof sm.lastNetUnitCost === 'number' &&
      sm.lastNetUnitCost > 0
    ) {
      lastSupplierCostBySkuUpper.set(key, sm.lastNetUnitCost);
    }
  }

  // 2. Tentativo lettura live VQR `zzna_art_sal` da Zucchetti (con cache breve e fallback sicuro se VPN offline in dev)
  let vqrReachable = false;
  let vqrFallbackReason: string | undefined;
  let vqrBySkuUpper = new Map<string, VqrAggregatedArticle>();
  const cacheKey = options?.useSandboxTest ? 'sandbox' : 'default';
  const now = Date.now();

  if (options?.skipLiveVqr) {
    vqrReachable = false;
    vqrFallbackReason = 'skipLiveVqr richiesto';
  } else if (
    !options?.forceFreshVqr &&
    cachedVqrByKey &&
    cachedVqrByKey.key === cacheKey &&
    now < cachedVqrByKey.expiresAt
  ) {
    vqrReachable = true;
    vqrBySkuUpper = cachedVqrByKey.bySkuUpper;
  } else if (!options?.forceFreshVqr && vqrOfflineState && now < vqrOfflineState.expiresAt) {
    vqrReachable = false;
    vqrFallbackReason = vqrOfflineState.reason;
  } else {
    try {
      const snapshot = await vqrArtSalReader.readCatalogSnapshot({
        useSandboxTest: options?.useSandboxTest,
        timeoutMs: options?.timeoutMs ?? 8_000,
      });
      vqrReachable = true;
      vqrOfflineState = null;

      const freshMap = new Map<string, VqrAggregatedArticle>();
      for (const art of snapshot.items) {
        if (art.sku) freshMap.set(art.sku.trim().toUpperCase(), art);
        if (art.arcodar2) freshMap.set(art.arcodar2.trim().toUpperCase(), art);
        if (art.arcodart) freshMap.set(art.arcodart.trim().toUpperCase(), art);
      }
      cachedVqrByKey = {
        key: cacheKey,
        expiresAt: Date.now() + VQR_SNAPSHOT_CACHE_TTL_MS,
        bySkuUpper: freshMap,
      };
      vqrBySkuUpper = freshMap;
    } catch (err: unknown) {
      vqrReachable = false;
      vqrFallbackReason = err instanceof Error ? err.message : String(err);
      vqrOfflineState = {
        expiresAt: Date.now() + VQR_OFFLINE_CIRCUIT_TTL_MS,
        reason: vqrFallbackReason,
      };
      workerLog.warn(
        `VQR zzna_art_sal non raggiungibile (${vqrFallbackReason}): attivato fallback sicuro su DB v2-development per ${uniqueSkus.length} SKU`,
        { skusCount: uniqueSkus.length, useSandboxTest: Boolean(options?.useSandboxTest) }
      );
    }
  }

  // 3. Costruzione stato unificato per ogni SKU (gestendo sia SKU Zucchetti sia elmarkCode puro!)
  for (const requestedSku of uniqueSkus) {
    const upper = requestedSku.toUpperCase();
    const dbElmark = elmarkByCodeUpper.get(upper);
    const canonicalZucchettiSku =
      productBySkuUpper.get(upper)?.sku ?? dbElmark?.sku ?? requestedSku;
    const canonicalUpper = canonicalZucchettiSku.trim().toUpperCase();
    const dbProduct =
      productBySkuUpper.get(upper) ?? productBySkuUpper.get(canonicalUpper);
    const vqrArt =
      vqrBySkuUpper.get(upper) ?? vqrBySkuUpper.get(canonicalUpper);

    const isFlashPromoLock = Boolean(
      dbProduct?.isFlashPromoLock || dbElmark?.isFlashPromoLock
    );

    const rawElmarkMoltip = Number(dbElmark?.unitMultiplier ?? 1) || 1;
    const elmarkDivisor =
      dbElmark?.unit2 && rawElmarkMoltip > 0 && rawElmarkMoltip !== 1
        ? rawElmarkMoltip
        : 1;

    const knownSupplierCost =
      lastSupplierCostBySkuUpper.get(upper) ??
      lastSupplierCostBySkuUpper.get(canonicalUpper) ??
      null;

    if (vqrArt) {
      const prWh = vqrArt.warehouses.PR;
      const fallbackCost =
        vqrArt.bestActiveNetCost ??
        (dbElmark?.purchasePrice && dbElmark.purchasePrice > 0
          ? Number((dbElmark.purchasePrice / elmarkDivisor).toFixed(5))
          : null) ??
        knownSupplierCost ??
        null;

      const resolved: ResolvedErpArticleState = {
        sku: vqrArt.sku || canonicalZucchettiSku,
        vqrReachable,
        existsInVqr: true,
        groupCode: vqrArt.groupCode || dbProduct?.productGroup || dbElmark?.productGroup || '',
        familyCode: vqrArt.familyCode || dbProduct?.family || dbElmark?.family || '',
        categoryCode: vqrArt.categoryCode || dbProduct?.category || dbElmark?.category || '',
        brandCode: vqrArt.brandCode || dbProduct?.brand || dbElmark?.brand || '',
        um1: vqrArt.arunmis1 || dbProduct?.unit || dbElmark?.unit || 'PZ',
        um2: vqrArt.arunmis2 || dbProduct?.unit2 || dbElmark?.unit2 || '',
        armoltip:
          vqrArt.armoltip > 0
            ? vqrArt.armoltip
            : Number(dbProduct?.unitMultiplier ?? dbElmark?.unitMultiplier ?? 1) || 1,
        arcodric: vqrArt.arcodric || '',
        maxCprownum: vqrArt.maxCprownum,
        activePriceValues: { ...vqrArt.activePriceValues },
        activePricesMeta: { ...vqrArt.activePrices },
        stockPr: prWh ? prWh.slesiste : Number(dbProduct?.rawStock ?? dbElmark?.rawStock ?? 0),
        bestKnownNetCost: fallbackCost,
        isFlashPromoLock,
        dbProduct,
        dbElmark,
        vqrArticle: vqrArt,
      };

      bySku.set(requestedSku, resolved);
      bySku.set(resolved.sku, resolved);
      if (dbElmark?.elmarkCode) {
        bySku.set(dbElmark.elmarkCode, resolved);
      }
      continue;
    }

    // Fallback da DB Neon v2-development quando VQR non è raggiungibile o l'articolo non è ancora su VQR
    const um1 = dbProduct?.unit || dbElmark?.unit || 'PZ';
    const um2 = dbProduct?.unit2 || dbElmark?.unit2 || '';
    const rawProdMoltip = Number(dbProduct?.unitMultiplier ?? 1) || 1;
    const rawMoltip = dbProduct ? rawProdMoltip : rawElmarkMoltip;
    // Se in Product il prezzo web era moltiplicato per armoltip (confezione/bobina), riportiamolo a UM1 SOLO per dbProduct;
    // in ElmarkProcessedProduct i valori sono già espressi in UM1 salvo esplicito dbElmark.unit2 + dbElmark.unitMultiplier !== 1.
    const webDivisor =
      dbProduct?.unit2 && rawProdMoltip > 0 && rawProdMoltip !== 1
        ? rawProdMoltip
        : 1;

    const fallbackPrices: Record<string, number> = {};
    if (dbProduct) {
      if (dbProduct.priceB2b > 0) {
        fallbackPrices.B2B = Number((dbProduct.priceB2b / webDivisor).toFixed(5));
      }
      if (dbProduct.price > 0) {
        const baseRetail = Number((dbProduct.price / webDivisor).toFixed(5));
        if (dbProduct.priceList === 'VAELK') {
          fallbackPrices.VAELK = baseRetail;
        } else {
          fallbackPrices.ARC = baseRetail;
          fallbackPrices.LVE = Number((baseRetail / 1.22).toFixed(5));
        }
      }
    } else if (dbElmark && dbElmark.price > 0) {
      fallbackPrices.B2B = Number((dbElmark.price / elmarkDivisor).toFixed(5));
      if (dbElmark.lastSyncedPrice && dbElmark.lastSyncedPrice > 0) {
        fallbackPrices.VAELK = Number((dbElmark.lastSyncedPrice / elmarkDivisor).toFixed(5));
      }
    }

    const bestFallbackCost =
      (dbElmark?.purchasePrice && dbElmark.purchasePrice > 0
        ? Number((dbElmark.purchasePrice / elmarkDivisor).toFixed(5))
        : null) ??
      (dbElmark?.lastSyncedPurchasePrice && dbElmark.lastSyncedPurchasePrice > 0
        ? Number((dbElmark.lastSyncedPurchasePrice / elmarkDivisor).toFixed(5))
        : null) ??
      knownSupplierCost ??
      (fallbackPrices.VAELK && fallbackPrices.VAELK > 0
        ? Number((fallbackPrices.VAELK / 3.5).toFixed(5))
        : null);

    const resolvedFallback: ResolvedErpArticleState = {
      sku: canonicalZucchettiSku,
      vqrReachable,
      existsInVqr: false,
      groupCode: dbProduct?.productGroup || dbElmark?.productGroup || '',
      familyCode: dbProduct?.family || dbElmark?.family || '',
      categoryCode: dbProduct?.category || dbElmark?.category || '',
      brandCode: dbProduct?.brand || dbElmark?.brand || '',
      um1,
      um2,
      armoltip: rawMoltip,
      arcodric: '',
      maxCprownum: 0,
      activePriceValues: fallbackPrices,
      activePricesMeta: {},
      stockPr: Number(dbProduct?.rawStock ?? dbProduct?.stock ?? dbElmark?.rawStock ?? 0),
      bestKnownNetCost: bestFallbackCost,
      isFlashPromoLock,
      dbProduct,
      dbElmark,
    };

    bySku.set(requestedSku, resolvedFallback);
    bySku.set(canonicalZucchettiSku, resolvedFallback);
    if (dbElmark?.elmarkCode) {
      bySku.set(dbElmark.elmarkCode, resolvedFallback);
    }
  }

  return {
    vqrReachable,
    vqrFallbackReason,
    bySku,
  };
}
