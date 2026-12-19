import crypto from 'node:crypto';
import { log, env, sanitizeProductTitle, filterOutPlaceholderImageUrls } from '@archelia/core';
import { prisma, Prisma } from '@archelia/database';
import {
  shopifyGraphQL,
  variantPromoPriceService,
  sanitizeAndBalanceDescriptionHtml,
  buildDescriptiveMediaAlt,
  computeMediaSyncHash,
  isRawUrlAltText,
  sanitizeValidGtin,
  type ActiveVariantPromoLockInfo,
  type EffectiveVariantPriceResult,
} from '@archelia/shopify';
import {
  loadLookups,
  resolveLookupName,
  parseTechnicalDesc,
  generateTags,
  type Lookups,
  type LoadLookupsOptions,
} from './lookups.js';
import {
  applyMasterTitlePrefix,
  buildMasterTags,
  buildShopifyWeightMeasurement,
  calculateTaxableWeightKg,
  isExcludedNonItCivilSeries,
  loadBlockedCriticalSkus,
  loadMasterCatalogDirectives,
  type MasterCatalogDirective,
} from './catalog/masterCatalogPolicy.js';

const DEFAULT_SHOPIFY_LOCATION_PR = 'gid://shopify/Location/117697904904';
const DEFAULT_SHOPIFY_LOCATION_EK = 'gid://shopify/Location/119021371656';

const knownDefinitions = new Set<string>();

export interface SyncResult {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  errors: number;
  details: any[];
}

export interface VariantPromoServiceLike {
  getActivePromoPriceMapForSkus(skus?: string[]): Promise<Map<string, ActiveVariantPromoLockInfo>>;
  computeEffectiveVariantPrice(
    baseZucchettiPrice: number,
    activeLock?: ActiveVariantPromoLockInfo | null,
    now?: Date
  ): EffectiveVariantPriceResult;
}

export interface ProductSyncDeps {
  prisma: any;
  graphql: <T = any>(query: string, variables?: Record<string, unknown>, storeType?: string) => Promise<T>;
  isWritesEnabled: () => boolean;
  variantPromoService: VariantPromoServiceLike;
  loadLookups: (options?: LoadLookupsOptions) => Promise<Lookups>;
  sanitizeHtml: (rawHtml: string | null | undefined) => string;
  buildMediaAlt: (title: string, brandName?: string | null) => string;
  computeMediaHash: (urls: string[], altText: string) => string;
  isRawUrlAlt: (altText: string | null | undefined) => boolean;
  sanitizeGtin: (raw?: string | null) => string | null;
  masterDirectives?: Map<string, MasterCatalogDirective>;
}

interface ShopifyVariantNodeInfo {
  id: string;
  sku: string;
  barcode?: string | null;
  price?: string;
  compareAtPrice?: string | null;
  inventory_item_id?: string;
}

interface ShopifyProductNodeInfo {
  id: string;
  status: string;
  variants: ShopifyVariantNodeInfo[];
}

interface SkuShopifyEntry {
  id: string;
  status: string;
  variantId?: string;
  barcode?: string | null;
  inventoryItemId?: string;
}

interface BlacklistContext {
  brands: Set<string>;
  groups: Set<string>;
  families: Set<string>;
  categories: Set<string>;
  skus: Set<string>;
}

interface BatchSyncContext {
  lookups: Lookups;
  blacklistCtx: BlacklistContext;
  collectionByHandle: Map<string, string>;
  mappingBySku: Map<string, any>;
  elmarkHtmlMap: Map<string, string>;
  elmarkBarcodeMap: Map<string, string>;
  activePromoLocks: Map<string, ActiveVariantPromoLockInfo>;
  placeholderCache?: Map<string, boolean>;
}

/**
 * Normalizza qualsiasi ID prodotto Shopify nel formato GID canonico:
 * "gid://shopify/Product/<id>" (usato al 100% da Product.shopifyId, ProductMapping, PromoService e Typesense).
 */
export function toProductGid(rawId: string): string {
  const trimmed = String(rawId || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/Product/${trimmed}`;
}

/**
 * Normalizza qualsiasi ID collezione Shopify nel formato GID canonico:
 * "gid://shopify/Collection/<id>".
 */
export function toCollectionGid(rawId: string): string {
  const trimmed = String(rawId || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/Collection/${trimmed}`;
}

/**
 * Normalizza una stringa per usarla come handle collezione (parità 1:1 con V1).
 */
export function toHandle(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-');
}

/**
 * Estrae, ordina e normalizza tutti gli URL immagine di un prodotto (Cloudinary webp + encoding).
 */
export function extractOrderedImageUrls(product: any): string[] {
  const allUrls: string[] = [];

  if (typeof product?.imageUrl === 'string' && product.imageUrl.trim().length > 0) {
    allUrls.push(product.imageUrl.trim());
  }

  let extraUrls: unknown[] = [];
  if (Array.isArray(product?.imageUrls)) {
    extraUrls = product.imageUrls;
  } else if (typeof product?.imageUrls === 'string' && product.imageUrls.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(product.imageUrls);
      if (Array.isArray(parsed)) extraUrls = parsed;
    } catch {
      // ignora JSON non valido
    }
  }

  for (const url of extraUrls) {
    if (typeof url === 'string') {
      const clean = url.trim();
      if (clean.length > 0 && !allUrls.includes(clean)) {
        allUrls.push(clean);
      }
    }
  }

  if (allUrls.length > 1) {
    allUrls.sort((a, b) => {
      let da = a;
      let db = b;
      try { da = decodeURIComponent(a); } catch { /* ignore */ }
      try { db = decodeURIComponent(b); } catch { /* ignore */ }
      const ma = da.match(/\((\d+)\)/);
      const mb = db.match(/\((\d+)\)/);
      return (ma ? parseInt(ma[1], 10) : 0) - (mb ? parseInt(mb[1], 10) : 0);
    });
  }

  return allUrls.map(url => {
    let fixedUrl = url;
    if (fixedUrl.includes('res.cloudinary.com') && !fixedUrl.includes('/f_webp')) {
      fixedUrl = fixedUrl.replace('/image/upload/', '/image/upload/f_webp,q_auto/');
    }
    const hasExtension = /\.(jpg|jpeg|png|gif|webp|svg|bmp|tiff)(\?.*)?$/i.test(fixedUrl);
    if (!hasExtension) fixedUrl += '.webp';
    fixedUrl = fixedUrl.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
    return fixedUrl;
  });
}

function toUpperSet(values: unknown): Set<string> {
  if (!Array.isArray(values)) return new Set<string>();
  const set = new Set<string>();
  for (const v of values) {
    if (typeof v === 'string') {
      const clean = v.trim().toUpperCase();
      if (clean) set.add(clean);
    }
  }
  return set;
}

function buildBlacklistContext(rule: any): BlacklistContext {
  return {
    brands: toUpperSet(rule?.brands),
    groups: toUpperSet(rule?.productGroups),
    families: toUpperSet(rule?.families),
    categories: toUpperSet(rule?.categories),
    skus: toUpperSet(rule?.products),
  };
}

function matchesSet(set: Set<string>, rawCode?: string | null, translatedName?: string | null): boolean {
  if (set.size === 0) return false;
  if (rawCode && set.has(rawCode.trim().toUpperCase())) return true;
  if (translatedName && set.has(translatedName.trim().toUpperCase())) return true;
  return false;
}

function isProductBlacklisted(product: any, lookups: Lookups, ctx: BlacklistContext): boolean {
  const skuUpper = String(product?.sku || '').trim().toUpperCase();
  if (skuUpper && ctx.skus.has(skuUpper)) return true;

  const brandName = resolveLookupName(lookups.brands, product?.brand);
  const groupName = resolveLookupName(lookups.groups, product?.productGroup);
  const familyName = resolveLookupName(lookups.families, product?.family);
  const categoryName = resolveLookupName(lookups.categories, product?.category);

  return (
    matchesSet(ctx.brands, product?.brand, brandName) ||
    matchesSet(ctx.groups, product?.productGroup, groupName) ||
    matchesSet(ctx.families, product?.family, familyName) ||
    matchesSet(ctx.categories, product?.category, categoryName)
  );
}

export class ProductSyncService {
  private storeType: string;
  private deps: ProductSyncDeps;
  private locationPr: string = DEFAULT_SHOPIFY_LOCATION_PR;
  private locationEk: string = DEFAULT_SHOPIFY_LOCATION_EK;
  private locationsChecked = false;
  private publicationIds: string[] = [];
  private publicationsChecked = false;

  constructor(storeType: string = 'RETAIL', customDeps?: Partial<ProductSyncDeps>) {
    this.storeType = storeType;
    this.deps = {
      prisma,
      graphql: shopifyGraphQL,
      isWritesEnabled: () => Boolean(env.ENABLE_GLOBAL_WRITES),
      variantPromoService: variantPromoPriceService,
      loadLookups,
      sanitizeHtml: sanitizeAndBalanceDescriptionHtml,
      buildMediaAlt: buildDescriptiveMediaAlt,
      computeMediaHash: computeMediaSyncHash,
      isRawUrlAlt: isRawUrlAltText,
      sanitizeGtin: sanitizeValidGtin,
      ...customDeps,
    };
  }

