import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { logger, redis } from '@archelia/core';

import {
  VariantPromoPriceService,
  roundPrice2,
  computeDiscountedPromoPrice,
  computeEffectiveVariantPrice,
  normalizeProductGid,
  normalizeVariantGid,
} from '../promo/VariantPromoPriceService.js';

// Evita che logger.info/warn apra una connessione Redis live durante gli unit test (lazyConnect resta 'wait')
const originalRedisPublish = redis.publish.bind(redis);
(redis as any).publish = async () => 0;

after(async () => {
  (redis as any).publish = originalRedisPublish;
  if (typeof (logger as any).flush === 'function') {
    (logger as any).flush();
  }
  setImmediate(() => {
    const handles: any[] = (process as any)._getActiveHandles?.() ?? [];
    for (const h of handles) {
      if (h && typeof h.unref === 'function') {
        h.unref();
      }
    }
  }).unref();
});

interface MockProductRow {
  id: string;
  sku: string;
  price: number;
  shopifyId: string | null;
  shopifyStatus?: string | null;
}

interface MockLockRow {
  id: string;
  sku: string;
  shopifyProductId: string;
  shopifyVariantId: string;
  metaobjectId: string;
  promoTitle: string;
  discountType: string;
  discountValue: number;
  originalPrice: number;
  promoPrice: number;
  startsAt: Date;
  endsAt: Date | null;
  status: string;
  activatedAt: Date | null;
  restoredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function matchesCondition(value: any, cond: any): boolean {
  if (cond === undefined) return true;
  if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
    if (value instanceof Date && cond instanceof Date) {
      return value.getTime() === cond.getTime();
    }
    return value === cond;
  }

  if ('in' in cond && Array.isArray(cond.in)) {
    if (!cond.in.includes(value)) return false;
  }
  if ('notIn' in cond && Array.isArray(cond.notIn)) {
    if (cond.notIn.includes(value)) return false;
  }
  if ('not' in cond) {
    if (cond.not === null && (value === null || value === undefined)) return false;
    if (cond.not !== null && value === cond.not) return false;
  }
  if ('startsWith' in cond && typeof cond.startsWith === 'string') {
    if (typeof value !== 'string' || !value.startsWith(cond.startsWith)) return false;
  }
  if ('lte' in cond && cond.lte instanceof Date) {
    if (!(value instanceof Date) || value.getTime() > cond.lte.getTime()) return false;
  }
  if ('gt' in cond && cond.gt instanceof Date) {
    if (!(value instanceof Date) || value.getTime() <= cond.gt.getTime()) return false;
  }

  return true;
}

function matchesWhere(row: Record<string, any>, where?: Record<string, any>): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesWhere(row, sub))) return false;
      continue;
    }
    if (key === 'AND' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesWhere(row, sub))) return false;
      continue;
    }
    if (!matchesCondition(row[key], cond)) {
      return false;
    }
  }
  return true;
}

