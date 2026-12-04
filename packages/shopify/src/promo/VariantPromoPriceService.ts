import { env, log as logger } from '@archelia/core';
import { prisma } from '@archelia/database';
import { shopifyGraphQL } from '../graphql.js';

export type VariantPromoDiscountType = 'PERCENTAGE' | 'FIXED';
export type VariantPromoLockStatus = 'SCHEDULED' | 'ACTIVE' | 'RESTORED' | 'CANCELLED';

export interface ActiveVariantPromoLockInfo {
  id: string;
  sku: string;
  shopifyProductId: string;
  shopifyVariantId: string;
  metaobjectId: string;
  promoTitle: string;
  discountType: VariantPromoDiscountType;
  discountValue: number;
  originalPrice: number;
  promoPrice: number;
  startsAt: Date;
  endsAt: Date | null;
  status: VariantPromoLockStatus;
  activatedAt?: Date | null;
  restoredAt?: Date | null;
}

export interface ScheduleMultiDayVariantPromoParams {
  metaobjectId: string;
  promoTitle: string;
  discountType: VariantPromoDiscountType;
  discountValue: number;
  startsAt: Date;
  endsAt?: Date | null;
  targetSkus?: string[];
  targetProductGids?: string[];
  targetCollectionGid?: string;
  storeType?: 'RETAIL' | 'B2B';
}

export interface ScheduleMultiDayVariantPromoResult {
  metaobjectId: string;
  status: 'ACTIVE' | 'SCHEDULED';
  totalResolved: number;
  locksCreated: number;
  activatedImmediately: number;
  skippedSkus: Array<{ sku: string; reason: string }>;
  affectedSkus: string[];
}

export interface ProcessVariantPromoLocksResult {
  activated: number;
  restored: number;
  affectedSkus: string[];
  errors: string[];
}

export interface RestoreAndCancelLocksResult {
  restored: number;
  cancelled: number;
  affectedSkus: string[];
  errors: string[];
}

export interface EffectiveVariantPriceResult {
  price: number;
  priceStr: string;
  compareAtPrice: number | null;
  compareAtPriceStr: string | null;
  isPromoLocked: boolean;
  appliedLockId?: string;
  metaobjectId?: string;
}

export type ShopifyGraphQLExecutor = <T = any>(
  query: string,
  variables?: Record<string, unknown>,
  storeType?: string
) => Promise<T>;

export interface VariantPromoPriceDeps {
  prisma?: any;
  graphql?: ShopifyGraphQLExecutor;
  isWritesEnabled?: () => boolean;
  now?: () => Date;
}

interface ShopifyVariantNode {
  id: string;
  sku?: string | null;
  price?: string | null;
  compareAtPrice?: string | null;
}

interface ResolvedProductCandidate {
  id: string;
  sku: string;
  price: number;
  shopifyId: string;
  shopifyStatus?: string | null;
}

const GET_PRODUCT_VARIANTS_QUERY = `
  query GetProductVariants($id: ID!) {
    product(id: $id) {
      variants(first: 10) {
        edges {
          node {
            id
            sku
            price
            compareAtPrice
          }
        }
      }
    }
  }
`;

const GET_COLLECTION_PRODUCTS_WITH_VARIANTS_QUERY = `
  query GetCollectionProductsWithVariants($id: ID!, $cursor: String) {
    collection(id: $id) {
      products(first: 250, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        edges {
          node {
            id
            variants(first: 10) {
              edges {
                node {
                  id
                  sku
                  price
                  compareAtPrice
                }
              }
            }
          }
        }
      }
    }
  }
`;

const PRODUCT_VARIANTS_BULK_UPDATE_MUTATION = `
  mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      product {
        id
      }
      productVariants {
        id
        sku
        price
        compareAtPrice
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/**
 * Arrotonda un importo monetario a 2 cifre decimali evitando artefatti IEEE-754.
 */
export function roundPrice2(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/**
 * Normalizza sempre shopifyProductId nel formato GID canonico `gid://shopify/Product/<id>`.
 */
