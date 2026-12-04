import { env, isDatabaseSafeToWrite, shopifyCommandsQueue } from '@archelia/core';
import { prisma, type Product, type ElmarkProcessedProduct } from '@archelia/database';
import {
  syncProductToTypesense,
  deleteProductFromTypesense,
  isB2bDisabledSku,
} from '@archelia/typesense';
import { workerLog, persistWorkerAuditLog } from './workerLogger.js';

export interface SkuCascadeMutation {
  sku: string;
  netPurchaseCost?: number;
  /** Solo i listini effettivamente scritti/approvati (UPDATE o INSERT, MAI SKIP_HIGHER_EXISTING) */
  updatedListPrices?: Partial<Record<string, number>>;
  /** Prezzi attivi precedenti per audit in PriceHistory / ProductChange */
  previousListPrices?: Partial<Record<string, number>>;
  /** Quantità netta caricata su magazzino fiscale PR tramite ADHOC_DOCUMENTI_LOGISTICA (CAR) */
  addedStockPr?: number;
  sourceLabel: string;
  triggeredBy?: string;
}

export interface CascadePropagationOptions {
  /** True quando Zucchetti BO REST ha operato in Dry-Run (ENABLE_GLOBAL_WRITES !== 'true') */
  erpDryRun: boolean;
  /** Se true (solo su DB v2-development), applica le modifiche a Product / ElmarkProcessedProduct / Typesense per test E2E */
  applyToDevDb?: boolean;
  /** Se true, registra una riga anche in PriceHistory durante un test Dry-Run */
  recordDryRunPriceHistory?: boolean;
}

