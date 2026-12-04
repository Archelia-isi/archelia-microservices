import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { logger, redis } from '@archelia/core';
import {
  AutoPromoLifecycleService,
  DEFAULT_SHOPIFY_LOCATION_EK,
  DEFAULT_SHOPIFY_LOCATION_PR,
  getAutoPromoRomeDateString,
} from '../promo/AutoPromoLifecycleService.js';

// Evita connessioni Redis live durante gli unit test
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

interface MockDbProduct {
  id: string;
  sku: string;
  title: string;
  shopifyId: string;
  stock: number;
  stockEk: number;
  isFlashPromoLock: boolean;
}

function createMockDb(initialProducts: MockDbProduct[]) {
  const products = initialProducts.map((p) => ({ ...p }));
  const updates: Array<{ id: string; data: Record<string, any> }> = [];

  return {
    products,
    updates,
    product: {
      findFirst: async ({ where }: any) => {
        const orList: any[] = where?.OR ?? (where?.shopifyId ? [{ shopifyId: where.shopifyId }] : []);
        return (
          products.find((p) =>
            orList.some((cond) => cond.shopifyId && p.shopifyId === cond.shopifyId)
          ) ?? null
        );
      },
      findMany: async ({ where }: any) => {
        if (where?.isFlashPromoLock === true) {
          return products.filter((p) => p.isFlashPromoLock === true);
        }
        return [...products];
      },
      update: async ({ where, data }: any) => {
        const found = products.find((p) => p.id === where.id);
        if (!found) throw new Error(`Product ${where.id} not found`);
        Object.assign(found, data);
        updates.push({ id: where.id, data: { ...data } });
        return found;
      },
    },
    shopifyPromotionRegistry: {
      updateMany: async () => ({ count: 0 }),
    },
  };
}

function createMockShopifyHarness(params: {
  orari?: any[];
  giornalieri?: any[];
  productsByNumericId?: Record<string, any>;
  initialFlashMetafield?: string | null;
}) {
  const mutations: Array<{ query: string; variables: any }> = [];
  const deletedDiscounts: string[] = [];

  const client = {
    post: async <T = any>(_path: string, body: any): Promise<T> => {
      const query = String(body?.query || '');
      const variables = body?.variables || {};

      if (query.trim().toLowerCase().startsWith('mutation')) {
        mutations.push({ query, variables });

        if (query.includes('metaobjectDelete')) {
          return { data: { metaobjectDelete: { deletedId: variables.id, userErrors: [] } } } as T;
        }
        if (query.includes('inventorySetQuantities')) {
          return {
            data: {
              inventorySetQuantities: {
                inventoryAdjustmentGroup: { id: 'gid://shopify/InventoryAdjustmentGroup/1' },
                userErrors: [],
              },
            },
          } as T;
        }
        if (query.includes('metafieldsSet')) {
          return {
            data: {
              metafieldsSet: {
                metafields: [{ id: 'gid://shopify/Metafield/999' }],
                userErrors: [],
              },
            },
          } as T;
        }
        if (query.includes('metafieldsDelete')) {
          return {
            data: {
              metafieldsDelete: {
                deletedMetafields: [
                  {
                    ownerId: 'gid://shopify/Shop/1',
                    namespace: 'archelia',
                    key: 'flash_deals_json',
                  },
                ],
                userErrors: [],
              },
            },
          } as T;
        }
        return { data: {} } as T;
      }

      if (query.includes('GetShopFlashDealsMetafield')) {
        return {
          data: {
            shop: {
              id: 'gid://shopify/Shop/1',
              metafield:
                params.initialFlashMetafield !== undefined && params.initialFlashMetafield !== null
                  ? { id: 'gid://shopify/Metafield/1', value: params.initialFlashMetafield }
                  : null,
            },
          },
        } as T;
      }

      if (query.includes('GetAutoPromosByType')) {
        const list = variables.type === 'archelia_orario' ? params.orari || [] : params.giornalieri || [];
        return {
          data: {
            metaobjects: {
              pageInfo: { hasNextPage: false, endCursor: null },
              edges: list.map((node) => ({ node })),
            },
          },
        } as T;
      }

      if (query.includes('GetAutoPromoProducts')) {
        const q = String(variables.query || '');
        const ids = Array.from(q.matchAll(/id:(\d+)/g)).map((m) => m[1]);
        const edges = ids
          .map((id) => params.productsByNumericId?.[id])
          .filter(Boolean)
          .map((node) => ({ node }));
        return {
          data: {
            products: {
              edges,
            },
          },
        } as T;
      }

      return { data: {} } as T;
    },
  };

  const discountService = {
    deleteDiscountsLinkedToMetaobject: async (metaobjectId: string) => {
      deletedDiscounts.push(metaobjectId);
      return 1;
    },
  };

  return { client, discountService, mutations, deletedDiscounts };
}