export function normalizeProductGid(id: string): string {
  const trimmed = String(id || '').trim();
  if (!trimmed) {
    throw new Error('shopifyProductId mancante o vuoto');
  }
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/Product/${trimmed}`;
}

/**
 * Normalizza sempre shopifyVariantId nel formato GID canonico `gid://shopify/ProductVariant/<id>`.
 */
export function normalizeVariantGid(id: string): string {
  const trimmed = String(id || '').trim();
  if (!trimmed) {
    throw new Error('shopifyVariantId mancante o vuoto');
  }
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/ProductVariant/${trimmed}`;
}

/**
 * Normalizza un Collection ID nel formato GID `gid://shopify/Collection/<id>`.
 */
export function normalizeCollectionGid(id: string): string {
  const trimmed = String(id || '').trim();
  if (!trimmed) {
    throw new Error('targetCollectionGid mancante o vuoto');
  }
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/Collection/${trimmed}`;
}

/**
 * Normalizza un Metaobject ID nel formato GID `gid://shopify/Metaobject/<id>`.
 */
export function normalizeMetaobjectGid(id: string): string {
  const trimmed = String(id || '').trim();
  if (!trimmed) {
    throw new Error('metaobjectId mancante o vuoto');
  }
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/Metaobject/${trimmed}`;
}

function buildMetaobjectMatchSet(metaobjectId: string): string[] {
  const raw = String(metaobjectId || '').trim();
  if (!raw) return [];
  const normalized = normalizeMetaobjectGid(raw);
  const bare = normalized.replace(/^gid:\/\/shopify\/Metaobject\//, '');
  return Array.from(new Set([raw, normalized, bare].filter(Boolean)));
}

/**
 * Calcola il prezzo promozionale arrotondato a 2 decimali.
 * Restituisce `null` se `basePrice <= 0`, `promoPrice <= 0` o `promoPrice >= basePrice`.
 */
export function computeDiscountedPromoPrice(
  basePrice: number,
  discountType: VariantPromoDiscountType,
  discountValue: number
): number | null {
  if (!Number.isFinite(basePrice) || basePrice <= 0) return null;
  if (!Number.isFinite(discountValue) || discountValue <= 0) return null;

  const normalizedBase = roundPrice2(basePrice);
  let rawPromo: number;

  if (discountType === 'PERCENTAGE') {
    if (discountValue >= 100) return null;
    rawPromo = normalizedBase * (1 - discountValue / 100);
  } else if (discountType === 'FIXED') {
    rawPromo = normalizedBase - discountValue;
  } else {
    return null;
  }

  const promoPrice = roundPrice2(rawPromo);
  if (promoPrice <= 0 || promoPrice >= normalizedBase) {
    return null;
  }

  return promoPrice;
}

/**
 * Ricalcola dinamicamente prezzo e compareAtPrice durante il sync Zucchetti -> Shopify.
 * Se lo SKU ha un lock `ACTIVE` valido (`startsAt <= now < endsAt`), restituisce:
 *   `compareAtPrice = roundPrice2(baseZucchettiPrice)` e `price = promoPrice(baseZucchettiPrice)`.
 * Se il lock non è attivo, è scaduto, o il nuovo prezzo Zucchetti rende invalido lo sconto fisso,
 * restituisce il prezzo pieno Zucchetti con `compareAtPrice = null`.
 */
export function computeEffectiveVariantPrice(
  baseZucchettiPrice: number,
  activeLock?: ActiveVariantPromoLockInfo | null,
  now: Date = new Date()
): EffectiveVariantPriceResult {
  const safeBase =
    Number.isFinite(baseZucchettiPrice) && baseZucchettiPrice > 0
      ? roundPrice2(baseZucchettiPrice)
      : 0;

  const unlockedResult: EffectiveVariantPriceResult = {
    price: safeBase,
    priceStr: safeBase.toFixed(2),
    compareAtPrice: null,
    compareAtPriceStr: null,
    isPromoLocked: false,
  };

  if (!activeLock || activeLock.status !== 'ACTIVE' || safeBase <= 0) {
    return unlockedResult;
  }

  const nowMs = now.getTime();
  const startsAtMs = new Date(activeLock.startsAt).getTime();
  if (Number.isFinite(startsAtMs) && nowMs < startsAtMs) {
    return unlockedResult;
  }

  if (activeLock.endsAt !== null && activeLock.endsAt !== undefined) {
    const endsAtMs = new Date(activeLock.endsAt).getTime();
    if (Number.isFinite(endsAtMs) && nowMs >= endsAtMs) {
      return unlockedResult;
    }
  }

  const promoPrice = computeDiscountedPromoPrice(
    safeBase,
    activeLock.discountType,
    activeLock.discountValue
  );

  if (promoPrice === null) {
    logger.warn(
      `[VariantPromoPriceService] Sconto ${activeLock.discountType} (${activeLock.discountValue}) non applicabile al nuovo listino Zucchetti ${safeBase.toFixed(2)} per SKU ${activeLock.sku}. Fallback a prezzo pieno.`,
      { module: 'shopify-promo' }
    );
    return unlockedResult;
  }

  return {
    price: promoPrice,
    priceStr: promoPrice.toFixed(2),
    compareAtPrice: safeBase,
    compareAtPriceStr: safeBase.toFixed(2),
    isPromoLocked: true,
    appliedLockId: activeLock.id,
    metaobjectId: activeLock.metaobjectId,
  };
}

function defaultIsWritesEnabled(): boolean {
  const rawOverride = process.env.ENABLE_GLOBAL_WRITES;
  if (rawOverride !== undefined) {
    const normalized = String(rawOverride).trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return Boolean(env.ENABLE_GLOBAL_WRITES);
}

/**
 * Motore di gestione `compare_at_price` per campagne multi-giorno e lock prezzi Zucchetti.
 */
export class VariantPromoPriceService {
  private readonly db: any;
  private readonly graphql: ShopifyGraphQLExecutor;
  private readonly hasCustomGraphql: boolean;
  private readonly isWritesEnabled: () => boolean;
  private readonly getNow: () => Date;

  constructor(deps?: VariantPromoPriceDeps) {
    this.db = deps?.prisma ?? prisma;
    this.graphql = deps?.graphql ?? shopifyGraphQL;
    this.hasCustomGraphql = Boolean(deps?.graphql);
    this.isWritesEnabled = deps?.isWritesEnabled ?? defaultIsWritesEnabled;
    this.getNow = deps?.now ?? (() => new Date());
  }

  /**
   * Pianifica (`SCHEDULED`) o attiva immediatamente (`ACTIVE`) una promozione multi-giorno
   * basata su `price` + `compareAtPrice` (senza DiscountAutomaticBasic).
   * Gestisce anche l'update idempotente di una promo già esistente (`metaobjectId`),
   * ripristinando subito su Shopify eventuali SKU rimossi dal precedente set `ACTIVE`.
   */
  async scheduleOrActivateMultiDayVariantPromo(
    params: ScheduleMultiDayVariantPromoParams
  ): Promise<ScheduleMultiDayVariantPromoResult> {
    const storeType = params.storeType ?? 'RETAIL';
    const metaobjectId = normalizeMetaobjectGid(params.metaobjectId);
    const promoTitle = String(params.promoTitle || '').trim() || 'Promozione Archelia';
    const discountType = params.discountType;
    const discountValue = Number(params.discountValue);

    if (discountType !== 'PERCENTAGE' && discountType !== 'FIXED') {
      throw new Error(`discountType non valido: ${String(discountType)}`);
    }
    if (!Number.isFinite(discountValue) || discountValue <= 0) {
      throw new Error(`discountValue deve essere > 0 (ricevuto: ${String(params.discountValue)})`);
    }
    if (discountType === 'PERCENTAGE' && discountValue >= 100) {
      throw new Error(`discountValue percentuale deve essere < 100 (ricevuto: ${discountValue})`);
    }

    const startsAt = new Date(params.startsAt);
    if (Number.isNaN(startsAt.getTime())) {
      throw new Error('startsAt non è una data valida');
    }

    const endsAt =
      params.endsAt !== undefined && params.endsAt !== null ? new Date(params.endsAt) : null;
    if (endsAt && Number.isNaN(endsAt.getTime())) {
      throw new Error('endsAt non è una data valida');
    }
    if (endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw new Error('endsAt deve essere successivo a startsAt');
    }

    const now = this.getNow();
    const shouldActivateNow =
      startsAt.getTime() <= now.getTime() && (!endsAt || endsAt.getTime() > now.getTime());

    const skippedSkus: Array<{ sku: string; reason: string }> = [];
    const affectedSkusSet = new Set<string>();

    // 1. Risolve i prodotti target dal DB + eventuale cache varianti dalla query collezione
    const { products, preloadedVariantsByProductGid } = await this.resolveTargetProducts(
      params,
      skippedSkus,
      storeType
    );

    // 2. Calcola prezzi e risolve shopifyVariantId per ciascun prodotto idoneo
    interface ValidCandidate {
      sku: string;
      shopifyProductId: string;
      shopifyVariantId: string;
      originalPrice: number;
      promoPrice: number;
    }

    const validCandidatesBySku = new Map<string, ValidCandidate>();

    for (const product of products) {
      const normalizedProductGid = normalizeProductGid(product.shopifyId);
      const originalPrice = roundPrice2(Number(product.price || 0));
      const promoPrice = computeDiscountedPromoPrice(originalPrice, discountType, discountValue);

      if (promoPrice === null) {
        skippedSkus.push({
          sku: product.sku,
          reason:
            originalPrice <= 0
              ? `Prezzo base non valido (${originalPrice})`
              : `Prezzo promo fuori range su base ${originalPrice.toFixed(2)} (${discountType}: ${discountValue})`,
        });
        continue;
      }

      const resolvedVariantId = await this.resolveVariantIdForProduct(
        product.sku,
        normalizedProductGid,
        preloadedVariantsByProductGid.get(normalizedProductGid),
        storeType
      );

      if (!resolvedVariantId) {
        skippedSkus.push({
          sku: product.sku,
          reason: `Nessuna variante Shopify trovata per ${normalizedProductGid}`,
        });
        continue;
      }

      validCandidatesBySku.set(product.sku, {
        sku: product.sku,
        shopifyProductId: normalizedProductGid,
        shopifyVariantId: normalizeVariantGid(resolvedVariantId),
        originalPrice,
        promoPrice,
      });
    }

    // 3. Riconcilia eventuali lock esistenti (`SCHEDULED` o `ACTIVE`) dello stesso metaobjectId
    const metaobjectIds = buildMetaobjectMatchSet(params.metaobjectId);
    const existingOpenLocks: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        metaobjectId: { in: metaobjectIds },
        status: { in: ['SCHEDULED', 'ACTIVE'] },
      },
    });

    // 3a. Se c'erano lock ACTIVE per SKU rimossi dal nuovo target (oppure se la promo è stata spostata nel futuro),
    // ripristiniamo immediatamente il loro prezzo su Shopify prima di procedere!
    const activeLocksToRestore = existingOpenLocks.filter(
      (lock) => lock.status === 'ACTIVE' && (!shouldActivateNow || !validCandidatesBySku.has(lock.sku))
    );

    if (activeLocksToRestore.length > 0) {
      const restoreRes = await this.restoreActiveLocksInternal(activeLocksToRestore, now, storeType);
      for (const sku of restoreRes.restoredSkus) {
        affectedSkusSet.add(sku);
      }
    }

    // 3b. Eventuali lock SCHEDULED di SKU non più presenti nel target vengono annullati
    const scheduledIdsToCancel = existingOpenLocks
      .filter((lock) => lock.status === 'SCHEDULED' && !validCandidatesBySku.has(lock.sku))
      .map((lock) => lock.id);

    if (scheduledIdsToCancel.length > 0) {
      await this.db.shopifyVariantPromoLock.updateMany({
        where: { id: { in: scheduledIdsToCancel } },
        data: { status: 'CANCELLED' },
      });
      for (const lock of existingOpenLocks) {
        if (scheduledIdsToCancel.includes(lock.id)) {
          affectedSkusSet.add(lock.sku);
        }
      }
    }

    // Mappa dei lock aperti rimasti riutilizzabili per (sku)
    const reusableLockBySku = new Map<string, any>();
    for (const lock of existingOpenLocks) {
      if (!validCandidatesBySku.has(lock.sku)) continue;
      // Se era ACTIVE ma !shouldActivateNow, è appena stato marcato RESTORED sopra -> creeremo una nuova riga SCHEDULED pulita
      if (lock.status === 'ACTIVE' && !shouldActivateNow) continue;
      if (!reusableLockBySku.has(lock.sku)) {
        reusableLockBySku.set(lock.sku, lock);
      }
    }

    // 4. Salva / aggiorna le righe in `prisma.shopifyVariantPromoLock`
    const persistedLocks: any[] = [];
    let locksCreated = 0;

    for (const candidate of validCandidatesBySku.values()) {
      const existingLock = reusableLockBySku.get(candidate.sku);

      if (existingLock) {
        const updated = await this.db.shopifyVariantPromoLock.update({
          where: { id: existingLock.id },
          data: {
            metaobjectId,
            promoTitle,
            shopifyProductId: candidate.shopifyProductId,
            shopifyVariantId: candidate.shopifyVariantId,
            discountType,
            discountValue,
            originalPrice: candidate.originalPrice,
            promoPrice: candidate.promoPrice,
            startsAt,
            endsAt,
            status: existingLock.status === 'ACTIVE' && shouldActivateNow ? 'ACTIVE' : 'SCHEDULED',
            ...(shouldActivateNow ? {} : { activatedAt: null, restoredAt: null }),
          },
        });
        persistedLocks.push(updated);
      } else {
        const created = await this.db.shopifyVariantPromoLock.create({
          data: {
            sku: candidate.sku,
            shopifyProductId: candidate.shopifyProductId,
            shopifyVariantId: candidate.shopifyVariantId,
            metaobjectId,
            promoTitle,
            discountType,
            discountValue,
            originalPrice: candidate.originalPrice,
            promoPrice: candidate.promoPrice,
            startsAt,
            endsAt,
            status: 'SCHEDULED',
            activatedAt: null,
            restoredAt: null,
          },
        });
        persistedLocks.push(created);
        locksCreated++;
      }

      affectedSkusSet.add(candidate.sku);
    }

    // 5. Se startsAt <= now, attiva subito su Shopify via productVariantsBulkUpdate raggruppato per shopifyProductId
    let activatedImmediately = 0;
    if (shouldActivateNow && persistedLocks.length > 0) {
      const actRes = await this.activateLocksInternal(persistedLocks, now, storeType, false);
      activatedImmediately = actRes.activatedCount;
    } else if (!shouldActivateNow && persistedLocks.length > 0) {
      logger.info(
        `📅 [VariantPromoPriceService] Promo "${promoTitle}" (${metaobjectId}) programmata per ${startsAt.toISOString()}: ${persistedLocks.length} varianti salvate in stato SCHEDULED (zero scritture anticipate su Shopify).`,
        { module: 'shopify-promo' }
      );
    }

    return {
      metaobjectId,
      status: shouldActivateNow ? 'ACTIVE' : 'SCHEDULED',
      totalResolved: products.length,
      locksCreated: persistedLocks.length || locksCreated,
      activatedImmediately,
      skippedSkus,
      affectedSkus: Array.from(affectedSkusSet),
    };
  }

  /**
   * Eseguito periodicamente (ogni 5 min da `worker-promo`):
   * 1) Ripristina tutti i lock `ACTIVE` scaduti (`endsAt <= now`) impostando `price = listino_corrente` e `compareAtPrice = null`;
   * 2) Attiva tutti i lock `SCHEDULED` maturi (`startsAt <= now < endsAt`) aggiornando `price` e `compareAtPrice`.
   */
  async processScheduledAndExpiredLocks(
    storeType: 'RETAIL' | 'B2B' = 'RETAIL'
  ): Promise<ProcessVariantPromoLocksResult> {
    const now = this.getNow();
    const errors: string[] = [];
    const affectedSkus = new Set<string>();

    // Fase 0: eventuali lock SCHEDULED già oltre endsAt (es. downtime prolungato) vengono annullati senza toccare Shopify
    const staleScheduled: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        status: 'SCHEDULED',
        endsAt: { not: null, lte: now },
      },
    });

    if (staleScheduled.length > 0) {
      await this.db.shopifyVariantPromoLock.updateMany({
        where: { id: { in: staleScheduled.map((l) => l.id) } },
        data: { status: 'CANCELLED' },
      });
    }

    // Fase 1: ripristina prima i lock ACTIVE scaduti (così eventuali campagne back-to-back in Fase 2 non vengono sovrascritte)
    const expiredActiveLocks: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        status: 'ACTIVE',
        endsAt: { not: null, lte: now },
      },
    });

    let restored = 0;
    if (expiredActiveLocks.length > 0) {
      const restoreRes = await this.restoreActiveLocksInternal(expiredActiveLocks, now, storeType);
      restored = restoreRes.restoredCount;
      for (const sku of restoreRes.restoredSkus) affectedSkus.add(sku);
      errors.push(...restoreRes.errors);
    }

    // Fase 2: attiva i lock SCHEDULED con startsAt <= now (e non ancora scaduti)
    const dueScheduledLocks: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        status: 'SCHEDULED',
        startsAt: { lte: now },
        OR: [{ endsAt: null }, { endsAt: { gt: now } }],
      },
    });

    let activated = 0;
    if (dueScheduledLocks.length > 0) {
      const actRes = await this.activateLocksInternal(dueScheduledLocks, now, storeType, true);
      activated = actRes.activatedCount;
      for (const sku of actRes.activatedSkus) affectedSkus.add(sku);
      errors.push(...actRes.errors);
    }

    if (activated > 0 || restored > 0) {
      logger.info(
        `⏱️ [VariantPromoPriceService] Ciclo lock completato: ${activated} attivati, ${restored} ripristinati (${affectedSkus.size} SKU coinvolti).`,
        { module: 'shopify-promo' }
      );
    }

    return {
      activated,
      restored,
      affectedSkus: Array.from(affectedSkus),
      errors,
    };
  }

  /**
   * Quando un admin elimina o disattiva anticipatamente una promozione multi-giorno:
   * - marca `SCHEDULED` -> `CANCELLED`
   * - ripristina subito su Shopify le varianti `ACTIVE` (`price = currentProductPrice`, `compareAtPrice = null`) -> `RESTORED`.
   */
  async restoreAndCancelPromoLocksByMetaobject(
    metaobjectId: string,
    storeType: 'RETAIL' | 'B2B' = 'RETAIL'
  ): Promise<RestoreAndCancelLocksResult> {
    const now = this.getNow();
    const matchIds = buildMetaobjectMatchSet(metaobjectId);
    if (matchIds.length === 0) {
      return { restored: 0, cancelled: 0, affectedSkus: [], errors: [] };
    }

    const affectedSkus = new Set<string>();
    const errors: string[] = [];

    const scheduledLocks: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        metaobjectId: { in: matchIds },
        status: 'SCHEDULED',
      },
    });

    let cancelled = 0;
    if (scheduledLocks.length > 0) {
      await this.db.shopifyVariantPromoLock.updateMany({
        where: { id: { in: scheduledLocks.map((l) => l.id) } },
        data: { status: 'CANCELLED' },
      });
      cancelled = scheduledLocks.length;
      for (const lock of scheduledLocks) {
        affectedSkus.add(lock.sku);
      }
    }

    const activeLocks: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        metaobjectId: { in: matchIds },
        status: 'ACTIVE',
      },
    });

    let restored = 0;
    if (activeLocks.length > 0) {
      const restoreRes = await this.restoreActiveLocksInternal(activeLocks, now, storeType);
      restored = restoreRes.restoredCount;
      for (const sku of restoreRes.restoredSkus) affectedSkus.add(sku);
      errors.push(...restoreRes.errors);
    }

    logger.info(
      `🧹 [VariantPromoPriceService] Pulizia lock per metaobject ${metaobjectId}: ${restored} ripristinati su Shopify, ${cancelled} pianificati annullati.`,
      { module: 'shopify-promo' }
    );

    return {
      restored,
      cancelled,
      affectedSkus: Array.from(affectedSkus),
      errors,
    };
  }

  /**
   * Restituisce una mappa `SKU -> ActiveVariantPromoLockInfo` per tutti i lock attualmente `ACTIVE`
   * e non scaduti (`startsAt <= now < endsAt`). Usato da `worker-shopify-push` durante il sync Zucchetti.
   */
  async getActivePromoPriceMapForSkus(
    skus?: string[]
  ): Promise<Map<string, ActiveVariantPromoLockInfo>> {
    const result = new Map<string, ActiveVariantPromoLockInfo>();

    if (skus !== undefined && skus.length === 0) {
      return result;
    }

    const now = this.getNow();
    const whereClause: Record<string, any> = {
      status: 'ACTIVE',
      startsAt: { lte: now },
      OR: [{ endsAt: null }, { endsAt: { gt: now } }],
    };

    let requestedSkusNormalized: Map<string, string[]> | null = null;
    if (skus && skus.length > 0) {
      requestedSkusNormalized = new Map<string, string[]>();
      const querySkuSet = new Set<string>();
      for (const rawSku of skus) {
        const trimmed = String(rawSku || '').trim();
        if (!trimmed) continue;
        const upper = trimmed.toUpperCase();
        querySkuSet.add(trimmed);
        querySkuSet.add(upper);
        const list = requestedSkusNormalized.get(upper) ?? [];
        if (!list.includes(rawSku)) list.push(rawSku);
        requestedSkusNormalized.set(upper, list);
      }
      if (querySkuSet.size === 0) {
        return result;
      }
      whereClause.sku = { in: Array.from(querySkuSet) };
    }

    const locks: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: whereClause,
      orderBy: { activatedAt: 'desc' },
    });

    for (const row of locks) {
      const info = this.toLockInfo(row);
      const existing = result.get(info.sku);
      // Se esistessero più lock attivi per lo stesso SKU, vince quello col prezzo promo più vantaggioso
      if (!existing || info.promoPrice < existing.promoPrice) {
        result.set(info.sku, info);
      }
      if (requestedSkusNormalized) {
        const aliases = requestedSkusNormalized.get(info.sku.toUpperCase()) ?? [];
        for (const alias of aliases) {
          const existingAlias = result.get(alias);
          if (!existingAlias || info.promoPrice < existingAlias.promoPrice) {
            result.set(alias, info);
          }
        }
      }
    }

    return result;
  }

  /**
   * Metodo d'istanza delegato alla funzione pura `computeEffectiveVariantPrice`.
   */
  computeEffectiveVariantPrice(
    baseZucchettiPrice: number,
    activeLock?: ActiveVariantPromoLockInfo | null,
    now?: Date
  ): EffectiveVariantPriceResult {
    return computeEffectiveVariantPrice(baseZucchettiPrice, activeLock, now ?? this.getNow());
  }

  // ============================================================================
  // HELPER PRIVATI: RISOLUZIONE PRODOTTI/VARIANTI & BULK UPDATE SHOPIFY
  // ============================================================================

  private toLockInfo(row: any): ActiveVariantPromoLockInfo {
    return {
      id: row.id,
      sku: row.sku,
      shopifyProductId: normalizeProductGid(row.shopifyProductId),
      shopifyVariantId: normalizeVariantGid(row.shopifyVariantId),
      metaobjectId: row.metaobjectId,
      promoTitle: row.promoTitle,
      discountType: row.discountType === 'FIXED' ? 'FIXED' : 'PERCENTAGE',
      discountValue: Number(row.discountValue),
      originalPrice: Number(row.originalPrice),
      promoPrice: Number(row.promoPrice),
      startsAt: new Date(row.startsAt),
      endsAt: row.endsAt ? new Date(row.endsAt) : null,
      status: row.status as VariantPromoLockStatus,
      activatedAt: row.activatedAt ? new Date(row.activatedAt) : null,
      restoredAt: row.restoredAt ? new Date(row.restoredAt) : null,
    };
  }

  private canQueryLiveShopify(): boolean {
    if (this.hasCustomGraphql) return true;
    return Boolean(env.SHOPIFY_STORE_URL && (process.env.SHOPIFY_ACCESS_TOKEN || env.SHOPIFY_CLIENT_ID));
  }

  private async resolveTargetProducts(
    params: ScheduleMultiDayVariantPromoParams,
    skippedSkus: Array<{ sku: string; reason: string }>,
    storeType: string
  ): Promise<{
    products: ResolvedProductCandidate[];
    preloadedVariantsByProductGid: Map<string, ShopifyVariantNode[]>;
  }> {
    const productBySku = new Map<string, ResolvedProductCandidate>();
    const preloadedVariantsByProductGid = new Map<string, ShopifyVariantNode[]>();

    const addCandidate = (p: any) => {
      if (!p || !p.sku) return;
      if (!p.shopifyId) {
        skippedSkus.push({ sku: p.sku, reason: 'Prodotto privo di shopifyId sul DB' });
        return;
      }
      if (!productBySku.has(p.sku)) {
        productBySku.set(p.sku, {
          id: p.id,
          sku: p.sku,
          price: Number(p.price || 0),
          shopifyId: normalizeProductGid(p.shopifyId),
          shopifyStatus: p.shopifyStatus ?? null,
        });
      }
    };

    // A) Risoluzione da targetSkus
    if (params.targetSkus && params.targetSkus.length > 0) {
      const cleanedSkus = Array.from(
        new Set(params.targetSkus.map((s) => String(s || '').trim()).filter(Boolean))
      );

      if (cleanedSkus.length > 0) {
        const upperSkus = cleanedSkus.map((s) => s.toUpperCase());
        const matchedProducts: any[] = await this.db.product.findMany({
          where: {
            OR: [
              { sku: { in: Array.from(new Set([...cleanedSkus, ...upperSkus])) } },
              ...upperSkus.map((sku) => ({ sku: { startsWith: sku } })),
            ],
          },
          select: {
            id: true,
            sku: true,
            price: true,
            shopifyId: true,
            shopifyStatus: true,
          },
        });

        for (const reqSku of cleanedSkus) {
          const reqUpper = reqSku.toUpperCase();
          const exact = matchedProducts.filter((p) => p.sku.toUpperCase() === reqUpper);
          const candidates =
            exact.length > 0
              ? exact
              : matchedProducts.filter((p) => p.sku.toUpperCase().startsWith(reqUpper));

          if (candidates.length === 0) {
            skippedSkus.push({ sku: reqSku, reason: 'SKU non trovato su DB Product' });
            continue;
          }

          for (const prod of candidates) {
            addCandidate(prod);
          }
        }
      }
    }

    // B) Risoluzione da targetProductGids
    const gidsToLookup = new Set<string>();
    if (params.targetProductGids && params.targetProductGids.length > 0) {
      for (const rawGid of params.targetProductGids) {
        const trimmed = String(rawGid || '').trim();
        if (!trimmed) continue;
        const fullGid = normalizeProductGid(trimmed);
        const bareId = fullGid.replace(/^gid:\/\/shopify\/Product\//, '');
        gidsToLookup.add(fullGid);
        gidsToLookup.add(bareId);
      }
    }

    // C) Risoluzione da targetCollectionGid (GraphQL paginato + fallback DB ShopifyCollection)
    if (params.targetCollectionGid && String(params.targetCollectionGid).trim() !== '') {
      const rawColl = String(params.targetCollectionGid).trim();
      const collGid = normalizeCollectionGid(rawColl);
      const bareCollId = collGid.replace(/^gid:\/\/shopify\/Collection\//, '');
      let resolvedFromGraphql = false;

      if (this.canQueryLiveShopify() && !collGid.includes('dryrun')) {
        try {
          let hasNextPage = true;
          let cursor: string | null = null;
          let safetyPages = 0;

          while (hasNextPage && safetyPages < 50) {
            safetyPages++;
            const gqlRes: any = await this.graphql<any>(
              GET_COLLECTION_PRODUCTS_WITH_VARIANTS_QUERY,
              { id: collGid, cursor },
              storeType
            );
            const collNode = gqlRes?.collection;
            if (!collNode?.products) break;

            resolvedFromGraphql = true;
            const edges = collNode.products.edges ?? [];
            for (const edge of edges) {
              const prodNode = edge?.node;
              if (!prodNode?.id) continue;
              const prodGid = normalizeProductGid(prodNode.id);
              const bareProdId = prodGid.replace(/^gid:\/\/shopify\/Product\//, '');
              gidsToLookup.add(prodGid);
              gidsToLookup.add(bareProdId);

              const varNodes: ShopifyVariantNode[] = (prodNode.variants?.edges ?? [])
                .map((ve: any) => ve?.node)
                .filter(Boolean);
              if (varNodes.length > 0) {
                preloadedVariantsByProductGid.set(prodGid, varNodes);
              }
            }

            hasNextPage = Boolean(collNode.products.pageInfo?.hasNextPage);
            cursor = collNode.products.pageInfo?.endCursor ?? null;
          }
        } catch (err: any) {
          logger.warn(
            `[VariantPromoPriceService] Query GraphQL collezione ${collGid} non disponibile (${err.message}). Tentativo fallback DB ShopifyCollection.`,
            { module: 'shopify-promo' }
          );
        }
      }

      if (!resolvedFromGraphql && this.db.shopifyCollection) {
        try {
          const dbColl = await this.db.shopifyCollection.findFirst({
            where: {
              OR: [
                { shopifyId: collGid },
                { shopifyId: bareCollId },
                { handle: rawColl },
              ],
            },
            select: { productIds: true },
          });
          if (dbColl?.productIds && Array.isArray(dbColl.productIds)) {
            for (const pid of dbColl.productIds) {
              const fullGid = normalizeProductGid(pid);
              const bareId = fullGid.replace(/^gid:\/\/shopify\/Product\//, '');
              gidsToLookup.add(fullGid);
              gidsToLookup.add(bareId);
            }
          }
        } catch {
          // Ignora se tabella non mockata nei test unitari
        }
      }
    }

    if (gidsToLookup.size > 0) {
      const gidProducts: any[] = await this.db.product.findMany({
        where: {
          shopifyId: { in: Array.from(gidsToLookup) },
        },
        select: {
          id: true,
          sku: true,
          price: true,
          shopifyId: true,
          shopifyStatus: true,
        },
      });

      for (const prod of gidProducts) {
        addCandidate(prod);
      }
    }

    return {
      products: Array.from(productBySku.values()),
      preloadedVariantsByProductGid,
    };
  }

  private async resolveVariantIdForProduct(
    sku: string,
    shopifyProductId: string,
    preloadedVariants: ShopifyVariantNode[] | undefined,
    storeType: string
  ): Promise<string | null> {
    const normalizedProductGid = normalizeProductGid(shopifyProductId);
    const pickMatchingVariant = (variants: ShopifyVariantNode[]): string | null => {
      if (!variants || variants.length === 0) return null;
      const skuUpper = sku.trim().toUpperCase();
      const exactSku = variants.find(
        (v) => v?.id && String(v.sku || '').trim().toUpperCase() === skuUpper
      );
      const chosen = exactSku ?? variants.find((v) => Boolean(v?.id));
      return chosen?.id ? normalizeVariantGid(chosen.id) : null;
    };

    if (preloadedVariants && preloadedVariants.length > 0) {
      const matched = pickMatchingVariant(preloadedVariants);
      if (matched) return matched;
    }

    const isSyntheticDryRunProduct = normalizedProductGid.includes('dryrun');
    if (this.canQueryLiveShopify() && !isSyntheticDryRunProduct) {
      try {
        const res: any = await this.graphql<any>(
          GET_PRODUCT_VARIANTS_QUERY,
          { id: normalizedProductGid },
          storeType
        );
        const variantNodes: ShopifyVariantNode[] = (res?.product?.variants?.edges ?? [])
          .map((e: any) => e?.node)
          .filter(Boolean);
        const matched = pickMatchingVariant(variantNodes);
        if (matched) return matched;
      } catch (err: any) {
        if (this.isWritesEnabled()) {
          logger.error(
            `[VariantPromoPriceService] Errore recupero varianti Shopify per ${sku} (${normalizedProductGid}): ${err.message}`,
            { module: 'shopify-promo' }
          );
          return null;
        }
        logger.warn(
          `[VariantPromoPriceService] Query varianti Dry-Run fallback per ${sku}: ${err.message}`,
          { module: 'shopify-promo' }
        );
      }
    }

    // Fallback deterministico in Dry-Run (`ENABLE_GLOBAL_WRITES=false`) o ambiente di test
    if (!this.isWritesEnabled()) {
      return `gid://shopify/ProductVariant/dryrun-${sku}`;
    }

    return null;
  }

  private async activateLocksInternal(
    locks: any[],
    now: Date,
    storeType: string,
    refreshFromDbProductPrice: boolean
  ): Promise<{ activatedCount: number; activatedSkus: string[]; errors: string[] }> {
    const errors: string[] = [];
    const activatedSkus: string[] = [];
    let activatedCount = 0;

    // Se attiviamo lock SCHEDULED dal cron, rileggiamo il listino corrente da prisma.product
    const priceBySku = new Map<string, number>();
    if (refreshFromDbProductPrice && locks.length > 0) {
      const products: any[] = await this.db.product.findMany({
        where: { sku: { in: Array.from(new Set(locks.map((l) => l.sku))) } },
        select: { sku: true, price: true },
      });
      for (const p of products) {
        if (Number(p.price) > 0) {
          priceBySku.set(p.sku, roundPrice2(Number(p.price)));
        }
      }
    }

    interface PreparedActivation {
      lock: any;
      shopifyProductId: string;
      shopifyVariantId: string;
      effectiveOriginalPrice: number;
      effectivePromoPrice: number;
    }

    const byProductGid = new Map<string, PreparedActivation[]>();

    for (const lock of locks) {
      const normalizedProductGid = normalizeProductGid(lock.shopifyProductId);
      const normalizedVariantGid = normalizeVariantGid(lock.shopifyVariantId);
      const basePrice = priceBySku.get(lock.sku) ?? roundPrice2(Number(lock.originalPrice));
      const discountType: VariantPromoDiscountType =
        lock.discountType === 'FIXED' ? 'FIXED' : 'PERCENTAGE';
      const promoPrice = refreshFromDbProductPrice
        ? computeDiscountedPromoPrice(basePrice, discountType, Number(lock.discountValue))
        : roundPrice2(Number(lock.promoPrice));

      if (promoPrice === null || promoPrice <= 0 || promoPrice >= basePrice) {
        await this.db.shopifyVariantPromoLock.update({
          where: { id: lock.id },
          data: { status: 'CANCELLED' },
        });
        errors.push(
          `Lock ${lock.id} (${lock.sku}) annullato: prezzo promo non valido su base ${basePrice.toFixed(2)}`
        );
        continue;
      }

      const group = byProductGid.get(normalizedProductGid) ?? [];
      group.push({
        lock,
        shopifyProductId: normalizedProductGid,
        shopifyVariantId: normalizedVariantGid,
        effectiveOriginalPrice: basePrice,
        effectivePromoPrice: promoPrice,
      });
      byProductGid.set(normalizedProductGid, group);
    }

    for (const [productId, items] of byProductGid.entries()) {
      try {
        await this.executeVariantsBulkUpdate(
          productId,
          items.map((item) => ({
            id: item.shopifyVariantId,
            price: item.effectivePromoPrice.toFixed(2),
            compareAtPrice: item.effectiveOriginalPrice.toFixed(2),
          })),
          storeType
        );

        for (const item of items) {
          await this.db.shopifyVariantPromoLock.update({
            where: { id: item.lock.id },
            data: {
              shopifyProductId: item.shopifyProductId,
              shopifyVariantId: item.shopifyVariantId,
              originalPrice: item.effectiveOriginalPrice,
              promoPrice: item.effectivePromoPrice,
              status: 'ACTIVE',
              activatedAt: item.lock.activatedAt ?? now,
            },
          });
          activatedCount++;
          activatedSkus.push(item.lock.sku);
        }
      } catch (err: any) {
        const msg = `Errore attivazione compareAtPrice su ${productId}: ${err.message}`;
        logger.error(`[VariantPromoPriceService] ${msg}`, { module: 'shopify-promo' });
        errors.push(msg);
      }
    }

    return { activatedCount, activatedSkus, errors };
  }

  private async restoreActiveLocksInternal(
    locksToRestore: any[],
    now: Date,
    storeType: string
  ): Promise<{ restoredCount: number; restoredSkus: string[]; errors: string[] }> {
    const errors: string[] = [];
    const restoredSkus: string[] = [];
    let restoredCount = 0;

    if (locksToRestore.length === 0) {
      return { restoredCount, restoredSkus, errors };
    }

    const skus = Array.from(new Set(locksToRestore.map((l) => l.sku)));
    const restoringIds = locksToRestore.map((l) => l.id);

    // Legge il prezzo di listino corrente su prisma.product (fallback a lock.originalPrice)
    const products: any[] = await this.db.product.findMany({
      where: { sku: { in: skus } },
      select: { sku: true, price: true },
    });
    const currentPriceBySku = new Map<string, number>();
    for (const p of products) {
      if (Number(p.price) > 0) {
        currentPriceBySku.set(p.sku, roundPrice2(Number(p.price)));
      }
    }

    // Verifica se esiste un altro lock ACTIVE distinto non scaduto sullo stesso SKU
    const otherActiveLocks: any[] = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        id: { notIn: restoringIds },
        sku: { in: skus },
        status: 'ACTIVE',
        startsAt: { lte: now },
        OR: [{ endsAt: null }, { endsAt: { gt: now } }],
      },
      select: { sku: true },
    });
    const skusCoveredByOtherActiveLock = new Set<string>(otherActiveLocks.map((l) => l.sku));

    interface PreparedRestore {
      lock: any;
      shopifyProductId: string;
      shopifyVariantId: string;
      restoredPrice: number;
    }

    const byProductGid = new Map<string, PreparedRestore[]>();

    for (const lock of locksToRestore) {
      if (skusCoveredByOtherActiveLock.has(lock.sku)) {
        // Non sovrascriviamo Shopify perché c'è un'altra promo attiva sullo stesso SKU
        await this.db.shopifyVariantPromoLock.update({
          where: { id: lock.id },
          data: { status: 'RESTORED', restoredAt: now },
        });
        restoredCount++;
        restoredSkus.push(lock.sku);
        continue;
      }

      const normalizedProductGid = normalizeProductGid(lock.shopifyProductId);
      const normalizedVariantGid = normalizeVariantGid(lock.shopifyVariantId);
      const restoredPrice =
        currentPriceBySku.get(lock.sku) ?? roundPrice2(Number(lock.originalPrice));

      const group = byProductGid.get(normalizedProductGid) ?? [];
      group.push({
        lock,
        shopifyProductId: normalizedProductGid,
        shopifyVariantId: normalizedVariantGid,
        restoredPrice,
      });
      byProductGid.set(normalizedProductGid, group);
    }

    for (const [productId, items] of byProductGid.entries()) {
      try {
        await this.executeVariantsBulkUpdate(
          productId,
          items.map((item) => ({
            id: item.shopifyVariantId,
            price: item.restoredPrice.toFixed(2),
            compareAtPrice: null,
          })),
          storeType
        );

        for (const item of items) {
          await this.db.shopifyVariantPromoLock.update({
            where: { id: item.lock.id },
            data: {
              shopifyProductId: item.shopifyProductId,
              shopifyVariantId: item.shopifyVariantId,
              status: 'RESTORED',
              restoredAt: now,
            },
          });

          if (this.db.productMapping?.updateMany) {
            await this.db.productMapping.updateMany({
              where: { zucchettiSku: item.lock.sku },
              data: { lastSyncedPrice: item.restoredPrice },
            });
          }

          restoredCount++;
          restoredSkus.push(item.lock.sku);
        }
      } catch (err: any) {
        const msg = `Errore ripristino compareAtPrice su ${productId}: ${err.message}`;
        logger.error(`[VariantPromoPriceService] ${msg}`, { module: 'shopify-promo' });
        errors.push(msg);
      }
    }

    return { restoredCount, restoredSkus, errors };
  }

  private async executeVariantsBulkUpdate(
    shopifyProductId: string,
    variants: Array<{ id: string; price: string; compareAtPrice: string | null }>,
    storeType: string
  ): Promise<void> {
    const normalizedProductId = normalizeProductGid(shopifyProductId);
    const normalizedVariants = variants.map((v) => ({
      id: normalizeVariantGid(v.id),
      price: v.price,
      compareAtPrice: v.compareAtPrice,
    }));

    // Regola ferrea AGENTS.md: verifica obbligatoria ENABLE_GLOBAL_WRITES prima di scritture Shopify
    if (!this.isWritesEnabled()) {
      logger.info(
        `🛡️ [DRY-RUN][VariantPromoPriceService] productVariantsBulkUpdate simulato per ${normalizedProductId}: ${JSON.stringify(normalizedVariants)}`,
        { module: 'shopify-promo' }
      );
      return;
    }

    const maxChunk = 250;
    for (let i = 0; i < normalizedVariants.length; i += maxChunk) {
      const chunk = normalizedVariants.slice(i, i + maxChunk);
      const res: any = await this.graphql<any>(
        PRODUCT_VARIANTS_BULK_UPDATE_MUTATION,
        {
          productId: normalizedProductId,
          variants: chunk,
        },
        storeType
      );

      const userErrors = res?.productVariantsBulkUpdate?.userErrors ?? [];
      if (userErrors.length > 0) {
        throw new Error(
          userErrors
            .map((e: any) => `${Array.isArray(e.field) ? e.field.join('.') : e.field || ''}: ${e.message}`)
            .join('; ')
        );
      }
    }
  }
}

export const variantPromoPriceService = new VariantPromoPriceService();
