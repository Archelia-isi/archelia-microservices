import { redis, sanitizeValidGtin, isPlaceholderImageUrlPattern } from "@archelia/core";
import { typesenseClient, PRODUCTS_COLLECTION_NAME, GUIDES_COLLECTION_NAME } from './client.js';
import { shopifyPromoService, TypesensePromoData } from '@archelia/shopify';
import { prisma } from '@archelia/database';
import {
  B2B_DISABLED_SKUS_TYPESENSE_LIST,
  isB2bDisabledSku,
} from './b2bExclusions.js';
import { resolveRetailMasterFields } from './masterCatalog.js';
import { summarizeTypesenseBatchImportResults } from './batchUtils.js';

export * from './client.js';
export * from './search.js';
export * from './b2bExclusions.js';
export { summarizeTypesenseBatchImportResults };

/**
 * Rimuove da Typesense gli articoli disattivati sul B2B che non sono pubblicati sul B2C.
 */
export async function purgeDisabledB2bOnlyProductsFromTypesense() {
  try {
    await typesenseClient
      .collections(PRODUCTS_COLLECTION_NAME)
      .documents()
      .delete({
        filter_by: `sku:=[${B2B_DISABLED_SKUS_TYPESENSE_LIST}]`,
      });
  } catch (error) {
    console.error('Failed to purge disabled B2B-only products from Typesense:', error);
  }
}
/**
 * Initializes the Typesense collection schema for products if it doesn't exist.
 * If forceRecreate is true, it will drop the collection first.
 */
export async function initializeTypesenseSchema(forceRecreate: boolean = false) {
  try {
    const collections = await typesenseClient.collections().retrieve();
    const exists = collections.some((c: any) => c.name === PRODUCTS_COLLECTION_NAME);

    if (exists && forceRecreate) {
      console.log('Dropping existing Typesense Products Collection...');
      await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).delete();
    }

    if (!exists || forceRecreate) {
      console.log('Creating Typesense Products Collection...');
      await typesenseClient.collections().create({
        name: PRODUCTS_COLLECTION_NAME,
        fields: [
          { name: 'id', type: 'string' },
          { name: 'sku', type: 'string' },
          { name: 'barcode', type: 'string', optional: true },
          { name: 'handle', type: 'string', optional: true },
          { name: 'title', type: 'string' },
          { name: 'original_name', type: 'string', optional: true },
          { name: 'description', type: 'string', optional: true },
          { name: 'technical_desc', type: 'string', optional: true },
          { name: 'meta_description', type: 'string', optional: true },
          { name: 'brand', type: 'string', facet: true, optional: true },
          { name: 'product_group', type: 'string', facet: true, optional: true },
          { name: 'family', type: 'string', facet: true, optional: true },
          { name: 'category', type: 'string', facet: true, optional: true },
          { name: 'unit', type: 'string', optional: true, index: false },
          { name: 'price', type: 'float', facet: true },
          { name: 'price_b2b', type: 'float', facet: true, optional: true },
          { name: 'discgroup', type: 'string', facet: true, optional: true },
          { name: 'stock', type: 'int32' },
          { name: 'stock_main', type: 'int32', sort: true },
          { name: 'stock_ek', type: 'int32', sort: true },
          { name: 'image_url', type: 'string', optional: true },
          { name: 'image_urls', type: 'string[]', optional: true, index: false },
          { name: 'publishedOnWeb', type: 'bool', facet: true },
          { name: 'publishedOnB2b', type: 'bool', facet: true, optional: true },
          { name: 'keywords', type: 'string[]', optional: true },
          { name: 'semantic_tags', type: 'string[]', optional: true },
          { name: 'sku_prefixes', type: 'string[]', optional: true },
          { name: 'catalog_source', type: 'string', facet: true, optional: true },
          { name: 'natural_sku', type: 'string', optional: true, sort: true },
          { name: 'is_in_promo', type: 'bool', facet: true, optional: true },
          { name: 'promo_type', type: 'string', facet: true, optional: true },
          { name: 'promo_discount', type: 'float', optional: true },
          { name: 'promo_slogan', type: 'string', optional: true },
          { name: 'promo_badge', type: 'string', optional: true },
          { name: 'promo_badge_color', type: 'string', optional: true },
          { name: 'promo_start', type: 'string', optional: true },
          { name: 'promo_end', type: 'string', optional: true }
        ],
        default_sorting_field: 'stock',
        token_separators: ['.', '-']
      });
      console.log('Typesense Products Collection created successfully.');
    } else {
      const currentSchema: any = await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).retrieve();
      const hasBarcodeField = Array.isArray(currentSchema?.fields) &&
        currentSchema.fields.some((f: any) => f.name === 'barcode');
      if (!hasBarcodeField) {
        console.log('Migrating Typesense Products Collection in-place: adding optional barcode field...');
        await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).update({
          fields: [{ name: 'barcode', type: 'string', optional: true }],
        });
        console.log('Typesense Products Collection migrated with barcode field.');
      } else {
        console.log('Typesense Products Collection already exists (barcode field present).');
      }
    }
  } catch (error) {
    console.error('Error initializing Typesense schema:', error);
  }
}