function buildShopifyProductNode(params: {
  idNum: string;
  title: string;
  price: string;
  prAvailable: number;
  ekAvailable?: number;
}) {
  const levelEdges: any[] = [
    {
      node: {
        id: `gid://shopify/InventoryLevel/pr-${params.idNum}`,
        quantities: [{ name: 'available', quantity: params.prAvailable }],
        location: { id: DEFAULT_SHOPIFY_LOCATION_PR, name: 'Contrada Piano' },
      },
    },
  ];

  if (params.ekAvailable !== undefined) {
    levelEdges.push({
      node: {
        id: `gid://shopify/InventoryLevel/ek-${params.idNum}`,
        quantities: [{ name: 'available', quantity: params.ekAvailable }],
        location: { id: DEFAULT_SHOPIFY_LOCATION_EK, name: 'Archelia EL' },
      },
    });
  }

  return {
    id: `gid://shopify/Product/${params.idNum}`,
    title: params.title,
    onlineStoreUrl: `https://archelia.it/products/p-${params.idNum}`,
    featuredImage: { url: `https://cdn.shopify.com/p-${params.idNum}.jpg` },
    variants: {
      edges: [
        {
          node: {
            id: `gid://shopify/ProductVariant/v-${params.idNum}`,
            price: params.price,
            compareAtPrice: null,
            inventoryItem: {
              id: `gid://shopify/InventoryItem/inv-${params.idNum}`,
              inventoryLevels: { edges: levelEdges },
            },
          },
        },
      ],
    },
  };
}