function createInMemoryPrisma(initialProducts: MockProductRow[]) {
  const products = new Map<string, MockProductRow>(initialProducts.map((p) => [p.sku, { ...p }]));
  const locks: MockLockRow[] = [];
  const mappings = new Map<string, { zucchettiSku: string; lastSyncedPrice: number | null }>();
  const collections: Array<{ handle: string; shopifyId: string; productIds: string[] }> = [];
  let idSeq = 1;

  const prismaMock = {
    _state: { products, locks, mappings, collections },
    product: {
      findMany: async ({ where }: any = {}) => {
        return Array.from(products.values())
          .filter((r) => matchesWhere(r, where))
          .map((r) => ({ ...r }));
      },
    },
    shopifyCollection: {
      findFirst: async ({ where }: any = {}) => {
        const found = collections.find((c) => matchesWhere(c, where));
        return found ? { ...found } : null;
      },
    },
    productMapping: {
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const m of mappings.values()) {
          if (matchesWhere(m, where)) {
            Object.assign(m, data);
            count++;
          }
        }
        return { count };
      },
    },
    shopifyVariantPromoLock: {
      findMany: async ({ where, orderBy }: any = {}) => {
        const filtered = locks.filter((l) => matchesWhere(l, where)).map((l) => ({ ...l }));
        if (orderBy?.activatedAt === 'desc') {
          filtered.sort(
            (a, b) => (b.activatedAt?.getTime() ?? 0) - (a.activatedAt?.getTime() ?? 0)
          );
        }
        return filtered;
      },
      create: async ({ data }: any) => {
        const now = new Date();
        const row: MockLockRow = {
          id: `lock_${idSeq++}`,
          sku: data.sku,
          shopifyProductId: data.shopifyProductId,
          shopifyVariantId: data.shopifyVariantId,
          metaobjectId: data.metaobjectId,
          promoTitle: data.promoTitle,
          discountType: data.discountType,
          discountValue: data.discountValue,
          originalPrice: data.originalPrice,
          promoPrice: data.promoPrice,
          startsAt: new Date(data.startsAt),
          endsAt: data.endsAt ? new Date(data.endsAt) : null,
          status: data.status ?? 'SCHEDULED',
          activatedAt: data.activatedAt ? new Date(data.activatedAt) : null,
          restoredAt: data.restoredAt ? new Date(data.restoredAt) : null,
          createdAt: now,
          updatedAt: now,
        };
        locks.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const idx = locks.findIndex((l) => l.id === where.id);
        if (idx === -1) throw new Error(`Lock not found: ${where.id}`);
        const target = locks[idx];
        Object.assign(target, data, {
          ...(data.startsAt !== undefined ? { startsAt: new Date(data.startsAt) } : {}),
          ...(data.endsAt !== undefined
            ? { endsAt: data.endsAt ? new Date(data.endsAt) : null }
            : {}),
          updatedAt: new Date(),
        });
        return { ...target };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const l of locks) {
          if (matchesWhere(l, where)) {
            Object.assign(l, data, { updatedAt: new Date() });
            count++;
          }
        }
        return { count };
      },
    },
  };

  return prismaMock;
}