export async function initializeGuidesSchema(forceRecreate: boolean = false) {
  try {
    const collections = await typesenseClient.collections().retrieve();
    const exists = collections.some((c: any) => c.name === GUIDES_COLLECTION_NAME);

    if (exists && forceRecreate) {
      console.log('Dropping existing Typesense Guides Collection...');
      await typesenseClient.collections(GUIDES_COLLECTION_NAME).delete();
    }

    if (!exists || forceRecreate) {
      console.log('Creating Typesense Guides Collection...');
      await typesenseClient.collections().create({
        name: GUIDES_COLLECTION_NAME,
        fields: [
          { name: 'id', type: 'string' },
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
          { name: 'category', type: 'string', facet: true }
        ]
      });
      console.log('Typesense Guides Collection created successfully.');
    } else {
      console.log('Typesense Guides Collection already exists.');
    }
  } catch (error) {
    console.error('Error initializing Typesense guides schema:', error);
  }
}

/**
 * Helper to generate a Search-Only API key
 */
export async function generateSearchOnlyApiKey() {
  try {
    const key = await typesenseClient.keys().create({
      description: 'Search-only API Key for Frontend',
      actions: ['documents:search'],
      collections: [PRODUCTS_COLLECTION_NAME]
    });
    return key.value;
  } catch (error) {
    console.error('Error generating search-only key:', error);
    return null;
  }
}

/**
 * Syncs a single product to Typesense.
 */