  async syncProducts(options?: { skus?: string[] }): Promise<SyncResult> {
    const result: SyncResult = {
      total: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      errors: 0,
      details: [],
    };

    try {
      const targetedSkus = Array.isArray(options?.skus)
        ? Array.from(new Set(options.skus.map(s => String(s || '').trim()).filter(Boolean)))
        : [];
      log.info(
        targetedSkus.length > 0
          ? `📦 Inizio sync mirata (${targetedSkus.length} SKU) Database -> Shopify`
          : '📦 Inizio sync prodotti Database -> Shopify',
        { module: 'worker-shopify-push' }
      );

      if (!this.deps.isWritesEnabled()) {
        log.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass sync Shopify (Tutto) per sicurezza.', { module: 'worker-shopify-push' });
        return result;
      }

      // 1. Precaricamento lookup, definizioni metafield, location, canali pubblicazione e mappe DB
      const lookups = await this.deps.loadLookups({ prismaClient: this.deps.prisma });
      await this.ensureFixedMetafieldDefinitions();
      await this.ensureLocationIds();
      await this.ensurePublicationIds();

      const productWhere = targetedSkus.length > 0 ? { sku: { in: targetedSkus } } : { publishedOnWeb: true };

      const [products, blacklistRule, collections, mappings, elmarkHtmlRows] = await Promise.all([
        this.deps.prisma.product.findMany({ where: productWhere }),
        this.deps.prisma.shopifyBlacklistRule.findUnique({ where: { id: 'singleton' } }),
        this.deps.prisma.shopifyCollection.findMany({
          where: { shopifyId: { not: null }, toDelete: false },
          select: { handle: true, shopifyId: true },
        }),
        this.deps.prisma.productMapping.findMany({
          select: {
            zucchettiSku: true,
            shopifyProductId: true,
            lastSyncedPrice: true,
            lastSyncedStock: true,
            lastDataHash: true,
            lastSyncedImageHash: true,
            lastSyncedBarcode: true,
          },
        }),
        this.deps.prisma.elmarkProcessedProduct.findMany({
          where: {
            OR: [{ commercialDescHtml: { not: null } }, { barcode: { not: null } }],
          },
          select: { sku: true, elmarkCode: true, commercialDescHtml: true, barcode: true },
        }),
      ]);

      const activePromoLocks = await this.deps.variantPromoService.getActivePromoPriceMapForSkus(
        products.map((p: any) => p.sku)
      );

      const blacklistCtx = buildBlacklistContext(blacklistRule);

      const collectionByHandle = new Map<string, string>();
      for (const c of collections || []) {
        if (c.handle && c.shopifyId) {
          collectionByHandle.set(c.handle, toCollectionGid(c.shopifyId));
        }
      }

      const mappingBySku = new Map<string, any>();
      for (const m of mappings || []) {
        if (m.zucchettiSku) {
          mappingBySku.set(m.zucchettiSku, m);
          mappingBySku.set(m.zucchettiSku.trim().toUpperCase(), m);
        }
      }

      const elmarkHtmlMap = this.buildElmarkHtmlMap(elmarkHtmlRows || []);
      const elmarkBarcodeMap = this.buildElmarkBarcodeMap(elmarkHtmlRows || []);

      const blacklistedProducts: any[] = [];
      const activeProducts: any[] = [];

      for (const p of products) {
        if (isProductBlacklisted(p, lookups, blacklistCtx)) {
          blacklistedProducts.push(p);
        } else {
          activeProducts.push(p);
        }
      }

      if (blacklistedProducts.length > 0) {
        log.info(
          `🚫 Rimossi ${blacklistedProducts.length} articoli dalla sync attiva a causa della Blacklist. (Saranno forzati a DRAFT su Shopify)`,
          { module: 'worker-shopify-push' }
        );
      }

      result.total = activeProducts.length;

      log.info('🔄 Recupero mapping Shopify...', { module: 'worker-shopify-push' });
      const existingProducts = await this.fetchShopifyProducts();
      const skuToShopifyData = this.buildSkuMap(existingProducts);

      // 2. Forza a DRAFT su Shopify e DB (UPPERCASE 'DRAFT') eventuali prodotti blacklistati attivi
      for (const bp of blacklistedProducts) {
        const existingData =
          skuToShopifyData.get(bp.sku) ??
          skuToShopifyData.get(String(bp.sku || '').toUpperCase()) ??
          (bp.shopifyId
            ? { id: toProductGid(bp.shopifyId), status: String(bp.shopifyStatus || '').toUpperCase() }
            : undefined);

        if (existingData && String(existingData.status || '').toUpperCase() === 'ACTIVE') {
          try {
            const targetGid = toProductGid(existingData.id);
            const ghostRes = await this.deps.graphql<any>(
              `mutation($input: ProductSetInput!, $sync: Boolean!) {
                productSet(input: $input, synchronous: $sync) {
                  userErrors { message }
                }
              }`,
              { input: { id: targetGid, status: 'DRAFT' }, sync: true },
              this.storeType
            );
            const ghostErrors = ghostRes?.productSet?.userErrors || [];
            if (ghostErrors.length > 0) {
              throw new Error(ghostErrors.map((e: any) => e.message).join(', '));
            }

            log.info(`👻 Articolo ${bp.sku} convertito in DRAFT Shopify (incluso in Blacklist)`, {
              module: 'worker-shopify-push',
            });

            await this.deps.prisma.product.update({
              where: bp.id ? { id: bp.id } : { sku: bp.sku },
              data: { shopifyStatus: 'DRAFT' },
            });
            result.updated++;
          } catch (e: any) {
            log.error(`❌ Errore ghosting DRAFT per ${bp.sku}: ${e.message}`, { module: 'worker-shopify-push' });
            result.errors++;
          }
        }
      }

      const batchCtx: BatchSyncContext = {
        lookups,
        blacklistCtx,
        collectionByHandle,
        mappingBySku,
        elmarkHtmlMap,
        elmarkBarcodeMap,
        activePromoLocks,
      };

      // 3. Sincronizzazione prodotti attivi
      for (const product of activeProducts) {
        try {
          const itemResult = await this.syncSingleProduct(product, skuToShopifyData, batchCtx);
          result.details.push(itemResult);

          switch (itemResult.action) {
            case 'created':
              result.created++;
              break;
            case 'updated':
              result.updated++;
              break;
            case 'skipped':
              result.skipped++;
              break;
            case 'error':
              result.errors++;
              break;
          }
        } catch (error: any) {
          log.error(`Errore sync prodotto ${product.sku}: ${error.message}`, { module: 'worker-shopify-push' });
          result.errors++;
          result.details.push({ sku: product.sku, action: 'error', error: error.message });
        }
      }

      log.info(
        `✅ Sync Shopify completata: ${result.created} creati, ${result.updated} aggiornati, ${result.skipped} saltati, ${result.errors} errori`,
        { module: 'worker-shopify-push' }
      );
      return result;
    } catch (error: any) {
      log.error(`❌ Errore fatale sync prodotti: ${error.message}`, { module: 'worker-shopify-push' });
      throw error;
    }
  }

  async syncStockOnly(): Promise<SyncResult> {
    const result: SyncResult = { total: 0, created: 0, updated: 0, skipped: 0, errors: 0, details: [] };
    try {
      log.info('📦 Inizio sync STOCK ONLY Database -> Shopify', { module: 'worker-shopify-push' });

      if (!this.deps.isWritesEnabled()) {
        log.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass sync STOCK ONLY per sicurezza.', { module: 'worker-shopify-push' });
        return result;
      }

      await this.ensureLocationIds();
      const products = await this.deps.prisma.product.findMany({ where: { publishedOnWeb: true } });
      const existingProducts = await this.fetchShopifyProducts();
      const skuToShopifyData = this.buildSkuMap(existingProducts);

      result.total = products.length;

      for (const product of products) {
        if (product.isFlashPromoLock) {
          result.skipped++;
          continue;
        }
        const existingProductData =
          skuToShopifyData.get(product.sku) ?? skuToShopifyData.get(String(product.sku || '').toUpperCase());
        if (existingProductData && existingProductData.inventoryItemId) {
          try {
            await this.deps.graphql(
              `mutation($input: InventorySetOnHandQuantitiesInput!) {
                inventorySetOnHandQuantities(input: $input) {
                  userErrors { message }
                }
              }`,
              {
                input: {
                  reason: 'correction',
                  setQuantities: [
                    {
                      locationId: this.locationPr,
                      inventoryItemId: existingProductData.inventoryItemId,
                      quantity: product.stock,
                    },
                    {
                      locationId: this.locationEk,
                      inventoryItemId: existingProductData.inventoryItemId,
                      quantity: product.stockEk || 0,
                    },
                  ],
                },
              },
              this.storeType
            );
            result.updated++;
          } catch (e: any) {
            log.error(`Errore stock sync ${product.sku}: ${e.message}`, { module: 'worker-shopify-push' });
            result.errors++;
          }
        } else {
          result.skipped++;
        }
      }
      log.info(
        `✅ Sync Stock Shopify completata: ${result.updated} aggiornati, ${result.skipped} saltati, ${result.errors} errori`,
        { module: 'worker-shopify-push' }
      );
      return result;
    } catch (error: any) {
      log.error(`❌ Errore fatale sync stock: ${error.message}`, { module: 'worker-shopify-push' });
      throw error;
    }
  }

  async syncDifferentialStock(): Promise<SyncResult> {
    const result: SyncResult = { total: 0, created: 0, updated: 0, skipped: 0, errors: 0, details: [] };
    try {
      log.info('📦 Inizio DIFFERENTIAL STOCK sync Database -> Shopify (GraphQL)', { module: 'worker-shopify-push' });

      if (!this.deps.isWritesEnabled()) {
        log.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass DIFFERENTIAL STOCK per sicurezza.', {
          module: 'worker-shopify-push',
        });
        return result;
      }

      await this.ensureLocationIds();

      const products = await this.deps.prisma.product.findMany({
        where: { publishedOnWeb: true, shopifyId: { not: null } },
        select: { id: true, sku: true, stock: true, stockEk: true, isFlashPromoLock: true },
      });

      const mappings = await this.deps.prisma.productMapping.findMany({
        where: { zucchettiSku: { in: products.map((p: any) => p.sku) } },
        select: { zucchettiSku: true, lastSyncedStock: true, shopifyProductId: true },
      });

      const masterDirectives = loadMasterCatalogDirectives();
      const singleCheckoutLocationId = (process.env.SINGLE_CHECKOUT_LOCATION_ID || '').trim();
      const computeTargetStock = (p: any): number => {
        const rawTotal = Math.max(0, Math.floor((p.stock || 0) + (p.stockEk || 0)));
        const directive = masterDirectives.get(String(p.sku || '').trim().toUpperCase());
        const nUnits = Math.max(1, Number(directive?.nUnitaVarianteShopify) || 1);
        return nUnits > 1 ? Math.floor(rawTotal / nUnits) : rawTotal;
      };

      const mappingDict = new Map<string, any>((mappings || []).map((m: any) => [m.zucchettiSku, m]));

      const diffProducts = products.filter((p: any) => {
        if (p.isFlashPromoLock) return false;
        const map = mappingDict.get(p.sku);
        const totalStock = computeTargetStock(p);
        if (!map) return true;
        return totalStock !== map.lastSyncedStock;
      });

      result.total = diffProducts.length;

      if (diffProducts.length === 0) {
        log.info('✅ Nessuna variazione di stock da sincronizzare verso Shopify.', { module: 'worker-shopify-push' });
        return result;
      }

      log.info(`📦 Trovate ${diffProducts.length} variazioni di stock. Fetching InventoryItem IDs...`, {
        module: 'worker-shopify-push',
      });