export interface CascadePropagationResult {
  appliedToCatalogDb: boolean;
  productsUpdated: number;
  elmarkUpdated: number;
  priceHistoryCreated: number;
  productChangesCreated: number;
  typesenseSynced: number;
  typesenseDeletedDisabled: number;
  shopifyRetailQueued: number;
  skippedFlashPromoRetail: number;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item)).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item)).filter(Boolean);
      }
    } catch {
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

/**
 * Sincronizza un singolo prodotto standard (`Product`) verso Typesense,
 * rispettando rigorosamente camelCase, `skuToDiscgroup` (doppia chiave) e `B2B_DISABLED_SKUS`.
 */
async function syncStandardProductToTypesenseSafe(
  product: Product,
  skuToDiscgroup: Map<string, string>
): Promise<'synced' | 'deleted_disabled'> {
  const b2bDisabled =
    isB2bDisabledSku(product.sku) || isB2bDisabledSku(product.id);
  const publishedOnWeb = Boolean(
    product.publishedOnWeb &&
      product.shopifyId &&
      product.shopifyStatus === 'ACTIVE'
  );
  const publishedOnB2b = b2bDisabled ? false : Boolean(product.publishedOnB2b);

  if (b2bDisabled && !publishedOnWeb) {
    await deleteProductFromTypesense(String(product.id));
    return 'deleted_disabled';
  }

  const imageUrls = Array.isArray(product.imageUrls)
    ? (product.imageUrls as unknown[]).map((u) => String(u)).filter(Boolean)
    : product.imageUrl
      ? [product.imageUrl]
      : [];

  // REGOLA CRITICA TYPESENSE (AGENTS.md): tutti i parametri in input DEVONO essere in camelCase!
  await syncProductToTypesense({
    id: String(product.id),
    sku: product.sku,
    barcode: product.barcode || '',
    shopifyHandle: product.shopifyHandle || undefined,
    shopifyId: product.shopifyId || undefined,
    shopifyStatus: product.shopifyStatus || undefined,
    title: product.title || product.originalName || '',
    originalName: product.originalName || product.title || '',
    description: product.description || '',
    technicalDesc: product.technicalDesc || '',
    metaDescription: product.metaDescription || '',
    brand: product.brand || '',
    productGroup: product.productGroup || '',
    family: product.family || '',
    category: product.category || '',
    unit: product.unit || 'PZ',
    price: Number(product.price || 0),
    priceB2b: Number(product.priceB2b || 0),
    discgroup: skuToDiscgroup.get(product.sku) || '',
    stock: Number(product.stock || 0),
    stockEk: Number(product.stockEk || 0),
    imageUrl: product.imageUrl || '',
    imageUrls,
    publishedOnWeb: Boolean(product.publishedOnWeb),
    publishedOnB2b,
    keywords: product.keywords || '',
    semanticTags: parseJsonStringArray(product.semanticTags),
    catalog_source: 'zucchetti',
  });

  return 'synced';
}

/**
 * Sincronizza un singolo prodotto Elmark (`ElmarkProcessedProduct`) verso Typesense,
 * rispettando le 3 Regole Critiche Elmark & Typesense (`AGENTS.md`):
 * 1) Tutti i campi passati a `syncProductToTypesense` rigorosamente in camelCase (`technicalDesc`, `imageUrl`, `originalName`, `metaDescription`, `productGroup`);
 * 2) `sku` popolato con `ep.elmarkCode || ep.sku` e `skuToDiscgroup` indicizzato sia per `ep.sku` sia per `ep.elmarkCode`;
 * 3) Rispetto ferreo di `B2B_DISABLED_SKUS` su entrambi i codici (`ep.sku` ed `ep.elmarkCode`).
 */
async function syncElmarkProductToTypesenseSafe(
  ep: ElmarkProcessedProduct,
  skuToDiscgroup: Map<string, string>
): Promise<'synced' | 'deleted_disabled'> {
  const typesenseId = `elmark_${ep.id}`;
  const typesenseSku = ep.elmarkCode || ep.sku;
  const b2bDisabled =
    isB2bDisabledSku(typesenseSku) ||
    isB2bDisabledSku(ep.sku) ||
    isB2bDisabledSku(ep.elmarkCode) ||
    isB2bDisabledSku(typesenseId);

  const isWebActive = Boolean(
    ep.publishedOnWeb && ep.shopifyId && ep.shopifyStatus === 'ACTIVE'
  );

  if (b2bDisabled && !isWebActive) {
    await deleteProductFromTypesense(typesenseId);
    return 'deleted_disabled';
  }

  const keywordsArray = ep.keywords
    ? ep.keywords
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : [];

  const imageUrls = Array.isArray(ep.imageUrls)
    ? (ep.imageUrls as unknown[]).map((u) => String(u)).filter(Boolean)
    : ep.imageUrl
      ? [ep.imageUrl]
      : [];

  const discgroup =
    ep.discgroup ||
    skuToDiscgroup.get(typesenseSku) ||
    skuToDiscgroup.get(ep.sku) ||
    '';

  // REGOLA CRITICA TYPESENSE (AGENTS.md): rigorosamente camelCase!
  await syncProductToTypesense({
    id: typesenseId,
    sku: typesenseSku,
    barcode: ep.barcode || '',
    shopifyId: ep.shopifyId || undefined,
    shopifyStatus: ep.shopifyStatus || undefined,
    title: ep.title || ep.originalName || '',
    originalName: ep.originalName || ep.title || '',
    description: ep.description || '',
    technicalDesc: ep.technicalDesc || '',
    metaDescription: ep.metaDescription || '',
    brand: ep.brand || 'ELMARK',
    productGroup: ep.productGroup || '',
    family: ep.family || '',
    category: ep.category || '',
    unit: ep.unit || 'PZ',
    price: Number(ep.price || 0),
    priceB2b: Number(ep.price || 0),
    discgroup,
    stock: Number(ep.stock || 0),
    stockEk: Number(ep.stockEk || 0),
    imageUrl: ep.imageUrl || '',
    imageUrls,
    publishedOnWeb: true,
    publishedOnB2b: !b2bDisabled,
    keywords: keywordsArray,
    semanticTags: parseJsonStringArray(ep.semanticTags),
    catalog_source: 'elmark',
  });

  return 'synced';
}

/**
 * Propaga a cascata le variazioni di prezzo e/o giacenza approvate su Zucchetti:
 * 1) DB Neon (`v2-development`): `Product`, `ElmarkProcessedProduct`, `PriceHistory`, `ProductChange`
 * 2) Typesense: sync istantaneo (<5s) dello SKU modificato (camelCase + doppia chiave Elmark + B2B_DISABLED_SKUS)
 * 3) Shopify Retail: accodamento su `shopifyProductsQueue` (`@archelia/core`) per variazioni `ARC` / `VAELK` o stock `PR`
 */
export async function propagateSkuBatchDownstream(
  mutations: SkuCascadeMutation[],
  options: CascadePropagationOptions
): Promise<CascadePropagationResult> {
  const result: CascadePropagationResult = {
    appliedToCatalogDb: false,
    productsUpdated: 0,
    elmarkUpdated: 0,
    priceHistoryCreated: 0,
    productChangesCreated: 0,
    typesenseSynced: 0,
    typesenseDeletedDisabled: 0,
    shopifyRetailQueued: 0,
    skippedFlashPromoRetail: 0,
  };

  if (mutations.length === 0) {
    return result;
  }

  if (!isDatabaseSafeToWrite()) {
    workerLog.error(
      'BLOCCO SICUREZZA DB: DATABASE_URL non punta a v2-development e ENABLE_GLOBAL_WRITES è false. Nessuna scrittura eseguita.',
      { mutationsCount: mutations.length }
    );
    throw new Error(
      'Operazione bloccata: scrittura DB consentita esclusivamente su v2-development o con ENABLE_GLOBAL_WRITES=true'
    );
  }

  const shouldMutateCatalog =
    !options.erpDryRun || Boolean(options.applyToDevDb);
  result.appliedToCatalogDb = shouldMutateCatalog;

  const uniqueSkus = Array.from(
    new Set(mutations.map((m) => m.sku.trim()).filter(Boolean))
  );

  // Caricamento batch: prima ElmarkProcessedProduct (sia per sku sia per elmarkCode!),
  // poi espandiamo gli SKU con ep.sku così Product viene SEMPRE trovato anche se mutation.sku era un elmarkCode puro!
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

  const dbProducts = await prisma.product.findMany({
    where: { sku: { in: expandedProductSkus } },
  });

  const productBySku = new Map<string, Product>();
  const productBySkuUpper = new Map<string, Product>();
  for (const p of dbProducts) {
    productBySku.set(p.sku, p);
    productBySkuUpper.set(p.sku.trim().toUpperCase(), p);
  }

  // REGOLA CRITICA #2 ELMARK (AGENTS.md): registrare SEMPRE entrambe le chiavi (ep.sku ed ep.elmarkCode)!
  const elmarkByCode = new Map<string, ElmarkProcessedProduct>();
  const elmarkByCodeUpper = new Map<string, ElmarkProcessedProduct>();
  const skuToDiscgroup = new Map<string, string>();
  for (const ep of dbElmarkProducts) {
    elmarkByCode.set(ep.sku, ep);
    elmarkByCodeUpper.set(ep.sku.trim().toUpperCase(), ep);
    if (ep.elmarkCode) {
      elmarkByCode.set(ep.elmarkCode, ep);
      elmarkByCodeUpper.set(ep.elmarkCode.trim().toUpperCase(), ep);
    }
    if (ep.discgroup) {
      skuToDiscgroup.set(ep.sku, ep.discgroup);
      if (ep.elmarkCode) {
        skuToDiscgroup.set(ep.elmarkCode, ep.discgroup);
      }
    }
  }

  const retailChangedSkusSet = new Set<string>();
  const processedCanonicalKeys = new Set<string>();

  for (const mutation of mutations) {
    const sku = mutation.sku.trim();
    if (!sku) continue;

    let currentElmark = elmarkByCode.get(sku) ?? elmarkByCodeUpper.get(sku.toUpperCase());
    let currentProduct =
      productBySku.get(sku) ??
      productBySkuUpper.get(sku.toUpperCase()) ??
      (currentElmark?.sku
        ? productBySku.get(currentElmark.sku) ??
          productBySkuUpper.get(currentElmark.sku.trim().toUpperCase())
        : undefined);

    const dedupKey = currentProduct?.id ?? (currentElmark ? `elmark_${currentElmark.id}` : sku.toUpperCase());
    if (processedCanonicalKeys.has(dedupKey)) {
      continue;
    }
    processedCanonicalKeys.add(dedupKey);

    const targetEntityId =
      currentProduct?.id ??
      (currentElmark ? `elmark_${currentElmark.id}` : sku);

    const updatedPrices = mutation.updatedListPrices || {};
    const prevPrices = mutation.previousListPrices || {};
    const addedStockPr = Number(mutation.addedStockPr || 0);

    const isFlashLocked = Boolean(
      currentProduct?.isFlashPromoLock || currentElmark?.isFlashPromoLock
    );

    const sourceTag = options.erpDryRun
      ? `[DRY-RUN] ${mutation.sourceLabel}${mutation.triggeredBy ? ` (${mutation.triggeredBy})` : ''}`
      : `${mutation.sourceLabel}${mutation.triggeredBy ? ` (${mutation.triggeredBy})` : ''}`;

    // 1. Scrittura audit per ogni singolo listino modificato
    for (const [listCode, rawNewVal] of Object.entries(updatedPrices)) {
      if (typeof rawNewVal !== 'number' || !Number.isFinite(rawNewVal) || rawNewVal <= 0) {
        continue;
      }

      // Guardrail #4: se l'articolo ha una Promo Flash attiva, non sovrascriviamo i listini Retail
      if (
        isFlashLocked &&
        (listCode === 'ARC' || listCode === 'LVE' || listCode === 'VAELK')
      ) {
        result.skippedFlashPromoRetail++;
        continue;
      }

      const oldVal =
        typeof prevPrices[listCode] === 'number'
          ? Number(prevPrices[listCode])
          : listCode === 'B2B'
            ? Number(currentProduct?.priceB2b ?? currentElmark?.price ?? 0)
            : listCode === 'ARC' || listCode === 'VAELK'
              ? Number(currentProduct?.price ?? 0)
              : 0;

      await prisma.productChange.create({
        data: {
          productId: targetEntityId,
          field: `listino:${listCode}`,
          oldValue: oldVal > 0 ? oldVal.toFixed(5) : null,
          newValue: rawNewVal.toFixed(5),
          source: sourceTag,
        },
      });
      result.productChangesCreated++;

      if (
        (shouldMutateCatalog || options.recordDryRunPriceHistory) &&
        (listCode === 'B2B' || listCode === 'ARC' || listCode === 'LVE')
      ) {
        await prisma.priceHistory.create({
          data: {
            productId: targetEntityId,
            oldPrice: oldVal,
            newPrice: rawNewVal,
          },
        });
        result.priceHistoryCreated++;
      }
    }

    if (addedStockPr > 0) {
      const oldStock = Number(currentProduct?.stock ?? currentElmark?.stock ?? 0);
      await prisma.productChange.create({
        data: {
          productId: targetEntityId,
          field: 'stock:PR',
          oldValue: String(oldStock),
          newValue: String(Math.max(0, Math.floor(oldStock + addedStockPr))),
          source: sourceTag,
        },
      });
      result.productChangesCreated++;
    }

    // Se siamo in Dry-Run puro senza applyToDevDb, non tocchiamo Product / ElmarkProcessedProduct / Typesense / Shopify
    if (!shouldMutateCatalog) {
      continue;
    }

    const newB2bPrice =
      typeof updatedPrices.B2B === 'number' && updatedPrices.B2B > 0
        ? updatedPrices.B2B
        : undefined;

    const candidateRetailList =
      typeof updatedPrices.ARC === 'number' && updatedPrices.ARC > 0
        ? { list: 'ARC', price: updatedPrices.ARC }
        : typeof updatedPrices.VAELK === 'number' && updatedPrices.VAELK > 0
          ? { list: 'VAELK', price: updatedPrices.VAELK }
          : undefined;

    const effectiveRetailUpdate =
      candidateRetailList && !isFlashLocked ? candidateRetailList : undefined;

    let retailOrStockTouched = false;

    // 2. Aggiornamento Product su DB v2-development
    // Allineamento simmetrico con worker-zucchetti-pull: se l'articolo ha unit2 e unitMultiplier !== 1,
    // Product.price / Product.priceB2b rappresentano il prezzo confezione/matassa (liprezzo * armoltip).
    if (currentProduct) {
      const productUpdateData: Record<string, unknown> = {};
      const moltip = Number(currentProduct.unitMultiplier ?? 1);
      const webPackFactor =
        currentProduct.unit2 && Number.isFinite(moltip) && moltip > 0 && moltip !== 1
          ? moltip
          : 1;

      if (newB2bPrice !== undefined) {
        productUpdateData.priceB2b =
          webPackFactor !== 1
            ? Number((newB2bPrice * webPackFactor).toFixed(2))
            : newB2bPrice;
        productUpdateData.priceListB2b = 'B2B';
      }

      if (effectiveRetailUpdate) {
        productUpdateData.price =
          webPackFactor !== 1
            ? Number((effectiveRetailUpdate.price * webPackFactor).toFixed(2))
            : effectiveRetailUpdate.price;
        productUpdateData.priceList = effectiveRetailUpdate.list;
        retailOrStockTouched = true;
      }

      if (addedStockPr > 0) {
        const addedWebUnits =
          webPackFactor !== 1
            ? Math.floor(addedStockPr / webPackFactor)
            : Math.floor(addedStockPr);
        productUpdateData.stock = Math.max(0, currentProduct.stock + addedWebUnits);
        productUpdateData.rawStock = Math.max(0, currentProduct.rawStock + addedStockPr);
        retailOrStockTouched = true;
      }

      if (Object.keys(productUpdateData).length > 0) {
        currentProduct = await prisma.product.update({
          where: { id: currentProduct.id },
          data: productUpdateData,
        });
        productBySku.set(currentProduct.sku, currentProduct);
        productBySkuUpper.set(currentProduct.sku.trim().toUpperCase(), currentProduct);
        result.productsUpdated++;
      }

      // 3A. Propagazione immediata a Typesense (Product)
      const tsOutcome = await syncStandardProductToTypesenseSafe(
        currentProduct,
        skuToDiscgroup
      );
      if (tsOutcome === 'synced') result.typesenseSynced++;
      else result.typesenseDeletedDisabled++;
    }

    // 2B. Aggiornamento ElmarkProcessedProduct su DB v2-development
    if (currentElmark) {
      const elmarkUpdateData: Record<string, unknown> = {
        zucchettiStockSyncedAt: new Date(),
        zucchettiStockError: null,
      };

      if (newB2bPrice !== undefined) {
        elmarkUpdateData.price = newB2bPrice;
      }

      if (effectiveRetailUpdate) {
        elmarkUpdateData.lastSyncedPrice = effectiveRetailUpdate.price;
        retailOrStockTouched = true;
      } else if (newB2bPrice !== undefined) {
        elmarkUpdateData.lastSyncedPrice = newB2bPrice;
      }

      if (
        typeof mutation.netPurchaseCost === 'number' &&
        mutation.netPurchaseCost > 0
      ) {
        elmarkUpdateData.lastSyncedPurchasePrice = mutation.netPurchaseCost;
      }

      if (addedStockPr > 0) {
        const addedInt = Math.floor(addedStockPr);
        elmarkUpdateData.stock = Math.max(0, currentElmark.stock + addedInt);
        elmarkUpdateData.rawStock = Math.max(0, currentElmark.rawStock + addedStockPr);
        retailOrStockTouched = true;
      }

      currentElmark = await prisma.elmarkProcessedProduct.update({
        where: { id: currentElmark.id },
        data: elmarkUpdateData,
      });
      elmarkByCode.set(currentElmark.sku, currentElmark);
      elmarkByCodeUpper.set(currentElmark.sku.trim().toUpperCase(), currentElmark);
      if (currentElmark.elmarkCode) {
        elmarkByCode.set(currentElmark.elmarkCode, currentElmark);
        elmarkByCodeUpper.set(currentElmark.elmarkCode.trim().toUpperCase(), currentElmark);
      }
      result.elmarkUpdated++;

      // 3B. Propagazione immediata a Typesense (ElmarkProcessedProduct)
      const tsElmarkOutcome = await syncElmarkProductToTypesenseSafe(
        currentElmark,
        skuToDiscgroup
      );
      if (tsElmarkOutcome === 'synced') result.typesenseSynced++;
      else result.typesenseDeletedDisabled++;
    }

    if (retailOrStockTouched && currentProduct?.publishedOnWeb && currentProduct?.shopifyId) {
      retailChangedSkusSet.add(currentProduct.sku);
    }
  }

  const retailChangedSkus = Array.from(retailChangedSkusSet);

  // 4. Accodamento variazioni Retail a shopifyCommandsQueue (consumata da worker-shopify-push)
  if (retailChangedSkus.length > 0) {
    if (env.ENABLE_GLOBAL_WRITES) {
      await shopifyCommandsQueue.add('SYNC_DIFFERENTIAL_PRICES', {
        skus: retailChangedSkus,
        storeType: 'RETAIL',
        triggeredBy: 'worker-zucchetti-listini',
      });
      result.shopifyRetailQueued = retailChangedSkus.length;
      workerLog.info(
        `Accodati ${retailChangedSkus.length} SKU su shopifyCommandsQueue per aggiornamento prezzi/stock Retail`,
        { skus: retailChangedSkus, persistToDb: true }
      );
    } else {
      workerLog.info(
        `[DRY-RUN SHOPIFY] Saltato invio live a shopifyCommandsQueue per ${retailChangedSkus.length} SKU Retail (ENABLE_GLOBAL_WRITES=false)`,
        { skus: retailChangedSkus, persistToDb: true }
      );
    }
  }

  await persistWorkerAuditLog(
    'info',
    shouldMutateCatalog
      ? `Propagazione a cascata completata per ${mutations.length} SKU (DB: ${result.productsUpdated + result.elmarkUpdated}, Typesense: ${result.typesenseSynced})`
      : `[DRY-RUN] Audit variazioni registrato per ${mutations.length} SKU (${result.productChangesCreated} ProductChange)`,
    {
      summary: result,
      erpDryRun: options.erpDryRun,
      applyToDevDb: Boolean(options.applyToDevDb),
    }
  );

  return result;
}