export async function syncProductToTypesense(product: any, promoData?: TypesensePromoData) {
  if (!product || !product.id) return;
  
  try {
    // Parse tags arrays if they are strings
    let keywordsArray: string[] = [];
    if (product.keywords) {
      keywordsArray = Array.isArray(product.keywords) ? product.keywords : (typeof product.keywords === 'string' ? product.keywords.split(',').map((k: string) => k.trim()).filter(Boolean) : []);
    }
    
    let semanticTagsArray: string[] = [];
    if (product.semanticTags) {
      try {
         semanticTagsArray = Array.isArray(product.semanticTags) 
            ? product.semanticTags 
            : typeof product.semanticTags === 'string' ? JSON.parse(product.semanticTags) : [];
      } catch (e) {
         semanticTagsArray = [];
      }
    }

    // Extract natural sort components from SKU (ignoring dot and suffix)
    let naturalSku = product.sku || '';
    const skuBase = (product.sku || '').split('.')[0];
    const match = skuBase.match(/^([A-Za-z]+)(\d+)$/);
    if (match) {
      const letters = match[1];
      const numbers = parseInt(match[2], 10);
      naturalSku = `${letters}${String(numbers).padStart(10, '0')}`;
    } else {
      // Fallback
      const letters = skuBase.replace(/[^A-Za-z]/g, '');
      const numMatch = skuBase.match(/\d+/);
      const numbers = numMatch ? parseInt(numMatch[0], 10) : 0;
      naturalSku = `${letters}${String(numbers).padStart(10, '0')}`;
    }

    // Generate Edge N-Grams for the SKU to guarantee prefix match precedence
    const skuPrefixesArray: string[] = [];
    const baseSkuForPrefixes = (product.sku || '').toUpperCase();
    let currentPrefix = "";
    for (let char of baseSkuForPrefixes) {
      currentPrefix += char;
      skuPrefixesArray.push(currentPrefix);
    }

    const b2bDisabled = isB2bDisabledSku(product.sku) || isB2bDisabledSku(product.id);
    const defaultPublishedOnWeb = Boolean(product.publishedOnWeb && product.shopifyId && product.shopifyStatus === 'ACTIVE');
    const publishedOnB2b = b2bDisabled ? false : Boolean(product.publishedOnB2b);

    if (b2bDisabled) {
      await deleteProductFromTypesense(String(product.id));
      return;
    }

    const baseTitle = product.title || product.originalName || '';
    const retailMaster = resolveRetailMasterFields({
      sku: product.sku || '',
      baseTitle,
      basePrice: product.price || 0,
      stockMain: product.stock || 0,
      stockEk: product.stockEk || 0,
      defaultPublishedOnWeb,
    });
    const hasPlaceholderPattern = isPlaceholderImageUrlPattern(product.imageUrl);
    const publishedOnWeb = hasPlaceholderPattern ? false : retailMaster.publishedOnWeb;

    const validBarcode = sanitizeValidGtin(product.barcode);

    const document = {
      id: product.id,
      sku: product.sku || '',
      barcode: validBarcode || '',
      natural_sku: naturalSku,
      handle: product.shopifyHandle || (baseTitle ? baseTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '') : ''),
      title: retailMaster.title,
      original_name: product.originalName || baseTitle,
      description: product.description || '',
      technical_desc: product.technicalDesc || '',
      meta_description: product.metaDescription || '',
      brand: product.brand || '',
      product_group: product.productGroup || '',
      family: product.family || '',
      category: product.category || '',
      unit: product.unit || '',
      price: retailMaster.price,
      price_b2b: product.priceB2b || 0,
      discgroup: product.discgroup || '',
      stock: retailMaster.stock,
      stock_main: Math.floor(product.stock || 0),
      stock_ek: Math.floor(product.stockEk || 0),
      image_url: product.imageUrl || '',
      image_urls: Array.isArray(product.imageUrls) ? product.imageUrls : [],
      publishedOnWeb,
      publishedOnB2b,
      keywords: keywordsArray,
      semantic_tags: semanticTagsArray,
      sku_prefixes: skuPrefixesArray,
      is_in_promo: promoData?.is_in_promo || false,
      promo_type: promoData?.promo_type || '',
      promo_discount: promoData?.promo_discount || 0,
      promo_slogan: promoData?.promo_slogan || '',
      promo_badge: promoData?.promo_badge || '',
      promo_badge_color: promoData?.promo_badge_color || '',
      promo_start: promoData?.promo_start || '',
      promo_end: promoData?.promo_end || '',
      catalog_source: product.catalog_source || 'zucchetti'
    };

    await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().upsert(document);
  } catch (error) {
    console.error(`Failed to sync product ${product.id} to Typesense:`, error);
  }
}

/**
 * Deletes a product from Typesense
 */
export async function deleteProductFromTypesense(productId: string) {
  try {
    await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents(productId).delete();
  } catch (error) {
    console.error(`Failed to delete product ${productId} from Typesense:`, error);
  }
}

/**
 * Gets the current status of the Typesense connection and collection.
 */
