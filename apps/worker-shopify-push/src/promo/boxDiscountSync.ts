import { log, env } from '@archelia/core';
import { prisma } from '@archelia/database';
import { shopifyGraphQL } from '@archelia/shopify';
import { loadLookups, resolveLookupName, type Lookups, type LoadLookupsOptions } from '../lookups.js';

export const BOX_DISCOUNT_METAFIELD_NAMESPACE = 'custom';
export const BOX_DISCOUNT_METAFIELD_KEY = 'sconto_box';
export const BOX_DISCOUNT_METAFIELD_VALUE = '5:10,10:18';
export const BOX_DISCOUNT_COLLECTION_HANDLE = 'sconto-scatola-quantita';
export const BOX_DISCOUNT_COLLECTION_TITLE = 'Sconto Scatola Quantità';

export const BOX_DISCOUNT_MAX_PRICE_EUR = 25;
export const BOX_DISCOUNT_MIN_TOTAL_STOCK = 20;

const SHOPIFY_COLLECTION_PRODUCTS_CHUNK_SIZE = 250;
const SHOPIFY_METAFIELDS_SET_BATCH_SIZE = 25;

export interface BoxDiscountTierConfig {
  title: string;
  minQuantity: number;
  percentage: number;
}

export const BOX_DISCOUNT_TIERS: readonly BoxDiscountTierConfig[] = [
  {
    title: 'Sconto Scatola 5+ pz (-10%)',
    minQuantity: 5,
    percentage: 0.10,
  },
  {
    title: 'Sconto Scatola 10+ pz (-18%)',
    minQuantity: 10,
    percentage: 0.18,
  },
];

const ELIGIBLE_GROUP_CODES = new Set(['EL', 'IL', 'SC']);
const ELIGIBLE_FAMILY_CODES = new Set([
  'LA',   // LAMPADINE
  'LAF',  // LAMPADINE A FILAMENTO
  'FA',   // FARETTI
  'FR',   // FRUTTI
  'PL',   // PLACCHE
  'PS',   // PRESE E SPINE ADATTATORI MULTIPRESE
  'PA',   // PRESE INDUSTRIALI E ADATTATORI
  'FAS',  // FASCETTE E STRINGITUBO
  'EFI',  // ELEMENTI DI FISSAGGIO E ISOLANTI
  'BAT',  // BATTERIE
  'CT',   // CANALINE E TUBI RK
  'CD',   // CENTRALINI E SCATOLE DI DISTRIBUZ.
  'EM',   // EMERGENZA
  'ILC',  // ILLUMINAZIONE DA CARTONGESSO
  'ILI',  // ILLUMINAZIONE INDUSTRIALE
]);

const CONSUMABLE_KEYWORDS = [
  'lampadin',
  'tubo led',
  'tubi led',
  'faretto',
  'faretti',
  'morsett',
  'minuteria',
  'serie civile',
  'frutto',
  'frutti',
  'placca',
  'placche',
  'presa',
  'prese',
  'spina',
  'spine',
  'interruttore',
  'interruttori',
  'deviatore',
  'pulsante',
  'fascett',
  'nastro isolante',
  'fusibil',
  'portalampad',
  'alimentatore led',
  'driver led',
  'striscia led',
  'scatola derivazione',
  'guaina',
  'corrugato',
  'connettore',
  'capocorda',
  'elettricit',
  'illuminazione',
];

export interface BoxBlacklistContext {
  brands: Set<string>;
  groups: Set<string>;
  families: Set<string>;
  categories: Set<string>;
  skus: Set<string>;
}

export interface BoxEligibilityOptions {
  lookups?: Lookups;
  isBlacklisted?: boolean;
  blacklistCtx?: BoxBlacklistContext;
  hasPhoto?: boolean;
}

export interface BoxDiscountSyncDeps {
  prisma: any;
  graphql: <T = any>(query: string, variables?: Record<string, unknown>, storeType?: string) => Promise<T>;
  isWritesEnabled: () => boolean;
  loadLookups: (options?: LoadLookupsOptions) => Promise<Lookups>;
}