      const existingShopifyData = await this.fetchShopifyProducts();
      const skuToShopifyData = this.buildSkuMap(existingShopifyData);

      // Ogni prodotto genera 2 mutation inventorySetOnHandQuantities (PR + EK) da 10 punti ciascuna (20 punti/SKU).
      // Con maxBatchSize = 40 -> max 800 punti per query, sempre sotto il limite Shopify di 1000 punti.
      const maxBatchSize = 40;

      for (let i = 0; i < diffProducts.length; i += maxBatchSize) {
        const batch = diffProducts.slice(i, i + maxBatchSize);
        const mutationInputs: string[] = [];
        const batchUpdates: Array<{ sku: string; totalStock: number }> = [];
        // alias GraphQL (idx_N) -> SKU, per attribuire gli userErrors al singolo articolo
        const aliasToSku = new Map<string, string>();

        for (let bIdx = 0; bIdx < batch.length; bIdx++) {
          const p = batch[bIdx];
          const sData = skuToShopifyData.get(p.sku) ?? skuToShopifyData.get(String(p.sku || '').toUpperCase());
          if (!sData || !sData.inventoryItemId) {
            result.skipped++;
            continue;
          }

          const invId = sData.inventoryItemId;
          const safeAlias = `idx_${bIdx}`;
          aliasToSku.set(safeAlias, p.sku);
          const targetStock = computeTargetStock(p);

          if (singleCheckoutLocationId) {
            mutationInputs.push(`
              sc_${safeAlias}: inventorySetOnHandQuantities(input: { reason: "correction", setQuantities: [{ inventoryItemId: "${invId}", locationId: "${singleCheckoutLocationId}", quantity: ${targetStock} }] }) {
                userErrors { field message }
              }
            `);
          } else {
            mutationInputs.push(`
              pr_${safeAlias}: inventorySetOnHandQuantities(input: { reason: "correction", setQuantities: [{ inventoryItemId: "${invId}", locationId: "${this.locationPr}", quantity: ${p.stock || 0} }] }) {
                userErrors { field message }
              }
              ek_${safeAlias}: inventorySetOnHandQuantities(input: { reason: "correction", setQuantities: [{ inventoryItemId: "${invId}", locationId: "${this.locationEk}", quantity: ${p.stockEk || 0} }] }) {
                userErrors { field message }
              }
            `);
          }
          batchUpdates.push({ sku: p.sku, totalStock: targetStock });
        }

        if (mutationInputs.length > 0) {
          const query = `mutation { ${mutationInputs.join('\n')} }`;
          try {
            const gqlRes = await this.deps.graphql<any>(query, undefined, this.storeType);
            // Errori attribuiti per SKU: un singolo articolo con errore NON deve bloccare la registrazione
            // degli altri (altrimenti l'intero batch viene rinviato a Shopify ogni 30s all'infinito).
            const failedSkus = new Set<string>();
            const unstockedSkus = new Set<string>(); // non stoccati in una location, quantità 0 -> nulla da scrivere
            const toActivate: Array<{ sku: string; inventoryItemId: string; locationId: string }> = [];
            for (const key of Object.keys(gqlRes || {})) {
              const userErrors = gqlRes[key]?.userErrors;
              if (Array.isArray(userErrors) && userErrors.length > 0) {
                const sku = aliasToSku.get(key.replace(/^(sc|pr|ek)_/, ''));
                const msg = String(userErrors[0].message || '');
                const isSc = key.startsWith('sc_');
                const isEk = key.startsWith('ek_');
                if (sku && /not stocked at the location/i.test(msg)) {
                  // Articolo non attivo nella location Shopify: ritentare la stessa mutation non lo risolve mai.
                  const prod: any = batch.find((b2: any) => b2.sku === sku);
                  const qty = isSc
                    ? computeTargetStock(prod)
                    : Number((isEk ? prod?.stockEk : prod?.stock) || 0);
                  const sData = skuToShopifyData.get(sku) ?? skuToShopifyData.get(sku.toUpperCase());
                  if (qty === 0) {
                    unstockedSkus.add(sku);
                  } else if (sData?.inventoryItemId) {
                    failedSkus.add(sku); // non registrato: verrà ripreso dal ciclo successivo dopo l'attivazione
                    toActivate.push({
                      sku,
                      inventoryItemId: sData.inventoryItemId,
                      locationId: isSc ? singleCheckoutLocationId : (isEk ? this.locationEk : this.locationPr),
                    });
                  } else {
                    failedSkus.add(sku);
                  }
                } else if (sku) {
                  failedSkus.add(sku);
                } else {
                  // alias sconosciuto: comportamento prudente (considera fallito l'intero batch)
                  for (const u of batchUpdates) failedSkus.add(u.sku);
                }
                log.error(`Errore GraphQL stock per ${key}${sku ? ` (SKU ${sku})` : ''}: ${msg}`, {
                  module: 'worker-shopify-push',
                });
              }
            }

            // Attivazione dell'inventory item nella location mancante (senza quantità: la imposta il ciclo successivo)
            for (const act of toActivate) {
              try {
                const actRes = await this.deps.graphql<any>(
                  `mutation { inventoryActivate(inventoryItemId: "${act.inventoryItemId}", locationId: "${act.locationId}") { userErrors { field message } } }`,
                  undefined,
                  this.storeType
                );
                const actErrs = actRes?.inventoryActivate?.userErrors || [];
                if (actErrs.length > 0) {
                  log.error(`Attivazione location fallita per SKU ${act.sku}: ${actErrs[0].message}`, { module: 'worker-shopify-push' });
                } else {
                  log.info(`📍 SKU ${act.sku} attivato nella location ${act.locationId}; stock impostato al prossimo ciclo.`, { module: 'worker-shopify-push' });
                }
              } catch (actErr: any) {
                log.error(`Attivazione location errore per SKU ${act.sku}: ${actErr.message}`, { module: 'worker-shopify-push' });
              }
            }

            const okUpdates = batchUpdates.filter(u => !failedSkus.has(u.sku));
            if (okUpdates.length > 0) {
              const upserts = okUpdates.map(u => {
                const sData = skuToShopifyData.get(u.sku) ?? skuToShopifyData.get(u.sku.toUpperCase());
                const pid = toProductGid(sData?.id || mappingDict.get(u.sku)?.shopifyProductId || '');
                return this.deps.prisma.productMapping.upsert({
                  where: { zucchettiSku: u.sku },
                  update: { lastSyncedStock: u.totalStock },
                  create: {
                    zucchettiSku: u.sku,
                    shopifyProductId: pid,
                    lastSyncedStock: u.totalStock,
                  },
                });
              });
              // Esecuzione a chunk paralleli senza interactive $transaction (evita timeout 5000ms su Neon con 40 upsert)
              for (let c = 0; c < upserts.length; c += 10) {
                await Promise.all(upserts.slice(c, c + 10));
              }
              // Gli SKU "non stoccati" con quantità 0 nella location sono considerati allineati (nulla da scrivere).
              result.updated += okUpdates.length - unstockedSkus.size;
              result.skipped += unstockedSkus.size;
            }
            result.errors += failedSkus.size;
          } catch (e: any) {
            log.error(`Errore batch GraphQL stock: ${e.message}`, { module: 'worker-shopify-push' });
            result.errors += batchUpdates.length;
          }
        }
      }