export async function getTypesenseStatus() {
  try {
    const health = await typesenseClient.health.retrieve();
    let documentCount = 0;
    try {
      const collection = await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).retrieve();
      documentCount = collection.num_documents || 0;
    } catch (e) {
      // Collection might not exist yet
      documentCount = 0;
    }
    
    return {
      status: health.ok ? 'online' : 'offline',
      documentCount
    };
  } catch (error) {
    console.error('Typesense Connection Error Details:', error, 'URL configured:', process.env.TYPESENSE_URL);
    return {
      status: 'offline',
      documentCount: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Runs a bulk sync of all products to Typesense.
 */
export async function syncPromotionsToTypesense() {
  console.log('🚀 Avvio fast sync promozioni Typesense...');
  
  // 1. Fetch active promos (bypass cache)
  const promoMap = await shopifyPromoService.getActivePromosMap(false);
  
  // 2. Fetch all products IDs from DB
  console.log('Recupero ID e SKU prodotti dal DB...');
  const rawProducts = await prisma.product.findMany({ select: { id: true, sku: true } });
  const products = rawProducts.filter(p => !isB2bDisabledSku(p.sku) && !isB2bDisabledSku(p.id));
  await purgeDisabledB2bOnlyProductsFromTypesense();
  const mappings = await prisma.productMapping.findMany({ select: { zucchettiSku: true, shopifyProductId: true } });
  
  const skuToShopifyId = new Map<string, string>();
  for (const m of mappings) {
    skuToShopifyId.set(m.zucchettiSku, m.shopifyProductId);
  }
  
  let synced = 0;
  let failed = 0;
  const batchSize = 250;
  
  for (let i = 0; i < products.length; i += batchSize) {
    const batch = products.slice(i, i + batchSize);
    
    const updates = batch.map(p => {
       const shopifyId = skuToShopifyId.get(p.sku);
       let promoData;
       if (shopifyId) {
         promoData = promoMap.get(`gid://shopify/Product/${shopifyId}`) || promoMap.get(shopifyId);
       }

       if (promoData) {
         return {
           id: String(p.id),
           is_in_promo: true,
           promo_type: promoData.promo_type || '',
           promo_discount: promoData.promo_discount || 0,
           promo_slogan: promoData.promo_slogan || '',
           promo_badge: promoData.promo_badge || '',
           promo_badge_color: promoData.promo_badge_color || '',
           promo_start: promoData.promo_start || '',
           promo_end: promoData.promo_end || ''
         };
       } else {
         return {
           id: String(p.id),
           is_in_promo: false,
           promo_type: '',
           promo_discount: 0,
           promo_slogan: '',
           promo_badge: '',
           promo_badge_color: '',
           promo_start: '',
           promo_end: ''
         };
       }
    });

    try {
      await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().import(updates, { action: 'update' });
      synced += updates.length;
      console.log(`Aggiornate ${synced}/${products.length} promozioni...`);
    } catch (e) {
      failed += updates.length;
      console.error('Errore durante l\'importazione del batch promozioni in Typesense:', e);
    }
  }
  
  console.log(`✅ Fast sync promo completato. Aggiornati: ${synced}, Falliti: ${failed}`);
  return { synced, failed };
}

export async function runBulkSync() {
  console.log('Starting bulk sync to Typesense...');
  
  // 1. Initialize schema (force recreate to ensure new fields are applied)
  await initializeTypesenseSchema(false);

  // 1.5 Fetch active promos
  console.log('Fetching active promos...');
  const promoMap = await shopifyPromoService.getActivePromosMap(true);

  // 2. Fetch all products (escludendo permanentemente gli SKU disabilitati B2B)
  console.log('Fetching all products from DB...');
  const rawProducts = await prisma.product.findMany();
  const products = rawProducts.filter(p => !isB2bDisabledSku(p.sku) && !isB2bDisabledSku(p.id));
  const mappings = await prisma.productMapping.findMany({ select: { zucchettiSku: true, shopifyProductId: true } });
  
  const skuToShopifyId = new Map<string, string>();
  for (const m of mappings) {
    skuToShopifyId.set(m.zucchettiSku, m.shopifyProductId);
  }

  console.log(`Found ${products.length} products to sync.`);

  console.log('Fetching full Elmark products to sync...');
  const elmarkProducts = await prisma.elmarkProcessedProduct.findMany();
  console.log(`Found ${elmarkProducts.length} Elmark products to sync.`);

  const skuToDiscgroup = new Map<string, string>();
  const skuToBarcode = new Map<string, string>();
  for (const ep of elmarkProducts) {
    if (ep.discgroup) {
      skuToDiscgroup.set(ep.sku, ep.discgroup);
      if (ep.elmarkCode) skuToDiscgroup.set(ep.elmarkCode, ep.discgroup);
    }
    const validEpBarcode = sanitizeValidGtin((ep as any).barcode);
    if (validEpBarcode) {
      skuToBarcode.set(ep.sku, validEpBarcode);
      skuToBarcode.set(ep.sku.trim().toUpperCase(), validEpBarcode);
      if (ep.elmarkCode) {
        skuToBarcode.set(ep.elmarkCode, validEpBarcode);
        skuToBarcode.set(ep.elmarkCode.trim().toUpperCase(), validEpBarcode);
      }
    }
  }
  
  // Evita duplicati elmark_* per gli SKU già presenti nella tabella gestionale `products`
  const standardSkuKeys = new Set<string>();
  for (const p of products) {
    if (p.sku) standardSkuKeys.add(p.sku.trim().toUpperCase());
  }
  for (const m of mappings) {
    if (m.zucchettiSku) standardSkuKeys.add(m.zucchettiSku.trim().toUpperCase());
  }
  const uniqueElmarkProducts = elmarkProducts.filter((ep) => {
    const skuKey = String(ep.sku || '').trim().toUpperCase();
    const codeKey = String(ep.elmarkCode || '').trim().toUpperCase();
    return !standardSkuKeys.has(skuKey) && (!codeKey || !standardSkuKeys.has(codeKey));
  });
  console.log(`Filtered Elmark products to avoid duplicates: ${uniqueElmarkProducts.length} / ${elmarkProducts.length}`);

  // Transform ElmarkProducts to look like normal Products for Typesense
  const elmarkProductsForSync = uniqueElmarkProducts.map(ep => {
    // Parse tags safely if needed
    let kws: string[] = [];
    try { kws = ep.keywords ? ep.keywords.split(',').map((k: string) => k.trim()) : []; } catch(e){}
    
    return {
      id: `elmark_${ep.id}`,
      sku: ep.elmarkCode || ep.sku,
      barcode: sanitizeValidGtin((ep as any).barcode) || '',
      title: ep.title || ep.originalName || '',
      originalName: ep.originalName || ep.title || '',
      description: ep.description || '',
      technicalDesc: ep.technicalDesc || '',
      metaDescription: ep.metaDescription || '',
      brand: 'ELMARK',
      productGroup: ep.productGroup || '',
      family: ep.family || '',
      category: ep.category || '',
      unit: ep.unit || 'PZ',
      price: ep.price,
      priceB2b: ep.price,
      discgroup: ep.discgroup || '',
      stock: 0, // stock_main = 0: gli Elmark non in Zucchetti sono disponibili solo su EK
      stockEk: ep.stockEk || 0,
      imageUrl: ep.imageUrl || '',
      imageUrls: ep.imageUrl ? [ep.imageUrl] : [],
      publishedOnWeb: Number(ep.price || 0) > 0,
      publishedOnB2b: Number(ep.price || 0) > 0,
      keywords: kws,
      catalog_source: 'elmark'
    }
  });

  const allProductsToSync = [...products.map(p => ({...p, catalog_source: 'zucchetti'})), ...elmarkProductsForSync];

  // 3. Sync in batches of 100 to avoid overwhelming the Typesense server
  let synced = 0;
  let failed = 0;
  const batchSize = 100;

  for (let i = 0; i < allProductsToSync.length; i += batchSize) {
    const batch = allProductsToSync.slice(i, i + batchSize);
    
    // We run the sync concurrently within the batch
    const promises = batch.map(async (product: any) => {
      try {
        const shopifyId = skuToShopifyId.get(product.sku);
        let promoData;
        if (shopifyId) {
          promoData = promoMap.get(`gid://shopify/Product/${shopifyId}`) || promoMap.get(shopifyId);
        }
        product.discgroup = product.discgroup || skuToDiscgroup.get(product.sku) || '';
        product.barcode =
          sanitizeValidGtin(product.barcode) ||
          skuToBarcode.get(product.sku) ||
          skuToBarcode.get(String(product.sku || '').trim().toUpperCase()) ||
          '';
        await syncProductToTypesense(product, promoData);
        synced++;
      } catch (e) {
        failed++;
        console.error(`Failed to sync product ${product.id}`, e);
      }
    });

    await Promise.all(promises);
    console.log(`Progress: ${Math.min(i + batchSize, allProductsToSync.length)} / ${allProductsToSync.length}`);
  }

  await purgeDisabledB2bOnlyProductsFromTypesense();

  console.log(`
Bulk sync complete!`);
  console.log(`Successfully synced: ${synced}`);
  console.log(`Failed: ${failed}`);
  
  return {
    synced,
    failed,
    total: products.length
  };
}

/**
 * Esegue una ricerca Typesense con le priorità definite dal cliente.
 */

export async function runFastStockPriceSync() {
  console.log('Starting fast stock/price sync to Typesense...');
  
  // Recupera l'ultimo sync (se non esiste, prendi gli ultimi 15 minuti)
  const lastSyncStr = await redis.get('typesense:last_fast_stock_sync');
  let lastSync = lastSyncStr ? new Date(lastSyncStr) : new Date(Date.now() - 15 * 60 * 1000);
  
  // Salva subito il timestamp attuale per il prossimo run
  const newSyncTime = new Date();
  await redis.set('typesense:last_fast_stock_sync', newSyncTime.toISOString());

  // Garantisce sempre che gli articoli disattivati sul B2B non restino in Typesense nemmeno se un vecchio job esterno li avesse reinseriti
  await purgeDisabledB2bOnlyProductsFromTypesense();

  // 1. Cerca Elmark modificati di recente
  console.log(`Fetching recently modified Elmark products (since ${lastSync.toISOString()})...`);
  const recentElmark = await prisma.elmarkProcessedProduct.findMany({
    where: { updatedAt: { gte: lastSync } },
    select: { id: true, elmarkCode: true, sku: true, price: true, stockEk: true, stock: true }
  });

  // 2. Cerca Standard modificati di recente
  console.log(`Fetching recently modified Standard products (since ${lastSync.toISOString()})...`);
  const rawRecentStandard = await prisma.product.findMany({
    where: { updatedAt: { gte: lastSync } },
    select: { id: true, sku: true, price: true, priceB2b: true, stock: true, stockEk: true }
  });
  const recentStandard = rawRecentStandard.filter(
    p => !isB2bDisabledSku(p.sku) && !isB2bDisabledSku(p.id)
  );

  // 3. Escludi gli Elmark già presenti nella tabella gestionale `products` o `product_mappings` (coerenza con dedup elmark_*)
  let uniqueRecentElmark = recentElmark;
  if (recentElmark.length > 0) {
    const candidateSet = new Set<string>();
    for (const ep of recentElmark) {
      if (ep.sku) {
        candidateSet.add(ep.sku.trim());
        candidateSet.add(ep.sku.trim().toUpperCase());
      }
      if (ep.elmarkCode) {
        candidateSet.add(ep.elmarkCode.trim());
        candidateSet.add(ep.elmarkCode.trim().toUpperCase());
      }
    }
    const candidateList = Array.from(candidateSet).filter(Boolean);
    const [matchingProducts, matchingMappings] = await Promise.all([
      prisma.product.findMany({
        where: { sku: { in: candidateList } },
        select: { sku: true },
      }),
      prisma.productMapping.findMany({
        where: { zucchettiSku: { in: candidateList } },
        select: { zucchettiSku: true },
      }),
    ]);
    const standardSkuKeys = new Set<string>();
    for (const p of matchingProducts) {
      if (p.sku) standardSkuKeys.add(p.sku.trim().toUpperCase());
    }
    for (const m of matchingMappings) {
      if (m.zucchettiSku) standardSkuKeys.add(m.zucchettiSku.trim().toUpperCase());
    }
    uniqueRecentElmark = recentElmark.filter((ep) => {
      const skuKey = String(ep.sku || '').trim().toUpperCase();
      const codeKey = String(ep.elmarkCode || '').trim().toUpperCase();
      return !standardSkuKeys.has(skuKey) && (!codeKey || !standardSkuKeys.has(codeKey));
    });
  }

  if (uniqueRecentElmark.length === 0 && recentStandard.length === 0) {
    console.log('Nessun prodotto da aggiornare.');
    return { synced: 0, failed: 0 };
  }

  const docsToUpdate: any[] = [];

  // Mappa Elmark (solo quelli non duplicati da products; magazzino solo EK)
  for (const ep of uniqueRecentElmark) {
    const hasValidPrice = Number(ep.price || 0) > 0;
    const ekQty = Math.floor(Number(ep.stockEk || 0));
    docsToUpdate.push({
      id: `elmark_${ep.id}`,
      price: ep.price ? Number(ep.price) : 0,
      price_b2b: ep.price ? Number(ep.price) : 0,
      stock: ekQty,
      stock_main: 0,
      stock_ek: ekQty,
      publishedOnB2b: hasValidPrice
    });
  }

  // Mappa Standard
  for (const p of recentStandard) {
    const retailMaster = resolveRetailMasterFields({
      sku: p.sku || '',
      baseTitle: '',
      basePrice: p.price ? Number(p.price) : 0,
      stockMain: p.stock || 0,
      stockEk: p.stockEk || 0,
      defaultPublishedOnWeb: true,
    });
    docsToUpdate.push({
      id: p.id.toString(), // Gli standard usano l'UUID diretto
      price: retailMaster.price,
      price_b2b: p.priceB2b ? Number(p.priceB2b) : 0,
      stock: retailMaster.stock,
      stock_main: Math.floor(p.stock || 0),
      stock_ek: Math.floor(p.stockEk || 0)
    });
  }

  console.log(`Found ${docsToUpdate.length} documents to fast update.`);

  let synced = 0;
  let failed = 0;
  const batchSize = 500;

  for (let i = 0; i < docsToUpdate.length; i += batchSize) {
    const batch = docsToUpdate.slice(i, i + batchSize);
    try {
      const results = await typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().import(batch, { action: 'update' });
      const summary = summarizeTypesenseBatchImportResults(results);
      synced += summary.successCount;
      failed += summary.realErrorCount;
      console.log(`Batch import (update): ${summary.successCount} success, ${summary.skippedNotFoundCount} skipped, ${summary.realErrorCount} errors.`);
    } catch (e: any) {
      if (Array.isArray(e?.importResults)) {
        const summary = summarizeTypesenseBatchImportResults(e.importResults);
        synced += summary.successCount;
        failed += summary.realErrorCount;
        console.log(`Batch import (update): ${summary.successCount} success, ${summary.skippedNotFoundCount} skipped (not in Typesense), ${summary.realErrorCount} errors.`);
        if (summary.realErrorCount > 0) {
          console.error('Errori reali in batch update:', summary.realErrorsSample);
        }
      } else {
        console.error(`Errore critico in batch update:`, e.message || e);
        failed += batch.length;
      }
    }
  }

  console.log(`✅ Fast Stock/Price sync completato. Aggiornati: ${synced}, Falliti: ${failed}`);
  return { synced, failed };
}
