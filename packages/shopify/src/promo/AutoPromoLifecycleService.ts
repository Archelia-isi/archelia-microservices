import { env, isDatabaseSafeToWrite, log as logger } from '@archelia/core';
import { prisma } from '@archelia/database';
import { shopifyClient } from '../client.js';
import { shopifyDiscountService } from './DiscountService.js';

export const DEFAULT_SHOPIFY_LOCATION_PR = 'gid://shopify/Location/117697904904';
export const DEFAULT_SHOPIFY_LOCATION_EK = 'gid://shopify/Location/119021371656';

const LOG_MODULE = 'shopify-autopromo-lifecycle';
const ROME_TIMEZONE = 'Europe/Rome';

export interface FlashDealBannerItem {
  title: string;
  url: string;
  image: string;
  price_new: string;
  price_old: string;
  discount: number;
  slogan: string;
  inizio: string;
  fine: string;
}

export interface SyncAutoPromoStateResult {
  scannedOrari: number;
  scannedGiornalieri: number;
  expiredDeleted: number;
  soldOutClosed: number;
  locksActivated: number;
  locksRestored: number;
  orphanLocksRestored: number;
  activeHourlyCount: number;
  metafieldAction: 'SET' | 'DELETE' | 'SKIPPED';
  hasChanges: boolean;
  errors: string[];
}

export interface AutoPromoLifecycleClientLike {
  fetch?: (path: string, options?: RequestInit) => Promise<Response>;
  post<T = unknown>(path: string, data: unknown): Promise<T>;
}

export interface AutoPromoLifecycleDeps {
  client?: AutoPromoLifecycleClientLike;
  db?: any;
  discountService?: {
    deleteDiscountsLinkedToMetaobject: (metaobjectId: string) => Promise<any>;
  };
  isWritesEnabled?: () => boolean;
  isDbSafeToWrite?: () => boolean;
  now?: () => Date;
}

interface ParsedInventoryLevel {
  locationId: string;
  locationName: string;
  available: number;
  isPr: boolean;
  isEk: boolean;
}

interface AutoPromoJobItem {
  metaobjectId: string;
  handle: string;
  type: 'orario' | 'giornaliero';
  isFlash: boolean;
  isExpired: boolean;
  discount: number;
  productsGids: string[];
  inizioStr?: string;
  fineStr?: string;
  slogan?: string;
}

const GET_SHOP_AND_FLASH_METAFIELD_QUERY = `
  query GetShopFlashDealsMetafield {
    shop {
      id
      metafield(namespace: "archelia", key: "flash_deals_json") {
        id
        value
      }
    }
  }
`;

const GET_METAOBJECTS_BY_TYPE_QUERY = `
  query GetAutoPromosByType($type: String!, $cursor: String) {
    metaobjects(type: $type, first: 100, after: $cursor) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          handle
          fields {
            key
            value
          }
        }
      }
    }
  }
`;

const GET_PRODUCT_VARIANTS_QUERY = `
  query GetAutoPromoProducts($query: String!) {
    products(first: 50, query: $query) {
      edges {
        node {
          id
          title
          onlineStoreUrl
          featuredImage {
            url
          }
          variants(first: 1) {
            edges {
              node {
                id
                price
                compareAtPrice
                inventoryItem {
                  id
                  inventoryLevels(first: 10) {
                    edges {
                      node {
                        id
                        quantities(names: ["available"]) {
                          name
                          quantity
                        }
                        location {
                          id
                          name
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
  }
`;

const SET_METAFIELD_MUTATION = `
  mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const DELETE_METAFIELD_MUTATION = `
  mutation metafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields {
        ownerId
        namespace
        key
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const ADJUST_INVENTORY_MUTATION = `
  mutation inventorySetQuantities($input: InventorySetQuantitiesInput!) {
    inventorySetQuantities(input: $input) {
      inventoryAdjustmentGroup {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const DELETE_METAOBJECT_MUTATION = `
  mutation metaobjectDelete($id: ID!) {
    metaobjectDelete(id: $id) {
      deletedId
      userErrors {
        field
        message
      }
    }
  }
`;

function defaultIsWritesEnabled(): boolean {
  const rawOverride = process.env.ENABLE_GLOBAL_WRITES;
  if (rawOverride !== undefined) {
    const normalized = String(rawOverride).trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return Boolean(env.ENABLE_GLOBAL_WRITES);
}

/**
 * Restituisce la data YYYY-MM-DD rigorosamente nel fuso Europe/Rome (MAI UTC toISOString()).
 */
export function getAutoPromoRomeDateString(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ROME_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const year = parts.find((p) => p.type === 'year')?.value ?? String(now.getUTCFullYear());
  const month = parts.find((p) => p.type === 'month')?.value ?? String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = parts.find((p) => p.type === 'day')?.value ?? String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeShopifyProductGid(rawId: string | null | undefined): string {
  const trimmed = String(rawId ?? '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/Product/${trimmed}`;
}