export interface BoxDiscountTierSyncResult {
  title: string;
  discountId: string | null;
  action: 'created' | 'updated' | 'dry-run' | 'skipped';
  addedCount: number;
  removedCount: number;
  totalProducts: number;
}

export interface BoxDiscountSyncResult {
  eligibleCount: number;
  eligibleProductGids: string[];
  tiers: BoxDiscountTierSyncResult[];
}

export interface BoxMetafieldSyncResult {
  totalChecked: number;
  eligibleCount: number;
  updatedCount: number;
  batches: number;
  errors: number;
}

function toProductGid(idOrGid: string): string {
  const clean = String(idOrGid || '').trim();
  if (!clean) return '';
  if (clean.startsWith('gid://shopify/Product/')) return clean;
  return `gid://shopify/Product/${clean}`;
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

function buildBoxBlacklistContext(rule: any): BoxBlacklistContext {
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

function isBlacklistedByRule(product: any, lookups: Lookups, ctx: BoxBlacklistContext): boolean {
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

function detectHasPhoto(product: any): boolean {
  if (typeof product?.imageUrl === 'string' && product.imageUrl.trim().length > 0) {
    return true;
  }
  if (Array.isArray(product?.imageUrls)) {
    return product.imageUrls.some((u: unknown) => typeof u === 'string' && u.trim().length > 0);
  }
  if (typeof product?.imageUrls === 'string' && product.imageUrls.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(product.imageUrls);
      if (Array.isArray(parsed)) {
        return parsed.some((u: unknown) => typeof u === 'string' && u.trim().length > 0);
      }
    } catch {
      // ignore invalid JSON
    }
  }
  if (Array.isArray(product?.images) && product.images.length > 0) {
    return true;
  }
  return false;
}

function isConsumableElectricalProduct(product: any, lookups?: Lookups): boolean {
  const groupCode = String(product?.productGroup || '').trim().toUpperCase();
  const familyCode = String(product?.family || '').trim().toUpperCase();

  if (ELIGIBLE_GROUP_CODES.has(groupCode) || ELIGIBLE_FAMILY_CODES.has(familyCode)) {
    return true;
  }

  const groupName = lookups ? resolveLookupName(lookups.groups, product?.productGroup) : null;
  const familyName = lookups ? resolveLookupName(lookups.families, product?.family) : null;
  const categoryName = lookups ? resolveLookupName(lookups.categories, product?.category) : null;

  const haystack = [
    product?.title,
    product?.originalName,
    product?.productGroup,
    product?.family,
    product?.category,
    groupName,
    familyName,
    categoryName,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
    .toLowerCase();

  if (!haystack) return false;

  return CONSUMABLE_KEYWORDS.some(kw => haystack.includes(kw));
}

/**
 * Determina se un prodotto è idoneo allo Sconto Scatola / Quantità (`custom.sconto_box = "5:10,10:18"`).
 * Requisiti:
 * - Consumabile elettrico idoneo (lampadine/tubi LED, minuteria, morsetti, serie civile, prese/spine/interruttori, o gruppo EL/IL/SC);
 * - Prezzo valido: `price > 0 && price < 25` EUR;
 * - Foto valida (`hasPhoto`);
 * - Non in blacklist B2B / Shopify;
 * - Stock complessivo `(stock + stockEk) >= 20`.
 */
export function isBoxDiscountEligible(product: any, options?: BoxEligibilityOptions): boolean {
  if (!product) return false;

  const price = Number(product.price ?? 0);
  if (!Number.isFinite(price) || price <= 0 || price >= BOX_DISCOUNT_MAX_PRICE_EUR) {
    return false;
  }

  const totalStock = Number(product.stock ?? 0) + Number(product.stockEk ?? 0);
  if (!Number.isFinite(totalStock) || totalStock < BOX_DISCOUNT_MIN_TOTAL_STOCK) {
    return false;
  }

  const hasPhoto =
    typeof options?.hasPhoto === 'boolean'
      ? options.hasPhoto
      : typeof product.hasPhoto === 'boolean'
        ? product.hasPhoto
        : detectHasPhoto(product);
  if (!hasPhoto) return false;

  if (
    options?.isBlacklisted === true ||
    product.isBlacklisted === true ||
    product.b2bBlacklist === true ||
    product.isB2bBlacklisted === true
  ) {
    return false;
  }

  if (options?.blacklistCtx && options?.lookups) {
    if (isBlacklistedByRule(product, options.lookups, options.blacklistCtx)) {
      return false;
    }
  }

  return isConsumableElectricalProduct(product, options?.lookups);
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function fetchExistingAutomaticBoxDiscounts(
  graphql: BoxDiscountSyncDeps['graphql'],
  storeType: string
): Promise<Map<string, { id: string; title: string; collectionIds: string[] }>> {
  const result = new Map<string, { id: string; title: string; collectionIds: string[] }>();
  const targetTitles = new Set(BOX_DISCOUNT_TIERS.map(t => t.title));

  let hasNextPage = true;
  let cursor: string | null = null;

  while (hasNextPage) {
    const query = `
      query listBoxAutomaticDiscounts($cursor: String) {
        automaticDiscountNodes(first: 100, after: $cursor) {
          pageInfo {
            hasNextPage
            endCursor
          }
          edges {
            node {
              id
              automaticDiscount {
                __typename
                ... on DiscountAutomaticBasic {
                  title
                  customerGets {
                    items {
                      ... on DiscountCollections {
                        collections(first: 10) {
                          nodes {
                            id
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    `;
    const data: any = await graphql(query, { cursor }, storeType);
    const conn = data?.automaticDiscountNodes;
    const edges = Array.isArray(conn?.edges) ? conn.edges : [];
    for (const edge of edges) {
      const node = edge?.node;
      const title = node?.automaticDiscount?.title;
      if (node?.id && typeof title === 'string' && targetTitles.has(title)) {
        const colNodes = node?.automaticDiscount?.customerGets?.items?.collections?.nodes;
        const collectionIds = Array.isArray(colNodes)
          ? colNodes.map((c: any) => String(c?.id || '')).filter(Boolean)
          : [];
        result.set(title, { id: node.id, title, collectionIds });
      }
    }
    hasNextPage = Boolean(conn?.pageInfo?.hasNextPage);
    cursor = conn?.pageInfo?.endCursor ?? null;
    if (!cursor) hasNextPage = false;
  }

  return result;
}

async function ensureBoxDiscountCollection(
  graphql: BoxDiscountSyncDeps['graphql'],
  eligibleProductGids: string[],
  storeType: string
): Promise<{ collectionId: string; addedCount: number; removedCount: number }> {
  const findRes: any = await graphql(
    `query findBoxCollection($handle: String!) {
      collectionByHandle(handle: $handle) {
        id
        title
      }
    }`,
    { handle: BOX_DISCOUNT_COLLECTION_HANDLE },
    storeType
  );

  let collectionId: string | undefined = findRes?.collectionByHandle?.id;
  if (!collectionId) {
    const createColRes: any = await graphql(
      `mutation createBoxCollection($input: CollectionInput!) {
        collectionCreate(input: $input) {
          collection { id handle title }
          userErrors { field message }
        }
      }`,
      {
        input: {
          title: BOX_DISCOUNT_COLLECTION_TITLE,
          handle: BOX_DISCOUNT_COLLECTION_HANDLE,
          descriptionHtml: 'Collezione tecnica per Sconto Scatola / Quantità (-10% da 5 pz, -18% da 10 pz).',
        },
      },
      storeType
    );
    const colErrors = createColRes?.collectionCreate?.userErrors ?? [];
    if (colErrors.length > 0) {
      throw new Error(`Errore creazione collezione Sconto Scatola: ${JSON.stringify(colErrors)}`);
    }
    collectionId = createColRes?.collectionCreate?.collection?.id;
    if (!collectionId) {
      throw new Error('Errore creazione collezione Sconto Scatola: collection.id mancante');
    }
    log.info(`📁 [BoxDiscount] Creata collezione dedicata ${BOX_DISCOUNT_COLLECTION_HANDLE} (${collectionId})`, {
      module: 'worker-shopify-push',
    });
  }

  // Legge prodotti attualmente nella collezione
  const currentSet = new Set<string>();
  let hasNextPage = true;
  let cursor: string | null = null;
  while (hasNextPage) {
    const prodRes: any = await graphql(
      `query getCollectionProducts($id: ID!, $cursor: String) {
        collection(id: $id) {
          products(first: 250, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { id }
          }
        }
      }`,
      { id: collectionId, cursor },
      storeType
    );
    const conn = prodRes?.collection?.products;
    const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
    for (const n of nodes) {
      if (n?.id) currentSet.add(toProductGid(n.id));
    }
    hasNextPage = Boolean(conn?.pageInfo?.hasNextPage);
    cursor = conn?.pageInfo?.endCursor ?? null;
    if (!cursor) hasNextPage = false;
  }

  const eligibleSet = new Set(eligibleProductGids);
  const toAdd = eligibleProductGids.filter(gid => !currentSet.has(gid));
  const toRemove = Array.from(currentSet).filter(gid => !eligibleSet.has(gid));

  for (const chunk of chunkArray(toAdd, SHOPIFY_COLLECTION_PRODUCTS_CHUNK_SIZE)) {
    const addRes: any = await graphql(
      `mutation collectionAddProducts($id: ID!, $productIds: [ID!]!) {
        collectionAddProducts(id: $id, productIds: $productIds) {
          collection { id }
          userErrors { field message }
        }
      }`,
      { id: collectionId, productIds: chunk },
      storeType
    );
    const errs = addRes?.collectionAddProducts?.userErrors ?? [];
    if (errs.length > 0) {
      throw new Error(`Errore collectionAddProducts: ${JSON.stringify(errs)}`);
    }
  }

  for (const chunk of chunkArray(toRemove, SHOPIFY_COLLECTION_PRODUCTS_CHUNK_SIZE)) {
    const remRes: any = await graphql(
      `mutation collectionRemoveProducts($id: ID!, $productIds: [ID!]!) {
        collectionRemoveProducts(id: $id, productIds: $productIds) {
          userErrors { field message }
        }
      }`,
      { id: collectionId, productIds: chunk },
      storeType
    );
    const errs = remRes?.collectionRemoveProducts?.userErrors ?? [];
    if (errs.length > 0) {
      throw new Error(`Errore collectionRemoveProducts: ${JSON.stringify(errs)}`);
    }
  }

  log.info(
    `📁 [BoxDiscount] Collezione ${collectionId} allineata: +${toAdd.length} / -${toRemove.length} (totale ${eligibleProductGids.length})`,
    { module: 'worker-shopify-push' }
  );

  return { collectionId, addedCount: toAdd.length, removedCount: toRemove.length };
}

/**
 * Crea o allinea su Shopify i 2 `DiscountAutomaticBasic` dedicati allo Sconto Scatola:
 * - `Sconto Scatola 5+ pz (-10%)`
 * - `Sconto Scatola 10+ pz (-18%)`
 * con `minimumRequirement.quantity.greaterThanOrEqualToQuantity` ("5" | "10")
 * e `combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: true }`.
 */
export async function syncBoxQuantityDiscounts(
  options?: { storeType?: string; deps?: Partial<BoxDiscountSyncDeps> }
): Promise<BoxDiscountSyncResult> {
  const storeType = options?.storeType ?? 'RETAIL';
  const deps: BoxDiscountSyncDeps = {
    prisma,
    graphql: shopifyGraphQL,
    isWritesEnabled: () => Boolean(env.ENABLE_GLOBAL_WRITES),
    loadLookups,
    ...options?.deps,
  };

  const lookups = await deps.loadLookups({ prismaClient: deps.prisma });
  const [products, blacklistRule] = await Promise.all([
    deps.prisma.product.findMany({
      where: {
        publishedOnWeb: true,
        shopifyId: { not: null },
      },
      select: {
        sku: true,
        title: true,
        originalName: true,
        price: true,
        stock: true,
        stockEk: true,
        brand: true,
        productGroup: true,
        family: true,
        category: true,
        shopifyId: true,
        imageUrl: true,
        imageUrls: true,
      },
    }),
    deps.prisma.shopifyBlacklistRule.findUnique({ where: { id: 'singleton' } }),
  ]);

  const blacklistCtx = buildBoxBlacklistContext(blacklistRule);
  const eligibleGidSet = new Set<string>();

  for (const product of products) {
    if (!product?.shopifyId) continue;
    if (isBoxDiscountEligible(product, { lookups, blacklistCtx })) {
      const gid = toProductGid(product.shopifyId);
      if (gid) eligibleGidSet.add(gid);
    }
  }

  const eligibleProductGids = Array.from(eligibleGidSet);
  log.info(
    `📦 [BoxDiscount] Prodotti idonei allo Sconto Scatola: ${eligibleProductGids.length} su ${products.length} pubblicati`,
    { module: 'worker-shopify-push' }
  );

  if (!deps.isWritesEnabled()) {
    log.warn('⚠️ [BoxDiscount] ENABLE_GLOBAL_WRITES è false. Sync DiscountAutomaticBasic in DRY-RUN.', {
      module: 'worker-shopify-push',
    });
    return {
      eligibleCount: eligibleProductGids.length,
      eligibleProductGids,
      tiers: BOX_DISCOUNT_TIERS.map(tier => ({
        title: tier.title,
        discountId: null,
        action: 'dry-run',
        addedCount: eligibleProductGids.length,
        removedCount: 0,
        totalProducts: eligibleProductGids.length,
      })),
    };
  }

  const { collectionId, addedCount: colAdded, removedCount: colRemoved } =
    eligibleProductGids.length > 0
      ? await ensureBoxDiscountCollection(deps.graphql, eligibleProductGids, storeType)
      : { collectionId: '', addedCount: 0, removedCount: 0 };

  const existingByTitle = await fetchExistingAutomaticBoxDiscounts(deps.graphql, storeType);
  const tierResults: BoxDiscountTierSyncResult[] = [];

  const CREATE_MUTATION = `
    mutation discountAutomaticBasicCreate($automaticBasicDiscount: DiscountAutomaticBasicInput!) {
      discountAutomaticBasicCreate(automaticBasicDiscount: $automaticBasicDiscount) {
        automaticDiscountNode {
          id
          automaticDiscount {
            ... on DiscountAutomaticBasic { title }
          }
        }
        userErrors { field message }
      }
    }
  `;

  const UPDATE_MUTATION = `
    mutation discountAutomaticBasicUpdate($id: ID!, $automaticBasicDiscount: DiscountAutomaticBasicInput!) {
      discountAutomaticBasicUpdate(id: $id, automaticBasicDiscount: $automaticBasicDiscount) {
        automaticDiscountNode {
          id
          automaticDiscount {
            ... on DiscountAutomaticBasic { title }
          }
        }
        userErrors { field message }
      }
    }
  `;

  const DELETE_MUTATION = `
    mutation discountAutomaticDelete($id: ID!) {
      discountAutomaticDelete(id: $id) {
        deletedAutomaticDiscountId
        userErrors { field message }
      }
    }
  `;

  const combinesWith = {
    productDiscounts: false,
    orderDiscounts: false,
    shippingDiscounts: true,
  };

  for (const tier of BOX_DISCOUNT_TIERS) {
    if (!collectionId || eligibleProductGids.length === 0) {
      tierResults.push({
        title: tier.title,
        discountId: null,
        action: 'skipped',
        addedCount: 0,
        removedCount: 0,
        totalProducts: 0,
      });
      continue;
    }

    let existing = existingByTitle.get(tier.title);

    // Se esiste un nodo vecchio basato su DiscountProducts (senza la collezione dedicata), lo eliminiamo per ricrearlo su DiscountCollections
    if (existing && existing.collectionIds.length === 0) {
      await deps.graphql(DELETE_MUTATION, { id: existing.id }, storeType);
      log.info(`🗑️ [BoxDiscount] Rimosso vecchio nodo DiscountProducts "${tier.title}" (${existing.id}) per migrazione a collezione`, {
        module: 'worker-shopify-push',
      });
      existing = undefined;
    }

    if (!existing) {
      const createRes: any = await deps.graphql(
        CREATE_MUTATION,
        {
          automaticBasicDiscount: {
            title: tier.title,
            startsAt: new Date().toISOString(),
            combinesWith,
            minimumRequirement: {
              quantity: {
                greaterThanOrEqualToQuantity: String(tier.minQuantity),
              },
            },
            customerGets: {
              value: { percentage: tier.percentage },
              items: {
                collections: {
                  add: [collectionId],
                },
              },
            },
          },
        },
        storeType
      );

      const createErrors = createRes?.discountAutomaticBasicCreate?.userErrors ?? [];
      if (createErrors.length > 0) {
        throw new Error(`Errore creazione "${tier.title}": ${JSON.stringify(createErrors)}`);
      }
      const createdId = createRes?.discountAutomaticBasicCreate?.automaticDiscountNode?.id;
      if (!createdId) {
        throw new Error(`Errore creazione "${tier.title}": automaticDiscountNode.id mancante`);
      }

      log.info(
        `✅ [BoxDiscount] Creato "${tier.title}" (${createdId}) su collezione ${collectionId} (${eligibleProductGids.length} prodotti)`,
        { module: 'worker-shopify-push' }
      );
      tierResults.push({
        title: tier.title,
        discountId: createdId,
        action: 'created',
        addedCount: colAdded,
        removedCount: colRemoved,
        totalProducts: eligibleProductGids.length,
      });
      continue;
    }

    // Nodo esistente basato su collezione: allinea impostazioni + collezione
    const addCollections = existing.collectionIds.includes(collectionId) ? [] : [collectionId];
    const removeCollections = existing.collectionIds.filter(id => id !== collectionId);

    const input: Record<string, any> = {
      title: tier.title,
      combinesWith,
      minimumRequirement: {
        quantity: {
          greaterThanOrEqualToQuantity: String(tier.minQuantity),
        },
      },
      customerGets: {
        value: { percentage: tier.percentage },
        ...(addCollections.length > 0 || removeCollections.length > 0
          ? {
              items: {
                collections: {
                  ...(addCollections.length > 0 ? { add: addCollections } : {}),
                  ...(removeCollections.length > 0 ? { remove: removeCollections } : {}),
                },
              },
            }
          : {}),
      },
    };

    const updRes: any = await deps.graphql(
      UPDATE_MUTATION,
      { id: existing.id, automaticBasicDiscount: input },
      storeType
    );
    const updErrors = updRes?.discountAutomaticBasicUpdate?.userErrors ?? [];
    if (updErrors.length > 0) {
      throw new Error(`Errore update "${tier.title}" (${existing.id}): ${JSON.stringify(updErrors)}`);
    }

    log.info(
      `✅ [BoxDiscount] Aggiornato "${tier.title}" (${existing.id}) su collezione ${collectionId} (${eligibleProductGids.length} prodotti)`,
      { module: 'worker-shopify-push' }
    );
    tierResults.push({
      title: tier.title,
      discountId: existing.id,
      action: 'updated',
      addedCount: colAdded,
      removedCount: colRemoved,
      totalProducts: eligibleProductGids.length,
    });
  }

  return {
    eligibleCount: eligibleProductGids.length,
    eligibleProductGids,
    tiers: tierResults,
  };
}

/**
 * Sync mirato del solo metafield `custom.sconto_box` sui prodotti idonei su Shopify tramite `metafieldsSet`,
 * senza MAI toccare `variant.price` né `handle`.
 */
export async function syncBoxMetafieldsOnly(
  options?: { storeType?: string; skus?: string[]; deps?: Partial<BoxDiscountSyncDeps> }
): Promise<BoxMetafieldSyncResult> {
  const storeType = options?.storeType ?? 'RETAIL';
  const deps: BoxDiscountSyncDeps = {
    prisma,
    graphql: shopifyGraphQL,
    isWritesEnabled: () => Boolean(env.ENABLE_GLOBAL_WRITES),
    loadLookups,
    ...options?.deps,
  };

  const lookups = await deps.loadLookups({ prismaClient: deps.prisma });
  const targetedSkus = Array.isArray(options?.skus)
    ? Array.from(new Set(options.skus.map(s => String(s || '').trim()).filter(Boolean)))
    : [];

  const [products, blacklistRule] = await Promise.all([
    deps.prisma.product.findMany({
      where:
        targetedSkus.length > 0
          ? { sku: { in: targetedSkus }, shopifyId: { not: null } }
          : { publishedOnWeb: true, shopifyId: { not: null } },
      select: {
        sku: true,
        title: true,
        originalName: true,
        price: true,
        stock: true,
        stockEk: true,
        brand: true,
        productGroup: true,
        family: true,
        category: true,
        shopifyId: true,
        imageUrl: true,
        imageUrls: true,
      },
    }),
    deps.prisma.shopifyBlacklistRule.findUnique({ where: { id: 'singleton' } }),
  ]);

  const blacklistCtx = buildBoxBlacklistContext(blacklistRule);
  const eligibleProducts = products.filter(
    (p: any) => p?.shopifyId && isBoxDiscountEligible(p, { lookups, blacklistCtx })
  );

  if (!deps.isWritesEnabled()) {
    log.warn('⚠️ [BoxDiscount] ENABLE_GLOBAL_WRITES è false. Sync metafield custom.sconto_box in DRY-RUN.', {
      module: 'worker-shopify-push',
    });
    return {
      totalChecked: products.length,
      eligibleCount: eligibleProducts.length,
      updatedCount: 0,
      batches: 0,
      errors: 0,
    };
  }

  const METAFIELDS_SET_MUTATION = `
    mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { id namespace key value }
        userErrors { field message code }
      }
    }
  `;

  const batches = chunkArray(eligibleProducts, SHOPIFY_METAFIELDS_SET_BATCH_SIZE);
  let updatedCount = 0;
  let errors = 0;

  for (const batch of batches) {
    const metafields = batch.map((p: any) => ({
      ownerId: toProductGid(p.shopifyId),
      namespace: BOX_DISCOUNT_METAFIELD_NAMESPACE,
      key: BOX_DISCOUNT_METAFIELD_KEY,
      type: 'single_line_text_field',
      value: BOX_DISCOUNT_METAFIELD_VALUE,
    }));

    try {
      const res: any = await deps.graphql(METAFIELDS_SET_MUTATION, { metafields }, storeType);
      const userErrors = res?.metafieldsSet?.userErrors ?? [];
      if (userErrors.length > 0) {
        errors += userErrors.length;
        log.warn(`⚠️ [BoxDiscount] userErrors metafieldsSet: ${JSON.stringify(userErrors)}`, {
          module: 'worker-shopify-push',
        });
      } else {
        updatedCount += metafields.length;
      }
    } catch (err: any) {
      errors += metafields.length;
      log.error(`❌ [BoxDiscount] Errore batch metafieldsSet: ${err.message}`, {
        module: 'worker-shopify-push',
      });
    }
  }

  log.info(
    `✅ [BoxDiscount] Metafield ${BOX_DISCOUNT_METAFIELD_NAMESPACE}.${BOX_DISCOUNT_METAFIELD_KEY} aggiornato su ${updatedCount}/${eligibleProducts.length} prodotti (${batches.length} batch, ${errors} errori)`,
    { module: 'worker-shopify-push' }
  );

  return {
    totalChecked: products.length,
    eligibleCount: eligibleProducts.length,
    updatedCount,
    batches: batches.length,
    errors,
  };
}