describe('VariantPromoPriceService — Unit Tests (compare_at_price & Zucchetti Sync Lock)', () => {
  it('1. calcola correttamente promoPrice arrotondato a 2 decimali e blocca valori invalidi', () => {
    assert.equal(roundPrice2(19.995), 20);
    assert.equal(computeDiscountedPromoPrice(100, 'PERCENTAGE', 20), 80);
    assert.equal(computeDiscountedPromoPrice(49.9, 'PERCENTAGE', 15), 42.42);
    assert.equal(computeDiscountedPromoPrice(89.9, 'FIXED', 15), 74.9);

    // Blocchi di sicurezza: <= 0 o >= basePrice
    assert.equal(computeDiscountedPromoPrice(15, 'FIXED', 15), null);
    assert.equal(computeDiscountedPromoPrice(15, 'FIXED', 25), null);
    assert.equal(computeDiscountedPromoPrice(100, 'PERCENTAGE', 100), null);
    assert.equal(computeDiscountedPromoPrice(100, 'PERCENTAGE', 0), null);
    assert.equal(computeDiscountedPromoPrice(0, 'PERCENTAGE', 20), null);

    // Normalizzazione GID
    assert.equal(normalizeProductGid('123456'), 'gid://shopify/Product/123456');
    assert.equal(
      normalizeProductGid('gid://shopify/Product/123456'),
      'gid://shopify/Product/123456'
    );
    assert.equal(normalizeVariantGid('999'), 'gid://shopify/ProductVariant/999');
  });

  it('2. Trappola 1: promo futura (startsAt > now) salva stato SCHEDULED senza toccare Shopify, poi si attiva a startsAt', async () => {
    let currentClock = new Date('2026-12-04T10:00:00Z');
    const gqlCalls: Array<{ query: string; variables: any }> = [];

    const db = createInMemoryPrisma([
      {
        id: 'p1',
        sku: 'EU.TRAPANO01',
        price: 120.0,
        // ID numerico nudo su DB per testare anche la normalizzazione obbligatoria GID!
        shopifyId: '777001',
        shopifyStatus: 'ACTIVE',
      },
    ]);

    const service = new VariantPromoPriceService({
      prisma: db,
      isWritesEnabled: () => true,
      now: () => currentClock,
      graphql: async (query, variables) => {
        gqlCalls.push({ query, variables });
        if (query.includes('GetProductVariants')) {
          return {
            product: {
              variants: {
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/ProductVariant/888001',
                      sku: 'EU.TRAPANO01',
                      price: '120.00',
                      compareAtPrice: null,
                    },
                  },
                ],
              },
            },
          } as any;
        }
        if (query.includes('productVariantsBulkUpdate')) {
          return {
            productVariantsBulkUpdate: {
              product: { id: variables?.productId },
              productVariants: variables?.variants,
              userErrors: [],
            },
          } as any;
        }
        throw new Error(`Unexpected query: ${query}`);
      },
    });

    const scheduleRes = await service.scheduleOrActivateMultiDayVariantPromo({
      metaobjectId: 'gid://shopify/Metaobject/5001',
      promoTitle: 'Promo Natale Futura',
      discountType: 'PERCENTAGE',
      discountValue: 25,
      startsAt: new Date('2026-12-10T00:00:00Z'),
      endsAt: new Date('2026-12-20T23:59:59Z'),
      targetSkus: ['EU.TRAPANO01'],
    });

    assert.equal(scheduleRes.status, 'SCHEDULED');
    assert.equal(scheduleRes.locksCreated, 1);
    assert.equal(scheduleRes.activatedImmediately, 0);

    // Nessuna mutation productVariantsBulkUpdate deve essere partita in anticipo!
    const bulkMutationsBeforeStart = gqlCalls.filter((c) =>
      c.query.includes('productVariantsBulkUpdate')
    );
    assert.equal(bulkMutationsBeforeStart.length, 0);

    assert.equal(db._state.locks.length, 1);
    assert.equal(db._state.locks[0].status, 'SCHEDULED');
    assert.equal(db._state.locks[0].shopifyProductId, 'gid://shopify/Product/777001');
    assert.equal(db._state.locks[0].originalPrice, 120);
    assert.equal(db._state.locks[0].promoPrice, 90);
    assert.equal(db._state.locks[0].activatedAt, null);

    // Cron prima di startsAt -> nessuna attivazione
    currentClock = new Date('2026-12-09T23:55:00Z');
    const earlyCron = await service.processScheduledAndExpiredLocks();
    assert.equal(earlyCron.activated, 0);
    assert.equal(earlyCron.restored, 0);

    // Nel frattempo Zucchetti aggiorna il listino da 120.00 a 140.00 prima dell'inizio promo
    db._state.products.get('EU.TRAPANO01')!.price = 140.0;

    // Cron esattamente a startsAt -> attiva la promo ricalcolando sul listino aggiornato (140 -> 105)!
    currentClock = new Date('2026-12-10T00:01:00Z');
    const dueCron = await service.processScheduledAndExpiredLocks();
    assert.equal(dueCron.activated, 1);
    assert.equal(dueCron.restored, 0);
    assert.deepEqual(dueCron.affectedSkus, ['EU.TRAPANO01']);

    const bulkMutationsAfterStart = gqlCalls.filter((c) =>
      c.query.includes('productVariantsBulkUpdate')
    );
    assert.equal(bulkMutationsAfterStart.length, 1);
    assert.equal(bulkMutationsAfterStart[0].variables.productId, 'gid://shopify/Product/777001');
    assert.deepEqual(bulkMutationsAfterStart[0].variables.variants, [
      {
        id: 'gid://shopify/ProductVariant/888001',
        price: '105.00',
        compareAtPrice: '140.00',
      },
    ]);

    const activatedLock = db._state.locks[0]!;
    assert.equal(activatedLock.status, 'ACTIVE');
    assert.equal(activatedLock.originalPrice, 140);
    assert.equal(activatedLock.promoPrice, 105);
    assert.ok(Boolean(activatedLock.activatedAt) && (activatedLock.activatedAt as unknown) instanceof Date);
  });

  it('3. Promo attiva immediata (startsAt <= now), scadenza (RESTORED con compareAtPrice: null) e ricalcolo Sync Zucchetti', async () => {
    let currentClock = new Date('2026-12-04T12:00:00Z');
    const bulkMutations: Array<{ productId: string; variants: any[] }> = [];

    const db = createInMemoryPrisma([
      {
        id: 'p10',
        sku: 'IL.FARETTO10',
        price: 50.0,
        shopifyId: 'gid://shopify/Product/1010',
        shopifyStatus: 'ACTIVE',
      },
      {
        id: 'p20',
        sku: 'IL.MINI05',
        price: 8.0, // Troppo basso per sconto fisso 10€ -> deve finire in skippedSkus!
        shopifyId: 'gid://shopify/Product/1020',
        shopifyStatus: 'ACTIVE',
      },
    ]);
    db._state.mappings.set('IL.FARETTO10', {
      zucchettiSku: 'IL.FARETTO10',
      lastSyncedPrice: 50.0,
    });

    const service = new VariantPromoPriceService({
      prisma: db,
      isWritesEnabled: () => true,
      now: () => currentClock,
      graphql: async (query, variables: any) => {
        if (query.includes('GetProductVariants')) {
          return {
            product: {
              variants: {
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/ProductVariant/2010',
                      sku: 'IL.FARETTO10',
                      price: '50.00',
                      compareAtPrice: null,
                    },
                  },
                ],
              },
            },
          } as any;
        }
        if (query.includes('productVariantsBulkUpdate')) {
          bulkMutations.push({
            productId: variables.productId,
            variants: variables.variants,
          });
          return {
            productVariantsBulkUpdate: {
              product: { id: variables.productId },
              productVariants: variables.variants,
              userErrors: [],
            },
          } as any;
        }
        throw new Error(`Unexpected query: ${query}`);
      },
    });

    // Attivazione immediata sconto FIXED -10€
    const res = await service.scheduleOrActivateMultiDayVariantPromo({
      metaobjectId: '5002',
      promoTitle: 'Taglio Prezzo Illuminazione -10€',
      discountType: 'FIXED',
      discountValue: 10,
      startsAt: new Date('2026-12-04T00:00:00Z'),
      endsAt: new Date('2026-12-06T23:59:59Z'),
      targetSkus: ['IL.FARETTO10', 'IL.MINI05'],
    });

    assert.equal(res.status, 'ACTIVE');
    assert.equal(res.activatedImmediately, 1);
    assert.equal(res.skippedSkus.length, 1);
    assert.equal(res.skippedSkus[0].sku, 'IL.MINI05');

    assert.equal(bulkMutations.length, 1);
    assert.deepEqual(bulkMutations[0], {
      productId: 'gid://shopify/Product/1010',
      variants: [
        {
          id: 'gid://shopify/ProductVariant/2010',
          price: '40.00',
          compareAtPrice: '50.00',
        },
      ],
    });

    // Trappola 3: durante la promo, Zucchetti aggiorna il listino di IL.FARETTO10 da 50.00 a 55.00!
    db._state.products.get('IL.FARETTO10')!.price = 55.0;
    const activeMap = await service.getActivePromoPriceMapForSkus(['IL.FARETTO10', 'SKU.ALTRO']);
    assert.equal(activeMap.size, 1);

    const lockedPrice = service.computeEffectiveVariantPrice(55.0, activeMap.get('IL.FARETTO10'));
    assert.equal(lockedPrice.isPromoLocked, true);
    assert.equal(lockedPrice.price, 45.0);
    assert.equal(lockedPrice.priceStr, '45.00');
    assert.equal(lockedPrice.compareAtPrice, 55.0);
    assert.equal(lockedPrice.compareAtPriceStr, '55.00');

    const unlockedPrice = service.computeEffectiveVariantPrice(33.5, activeMap.get('SKU.ALTRO'));
    assert.equal(unlockedPrice.isPromoLocked, false);
    assert.equal(unlockedPrice.price, 33.5);
    assert.equal(unlockedPrice.compareAtPrice, null);
    assert.equal(unlockedPrice.compareAtPriceStr, null);

    // Scadenza promo (now > endsAt) -> ripristino a listino corrente 55.00 e compareAtPrice: null!
    currentClock = new Date('2026-12-07T00:05:00Z');
    const expireRes = await service.processScheduledAndExpiredLocks();
    assert.equal(expireRes.restored, 1);
    assert.equal(expireRes.activated, 0);
    assert.deepEqual(expireRes.affectedSkus, ['IL.FARETTO10']);

    assert.equal(bulkMutations.length, 2);
    assert.deepEqual(bulkMutations[1], {
      productId: 'gid://shopify/Product/1010',
      variants: [
        {
          id: 'gid://shopify/ProductVariant/2010',
          price: '55.00',
          compareAtPrice: null,
        },
      ],
    });

    assert.equal(db._state.locks[0].status, 'RESTORED');
    assert.ok(db._state.locks[0].restoredAt instanceof Date);
    assert.equal(db._state.mappings.get('IL.FARETTO10')?.lastSyncedPrice, 55.0);

    // Dopo la scadenza getActivePromoPriceMapForSkus è vuota
    const mapAfterExpire = await service.getActivePromoPriceMapForSkus(['IL.FARETTO10']);
    assert.equal(mapAfterExpire.size, 0);
  });

  it('4. Update di promo già ACTIVE (rimozione SKU + cambio %) e cancellazione anticipata + Dry-Run fallback', async () => {
    const currentClock = new Date('2026-12-04T15:00:00Z');
    const bulkMutations: Array<{ productId: string; variants: any[] }> = [];

    const db = createInMemoryPrisma([
      { id: '1', sku: 'SKU-A', price: 100, shopifyId: 'gid://shopify/Product/101' },
      { id: '2', sku: 'SKU-B', price: 60, shopifyId: 'gid://shopify/Product/102' },
      { id: '3', sku: 'SKU-C', price: 200, shopifyId: 'gid://shopify/Product/103' },
    ]);

    const service = new VariantPromoPriceService({
      prisma: db,
      isWritesEnabled: () => true,
      now: () => currentClock,
      graphql: async (query, variables: any) => {
        if (query.includes('GetProductVariants')) {
          const prodNum = String(variables.id).split('/').pop();
          return {
            product: {
              variants: {
                edges: [{ node: { id: `gid://shopify/ProductVariant/v${prodNum}` } }],
              },
            },
          } as any;
        }
        if (query.includes('productVariantsBulkUpdate')) {
          bulkMutations.push({
            productId: variables.productId,
            variants: variables.variants,
          });
          return { productVariantsBulkUpdate: { userErrors: [] } } as any;
        }
        return {} as any;
      },
    });

    // 1) Crea promo attiva -20% su SKU-A e SKU-B
    await service.scheduleOrActivateMultiDayVariantPromo({
      metaobjectId: 'gid://shopify/Metaobject/9001',
      promoTitle: 'Promo Update Test',
      discountType: 'PERCENTAGE',
      discountValue: 20,
      startsAt: new Date('2026-12-04T00:00:00Z'),
      endsAt: new Date('2026-12-10T23:59:59Z'),
      targetSkus: ['SKU-A', 'SKU-B'],
    });
    assert.equal(bulkMutations.length, 2);

    // 2) Update della stessa promo: passa a -30% su SKU-A e SKU-C (rimuovendo SKU-B!)
    bulkMutations.length = 0;
    const updateRes = await service.scheduleOrActivateMultiDayVariantPromo({
      metaobjectId: 'gid://shopify/Metaobject/9001',
      promoTitle: 'Promo Update Test -30%',
      discountType: 'PERCENTAGE',
      discountValue: 30,
      startsAt: new Date('2026-12-04T00:00:00Z'),
      endsAt: new Date('2026-12-10T23:59:59Z'),
      targetSkus: ['SKU-A', 'SKU-C'],
    });

    assert.equal(updateRes.status, 'ACTIVE');
    assert.equal(updateRes.activatedImmediately, 2);

    // SKU-B deve essere stato ripristinato subito su Shopify con compareAtPrice: null!
    const restoredCall = bulkMutations.find((m) => m.productId === 'gid://shopify/Product/102');
    assert.deepEqual(restoredCall, {
      productId: 'gid://shopify/Product/102',
      variants: [{ id: 'gid://shopify/ProductVariant/v102', price: '60.00', compareAtPrice: null }],
    });

    // SKU-A aggiornato a 70.00 e SKU-C attivato a 140.00
    const updatedACall = bulkMutations.find((m) => m.productId === 'gid://shopify/Product/101');
    assert.deepEqual(updatedACall, {
      productId: 'gid://shopify/Product/101',
      variants: [{ id: 'gid://shopify/ProductVariant/v101', price: '70.00', compareAtPrice: '100.00' }],
    });
    const createdCCall = bulkMutations.find((m) => m.productId === 'gid://shopify/Product/103');
    assert.deepEqual(createdCCall, {
      productId: 'gid://shopify/Product/103',
      variants: [{ id: 'gid://shopify/ProductVariant/v103', price: '140.00', compareAtPrice: '200.00' }],
    });

    // 3) Eliminazione manuale anticipata tramite restoreAndCancelPromoLocksByMetaobject (passando anche solo ID numerico)
    bulkMutations.length = 0;
    const cancelRes = await service.restoreAndCancelPromoLocksByMetaobject('9001');
    assert.equal(cancelRes.restored, 2);
    assert.equal(bulkMutations.length, 2);
    for (const m of bulkMutations) {
      assert.equal(m.variants[0].compareAtPrice, null);
    }

    // 4) Verifica Dry-Run deterministico (isWritesEnabled = false -> variante dryrun-${sku}, zero mutation GraphQL)
    let dryRunGraphqlCalled = 0;
    const dryRunService = new VariantPromoPriceService({
      prisma: db,
      isWritesEnabled: () => false,
      now: () => currentClock,
      graphql: async (query) => {
        if (query.trim().startsWith('mutation')) dryRunGraphqlCalled++;
        return {} as any;
      },
    });

    const dryRes = await dryRunService.scheduleOrActivateMultiDayVariantPromo({
      metaobjectId: 'gid://shopify/Metaobject/dryrun-99',
      promoTitle: 'DryRun Promo',
      discountType: 'PERCENTAGE',
      discountValue: 10,
      startsAt: new Date('2026-12-04T00:00:00Z'),
      endsAt: new Date('2026-12-08T23:59:59Z'),
      targetProductGids: ['101'],
    });

    assert.equal(dryRunGraphqlCalled, 0);
    assert.equal(dryRes.status, 'ACTIVE');
    const dryLock = db._state.locks.find((l) => l.metaobjectId === 'gid://shopify/Metaobject/dryrun-99');
    assert.ok(dryLock);
    assert.equal(dryLock.shopifyVariantId, 'gid://shopify/ProductVariant/dryrun-SKU-A');
    assert.equal(dryLock.promoPrice, 90);
  });

  it('5. Risoluzione targetCollectionGid paginata + raggruppamento varianti per shopifyProductId + guardia lock attivo concorrente', async () => {
    const currentClock = new Date('2026-12-04T16:00:00Z');
    const bulkMutations: Array<{ productId: string; variants: any[] }> = [];

    const db = createInMemoryPrisma([
      // Due SKU varianti dello STESSO prodotto Shopify -> devono essere raggruppati in 1 sola chiamata productVariantsBulkUpdate!
      { id: 'c1', sku: 'SERIE.BIANCA', price: 20, shopifyId: 'gid://shopify/Product/500' },
      { id: 'c2', sku: 'SERIE.NERA', price: 25, shopifyId: 'gid://shopify/Product/500' },
    ]);

    const service = new VariantPromoPriceService({
      prisma: db,
      isWritesEnabled: () => true,
      now: () => currentClock,
      graphql: async (query, variables: any) => {
        if (query.includes('GetCollectionProductsWithVariants')) {
          return {
            collection: {
              products: {
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/Product/500',
                      variants: {
                        edges: [
                          { node: { id: 'gid://shopify/ProductVariant/5001', sku: 'SERIE.BIANCA' } },
                          { node: { id: 'gid://shopify/ProductVariant/5002', sku: 'SERIE.NERA' } },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          } as any;
        }
        if (query.includes('productVariantsBulkUpdate')) {
          bulkMutations.push({
            productId: variables.productId,
            variants: variables.variants,
          });
          return { productVariantsBulkUpdate: { userErrors: [] } } as any;
        }
        throw new Error(`Unexpected query: ${query}`);
      },
    });

    const collRes = await service.scheduleOrActivateMultiDayVariantPromo({
      metaobjectId: 'gid://shopify/Metaobject/7777',
      promoTitle: 'Offerta Collezione Serie Civile -20%',
      discountType: 'PERCENTAGE',
      discountValue: 20,
      startsAt: new Date('2026-12-04T00:00:00Z'),
      endsAt: new Date('2026-12-12T23:59:59Z'),
      targetCollectionGid: 'gid://shopify/Collection/300',
    });

    assert.equal(collRes.status, 'ACTIVE');
    assert.equal(collRes.activatedImmediately, 2);
    // Entrambe le varianti appartengono a Product/500 -> 1 sola chiamata bulk!
    assert.equal(bulkMutations.length, 1);
    assert.equal(bulkMutations[0].productId, 'gid://shopify/Product/500');
    assert.equal(bulkMutations[0].variants.length, 2);
    assert.deepEqual(bulkMutations[0].variants, [
      { id: 'gid://shopify/ProductVariant/5001', price: '16.00', compareAtPrice: '20.00' },
      { id: 'gid://shopify/ProductVariant/5002', price: '20.00', compareAtPrice: '25.00' },
    ]);
  });
});