function extractShopifyNumericId(rawId: string | null | undefined): string {
  const trimmed = String(rawId ?? '').trim();
  if (!trimmed) return '';
  return trimmed.split('/').pop() || trimmed;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function parseInventoryLevels(variantNode: any): {
  levels: ParsedInventoryLevel[];
  totalAvailable: number;
} {
  const rawEdges = variantNode?.inventoryItem?.inventoryLevels?.edges;
  if (!Array.isArray(rawEdges) || rawEdges.length === 0) {
    return { levels: [], totalAvailable: 0 };
  }

  const levels: ParsedInventoryLevel[] = [];
  let totalAvailable = 0;

  for (const edge of rawEdges) {
    const node = edge?.node;
    const locationId = String(node?.location?.id ?? '').trim();
    if (!locationId) continue;

    const locationName = String(node?.location?.name ?? '').trim();
    const qtyObj = Array.isArray(node?.quantities)
      ? node.quantities.find((q: any) => q?.name === 'available')
      : undefined;
    const available = typeof qtyObj?.quantity === 'number' ? qtyObj.quantity : 0;

    const isPr =
      locationId === DEFAULT_SHOPIFY_LOCATION_PR ||
      /contrada piano/i.test(locationName) ||
      /\bPR\b/.test(locationName);
    const isEk =
      locationId === DEFAULT_SHOPIFY_LOCATION_EK ||
      /archelia el/i.test(locationName) ||
      /\bEK\b/.test(locationName);

    levels.push({
      locationId,
      locationName,
      available,
      isPr,
      isEk,
    });

    totalAvailable += Math.max(0, available);
  }

  return { levels, totalAvailable };
}

/**
 * Motore Lifecycle per le promozioni automatiche (`archelia_orario`, `archelia_giornaliero`, Flash Scarcity Lock
 * e metafield vetrina `archelia.flash_deals_json`). Porting completo V1 -> V2 di `apply_auto_promos.ts`
 * con supporto multi-location `PR`/`EK`, fuso `Europe/Rome`, riconciliazione orphan `isFlashPromoLock`
 * e protezione Dry-Run `ENABLE_GLOBAL_WRITES`.
 */
export class AutoPromoLifecycleService {
  private readonly client: AutoPromoLifecycleClientLike;
  private readonly db: any;
  private readonly discounts: {
    deleteDiscountsLinkedToMetaobject: (metaobjectId: string) => Promise<any>;
  };
  private readonly isWritesEnabled: () => boolean;
  private readonly isDbSafeToWrite: () => boolean;
  private readonly getNow: () => Date;

  constructor(deps: AutoPromoLifecycleDeps = {}) {
    this.client = deps.client ?? shopifyClient;
    this.db = deps.db ?? prisma;
    this.discounts = deps.discountService ?? shopifyDiscountService;
    this.isWritesEnabled = deps.isWritesEnabled ?? defaultIsWritesEnabled;
    this.isDbSafeToWrite = deps.isDbSafeToWrite ?? isDatabaseSafeToWrite;
    this.getNow = deps.now ?? (() => new Date());
  }

  private canMutateExternal(): boolean {
    return Boolean(this.isWritesEnabled());
  }

  private canMutateDatabase(): boolean {
    return Boolean(this.isDbSafeToWrite() && this.isWritesEnabled());
  }

  /**
   * Esegue query o mutation GraphQL su Shopify:
   * - Tutte le mutation passano per `this.client.post('/graphql.json', ...)` (protetto da `ENABLE_GLOBAL_WRITES`).
   * - Le query di lettura usano `this.client.fetch('/graphql.json', ...)` quando disponibile per non essere
   *   bloccate in Dry-Run (`ENABLE_GLOBAL_WRITES=false`), con fallback a `this.client.post` per i mock di test.
   */
  private async gql<T = any>(
    query: string,
    variables: Record<string, unknown> = {},
    attempt: number = 1
  ): Promise<T> {
    const isMutation = query.trim().toLowerCase().startsWith('mutation');

    if (isMutation) {
      if (!this.canMutateExternal()) {
        if (this.client === shopifyClient) {
          await this.client.post('/graphql.json', { query, variables });
        } else {
          logger.warn(
            `🛡️ [DRY-RUN] Mutation GraphQL bloccata (ENABLE_GLOBAL_WRITES=false): ${query.trim().split('(')[0]}`,
            { module: LOG_MODULE }
          );
        }
        return {} as T;
      }

      const res = await this.client.post<{ data?: T; errors?: Array<{ message?: string; extensions?: any }> }>(
        '/graphql.json',
        { query, variables }
      );

      if (res?.errors && res.errors.length > 0) {
        const isThrottled = res.errors.some(
          (e) => e?.message === 'Throttled' || e?.extensions?.code === 'THROTTLED'
        );
        if (isThrottled && attempt < 4) {
          logger.warn('Shopify GraphQL Throttled su mutation AutoPromo. Retry tra 2000ms...', {
            module: LOG_MODULE,
          });
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return this.gql<T>(query, variables, attempt + 1);
        }
        throw new Error('GraphQL Errors: ' + JSON.stringify(res.errors));
      }

      return (res?.data ?? ({} as T)) as T;
    }

    // Query di sola lettura
    if (typeof this.client.fetch === 'function') {
      const response = await this.client.fetch('/graphql.json', {
        method: 'POST',
        body: JSON.stringify({ query, variables }),
      });

      if (!response.ok) {
        const bodyText = await response.text();
        throw new Error(`Shopify GraphQL HTTP ${response.status}: ${bodyText}`);
      }

      const json = (await response.json()) as {
        data?: T;
        errors?: Array<{ message?: string; extensions?: any }>;
      };

      if (json?.errors && json.errors.length > 0) {
        const isThrottled = json.errors.some(
          (e) => e?.message === 'Throttled' || e?.extensions?.code === 'THROTTLED'
        );
        if (isThrottled && attempt < 4) {
          logger.warn('Shopify GraphQL Throttled su query AutoPromo. Retry tra 2000ms...', {
            module: LOG_MODULE,
          });
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return this.gql<T>(query, variables, attempt + 1);
        }
        throw new Error('GraphQL Errors: ' + JSON.stringify(json.errors));
      }

      return (json?.data ?? ({} as T)) as T;
    }

    const res = await this.client.post<{ data?: T; errors?: any }>('/graphql.json', {
      query,
      variables,
    });
    if (res?.errors) {
      throw new Error('GraphQL Errors: ' + JSON.stringify(res.errors));
    }
    return (res?.data ?? ({} as T)) as T;
  }

  private async fetchAllMetaobjectsByType(type: string): Promise<any[]> {
    const nodes: any[] = [];
    let hasNextPage = true;
    let cursor: string | null = null;
    let guard = 0;

    while (hasNextPage && guard < 100) {
      guard++;
      const data: any = await this.gql<any>(GET_METAOBJECTS_BY_TYPE_QUERY, {
        type,
        cursor,
      });

      const conn: any = data?.metaobjects;
      if (!conn) break;

      const edges = Array.isArray(conn.edges) ? conn.edges : [];
      for (const edge of edges) {
        if (edge?.node) {
          nodes.push(edge.node);
        }
      }

      const nextCursor: string | null = conn.pageInfo?.endCursor ?? null;
      if (!conn.pageInfo?.hasNextPage || !nextCursor || nextCursor === cursor) {
        hasNextPage = false;
      } else {
        cursor = nextCursor;
      }
    }

    return nodes;
  }

  private async fetchProductsByGids(productGids: string[]): Promise<any[]> {
    const numericIds = Array.from(
      new Set(
        productGids
          .map((gid) => extractShopifyNumericId(gid))
          .filter((id) => id.length > 0)
      )
    );

    if (numericIds.length === 0) return [];

    const results: any[] = [];
    for (const batch of chunkArray(numericIds, 50)) {
      const queryStr = batch.map((id) => `id:${id}`).join(' OR ');
      const prodData = await this.gql<any>(GET_PRODUCT_VARIANTS_QUERY, { query: queryStr });
      const edges = Array.isArray(prodData?.products?.edges) ? prodData.products.edges : [];
      for (const edge of edges) {
        if (edge?.node) {
          results.push(edge.node);
        }
      }
    }

    return results;
  }

  private async findDbProductByShopifyGid(shopifyProductGid: string): Promise<any | null> {
    const normalizedGid = normalizeShopifyProductGid(shopifyProductGid);
    const numericId = extractShopifyNumericId(shopifyProductGid);
    if (!normalizedGid) return null;

    return this.db.product.findFirst({
      where: {
        OR: [
          { shopifyId: normalizedGid },
          ...(numericId && numericId !== normalizedGid ? [{ shopifyId: numericId }] : []),
        ],
      },
    });
  }

  private async deleteLinkedDiscountAndMetaobject(
    metaobjectId: string,
    handle: string,
    errors: string[]
  ): Promise<void> {
    try {
      await this.discounts.deleteDiscountsLinkedToMetaobject(metaobjectId);
    } catch (e: any) {
      const msg = `Errore clean discount nativo [${handle}]: ${e?.message || String(e)}`;
      logger.error(msg, { module: LOG_MODULE });
      errors.push(msg);
    }

    try {
      const delRes = await this.gql<any>(DELETE_METAOBJECT_MUTATION, { id: metaobjectId });
      const userErrors = delRes?.metaobjectDelete?.userErrors;
      if (Array.isArray(userErrors) && userErrors.length > 0) {
        const joined = userErrors.map((u: any) => u.message).join(', ');
        if (!/does not exist|not found/i.test(joined)) {
          const msg = `UserError clean metaobject [${handle}]: ${joined}`;
          logger.warn(msg, { module: LOG_MODULE });
          errors.push(msg);
        }
      }
    } catch (e: any) {
      const msg = `Errore clean metaobject [${handle}]: ${e?.message || String(e)}`;
      logger.error(msg, { module: LOG_MODULE });
      errors.push(msg);
    }

    if (this.canMutateDatabase() && typeof this.db.shopifyPromotionRegistry?.updateMany === 'function') {
      await this.db.shopifyPromotionRegistry
        .updateMany({
          where: { metaobjectId, status: { not: 'DELETED' } },
          data: { status: 'DELETED' },
        })
        .catch(() => undefined);
    }
  }

  /**
   * Attiva il Flash Scarcity Lock forzando quantity=1 sulla prima location disponibile (`PR` o `EK` con stock > 0)
   * e azzerando eventuali altre location attive per garantire scarsità reale di 1 solo pezzo in vetrina.
   */
  private async activateFlashScarcityLock(
    dbProduct: any,
    shopifyProductTitle: string,
    inventoryItemId: string,
    levels: ParsedInventoryLevel[],
    errors: string[]
  ): Promise<boolean> {
    if (levels.length === 0 || !inventoryItemId) {
      return false;
    }

    const prLevel = levels.find((l) => l.isPr);
    const ekLevel = levels.find((l) => l.isEk);

    let primaryLevel: ParsedInventoryLevel | undefined;
    if (prLevel && (prLevel.available > 0 || Number(dbProduct.stock ?? 0) > 0)) {
      primaryLevel = prLevel;
    } else if (ekLevel && (ekLevel.available > 0 || Number(dbProduct.stockEk ?? 0) > 0)) {
      primaryLevel = ekLevel;
    } else {
      primaryLevel = levels.find((l) => l.available > 0) ?? levels[0];
    }

    if (!primaryLevel) {
      return false;
    }

    logger.info(
      `🔒 Attivazione Flash Scarcity Lock su ${shopifyProductTitle} (location primaria: ${primaryLevel.locationId})`,
      { module: LOG_MODULE }
    );

    if (this.canMutateDatabase()) {
      await this.db.product.update({
        where: { id: dbProduct.id },
        data: { isFlashPromoLock: true },
      });
    } else {
      logger.info(
        `🛡️ [DRY-RUN] Simulato prisma.product.update isFlashPromoLock=true per SKU ${dbProduct.sku}`,
        { module: LOG_MODULE }
      );
    }

    const quantities: Array<{ inventoryItemId: string; locationId: string; quantity: number }> = [
      {
        inventoryItemId,
        locationId: primaryLevel.locationId,
        quantity: 1,
      },
    ];

    for (const otherLevel of levels) {
      if (otherLevel.locationId !== primaryLevel.locationId && otherLevel.available > 0) {
        quantities.push({
          inventoryItemId,
          locationId: otherLevel.locationId,
          quantity: 0,
        });
      }
    }

    try {
      const invRes = await this.gql<any>(ADJUST_INVENTORY_MUTATION, {
        input: {
          name: 'available',
          reason: 'correction',
          ignoreCompareQuantity: true,
          quantities,
        },
      });
      const userErrors = invRes?.inventorySetQuantities?.userErrors;
      if (Array.isArray(userErrors) && userErrors.length > 0) {
        const msg = `UserError inventorySetQuantities (lock=1) su ${shopifyProductTitle}: ${userErrors
          .map((u: any) => u.message)
          .join(', ')}`;
        logger.error(msg, { module: LOG_MODULE });
        errors.push(msg);
      }
    } catch (e: any) {
      const msg = `Errore inventorySetQuantities (lock=1) su ${shopifyProductTitle}: ${e?.message || String(e)}`;
      logger.error(msg, { module: LOG_MODULE });
      errors.push(msg);
    }

    return true;
  }

  /**
   * Rimuove `isFlashPromoLock: false`, calcola lo stock residuo reale (`Math.max(0, stock - amountSold)`)
   * e ripristina su Shopify tutte le location (`PR` ed `EK`) affinché nessuna location resti bloccata a 0/1.
   */
  private async restoreFlashScarcityLock(
    dbProduct: any,
    labelTitle: string,
    inventoryItemId: string | undefined,
    levels: ParsedInventoryLevel[],
    hasShopifySnapshot: boolean,
    totalShopifyAvailable: number,
    errors: string[]
  ): Promise<boolean> {
    const amountSold = hasShopifySnapshot ? Math.max(0, 1 - Math.max(0, totalShopifyAvailable)) : 0;
    const currentPr = Math.max(0, Number(dbProduct.stock ?? 0));
    const currentEk = Math.max(0, Number(dbProduct.stockEk ?? 0));

    let newStockPr = currentPr;
    let newStockEk = currentEk;

    if (currentPr > 0) {
      newStockPr = Math.max(0, currentPr - amountSold);
    } else if (currentEk > 0) {
      newStockEk = Math.max(0, currentEk - amountSold);
    } else {
      newStockPr = 0;
      newStockEk = 0;
    }

    logger.info(
      `🔓 Termine Flash Deal: Sblocco e ripristino stock per ${labelTitle} (sold=${amountSold}, PR=${newStockPr}, EK=${newStockEk})`,
      { module: LOG_MODULE }
    );

    if (this.canMutateDatabase()) {
      const updateData: Record<string, unknown> = {
        isFlashPromoLock: false,
        stock: newStockPr,
      };
      if (newStockEk !== currentEk || dbProduct.stockEk !== undefined) {
        updateData.stockEk = newStockEk;
      }
      await this.db.product.update({
        where: { id: dbProduct.id },
        data: updateData,
      });
    } else {
      logger.info(
        `🛡️ [DRY-RUN] Simulato prisma.product.update isFlashPromoLock=false (PR=${newStockPr}, EK=${newStockEk}) per SKU ${dbProduct.sku}`,
        { module: LOG_MODULE }
      );
    }

    if (inventoryItemId && levels.length > 0) {
      const prLevel = levels.find((l) => l.isPr);
      const ekLevel = levels.find((l) => l.isEk);

      const quantities: Array<{ inventoryItemId: string; locationId: string; quantity: number }> = [];

      if (prLevel || ekLevel) {
        if (prLevel) {
          quantities.push({
            inventoryItemId,
            locationId: prLevel.locationId,
            quantity: newStockPr,
          });
        }
        if (ekLevel && ekLevel.locationId !== prLevel?.locationId) {
          quantities.push({
            inventoryItemId,
            locationId: ekLevel.locationId,
            quantity: newStockEk,
          });
        }
      } else {
        // Fallback single-location (es. store con singola sede generica o test unitario)
        quantities.push({
          inventoryItemId,
          locationId: levels[0].locationId,
          quantity: newStockPr + newStockEk,
        });
      }

      if (quantities.length > 0) {
        try {
          const invRes = await this.gql<any>(ADJUST_INVENTORY_MUTATION, {
            input: {
              name: 'available',
              reason: 'correction',
              ignoreCompareQuantity: true,
              quantities,
            },
          });
          const userErrors = invRes?.inventorySetQuantities?.userErrors;
          if (Array.isArray(userErrors) && userErrors.length > 0) {
            const msg = `UserError inventorySetQuantities (restore) su ${labelTitle}: ${userErrors
              .map((u: any) => u.message)
              .join(', ')}`;
            logger.error(msg, { module: LOG_MODULE });
            errors.push(msg);
          }
        } catch (e: any) {
          const msg = `Errore inventorySetQuantities (restore) su ${labelTitle}: ${e?.message || String(e)}`;
          logger.error(msg, { module: LOG_MODULE });
          errors.push(msg);
        }
      }
    }

    return true;
  }

  /**
   * Sincronizza lo stato completo delle offerte automatiche (`archelia_orario`, `archelia_giornaliero`):
   * 1) Elimina Metaobject + sconti nativi per offerte scadute nel fuso `Europe/Rome`;
   * 2) Gestisce il Flash Scarcity Lock (`quantity: 1` su `PR`/`EK`) e la chiusura anticipata per esaurimento (`shopifyAvailable === 0`);
   * 3) Riconcilia eventuali `isFlashPromoLock: true` orfani (es. dopo cancellazione manuale da UI o Shopify Admin);
   * 4) Aggiorna o elimina il metafield Shop `archelia.flash_deals_json`.
   */
  async syncAutoPromoState(options?: { purgeAllOrario?: boolean }): Promise<SyncAutoPromoStateResult> {
    const purgeAllOrario = Boolean(options?.purgeAllOrario);
    const errors: string[] = [];
    let expiredDeleted = 0;
    let soldOutClosed = 0;
    let locksActivated = 0;
    let locksRestored = 0;
    let orphanLocksRestored = 0;
    let metafieldAction: 'SET' | 'DELETE' | 'SKIPPED' = 'SKIPPED';
    let flashDealsChanged = false;

    const now = this.getNow();
    const todayRomeStr = getAutoPromoRomeDateString(now);

    // 0. Ricava l'ID dello Shop e l'eventuale valore attuale di `archelia.flash_deals_json`
    const shopRes = await this.gql<any>(GET_SHOP_AND_FLASH_METAFIELD_QUERY);
    const shopNode = shopRes?.shop;
    const shopGid: string | undefined = shopNode?.id;
    const hasShopMetafieldInfo = Boolean(shopNode && 'metafield' in shopNode);
    const previousFlashDealsJson: string | null = hasShopMetafieldInfo
      ? (shopNode?.metafield?.value ?? null)
      : null;

    // 1. Paginazione indipendente di tutti i Metaobject `archelia_orario` e `archelia_giornaliero`
    const [orari, giornalieri] = await Promise.all([
      this.fetchAllMetaobjectsByType('archelia_orario'),
      this.fetchAllMetaobjectsByType('archelia_giornaliero'),
    ]);

    const isQuiet = orari.length === 0 && giornalieri.length === 0;
    if (!isQuiet) {
      logger.info(
        `Trovati ${orari.length} archelia_orario e ${giornalieri.length} archelia_giornaliero (todayRome=${todayRomeStr}).`,
        { module: LOG_MODULE }
      );
    }

    const jobsToProcess: AutoPromoJobItem[] = [];
    const dealDataArray: FlashDealBannerItem[] = [];
    const activeFlashProductGids = new Set<string>();

    // Valuta Orari (Flash Deals & Standard Hourly Deals)
    for (const mo of orari) {
      const fieldsArr = Array.isArray(mo?.fields) ? mo.fields : [];
      const f = Object.fromEntries(fieldsArr.map((x: any) => [x.key, x.value]));
      const isFlash = f.slogan ? String(f.slogan).toUpperCase().includes('[FLASH]') : false;
      const productsGids = f.prodotto ? [normalizeShopifyProductGid(f.prodotto)] : [];

      if (!f.prodotto || !f.inizio || !f.fine) {
        logger.warn(
          `Purge ${mo?.handle || mo?.id}: nodo archelia_orario con campi mancanti (prodotto/inizio/fine).`,
          { module: LOG_MODULE }
        );
        jobsToProcess.push({
          metaobjectId: mo.id,
          handle: mo.handle || mo.id,
          type: 'orario',
          isFlash,
          isExpired: true,
          discount: 40,
          productsGids,
          slogan: f.slogan || '',
        });
        continue;
      }

      const tInizio = new Date(f.inizio);
      const tFine = new Date(f.fine);
      if (Number.isNaN(tInizio.getTime()) || Number.isNaN(tFine.getTime())) {
        logger.warn(
          `Purge ${mo?.handle || mo?.id}: nodo archelia_orario con formato date inizio/fine non valido.`,
          { module: LOG_MODULE }
        );
        jobsToProcess.push({
          metaobjectId: mo.id,
          handle: mo.handle || mo.id,
          type: 'orario',
          isFlash,
          isExpired: true,
          discount: 40,
          productsGids,
          slogan: f.slogan || '',
        });
        continue;
      }

      const isExpired = purgeAllOrario || now.getTime() >= tFine.getTime();
      // Se non è scaduto e non è ancora iniziato (es. Flash Deal programmato più tardi oggi o domani), preserviamo intatto (salvo purgeAllOrario)!
      if (!isExpired && now.getTime() < tInizio.getTime()) {
        continue;
      }

      const parsedDiscount = parseInt(String(f.sconto || '40'), 10);

      jobsToProcess.push({
        metaobjectId: mo.id,
        handle: mo.handle || mo.id,
        type: 'orario',
        isFlash,
        isExpired,
        discount: Number.isFinite(parsedDiscount) && parsedDiscount > 0 ? parsedDiscount : 40,
        productsGids,
        inizioStr: f.inizio,
        fineStr: f.fine,
        slogan: f.slogan || '',
      });
    }

    // Valuta Giornalieri / Selezione Settimanale su data rigorosa Europe/Rome
    for (const mo of giornalieri) {
      const fieldsArr = Array.isArray(mo?.fields) ? mo.fields : [];
      const f = Object.fromEntries(fieldsArr.map((x: any) => [x.key, x.value]));

      const validDay = String(f.giorno_di_validita || '').trim().slice(0, 10);
      if (!f.prodotti || !validDay) {
        logger.warn(
          `Purge ${mo?.handle || mo?.id}: nodo archelia_giornaliero con campi mancanti (prodotti/giorno_di_validita).`,
          { module: LOG_MODULE }
        );
        jobsToProcess.push({
          metaobjectId: mo.id,
          handle: mo.handle || mo.id,
          type: 'giornaliero',
          isFlash: false,
          isExpired: true,
          discount: 12,
          productsGids: [],
        });
        continue;
      }

      let isExpired = false;
      if (validDay < todayRomeStr) {
        isExpired = true;
      } else if (validDay > todayRomeStr) {
        // Offerta futura o Selezione Settimanale valida fino a domenica: preserviamo intatta!
        continue;
      }

      let pList: string[] = [];
      try {
        const parsed = JSON.parse(f.prodotti);
        pList = Array.isArray(parsed) ? parsed : [String(f.prodotti)];
      } catch {
        pList = [String(f.prodotti)];
      }

      const normalizedGids = pList
        .map((gid) => normalizeShopifyProductGid(gid))
        .filter((gid) => gid.length > 0);

      const parsedDiscount = parseInt(String(f.sconto || '30'), 10);

      jobsToProcess.push({
        metaobjectId: mo.id,
        handle: mo.handle || mo.id,
        type: 'giornaliero',
        isFlash: false,
        isExpired,
        discount: Number.isFinite(parsedDiscount) && parsedDiscount > 0 ? parsedDiscount : 30,
        productsGids: normalizedGids,
      });
    }

    // 2. Elaborazione scadenze, vetrina oraria e Flash Scarcity Lock
    for (const job of jobsToProcess) {
      logger.info(
        `⚙️ Processing AutoPromo [${job.handle}] (${job.type}${job.isFlash ? ' FLASH' : ''}) - Scaduto: ${
          job.isExpired ? 'SI' : 'NO'
        }`,
        { module: LOG_MODULE }
      );

      if (job.isExpired) {
        logger.info(`🗑️ Deal Scaduto! Avvio Hard Delete per [${job.handle}]...`, {
          module: LOG_MODULE,
        });
        await this.deleteLinkedDiscountAndMetaobject(job.metaobjectId, job.handle, errors);
        expiredDeleted++;
        // Se non era un Flash Deal, non ci sono lock inventario da ripristinare né banner orari da costruire
        if (!job.isFlash) {
          continue;
        }
      } else if (job.type === 'giornaliero' && !job.isFlash) {
        // Daily Deal attivo oggi: rimane intatto senza bisogno di query inventario/banner orari
        continue;
      }

      if (job.productsGids.length === 0) {
        continue;
      }

      const products = await this.fetchProductsByGids(job.productsGids);
      let allProductsSoldOut = true;

      for (const p of products) {
        const normalizedPid = normalizeShopifyProductGid(p.id);
        const variantNode = p?.variants?.edges?.[0]?.node;
        if (!variantNode) continue;

        const currentPrice = parseFloat(String(variantNode.price ?? '0'));
        const { levels, totalAvailable: shopifyAvailable } = parseInventoryLevels(variantNode);
        const inventoryItemId: string | undefined = variantNode?.inventoryItem?.id;

        let forceExpire = job.isExpired;
        if (job.isFlash && shopifyAvailable <= 0 && !job.isExpired) {
          forceExpire = true;
          logger.info(`🛒 PRODOTTO FLASH VENDUTO: ${p.title}. Forzo chiusura anticipata!`, {
            module: LOG_MODULE,
          });
        }

        // Vetrina Banner (`archelia.flash_deals_json` — solo offerte orarie attive non esaurite)
        if (!forceExpire && job.type === 'orario' && job.inizioStr && job.fineStr) {
          const safeCurrentPrice = Number.isFinite(currentPrice) ? currentPrice : 0;
          const discountedPrice = (safeCurrentPrice * (1 - job.discount / 100)).toFixed(2);
          const compareAt = safeCurrentPrice.toFixed(2);

          dealDataArray.push({
            title: p.title || '',
            url: p.onlineStoreUrl || '',
            image: p.featuredImage?.url || '',
            price_new: discountedPrice,
            price_old: compareAt,
            discount: job.discount,
            slogan: job.slogan || '',
            inizio: job.inizioStr,
            fine: job.fineStr,
          });
        }

        // Logica Scarcity Lock (esclusivamente per i `[FLASH]` Deal)
        if (job.isFlash) {
          const dbProduct = await this.findDbProductByShopifyGid(normalizedPid);

          if (!forceExpire) {
            allProductsSoldOut = false;
            activeFlashProductGids.add(normalizedPid);

            if (dbProduct && !dbProduct.isFlashPromoLock && shopifyAvailable > 0 && inventoryItemId && levels.length > 0) {
              const locked = await this.activateFlashScarcityLock(
                dbProduct,
                p.title || dbProduct.sku,
                inventoryItemId,
                levels,
                errors
              );
              if (locked) {
                locksActivated++;
              }
            } else if (!dbProduct) {
              logger.warn(`Prodotto Flash non mappato nel database Neon (${normalizedPid}). Skip Lock.`, {
                module: LOG_MODULE,
              });
            }
          } else if (dbProduct && dbProduct.isFlashPromoLock) {
            const restored = await this.restoreFlashScarcityLock(
              dbProduct,
              p.title || dbProduct.sku,
              inventoryItemId,
              levels,
              true,
              shopifyAvailable,
              errors
            );
            if (restored) {
              locksRestored++;
            }
          }
        } else if (!forceExpire) {
          allProductsSoldOut = false;
        }
      }

      // Caso limite: Flash Deal scaduto il cui prodotto non è tornato dalla query Shopify ma era rimasto locked su DB
      if (job.isExpired && job.isFlash) {
        for (const gid of job.productsGids) {
          const alreadyHandled = products.some(
            (prod: any) => normalizeShopifyProductGid(prod.id) === normalizeShopifyProductGid(gid)
          );
          if (alreadyHandled) continue;

          const dbProduct = await this.findDbProductByShopifyGid(gid);
          if (dbProduct && dbProduct.isFlashPromoLock) {
            const restored = await this.restoreFlashScarcityLock(
              dbProduct,
              dbProduct.title || dbProduct.sku,
              undefined,
              [],
              false,
              0,
              errors
            );
            if (restored) {
              locksRestored++;
            }
          }
        }
      }

      if (!job.isExpired && job.isFlash && allProductsSoldOut) {
        logger.info(`🗑️ Eliminazione anticipata Metaobject Promo [${job.handle}] per Esaurimento Scorte.`, {
          module: LOG_MODULE,
        });
        await this.deleteLinkedDiscountAndMetaobject(job.metaobjectId, job.handle, errors);
        soldOutClosed++;
      }
    }

    // 3. Riconciliazione Orphan `isFlashPromoLock: true` (es. se un Flash attivo è stato eliminato da UI o Shopify Admin)
    if (typeof this.db.product?.findMany === 'function') {
      const lockedDbProducts = await this.db.product.findMany({
        where: { isFlashPromoLock: true },
      });

      const orphanDbProducts = (Array.isArray(lockedDbProducts) ? lockedDbProducts : []).filter(
        (prod: any) => {
          const gid = normalizeShopifyProductGid(prod?.shopifyId);
          return !gid || !activeFlashProductGids.has(gid);
        }
      );

      if (orphanDbProducts.length > 0) {
        const orphanGids = orphanDbProducts
          .map((p: any) => normalizeShopifyProductGid(p.shopifyId))
          .filter((g: string) => g.length > 0);
        const shopifyOrphanNodes = await this.fetchProductsByGids(orphanGids);
        const shopifyNodeByGid = new Map<string, any>();
        for (const node of shopifyOrphanNodes) {
          shopifyNodeByGid.set(normalizeShopifyProductGid(node.id), node);
        }

        for (const orphanProd of orphanDbProducts) {
          const gid = normalizeShopifyProductGid(orphanProd.shopifyId);
          const sNode = gid ? shopifyNodeByGid.get(gid) : undefined;
          const variantNode = sNode?.variants?.edges?.[0]?.node;
          const inventoryItemId: string | undefined = variantNode?.inventoryItem?.id;
          const { levels, totalAvailable } = variantNode
            ? parseInventoryLevels(variantNode)
            : { levels: [], totalAvailable: 0 };

          logger.info(
            `🧹 Riconciliazione orphan isFlashPromoLock per SKU ${orphanProd.sku} (${gid || 'no-gid'})`,
            { module: LOG_MODULE }
          );

          const restored = await this.restoreFlashScarcityLock(
            orphanProd,
            orphanProd.title || orphanProd.sku,
            inventoryItemId,
            levels,
            Boolean(variantNode),
            totalAvailable,
            errors
          );
          if (restored) {
            orphanLocksRestored++;
            locksRestored++;
          }
        }
      }
    }

    // 4. Aggiornamento / pulizia Metafield Shop `archelia.flash_deals_json` per la vetrina Front-End
    if (shopGid) {
      if (dealDataArray.length > 0) {
        const nextJson = JSON.stringify(dealDataArray);
        if (!hasShopMetafieldInfo || previousFlashDealsJson !== nextJson) {
          try {
            const setRes = await this.gql<any>(SET_METAFIELD_MUTATION, {
              metafields: [
                {
                  ownerId: shopGid,
                  namespace: 'archelia',
                  key: 'flash_deals_json',
                  type: 'json',
                  value: nextJson,
                },
              ],
            });
            const userErrors = setRes?.metafieldsSet?.userErrors;
            if (Array.isArray(userErrors) && userErrors.length > 0) {
              const msg = `UserError metafieldsSet flash_deals_json: ${userErrors
                .map((u: any) => u.message)
                .join(', ')}`;
              logger.error(msg, { module: LOG_MODULE });
              errors.push(msg);
            }
            metafieldAction = 'SET';
            flashDealsChanged = true;
          } catch (e: any) {
            const msg = `Errore metafieldsSet flash_deals_json: ${e?.message || String(e)}`;
            logger.error(msg, { module: LOG_MODULE });
            errors.push(msg);
          }
        }
      } else if (!hasShopMetafieldInfo || previousFlashDealsJson !== null) {
        try {
          const delRes = await this.gql<any>(DELETE_METAFIELD_MUTATION, {
            metafields: [
              {
                ownerId: shopGid,
                namespace: 'archelia',
                key: 'flash_deals_json',
              },
            ],
          });
          const userErrors = delRes?.metafieldsDelete?.userErrors;
          if (Array.isArray(userErrors) && userErrors.length > 0) {
            const joined = userErrors.map((u: any) => u.message).join(', ');
            if (!/not found|does not exist/i.test(joined)) {
              const msg = `UserError metafieldsDelete flash_deals_json: ${joined}`;
              logger.warn(msg, { module: LOG_MODULE });
              errors.push(msg);
            }
          }
          metafieldAction = 'DELETE';
          if (previousFlashDealsJson !== null) {
            flashDealsChanged = true;
          }
        } catch (e: any) {
          const msg = `Errore metafieldsDelete flash_deals_json: ${e?.message || String(e)}`;
          logger.error(msg, { module: LOG_MODULE });
          errors.push(msg);
        }
      }
    }

    const hasChanges =
      expiredDeleted > 0 ||
      soldOutClosed > 0 ||
      locksActivated > 0 ||
      locksRestored > 0 ||
      orphanLocksRestored > 0 ||
      flashDealsChanged;

    if (!isQuiet || hasChanges) {
      logger.info(
        `✅ AutoPromo Lifecycle Sync completato: expiredDeleted=${expiredDeleted}, soldOutClosed=${soldOutClosed}, locksActivated=${locksActivated}, locksRestored=${locksRestored}, activeHourly=${dealDataArray.length}, metafield=${metafieldAction}`,
        { module: LOG_MODULE }
      );
    }

    return {
      scannedOrari: orari.length,
      scannedGiornalieri: giornalieri.length,
      expiredDeleted,
      soldOutClosed,
      locksActivated,
      locksRestored,
      orphanLocksRestored,
      activeHourlyCount: dealDataArray.length,
      metafieldAction,
      hasChanges,
      errors,
    };
  }
}

export const autoPromoLifecycleService = new AutoPromoLifecycleService();