      log.info(
        `✅ Differential Stock Sync completata: ${result.updated} aggiornati, ${result.skipped} saltati, ${result.errors} errori`,
        { module: 'worker-shopify-push' }
      );
      return result;
    } catch (error: any) {
      log.error(`❌ Errore fatale differential stock sync: ${error.message}`, { module: 'worker-shopify-push' });
      throw error;
    }
  }

  /**
   * Sync differenziale prezzi Zucchetti -> Shopify (GraphQL 2026-01):
   * - Usa `productVariantsBulkUpdate(productId, variants: [{ id, price, compareAtPrice }])` al posto della vecchia `productVariantUpdate`.
   * - Rispetta rigorosamente `ShopifyVariantPromoLock` attivo: se uno SKU è in promo multi-giorno,
   *   invia `compareAtPrice = listino_zucchetti` e `price = listino_zucchetti_scontato` (mai il prezzo pieno!).
   * - Se non è in promo, invia `price = listino_zucchetti` e `compareAtPrice = null`.
   */
  async syncDifferentialPrices(): Promise<SyncResult> {
    const result: SyncResult = { total: 0, created: 0, updated: 0, skipped: 0, errors: 0, details: [] };
    try {
      log.info('💰 Inizio DIFFERENTIAL PRICE sync Database -> Shopify (GraphQL productVariantsBulkUpdate)', {
        module: 'worker-shopify-push',
      });

      if (!this.deps.isWritesEnabled()) {
        log.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass DIFFERENTIAL PRICE per sicurezza.', {
          module: 'worker-shopify-push',
        });
        return result;
      }

      const products = await this.deps.prisma.product.findMany({
        where: { publishedOnWeb: true, shopifyId: { not: null } },
        select: {
          id: true,
          sku: true,
          barcode: true,
          brand: true,
          priceList: true,
          stockEk: true,
          rawStockEk: true,
          price: true,
          shopifyId: true,
        },
      });

      const mappings = await this.deps.prisma.productMapping.findMany({
        where: { zucchettiSku: { in: products.map((p: any) => p.sku) } },
        select: { zucchettiSku: true, lastSyncedPrice: true, lastSyncedBarcode: true, shopifyProductId: true },
      });

      const mappingDict = new Map<string, any>((mappings || []).map((m: any) => [m.zucchettiSku, m]));

      const diffProducts = products.filter((p: any) => {
        const map = mappingDict.get(p.sku);
        if (!map || map.lastSyncedPrice === null || map.lastSyncedPrice === undefined) return true;
        return p.price !== map.lastSyncedPrice;
      });

      result.total = diffProducts.length;

      if (diffProducts.length === 0) {
        log.info('✅ Nessuna variazione di prezzo da sincronizzare verso Shopify.', { module: 'worker-shopify-push' });
        return result;
      }

      log.info(
        `💰 Trovate ${diffProducts.length} variazioni di prezzo. Caricamento lock promo e Variant IDs...`,
        { module: 'worker-shopify-push' }
      );

      const activePromoLocks = await this.deps.variantPromoService.getActivePromoPriceMapForSkus(
        diffProducts.map((p: any) => p.sku)
      );

      const existingShopifyData = await this.fetchShopifyProducts();
      const skuToProductAndVariant = new Map<string, { productId: string; variantId: string }>();
      for (const prod of existingShopifyData) {
        const normalizedPid = toProductGid(prod.id);
        for (const v of prod.variants) {
          if (v.sku) {
            const info = { productId: normalizedPid, variantId: v.id };
            skuToProductAndVariant.set(v.sku, info);
            skuToProductAndVariant.set(v.sku.trim().toUpperCase(), info);
          }
        }
      }

      // Raggruppa per productId (normalmente 1 variante = 1 prodotto, supporta anche multi-variante)
      interface GroupedVariantPriceUpdate {
        productId: string;
        variantsInput: Array<{ id: string; price: string; compareAtPrice: string | null; barcode: string | null }>;
        items: Array<{
          sku: string;
          basePrice: number;
          validBarcode: string | null;
          effective: EffectiveVariantPriceResult;
          activeLock: ActiveVariantPromoLockInfo | null;
        }>;
      }

      const groupedByProduct = new Map<string, GroupedVariantPriceUpdate>();

      for (const p of diffProducts) {
        const sku = String(p.sku);
        const activeLock = activePromoLocks.get(sku) ?? activePromoLocks.get(sku.toUpperCase()) ?? null;
        const resolvedShopify =
          skuToProductAndVariant.get(sku) ??
          skuToProductAndVariant.get(sku.toUpperCase()) ??
          (activeLock?.shopifyVariantId && (activeLock.shopifyProductId || p.shopifyId)
            ? {
                productId: toProductGid(activeLock.shopifyProductId || p.shopifyId),
                variantId: activeLock.shopifyVariantId,
              }
            : undefined);

        if (!resolvedShopify || !resolvedShopify.productId || !resolvedShopify.variantId) {
          result.skipped++;
          result.details.push({ sku, action: 'skipped', reason: 'variant_not_found' });
          continue;
        }

        const basePrice = Number(p.price || 0);
        const validBarcode = this.deps.sanitizeGtin(p.barcode);
        const effective = this.deps.variantPromoService.computeEffectiveVariantPrice(basePrice, activeLock);

        let group = groupedByProduct.get(resolvedShopify.productId);
        if (!group) {
          group = {
            productId: resolvedShopify.productId,
            variantsInput: [],
            items: [],
          };
          groupedByProduct.set(resolvedShopify.productId, group);
        }

        group.variantsInput.push({
          id: resolvedShopify.variantId,
          price: effective.priceStr,
          compareAtPrice: effective.compareAtPriceStr,
          barcode: validBarcode,
        });
        group.items.push({ sku, basePrice, validBarcode, effective, activeLock });
      }

      const productGroups = Array.from(groupedByProduct.values());
      const maxBatchSize = 50;

      for (let i = 0; i < productGroups.length; i += maxBatchSize) {
        const batch = productGroups.slice(i, i + maxBatchSize);
        const varDefs: string[] = [];
        const fields: string[] = [];
        const variables: Record<string, unknown> = {};

        batch.forEach((grp, idx) => {
          const pidVar = `pid_${idx}`;
          const varsVar = `vars_${idx}`;
          varDefs.push(`$${pidVar}: ID!`, `$${varsVar}: [ProductVariantsBulkInput!]!`);
          fields.push(`
            b_${idx}: productVariantsBulkUpdate(productId: $${pidVar}, variants: $${varsVar}) {
              productVariants { id price compareAtPrice barcode }
              userErrors { field message }
            }
          `);
          variables[pidVar] = grp.productId;
          variables[varsVar] = grp.variantsInput;
        });

        const mutation = `mutation DiffPriceBulkBatch(${varDefs.join(', ')}) {\n${fields.join('\n')}\n}`;

        try {
          const gqlRes = await this.deps.graphql<any>(mutation, variables, this.storeType);
          const dbOps: any[] = [];
          let succeededItems = 0;

          batch.forEach((grp, idx) => {
            const aliasKey = `b_${idx}`;
            const userErrors = gqlRes?.[aliasKey]?.userErrors || [];
            if (userErrors.length > 0) {
              log.error(
                `Errore GraphQL productVariantsBulkUpdate per ${grp.productId}: ${userErrors
                  .map((e: any) => e.message)
                  .join(', ')}`,
                { module: 'worker-shopify-push' }
              );
              result.errors += grp.items.length;
              for (const item of grp.items) {
                result.details.push({
                  sku: item.sku,
                  action: 'error',
                  error: userErrors.map((e: any) => e.message).join(', '),
                });
              }
              return;
            }

            for (const item of grp.items) {
              succeededItems++;
              dbOps.push(
                this.deps.prisma.productMapping.upsert({
                  where: { zucchettiSku: item.sku },
                  update: {
                    lastSyncedPrice: item.basePrice,
                    lastSyncedBarcode: item.validBarcode,
                  },
                  create: {
                    zucchettiSku: item.sku,
                    shopifyProductId: grp.productId,
                    lastSyncedPrice: item.basePrice,
                    lastSyncedBarcode: item.validBarcode,
                  },
                })
              );

              if (
                item.effective.isPromoLocked &&
                item.effective.appliedLockId &&
                this.deps.prisma.shopifyVariantPromoLock?.update &&
                item.activeLock &&
                (item.activeLock.originalPrice !== item.basePrice ||
                  item.activeLock.promoPrice !== item.effective.price)
              ) {
                dbOps.push(
                  this.deps.prisma.shopifyVariantPromoLock.update({
                    where: { id: item.effective.appliedLockId },
                    data: {
                      originalPrice: item.basePrice,
                      promoPrice: item.effective.price,
                    },
                  })
                );
              }

              result.details.push({
                sku: item.sku,
                action: 'updated',
                price: item.effective.price,
                compareAtPrice: item.effective.compareAtPrice,
                isPromoLocked: item.effective.isPromoLocked,
              });
            }
          });

          if (dbOps.length > 0) {
            // Esecuzione a chunk paralleli senza interactive $transaction (evita timeout 5000ms su Neon con molti upsert)
            for (let c = 0; c < dbOps.length; c += 10) {
              await Promise.all(dbOps.slice(c, c + 10));
            }
            result.updated += succeededItems;
          }
        } catch (e: any) {
          const failedCount = batch.reduce((acc, g) => acc + g.items.length, 0);
          log.error(`Errore batch GraphQL price: ${e.message}`, { module: 'worker-shopify-push' });
          result.errors += failedCount;
        }
      }

      log.info(
        `✅ Differential Price Sync completata: ${result.updated} aggiornati, ${result.skipped} saltati, ${result.errors} errori`,
        { module: 'worker-shopify-push' }
      );
      return result;
    } catch (error: any) {
      log.error(`❌ Errore fatale differential price sync: ${error.message}`, { module: 'worker-shopify-push' });
      throw error;
    }
  }

  /**
   * Backfill e allineamento differenziale del campo nativo `variant.barcode` (EAN-8 / UPC-A / EAN-13 / GTIN-14)
   * tramite GraphQL `productVariantsBulkUpdate` (`2026-01`):
   * - Valida ogni codice con GS1 Modulo-10 (`sanitizeGtin`): se mancante o non valido invia `barcode: null`.
   * - NON passa MAI `price` né `compareAtPrice` in `ProductVariantsBulkInput`: le varianti sotto
   *   `ShopifyVariantPromoLock` o Flash Promo restano intatte al 100%.
   */
  async syncVariantBarcodes(): Promise<SyncResult> {
    const result: SyncResult = { total: 0, created: 0, updated: 0, skipped: 0, errors: 0, details: [] };
    try {
      log.info('🏷️ Inizio BARCODE (EAN/GTIN) sync Database -> Shopify (GraphQL productVariantsBulkUpdate)', {
        module: 'worker-shopify-push',
      });

      if (!this.deps.isWritesEnabled()) {
        log.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass BARCODE sync per sicurezza.', {
          module: 'worker-shopify-push',
        });
        return result;
      }

      const [products, elmarkRows] = await Promise.all([
        this.deps.prisma.product.findMany({
          select: {
            id: true,
            sku: true,
            barcode: true,
            brand: true,
            priceList: true,
            stockEk: true,
            rawStockEk: true,
            shopifyId: true,
            shopifyStatus: true,
          },
        }),
        this.deps.prisma.elmarkProcessedProduct?.findMany
          ? this.deps.prisma.elmarkProcessedProduct.findMany({
              where: { barcode: { not: null } },
              select: { sku: true, elmarkCode: true, barcode: true },
            })
          : Promise.resolve([]),
      ]);

      const elmarkBarcodeMap = this.buildElmarkBarcodeMap(elmarkRows || []);
      const dbBySku = new Map<string, any>();
      for (const p of products || []) {
        if (p.sku) {
          dbBySku.set(p.sku, p);
          dbBySku.set(String(p.sku).trim().toUpperCase(), p);
        }
      }

      const existingShopifyData = await this.fetchShopifyProducts();
      result.total = existingShopifyData.length;

      interface GroupedBarcodeUpdate {
        productId: string;
        variantsInput: Array<{ id: string; barcode: string | null }>;
        items: Array<{ sku: string; expectedBarcode: string | null }>;
      }

      const groups: GroupedBarcodeUpdate[] = [];

      for (const sProd of existingShopifyData) {
        const productId = toProductGid(sProd.id);
        const variantsInput: Array<{ id: string; barcode: string | null }> = [];
        const items: Array<{ sku: string; expectedBarcode: string | null }> = [];

        for (const v of sProd.variants) {
          const sku = String(v.sku || '').trim();
          if (!sku || !v.id) {
            result.skipped++;
            continue;
          }

          const dbProd = dbBySku.get(sku) ?? dbBySku.get(sku.toUpperCase()) ?? null;
          const expectedBarcode = dbProd ? this.resolveProductBarcode(dbProd, elmarkBarcodeMap) : null;
          const currentShopifyBarcode =
            v.barcode !== null && v.barcode !== undefined ? String(v.barcode) : null;

          // Già allineato su Shopify -> zero mutazioni superflue
          if (currentShopifyBarcode === expectedBarcode) {
            result.skipped++;
            continue;
          }

          variantsInput.push({
            id: v.id,
            barcode: expectedBarcode,
          });
          items.push({ sku, expectedBarcode });
        }

        if (variantsInput.length > 0) {
          groups.push({ productId, variantsInput, items });
        }
      }

      if (groups.length === 0) {
        log.info('✅ Tutte le varianti Shopify hanno già il barcode EAN/GTIN allineato.', {
          module: 'worker-shopify-push',
        });
        return result;
      }

      log.info(
        `🏷️ Trovati ${groups.length} prodotti Shopify da aggiornare con variant.barcode (zero impatto su price/compareAtPrice)...`,
        { module: 'worker-shopify-push' }
      );

      const maxBatchSize = 25;
      for (let i = 0; i < groups.length; i += maxBatchSize) {
        const batch = groups.slice(i, i + maxBatchSize);
        const varDefs: string[] = [];
        const fields: string[] = [];
        const variables: Record<string, unknown> = {};

        batch.forEach((grp, idx) => {
          const pidVar = `pid_${idx}`;
          const varsVar = `vars_${idx}`;
          varDefs.push(`$${pidVar}: ID!`, `$${varsVar}: [ProductVariantsBulkInput!]!`);
          fields.push(`
            b_${idx}: productVariantsBulkUpdate(productId: $${pidVar}, variants: $${varsVar}) {
              productVariants { id barcode }
              userErrors { field message }
            }
          `);
          variables[pidVar] = grp.productId;
          variables[varsVar] = grp.variantsInput;
        });

        const mutation = `mutation BarcodeBulkBatch(${varDefs.join(', ')}) {\n${fields.join('\n')}\n}`;

        try {
          const gqlRes = await this.deps.graphql<any>(mutation, variables, this.storeType);
          const dbOps: any[] = [];
          let batchUpdated = 0;

          batch.forEach((grp, idx) => {
            const aliasKey = `b_${idx}`;
            const userErrors = gqlRes?.[aliasKey]?.userErrors || [];
            if (userErrors.length > 0) {
              const errMsg = userErrors.map((e: any) => e.message).join(', ');
              log.error(`Errore GraphQL barcode update per ${grp.productId}: ${errMsg}`, {
                module: 'worker-shopify-push',
              });
              result.errors += grp.items.length;
              return;
            }

            for (const item of grp.items) {
              batchUpdated++;
              if (this.deps.prisma.productMapping?.upsert) {
                dbOps.push(
                  this.deps.prisma.productMapping.upsert({
                    where: { zucchettiSku: item.sku },
                    update: { lastSyncedBarcode: item.expectedBarcode },
                    create: {
                      zucchettiSku: item.sku,
                      shopifyProductId: grp.productId,
                      lastSyncedBarcode: item.expectedBarcode,
                    },
                  })
                );
              }
            }
          });

          if (dbOps.length > 0) {
            await Promise.all(dbOps);
          }
          result.updated += batchUpdated;

          if ((i + maxBatchSize) % 500 === 0 || i + maxBatchSize >= groups.length) {
            log.info(
              `🏷️ Progresso Barcode Sync: ${Math.min(i + maxBatchSize, groups.length)}/${groups.length} gruppi elaborati (aggiornati: ${result.updated}, errori: ${result.errors})`,
              { module: 'worker-shopify-push' }
            );
          }
        } catch (e: any) {
          const failedCount = batch.reduce((acc, g) => acc + g.items.length, 0);
          log.error(`Errore batch GraphQL barcode: ${e.message}`, { module: 'worker-shopify-push' });
          result.errors += failedCount;
        }
      }

      log.info(
        `✅ Barcode Sync completata: ${result.updated} varianti aggiornate, ${result.skipped} già allineate, ${result.errors} errori`,
        { module: 'worker-shopify-push' }
      );
      return result;
    } catch (error: any) {
      log.error(`❌ Errore fatale barcode sync: ${error.message}`, { module: 'worker-shopify-push' });
      throw error;
    }
  }

  private buildElmarkBarcodeMap(
    rows: Array<{ sku?: string | null; elmarkCode?: string | null; barcode?: string | null }>
  ): Map<string, string> {
    const map = new Map<string, string>();
    for (const ep of rows) {
      const valid = this.deps.sanitizeGtin(ep?.barcode);
      if (!valid) continue;
      if (ep.sku) {
        map.set(ep.sku, valid);
        map.set(ep.sku.trim().toUpperCase(), valid);
      }
      if (ep.elmarkCode) {
        map.set(ep.elmarkCode, valid);
        map.set(ep.elmarkCode.trim().toUpperCase(), valid);
      }
    }
    return map;
  }

  private resolveProductBarcode(product: any, elmarkBarcodeMap: Map<string, string>): string | null {
    const direct = this.deps.sanitizeGtin(product?.barcode);
    if (direct) return direct;

    const skuTrim = String(product?.sku || '').trim();
    if (!skuTrim) return null;
    const skuUpper = skuTrim.toUpperCase();

    const byFullSku = elmarkBarcodeMap.get(skuTrim) ?? elmarkBarcodeMap.get(skuUpper);
    if (byFullSku) return byFullSku;

    const isElmarkOrigin =
      product?.priceList === 'VAELK' ||
      String(product?.brand || '').trim().toUpperCase() === 'EK' ||
      Number(product?.stockEk || 0) > 0 ||
      Number(product?.rawStockEk || 0) > 0;

    if (isElmarkOrigin) {
      const dotIdx = skuUpper.indexOf('.');
      if (dotIdx !== -1 && dotIdx + 1 < skuUpper.length) {
        const afterDot = skuUpper.substring(dotIdx + 1).trim();
        if (afterDot) {
          return elmarkBarcodeMap.get(afterDot) ?? null;
        }
      }
    }

    return null;
  }

  private buildElmarkHtmlMap(
    rows: Array<{ sku: string; elmarkCode?: string | null; commercialDescHtml?: string | null }>
  ): Map<string, string> {
    const map = new Map<string, string>();
    for (const ep of rows) {
      const html = ep?.commercialDescHtml?.trim();
      if (!html) continue;
      if (ep.sku) {
        map.set(ep.sku, html);
        map.set(ep.sku.trim().toUpperCase(), html);
      }
      if (ep.elmarkCode) {
        map.set(ep.elmarkCode, html);
        map.set(ep.elmarkCode.trim().toUpperCase(), html);
      }
    }
    return map;
  }

  private resolveElmarkCommercialHtml(sku: string, elmarkHtmlMap: Map<string, string>): string | null {
    const skuTrim = String(sku || '').trim();
    if (!skuTrim) return null;
    const direct = elmarkHtmlMap.get(skuTrim) ?? elmarkHtmlMap.get(skuTrim.toUpperCase());
    if (direct) return direct;

    const dotIdx = skuTrim.indexOf('.');
    if (dotIdx !== -1 && dotIdx + 1 < skuTrim.length) {
      const manufacturerCode = skuTrim.substring(dotIdx + 1).trim();
      if (manufacturerCode) {
        return elmarkHtmlMap.get(manufacturerCode) ?? elmarkHtmlMap.get(manufacturerCode.toUpperCase()) ?? null;
      }
    }
    return null;
  }

  private async ensureFixedMetafieldDefinitions(): Promise<void> {
    const fixedDefs: Array<{ key: string; name: string; type?: string }> = [
      { key: 'marca', name: 'Marca' },
      { key: 'gruppo', name: 'Gruppo' },
      { key: 'famiglia', name: 'Famiglia' },
      { key: 'categoria', name: 'Categoria' },
      { key: 'codice_zucchetti', name: 'Codice Zucchetti' },
      { key: 'unita_misura', name: 'Unità di Misura' },
      { key: 'listino', name: 'Listino' },
      { key: 'sconto_box', name: 'Sconto Scatola' },
      { key: 'box_qty', name: 'Quantità Unità Box/Kit', type: 'number_integer' },
      { key: 'formato_vendita', name: 'Formato di Vendita Kit/Box' },
      { key: 'min_qty_kit', name: 'Quantità Minima Kit Base', type: 'number_integer' },
      { key: 'collo_lungo', name: 'Collo Lungo >120cm' },
      { key: 'scheda_tecnica', name: 'Scheda Tecnica', type: 'multi_line_text_field' },
    ];

    for (const def of fixedDefs) {
      if (knownDefinitions.has(def.key)) continue;
      try {
        const res = await this.deps.graphql<any>(
          `mutation($def: MetafieldDefinitionInput!) {
            metafieldDefinitionCreate(definition: $def) {
              createdDefinition { id }
              userErrors { message code }
            }
          }`,
          {
            def: {
              namespace: 'custom',
              key: def.key,
              name: def.name,
              type: def.type || 'single_line_text_field',
              ownerType: 'PRODUCT',
              access: { storefront: 'PUBLIC_READ' },
            },
          },
          this.storeType
        );
        const errors = res?.metafieldDefinitionCreate?.userErrors || [];
        if (errors.length > 0 && !errors.some((e: any) => e.code === 'TAKEN')) {
          log.warn(`⚠️ MetafieldDefinition "${def.key}": ${errors.map((e: any) => e.message).join(', ')}`, {
            module: 'worker-shopify-push',
          });
        }
        knownDefinitions.add(def.key);
      } catch (err: any) {
        knownDefinitions.add(def.key);
        log.warn(`⚠️ Impossibile verificare MetafieldDefinition "${def.key}": ${err.message}`, {
          module: 'worker-shopify-push',
        });
      }
    }
  }

  private async ensureLocationIds(): Promise<void> {
    if (this.locationsChecked) return;
    this.locationsChecked = true;

    try {
      const res = await this.deps.graphql<any>(
        `{ locations(first: 10) { edges { node { id name } } } }`,
        undefined,
        this.storeType
      );
      const edges = res?.locations?.edges;
      if (Array.isArray(edges) && edges.length > 0) {
        let foundPr: string | null = null;
        let foundEk: string | null = null;
        for (const edge of edges) {
          const name = String(edge?.node?.name || '');
          if (name.includes('Archelia EL')) {
            foundEk = edge.node.id;
          } else if (name.includes('Contrada Piano')) {
            foundPr = edge.node.id;
          }
        }
        if (foundPr) this.locationPr = foundPr;
        if (foundEk) this.locationEk = foundEk;
        log.info(`📍 Shopify Locations: PR=${this.locationPr} | EK=${this.locationEk}`, {
          module: 'worker-shopify-push',
        });
      }
    } catch (error: any) {
      log.warn(`⚠️ Fallback alle Location GID predefinite (${error.message})`, {
        module: 'worker-shopify-push',
      });
    }
  }

  private async ensurePublicationIds(): Promise<void> {
    if (this.publicationsChecked) return;
    this.publicationsChecked = true;

    try {
      const res = await this.deps.graphql<any>(
        `{ publications(first: 20) { edges { node { id name } } } }`,
        undefined,
        this.storeType
      );
      const edges = res?.publications?.edges;
      if (Array.isArray(edges) && edges.length > 0) {
        const validPubs = edges.filter((e: any) => {
          const name = String(e?.node?.name || '');
          const lower = name.toLowerCase();
          return !lower.includes('point of sale') && !/\bpos\b/i.test(name);
        });
        this.publicationIds = validPubs.map((e: any) => e.node.id).filter(Boolean);
        if (this.publicationIds.length > 0) {
          const names = validPubs.map((e: any) => e.node.name).join(', ');
          log.info(`📢 Canali pubblicazione attivi (${this.publicationIds.length}, escluso POS): ${names}`, {
            module: 'worker-shopify-push',
          });
        }
      }
    } catch (error: any) {
      log.warn(`⚠️ Errore caricamento publications: ${error.message}`, { module: 'worker-shopify-push' });
    }
  }

  private async publishProduct(productId: string, sku: string): Promise<void> {
    await this.ensurePublicationIds();
    if (this.publicationIds.length === 0) return;

    try {
      const input = this.publicationIds.map(id => ({ publicationId: id }));
      const res = await this.deps.graphql<any>(
        `mutation($id: ID!, $input: [PublicationInput!]!) {
          publishablePublish(id: $id, input: $input) {
            userErrors { field message }
          }
        }`,
        { id: productId, input },
        this.storeType
      );

      const userErrors = res?.publishablePublish?.userErrors || [];
      if (userErrors.length > 0) {
        const errMsg = userErrors.map((e: any) => e.message).join(', ');
        if (!errMsg.includes('already published') && !errMsg.includes('already been published')) {
          log.error(`❌ Pubblicazione ${sku}: ${errMsg}`, { module: 'worker-shopify-push' });
        }
      }
    } catch (error: any) {
      log.error(`❌ Errore pubblicazione ${sku}: ${error.message}`, { module: 'worker-shopify-push' });
    }
  }

  private async fetchShopifyProducts(): Promise<ShopifyProductNodeInfo[]> {
    const allProducts: ShopifyProductNodeInfo[] = [];
    let hasNextPage = true;
    let cursor: string | null = null;

    while (hasNextPage) {
      const query = `
        query($cursor: String) {
          products(first: 250, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              status
              variants(first: 10) {
                nodes { id sku barcode price compareAtPrice inventoryItem { id } }
              }
            }
          }
        }
      `;
      const res: any = await this.deps.graphql<any>(query, { cursor }, this.storeType);
      const nodes = res?.products?.nodes || [];

      for (const node of nodes) {
        allProducts.push({
          id: toProductGid(node.id),
          status: String(node.status || 'ACTIVE').toUpperCase(),
          variants: (node.variants?.nodes || []).map((v: any) => ({
            id: v.id,
            sku: v.sku,
            barcode: v.barcode ?? null,
            price: v.price,
            compareAtPrice: v.compareAtPrice ?? null,
            inventory_item_id: v.inventoryItem?.id,
          })),
        });
      }

      hasNextPage = Boolean(res?.products?.pageInfo?.hasNextPage);
      cursor = res?.products?.pageInfo?.endCursor ?? null;
    }

    return allProducts;
  }

  private buildSkuMap(products: ShopifyProductNodeInfo[]): Map<string, SkuShopifyEntry> {
    const map = new Map<string, SkuShopifyEntry>();
    for (const product of products) {
      const normalizedPid = toProductGid(product.id);
      for (const variant of product.variants) {
        if (variant.sku) {
          const entry: SkuShopifyEntry = {
            id: normalizedPid,
            status: String(product.status || 'ACTIVE').toUpperCase(),
            variantId: variant.id,
            barcode: variant.barcode ?? null,
            inventoryItemId: variant.inventory_item_id,
          };
          map.set(variant.sku, entry);
          const upper = variant.sku.trim().toUpperCase();
          if (!map.has(upper)) map.set(upper, entry);
        }
      }
    }
    return map;
  }

  private async buildFallbackContextForSingleProduct(sku: string): Promise<BatchSyncContext> {
    await this.ensureLocationIds();
    await this.ensurePublicationIds();

    const dotIdx = sku.indexOf('.');
    const manufacturerCode = dotIdx !== -1 ? sku.substring(dotIdx + 1).trim() : sku;

    const [lookups, blacklistRule, collections, mapping, elmarkRows, activePromoLocks] = await Promise.all([
      this.deps.loadLookups({ prismaClient: this.deps.prisma }),
      this.deps.prisma.shopifyBlacklistRule?.findUnique
        ? this.deps.prisma.shopifyBlacklistRule.findUnique({ where: { id: 'singleton' } })
        : Promise.resolve(null),
      this.deps.prisma.shopifyCollection?.findMany
        ? this.deps.prisma.shopifyCollection.findMany({
            where: { shopifyId: { not: null }, toDelete: false },
            select: { handle: true, shopifyId: true },
          })
        : Promise.resolve([]),
      this.deps.prisma.productMapping?.findUnique
        ? this.deps.prisma.productMapping.findUnique({ where: { zucchettiSku: sku } })
        : Promise.resolve(null),
      this.deps.prisma.elmarkProcessedProduct?.findMany
        ? this.deps.prisma.elmarkProcessedProduct.findMany({
            where: {
              OR: [{ sku }, { elmarkCode: manufacturerCode }, { elmarkCode: sku }],
            },
            select: { sku: true, elmarkCode: true, commercialDescHtml: true, barcode: true },
          })
        : Promise.resolve([]),
      this.deps.variantPromoService.getActivePromoPriceMapForSkus([sku]),
    ]);

    const collectionByHandle = new Map<string, string>();
    for (const c of collections || []) {
      if (c.handle && c.shopifyId) {
        collectionByHandle.set(c.handle, toCollectionGid(c.shopifyId));
      }
    }

    const mappingBySku = new Map<string, any>();
    if (mapping) {
      mappingBySku.set(sku, mapping);
      mappingBySku.set(sku.trim().toUpperCase(), mapping);
    }

    return {
      lookups,
      blacklistCtx: buildBlacklistContext(blacklistRule),
      collectionByHandle,
      mappingBySku,
      elmarkHtmlMap: this.buildElmarkHtmlMap(elmarkRows || []),
      elmarkBarcodeMap: this.buildElmarkBarcodeMap(elmarkRows || []),
      activePromoLocks,
    };
  }

  async syncSingleProduct(
    product: any,
    skuToShopifyId: Map<string, { id: string; status: string; variantId?: string; inventoryItemId?: string }>,
    batchCtx?: BatchSyncContext
  ): Promise<{
    sku: string;
    action: 'created' | 'updated' | 'skipped' | 'error';
    shopifyId?: string;
    status?: 'ACTIVE' | 'DRAFT';
    price?: number;
    compareAtPrice?: number | null;
  }> {
    const sku = String(product.sku || '').trim();
    const ctx = batchCtx ?? (await this.buildFallbackContextForSingleProduct(sku));

    // 1. Traduzione tassonomia tramite lookups (parità 1:1 con V1 per le 5 Smart Collection SEO!)
    const brandName = resolveLookupName(ctx.lookups.brands, product.brand);
    const groupName = resolveLookupName(ctx.lookups.groups, product.productGroup);
    const familyName = resolveLookupName(ctx.lookups.families, product.family);
    const categoryName = resolveLookupName(ctx.lookups.categories, product.category);

    // 2. Parsing technicalDesc + generazione tag V1 + tag fascia Master
    const { data: techData } = parseTechnicalDesc(product.technicalDesc);
    const directive = (this.deps.masterDirectives ?? loadMasterCatalogDirectives()).get(sku.toUpperCase());
    const tags = Array.from(new Set([...generateTags(product, ctx.lookups, techData), ...buildMasterTags(directive)]));
    const isExcludedSerieCivile = isExcludedNonItCivilSeries(directive);

    // 3. Validazione requisiti pubblicazione Shopify (Foto + Stock + Blacklist + Esclusione Serie Civile No-IT + Critici Bloccati)
    const rawOrderUrls = extractOrderedImageUrls(product);
    const { validUrls: expectedOrderUrls, removedPlaceholderUrls } = await filterOutPlaceholderImageUrls(
      rawOrderUrls,
      ctx.placeholderCache
    );
    if (removedPlaceholderUrls.length > 0 && this.deps.isWritesEnabled() && product.id) {
      await this.deps.prisma.product
        .update({
          where: { id: product.id },
          data: {
            imageUrl: expectedOrderUrls[0] ?? null,
            imageUrls: expectedOrderUrls.length > 0 ? expectedOrderUrls : Prisma.DbNull,
          },
        })
        .catch(() => {});
    }
    const hasPhoto = expectedOrderUrls.length > 0;
    const isBlockedCritical = loadBlockedCriticalSkus().has(sku.toUpperCase());
    const rawStockPr = Number(product.stock ?? 0);
    const rawStockEk = Number(product.stockEk ?? 0);
    const totalStock = directive ? Number(directive.stockVendibileShopify ?? rawStockPr + rawStockEk) : rawStockPr + rawStockEk;
    const stockPr = directive ? (rawStockEk > 0 && rawStockPr === 0 ? 0 : totalStock) : rawStockPr;
    const stockEk = directive ? (rawStockEk > 0 && rawStockPr === 0 ? totalStock : 0) : rawStockEk;
    const hasStock = totalStock > 0;
    const isBlacklisted = isProductBlacklisted(product, ctx.lookups, ctx.blacklistCtx);
    const isValidForShopify = hasPhoto && hasStock && !isBlacklisted && !isExcludedSerieCivile && !isBlockedCritical;

    const existingProductData = skuToShopifyId.get(sku) ?? skuToShopifyId.get(sku.toUpperCase());
    const existingMapping = ctx.mappingBySku.get(sku) ?? ctx.mappingBySku.get(sku.toUpperCase());
    const rawExistingId = existingProductData?.id || product.shopifyId || existingMapping?.shopifyProductId;
    const existingId = rawExistingId ? toProductGid(String(rawExistingId)) : undefined;

    // Se l'articolo è nuovo su Shopify e non ha foto/stock (o è in blacklist), NON crearlo come ACTIVE né pubblicarlo!
    if (!existingId && !isValidForShopify) {
      log.info(
        `⏭️ [SKIP] ${sku} — Nuovo articolo senza requisiti per Shopify (Foto: ${hasPhoto}, Stock: ${hasStock}, Blacklist: ${isBlacklisted})`,
        { module: 'worker-shopify-push' }
      );
      return { sku, action: 'skipped' };
    }

    let targetStatus: 'ACTIVE' | 'DRAFT';
    if (isBlacklisted || !hasPhoto || isExcludedSerieCivile || isBlockedCritical) {
      // Guardia definitiva media + esclusione Serie Civile ELMARK non-IT + SKU critici bloccati
      targetStatus = 'DRAFT';
    } else {
      // SEO: un articolo non in blacklist con almeno 1 foto valida è/resta ACTIVE (Esaurito se stock 0)
      targetStatus = 'ACTIVE';
    }
    const productAny = product as typeof product & {
      kitTitle?: string | null;
      kitDescription?: string | null;
      kitFormatoVendita?: string | null;
    };
    const isBoxKitProduct = Boolean(
      productAny.kitTitle ||
        productAny.kitFormatoVendita ||
        (directive?.prefissoTitoloShopify && directive.prefissoTitoloShopify.trim().length > 0)
    );
    const boxMult = Number(product.unitMultiplier || 0);

    const rawBaseTitle =
      (productAny.kitTitle && productAny.kitTitle.trim().length > 0
        ? productAny.kitTitle
        : product.title || product.originalName || sku);
    const baseTitle = sanitizeProductTitle(rawBaseTitle, 150) || sku;
    const title = sanitizeProductTitle(
      applyMasterTitlePrefix(baseTitle, directive?.prefissoTitoloShopify),
      150
    ) || baseTitle;
    const seoTitle = title;

    // 4. Descrizione HTML completa: priorità a kitDescription (prodotti Kit/Box), poi commercialDescHtml, poi description/technicalDesc
    const elmarkFullHtml = this.resolveElmarkCommercialHtml(sku, ctx.elmarkHtmlMap);
    const rawHtml =
      productAny.kitDescription && productAny.kitDescription.trim().length > 0
        ? productAny.kitDescription
        : elmarkFullHtml && elmarkFullHtml.trim().length > 0
          ? elmarkFullHtml
          : product.description || product.technicalDesc || '';
    const descriptionHtml = this.deps.sanitizeHtml(rawHtml);

    // 5. Calcolo prezzo variante rispettando Master Catalogo + eventuale lock multi-giorno attivo + barcode GS1 Modulo-10
    const basePrice =
      directive && Number(directive.nuovoPrezzoVarianteEur) > 0
        ? Number(directive.nuovoPrezzoVarianteEur)
        : Number(product.price || 0);
    const activeLock = ctx.activePromoLocks.get(sku) ?? ctx.activePromoLocks.get(sku.toUpperCase()) ?? null;
    const effectivePrice = this.deps.variantPromoService.computeEffectiveVariantPrice(basePrice, activeLock);
    const validBarcode = this.resolveProductBarcode(product, ctx.elmarkBarcodeMap);

    // 6. Costruzione Metafields V1 + V2 (senza chiavi duplicate nello stesso namespace)
    const metafields: Array<{ namespace: string; key: string; value: string; type: string }> = [];
    const seenMetafields = new Set<string>();
    const addMetafield = (namespace: string, key: string, value: unknown, type: string = 'single_line_text_field') => {
      if (value === undefined || value === null) return;
      const strVal =
        type === 'multi_line_text_field'
          ? String(value).trim()
          : String(value).replace(/[\r\n]+/g, ' ').trim();
      if (!strVal) return;
      const composite = `${namespace}.${key}`;
      if (seenMetafields.has(composite)) return;
      seenMetafields.add(composite);
      metafields.push({ namespace, key, value: strVal, type });
    };

    if (brandName) addMetafield('custom', 'marca', brandName);
    if (groupName) addMetafield('custom', 'gruppo', groupName);
    if (familyName) addMetafield('custom', 'famiglia', familyName);
    if (categoryName) addMetafield('custom', 'categoria', categoryName);
    if (product.zucchettiCode) {
      addMetafield('custom', 'codice_zucchetti', product.zucchettiCode);
      addMetafield('zucchetti', 'codice_articolo_guid', product.zucchettiCode);
    }
    if (product.unit) addMetafield('custom', 'unita_misura', product.unit);
    if (product.priceList) addMetafield('custom', 'listino', product.priceList);
    if (product.originalName) {
      const nomeBreve = isBoxKitProduct
        ? applyMasterTitlePrefix(product.originalName, directive?.prefissoTitoloShopify)
        : product.originalName;
      addMetafield('custom', 'nome_breve', nomeBreve);
    }
    if (product.technicalDesc) {
      addMetafield('custom', 'scheda_tecnica', product.technicalDesc, 'multi_line_text_field');
    }
    if (isBoxKitProduct && boxMult > 1) {
      addMetafield('custom', 'box_qty', String(Math.round(boxMult)), 'number_integer');
      const formatoStr =
        productAny.kitFormatoVendita?.trim() ||
        directive?.prefissoTitoloShopify?.replace(/—\s*$/, '').trim() ||
        null;
      if (formatoStr) {
        addMetafield('custom', 'formato_vendita', formatoStr);
      }
      addMetafield('mm-google-shopping', 'multipack', String(Math.round(boxMult)), 'number_integer');
    } else if (directive && directive.minQtyKitBaseMetafield > 1) {
      addMetafield('custom', 'min_qty_kit', String(directive.minQtyKitBaseMetafield), 'number_integer');
    }
    if (directive?.multipackGoogleMerchant && directive.multipackGoogleMerchant > 1) {
      addMetafield('mm-google-shopping', 'multipack', String(directive.multipackGoogleMerchant), 'number_integer');
    }
    if (directive?.colloLungoOver120cm) {
      addMetafield('custom', 'collo_lungo', 'SI');
    }

    for (const [normalizedKey, value] of Object.entries(techData)) {
      addMetafield('custom', normalizedKey, value, 'single_line_text_field');
    }

    // 7. Calcolo collezioni da prisma.shopifyCollection (parità 1:1 con V1)
    const handles = new Set<string>();
    if (groupName) handles.add(toHandle(groupName));
    if (brandName) handles.add(toHandle(`marca-${brandName}`));
    if (familyName) handles.add(toHandle(groupName ? `${groupName}-${familyName}` : familyName));
    if (categoryName) {
      if (groupName && familyName) handles.add(toHandle(`${groupName}-${familyName}-${categoryName}`));
      else if (familyName) handles.add(toHandle(`${familyName}-${categoryName}`));
      else if (groupName) handles.add(toHandle(`${groupName}-${categoryName}`));
      else handles.add(toHandle(categoryName));
    }

    const collectionIds: string[] = [];
    for (const h of handles) {
      const cid = ctx.collectionByHandle.get(h);
      if (cid && !collectionIds.includes(cid)) {
        collectionIds.push(cid);
      }
    }

    const taxableWeightKg = calculateTaxableWeightKg(product, directive);
    const weightMeasurement = buildShopifyWeightMeasurement(taxableWeightKg);
    const singleCheckoutLocationId = (process.env.SINGLE_CHECKOUT_LOCATION_ID || '').trim();

    // 8. Costruzione ProductSetInput (GraphQL 2026-01)
    const productSetInput: any = {
      title,
      descriptionHtml,
      vendor: brandName || 'Archelia',
      productType: groupName || '',
      tags,
      metafields,
      seo: {
        title: seoTitle,
        description: product.metaDescription || '',
      },
      status: targetStatus,
      productOptions: [{ name: 'Title', position: 1, values: [{ name: 'Default Title' }] }],
      variants: [
        {
          optionValues: [{ name: 'Default Title', optionName: 'Title' }],
          price: effectivePrice.price,
          compareAtPrice: effectivePrice.compareAtPrice,
          barcode: validBarcode,
          inventoryItem: {
            sku,
            tracked: true,
            ...(weightMeasurement ? { measurement: weightMeasurement } : {}),
          },
          ...(!product.isFlashPromoLock && (singleCheckoutLocationId || this.locationPr || this.locationEk)
            ? {
                inventoryQuantities: singleCheckoutLocationId
                  ? [{ locationId: singleCheckoutLocationId, name: 'available', quantity: Math.max(0, totalStock) }]
                  : [
                      ...(this.locationPr && stockPr >= 0
                        ? [{ locationId: this.locationPr, name: 'available', quantity: stockPr }]
                        : []),
                      ...(this.locationEk && stockEk >= 0
                        ? [{ locationId: this.locationEk, name: 'available', quantity: stockEk }]
                        : []),
                    ],
              }
            : {}),
        },
      ],
    };

    if (collectionIds.length > 0) {
      productSetInput.collections = collectionIds;
    }

    if (existingId) {
      productSetInput.id = existingId;
    }

    const MUTATION = `mutation($input: ProductSetInput!, $sync: Boolean!) {
      productSet(input: $input, synchronous: $sync) {
        product { id handle }
        userErrors { field message }
      }
    }`;

    let res: any = await this.deps.graphql<any>(MUTATION, { input: productSetInput, sync: true }, this.storeType);
    let userErrors: Array<{ field?: string[]; message: string }> = res?.productSet?.userErrors || [];

    if (userErrors.some(e => String(e.message || '').includes('not stocked at the location'))) {
      log.warn(
        `⚠️ Magazzino non attivo su Shopify per ${sku}, riprovo productSet senza inventoryQuantities...`,
        { module: 'worker-shopify-push' }
      );
      delete productSetInput.variants[0].inventoryQuantities;
      res = await this.deps.graphql<any>(MUTATION, { input: productSetInput, sync: true }, this.storeType);
      userErrors = res?.productSet?.userErrors || [];
    }

    if (userErrors.length > 0) {
      throw new Error(userErrors.map(e => `${e.field?.join('.') || 'productSet'}: ${e.message}`).join(', '));
    }

    const productGid = toProductGid(res?.productSet?.product?.id || existingId || '');
    const productHandle: string | undefined = res?.productSet?.product?.handle || product.shopifyHandle || undefined;

    // 9. Upload / verifica idempotente immagini con alt descrittivo e deduplica lastSyncedImageHash
    const syncedImageHash = await this.uploadImages(
      productGid,
      product,
      expectedOrderUrls,
      title,
      brandName,
      existingMapping,
      Boolean(existingId)
    );

    // 10. Salvataggio coerente GID + shopifyStatus UPPERCASE ('ACTIVE' | 'DRAFT') su Product
    await this.deps.prisma.product.update({
      where: product.id ? { id: product.id } : { sku },
      data: {
        shopifyId: productGid,
        ...(productHandle ? { shopifyHandle: productHandle } : {}),
        shopifyStatus: targetStatus,
      },
    });

    // 11. Pubblicazione su Online Store (escluso POS) quando lo status target è ACTIVE
    if (targetStatus === 'ACTIVE') {
      await this.publishProduct(productGid, sku);
    }

    // 12. Se il prodotto aveva un lock promo attivo e il listino Zucchetti è variato, allinea il lock DB
    if (
      effectivePrice.isPromoLocked &&
      effectivePrice.appliedLockId &&
      this.deps.prisma.shopifyVariantPromoLock?.update &&
      activeLock &&
      (activeLock.originalPrice !== basePrice || activeLock.promoPrice !== effectivePrice.price)
    ) {
      await this.deps.prisma.shopifyVariantPromoLock.update({
        where: { id: effectivePrice.appliedLockId },
        data: {
          originalPrice: basePrice,
          promoPrice: effectivePrice.price,
        },
      });
    }

    // 13. Persistenza atomica ProductMapping (incluso lastSyncedImageHash restituito da uploadImages)
    const dotIndex = sku.indexOf('.');
    const manufacturerCode = dotIndex !== -1 ? sku.substring(dotIndex + 1) : sku;

    const hashPayload = JSON.stringify({
      title,
      descriptionHtml,
      vendor: brandName || 'Archelia',
      productType: groupName || '',
      tags,
      seoTitle,
      seoDesc: product.metaDescription || '',
      techData,
      price: effectivePrice.price,
      compareAtPrice: effectivePrice.compareAtPrice,
      barcode: validBarcode,
      stock: totalStock,
      expectedOrderUrls,
      brand: brandName,
      group: groupName,
      family: familyName,
      category: categoryName,
      unit: product.unit,
      priceList: product.priceList,
      zucchettiCode: product.zucchettiCode,
      targetStatus,
    });
    const currentHash = crypto.createHash('md5').update(hashPayload).digest('hex');

    const resolvedImageHash = hasPhoto ? (syncedImageHash ?? existingMapping?.lastSyncedImageHash ?? null) : null;

    const upsertedMapping = await this.deps.prisma.productMapping.upsert({
      where: { zucchettiSku: sku },
      update: {
        shopifyProductId: productGid,
        lastSyncedPrice: basePrice,
        lastSyncedStock: totalStock,
        lastDataHash: currentHash,
        lastSyncedBarcode: validBarcode,
        manufacturerCode,
        ...(hasPhoto
          ? resolvedImageHash
            ? { lastSyncedImageHash: resolvedImageHash }
            : {}
          : { lastSyncedImageHash: null }),
      },
      create: {
        zucchettiSku: sku,
        shopifyProductId: productGid,
        lastSyncedPrice: basePrice,
        lastSyncedStock: totalStock,
        lastDataHash: currentHash,
        lastSyncedBarcode: validBarcode,
        manufacturerCode,
        ...(resolvedImageHash ? { lastSyncedImageHash: resolvedImageHash } : {}),
      },
    });

    ctx.mappingBySku.set(sku, upsertedMapping);
    ctx.mappingBySku.set(sku.toUpperCase(), upsertedMapping);
    skuToShopifyId.set(sku, {
      ...(existingProductData || {}),
      id: productGid,
      status: targetStatus,
    });

    return {
      sku,
      action: existingId ? 'updated' : 'created',
      shopifyId: productGid,
      status: targetStatus,
      price: effectivePrice.price,
      compareAtPrice: effectivePrice.compareAtPrice,
    };
  }

  /**
   * Gestisce l'upload/allineamento idempotente delle immagini Shopify:
   * - Usa `alt = "{Titolo Prodotto} - {Brand}"` (`buildDescriptiveMediaAlt`) e `computeMediaSyncHash`.
   * - Se `lastSyncedImageHash` combacia già su un prodotto esistente, ritorna subito (0 chiamate media, 0 re-upload).
   * - Se le foto su Shopify combaciano in numero ma hanno un vecchio URL in `altText` (V1) oppure è variato solo il testo `alt`,
   *   esegue `productUpdateMedia` in-place senza cancellare/ricaricare i file.
   * - Nei nuovi upload invia `alt: expectedAlt` e restituisce `expectedHash` per il salvataggio atomico su `ProductMapping`.
   */
  private async uploadImages(
    productId: string,
    product: any,
    expectedOrderUrls: string[],
    title: string,
    brandName: string | null,
    existingMapping: any,
    wasExistingProduct: boolean
  ): Promise<string | null> {
    if (expectedOrderUrls.length === 0) return null;

    const expectedAlt = this.deps.buildMediaAlt(title, brandName);
    const expectedHash = this.deps.computeMediaHash(expectedOrderUrls, expectedAlt);

    // Fast-path 1: prodotto già esistente su Shopify (stesso GID) e hash immagini + alt invariato
    if (
      wasExistingProduct &&
      (!existingMapping?.shopifyProductId || toProductGid(existingMapping.shopifyProductId) === productId) &&
      existingMapping?.lastSyncedImageHash === expectedHash
    ) {
      return expectedHash;
    }

    try {
      const existingRes = await this.deps.graphql<any>(
        `query ProductMedia($productId: ID!) {
          product(id: $productId) {
            media(first: 50) {
              edges {
                node {
                  ... on MediaImage { id image { altText } }
                  ... on Video { id }
                  ... on Model3d { id }
                  ... on ExternalVideo { id }
                }
              }
            }
          }
        }`,
        { productId },
        this.storeType
      );

      const existingMedia: Array<{ id: string; image?: { altText?: string | null } }> =
        existingRes?.product?.media?.edges?.map((e: any) => e.node).filter(Boolean) || [];

      const sameCountAndAllImages =
        existingMedia.length === expectedOrderUrls.length &&
        existingMedia.length > 0 &&
        existingMedia.every(m => Boolean(m.id));

      if (sameCountAndAllImages) {
        const allHaveExpectedAlt = existingMedia.every(m => (m.image?.altText ?? '') === expectedAlt);

        // Fast-path 2a: primo popolamento hash su prodotto che aveva già alt descrittivo pulito
        if (!existingMapping?.lastSyncedImageHash && allHaveExpectedAlt) {
          return expectedHash;
        }

        // Verifica se le foto attuali su Shopify sono le stesse (vecchio alt=URL V1, oppure alt precedente con stessi URL)
        let matchesLegacyUrlOrder = true;
        for (let i = 0; i < expectedOrderUrls.length; i++) {
          const shopifyAlt = existingMedia[i].image?.altText || '';
          const expectedUrl = expectedOrderUrls[i];
          let sameUrl = shopifyAlt === expectedUrl;
          if (!sameUrl) {
            try {
              sameUrl = decodeURIComponent(shopifyAlt) === decodeURIComponent(expectedUrl);
            } catch {
              sameUrl = false;
            }
          }
          if (!sameUrl) {
            matchesLegacyUrlOrder = false;
            break;
          }
        }

        const allHaveRawUrlAlt =
          !existingMapping?.lastSyncedImageHash &&
          existingMedia.every(m => this.deps.isRawUrlAlt(m.image?.altText));

        const firstShopifyAlt = existingMedia[0]?.image?.altText ?? '';
        const allShareSameAlt = existingMedia.every(m => (m.image?.altText ?? '') === firstShopifyAlt);
        const onlyAltChanged =
          Boolean(existingMapping?.lastSyncedImageHash) &&
          allShareSameAlt &&
          this.deps.computeMediaHash(expectedOrderUrls, firstShopifyAlt) === existingMapping.lastSyncedImageHash;

        // Fast-path 2b: aggiorna solo `alt` in-place tramite productUpdateMedia senza cancellare né ricaricare i file!
        if ((matchesLegacyUrlOrder || allHaveRawUrlAlt || onlyAltChanged) && !allHaveExpectedAlt) {
          const updateInputs = existingMedia.map(m => ({
            id: m.id,
            alt: expectedAlt,
          }));

          const updRes = await this.deps.graphql<any>(
            `mutation ProductUpdateMedia($productId: ID!, $media: [UpdateMediaInput!]!) {
              productUpdateMedia(productId: $productId, media: $media) {
                media { id alt }
                mediaUserErrors { field message }
              }
            }`,
            { productId, media: updateInputs },
            this.storeType
          );

          const updErrors = updRes?.productUpdateMedia?.mediaUserErrors || [];
          if (updErrors.length === 0) {
            return expectedHash;
          }
          log.warn(
            `⚠️ ${product.sku} productUpdateMedia warning (${updErrors
              .map((e: any) => e.message)
              .join('; ')}), fallback a ricreazione media`,
            { module: 'worker-shopify-push' }
          );
        }
      }

      // 3. Discrepanza URL/numero foto o nuovo prodotto: sostituisce media e imposta alt descrittivo
      if (existingMedia.length > 0) {
        const mediaIdsToDelete = existingMedia.map(m => m.id);
        const delRes = await this.deps.graphql<any>(
          `mutation productDeleteMedia($productId: ID!, $mediaIds: [ID!]!) {
            productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
              mediaUserErrors { field message }
            }
          }`,
          { productId, mediaIds: mediaIdsToDelete },
          this.storeType
        );
        const delErrors = delRes?.productDeleteMedia?.mediaUserErrors || [];
        if (delErrors.length > 0) {
          log.warn(
            `⚠️ ${product.sku} eliminazione media warning: ${delErrors.map((e: any) => e.message).join('; ')}`,
            { module: 'worker-shopify-push' }
          );
        }
      }

      const mediaInputs = expectedOrderUrls.map(url => ({
        originalSource: url,
        mediaContentType: 'IMAGE',
        alt: expectedAlt,
      }));

      const addRes = await this.deps.graphql<any>(
        `mutation ProductCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
          productCreateMedia(productId: $productId, media: $media) {
            media { ... on MediaImage { id status } }
            mediaUserErrors { field message }
          }
        }`,
        { productId, media: mediaInputs },
        this.storeType
      );

      const createErrors = addRes?.productCreateMedia?.mediaUserErrors || [];
      if (createErrors.length > 0) {
        const errors = createErrors.map((e: any) => e.message).join('; ');
        log.error(`❌ ${product.sku} immagini errore: ${errors}`, { module: 'worker-shopify-push' });
        return existingMapping?.lastSyncedImageHash ?? null;
      }

      return expectedHash;
    } catch (error: any) {
      log.error(`❌ Errore upload immagini ${product.sku}: ${error.message}`, { module: 'worker-shopify-push' });
      return existingMapping?.lastSyncedImageHash ?? null;
    }
  }
}