describe('AutoPromoLifecycleService (V1 -> V2 Parity)', () => {
  it('calcola correttamente la data YYYY-MM-DD nel fuso Europe/Rome attorno alla mezzanotte UTC (CET e CEST)', () => {
    // 2026-12-04T23:30:00Z -> in Italia (CET +01:00) è già 2026-12-05 00:30!
    const winterMidnightUtc = new Date('2026-12-04T23:30:00.000Z');
    assert.equal(getAutoPromoRomeDateString(winterMidnightUtc), '2026-12-05');

    // 2026-07-10T22:15:00Z -> in Italia (CEST +02:00) è già 2026-07-11 00:15!
    const summerMidnightUtc = new Date('2026-07-10T22:15:00.000Z');
    assert.equal(getAutoPromoRomeDateString(summerMidnightUtc), '2026-07-11');
  });

  it('pulisce gli orari/giornalieri scaduti preservando intatti i Flash futuri (es. 14:00) e il Daily attivo oggi', async () => {
    // Ora simulata: 2026-12-04 11:30 CET (10:30 UTC)
    const now = new Date('2026-12-04T10:30:00.000Z');
    const db = createMockDb([]);

    const harness = createMockShopifyHarness({
      orari: [
        {
          id: 'gid://shopify/Metaobject/expired-0900',
          handle: 'archelia-orario-fkwojkwc',
          fields: [
            { key: 'prodotto', value: 'gid://shopify/Product/1001' },
            { key: 'inizio', value: '2026-12-04T08:00:00+01:00' },
            { key: 'fine', value: '2026-12-04T09:00:00+01:00' },
            { key: 'sconto', value: '15' },
            { key: 'slogan', value: 'Promo Mattina Scaduta' },
          ],
        },
        {
          id: 'gid://shopify/Metaobject/future-1400',
          handle: 'archelia-orario-beenvn0r',
          fields: [
            { key: 'prodotto', value: 'gid://shopify/Product/1002' },
            { key: 'inizio', value: '2026-12-04T14:00:00+01:00' },
            { key: 'fine', value: '2026-12-04T15:00:00+01:00' },
            { key: 'sconto', value: '20' },
            { key: 'slogan', value: '[FLASH] Lampo Pomeriggio' },
          ],
        },
      ],
      giornalieri: [
        {
          id: 'gid://shopify/Metaobject/daily-yesterday',
          handle: 'archelia-giornaliero-old',
          fields: [
            { key: 'prodotti', value: JSON.stringify(['gid://shopify/Product/1003']) },
            { key: 'giorno_di_validita', value: '2026-12-03' },
            { key: 'sconto', value: '7' },
          ],
        },
        {
          id: 'gid://shopify/Metaobject/daily-today',
          handle: 'archelia-giornaliero-mm9ozkwu',
          fields: [
            { key: 'prodotti', value: JSON.stringify(['gid://shopify/Product/1004']) },
            { key: 'giorno_di_validita', value: '2026-12-04' },
            { key: 'sconto', value: '7' },
          ],
        },
      ],
      initialFlashMetafield: null,
    });

    const service = new AutoPromoLifecycleService({
      client: harness.client,
      db,
      discountService: harness.discountService,
      isWritesEnabled: () => true,
      isDbSafeToWrite: () => true,
      now: () => now,
    });

    const res = await service.syncAutoPromoState();

    assert.equal(res.expiredDeleted, 2);
    assert.deepEqual(harness.deletedDiscounts, [
      'gid://shopify/Metaobject/expired-0900',
      'gid://shopify/Metaobject/daily-yesterday',
    ]);

    const deletedMoIds = harness.mutations
      .filter((m) => m.query.includes('metaobjectDelete'))
      .map((m) => m.variables.id);
    assert.deepEqual(deletedMoIds, [
      'gid://shopify/Metaobject/expired-0900',
      'gid://shopify/Metaobject/daily-yesterday',
    ]);
    assert.equal(res.hasChanges, true);
  });

  it('attiva il Flash Scarcity Lock a 1 pz (PR o EK) e aggiorna archelia.flash_deals_json', async () => {
    const now = new Date('2026-12-04T13:15:00.000Z'); // 14:15 CET (Flash 14:00-15:00 attivo)
    const db = createMockDb([
      {
        id: 'db-ek-1',
        sku: 'ELMARK.991',
        title: 'Faro LED Elmark 50W',
        shopifyId: 'gid://shopify/Product/2001',
        stock: 0,
        stockEk: 8,
        isFlashPromoLock: false,
      },
    ]);

    const harness = createMockShopifyHarness({
      orari: [
        {
          id: 'gid://shopify/Metaobject/flash-active',
          handle: 'archelia-orario-flash-ek',
          fields: [
            { key: 'prodotto', value: 'gid://shopify/Product/2001' },
            { key: 'inizio', value: '2026-12-04T14:00:00+01:00' },
            { key: 'fine', value: '2026-12-04T15:00:00+01:00' },
            { key: 'sconto', value: '20' },
            { key: 'slogan', value: '[FLASH] Faro LED Lampo' },
          ],
        },
      ],
      productsByNumericId: {
        '2001': buildShopifyProductNode({
          idNum: '2001',
          title: 'Faro LED Elmark 50W',
          price: '50.00',
          prAvailable: 0,
          ekAvailable: 8,
        }),
      },
      initialFlashMetafield: null,
    });

    const service = new AutoPromoLifecycleService({
      client: harness.client,
      db,
      discountService: harness.discountService,
      isWritesEnabled: () => true,
      isDbSafeToWrite: () => true,
      now: () => now,
    });

    const res = await service.syncAutoPromoState();

    assert.equal(res.locksActivated, 1);
    assert.equal(db.products[0].isFlashPromoLock, true);
    assert.equal(res.metafieldAction, 'SET');
    assert.equal(res.activeHourlyCount, 1);

    const invMutation = harness.mutations.find((m) => m.query.includes('inventorySetQuantities'));
    assert.ok(invMutation, 'Deve aver chiamato inventorySetQuantities');
    assert.deepEqual(invMutation.variables.input.quantities, [
      {
        inventoryItemId: 'gid://shopify/InventoryItem/inv-2001',
        locationId: DEFAULT_SHOPIFY_LOCATION_EK,
        quantity: 1,
      },
    ]);

    const setMeta = harness.mutations.find((m) => m.query.includes('metafieldsSet'));
    assert.ok(setMeta, 'Deve aver aggiornato archelia.flash_deals_json');
    const dealsJson = JSON.parse(setMeta.variables.metafields[0].value);
    assert.equal(dealsJson.length, 1);
    assert.equal(dealsJson[0].price_old, '50.00');
    assert.equal(dealsJson[0].price_new, '40.00');
  });

  it('chiude anticipatamente il Flash Deal quando shopifyAvailable === 0 (pezzo venduto) e ripristina stock reale PR+EK', async () => {
    const now = new Date('2026-12-04T13:20:00.000Z'); // 14:20 CET (ancora dentro finestra 14:00-15:00)
    const db = createMockDb([
      {
        id: 'db-pr-1',
        sku: 'BETA.100',
        title: 'Chiave Dinamometrica Beta',
        shopifyId: 'gid://shopify/Product/3001',
        stock: 5,
        stockEk: 2,
        isFlashPromoLock: true,
      },
    ]);

    const harness = createMockShopifyHarness({
      orari: [
        {
          id: 'gid://shopify/Metaobject/flash-soldout',
          handle: 'archelia-orario-soldout',
          fields: [
            { key: 'prodotto', value: 'gid://shopify/Product/3001' },
            { key: 'inizio', value: '2026-12-04T14:00:00+01:00' },
            { key: 'fine', value: '2026-12-04T15:00:00+01:00' },
            { key: 'sconto', value: '25' },
            { key: 'slogan', value: '[FLASH] Chiave Beta 1 Pezzo' },
          ],
        },
      ],
      productsByNumericId: {
        '3001': buildShopifyProductNode({
          idNum: '3001',
          title: 'Chiave Dinamometrica Beta',
          price: '80.00',
          prAvailable: 0,
          ekAvailable: 0,
        }),
      },
      initialFlashMetafield: '[{"title":"Chiave Dinamometrica Beta"}]',
    });

    const service = new AutoPromoLifecycleService({
      client: harness.client,
      db,
      discountService: harness.discountService,
      isWritesEnabled: () => true,
      isDbSafeToWrite: () => true,
      now: () => now,
    });

    const res = await service.syncAutoPromoState();

    assert.equal(res.soldOutClosed, 1);
    assert.equal(res.locksRestored, 1);
    assert.equal(db.products[0].isFlashPromoLock, false);
    assert.equal(db.products[0].stock, 4); // 5 - 1 venduto = 4
    assert.equal(db.products[0].stockEk, 2); // EK preservato a 2!

    assert.deepEqual(harness.deletedDiscounts, ['gid://shopify/Metaobject/flash-soldout']);
    const delMo = harness.mutations.find((m) => m.query.includes('metaobjectDelete'));
    assert.equal(delMo?.variables?.id, 'gid://shopify/Metaobject/flash-soldout');

    // Verifica ripristino di ENTRAMBE le location PR=4 ed EK=2 su Shopify
    const invMutation = harness.mutations.find((m) => m.query.includes('inventorySetQuantities'));
    assert.deepEqual(invMutation?.variables?.input?.quantities, [
      {
        inventoryItemId: 'gid://shopify/InventoryItem/inv-3001',
        locationId: DEFAULT_SHOPIFY_LOCATION_PR,
        quantity: 4,
      },
      {
        inventoryItemId: 'gid://shopify/InventoryItem/inv-3001',
        locationId: DEFAULT_SHOPIFY_LOCATION_EK,
        quantity: 2,
      },
    ]);

    // Nessun deal orario attivo rimasto -> metafieldsDelete su archelia.flash_deals_json
    assert.equal(res.metafieldAction, 'DELETE');
    assert.ok(harness.mutations.some((m) => m.query.includes('metafieldsDelete')));
  });

  it('riconcilia un orphan isFlashPromoLock: true quando il Metaobject Flash è già stato eliminato manualmente', async () => {
    const now = new Date('2026-12-04T13:25:00.000Z');
    const db = createMockDb([
      {
        id: 'db-orphan-1',
        sku: 'USAG.55',
        title: 'Set Bussole Usag',
        shopifyId: 'gid://shopify/Product/4001',
        stock: 6,
        stockEk: 0,
        isFlashPromoLock: true,
      },
    ]);

    const harness = createMockShopifyHarness({
      orari: [], // Il metaobject è stato già eliminato!
      giornalieri: [],
      productsByNumericId: {
        '4001': buildShopifyProductNode({
          idNum: '4001',
          title: 'Set Bussole Usag',
          price: '60.00',
          prAvailable: 1, // Non è stato venduto prima della cancellazione
          ekAvailable: 0,
        }),
      },
      initialFlashMetafield: null,
    });

    const service = new AutoPromoLifecycleService({
      client: harness.client,
      db,
      discountService: harness.discountService,
      isWritesEnabled: () => true,
      isDbSafeToWrite: () => true,
      now: () => now,
    });

    const res = await service.syncAutoPromoState();

    assert.equal(res.orphanLocksRestored, 1);
    assert.equal(db.products[0].isFlashPromoLock, false);
    assert.equal(db.products[0].stock, 6); // Invenduto (1 rimasto su 1 esposto -> amountSold=0 -> torna 6)
    assert.equal(res.hasChanges, true);
  });

  it('rispetta rigorosamente il Dry-Run quando ENABLE_GLOBAL_WRITES=false (zero mutation GraphQL e zero update DB)', async () => {
    const now = new Date('2026-12-04T13:15:00.000Z');
    const db = createMockDb([
      {
        id: 'db-dry-1',
        sku: 'DRY.001',
        title: 'Trapano DryRun',
        shopifyId: 'gid://shopify/Product/5001',
        stock: 4,
        stockEk: 0,
        isFlashPromoLock: false,
      },
    ]);

    const harness = createMockShopifyHarness({
      orari: [
        {
          id: 'gid://shopify/Metaobject/flash-dry',
          handle: 'archelia-orario-dry',
          fields: [
            { key: 'prodotto', value: 'gid://shopify/Product/5001' },
            { key: 'inizio', value: '2026-12-04T14:00:00+01:00' },
            { key: 'fine', value: '2026-12-04T15:00:00+01:00' },
            { key: 'sconto', value: '20' },
            { key: 'slogan', value: '[FLASH] Dry Run Test' },
          ],
        },
      ],
      productsByNumericId: {
        '5001': buildShopifyProductNode({
          idNum: '5001',
          title: 'Trapano DryRun',
          price: '70.00',
          prAvailable: 4,
        }),
      },
      initialFlashMetafield: null,
    });

    const service = new AutoPromoLifecycleService({
      client: harness.client,
      db,
      discountService: harness.discountService,
      isWritesEnabled: () => false,
      isDbSafeToWrite: () => true,
      now: () => now,
    });

    const res = await service.syncAutoPromoState();

    assert.equal(harness.mutations.length, 0, 'Nessuna mutation deve partire verso Shopify in Dry-Run');
    assert.equal(db.updates.length, 0, 'Nessun lock DB incoerente deve essere scritto se Shopify è in Dry-Run');
    assert.equal(res.activeHourlyCount, 1);
  });
});
