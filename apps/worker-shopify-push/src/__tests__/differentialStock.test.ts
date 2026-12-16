import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ProductSyncService } from '../sync.js';

function buildService(opts: {
  products: any[];
  userErrorsByAlias?: Record<string, string>;
}) {
  const upserts: Array<{ sku: string; stock: number }> = [];
  const mutations: string[] = [];
  const svc = new ProductSyncService('RETAIL', {
    isWritesEnabled: () => true,
    graphql: async (query: string) => {
      if (query.includes('locations(')) return { locations: { edges: [] } } as any;
      if (query.includes('products(first: 250')) {
        return {
          products: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: opts.products.map((p, i) => ({
              id: `gid://shopify/Product/${100 + i}`,
              status: 'ACTIVE',
              variants: { nodes: [{ id: `gid://shopify/ProductVariant/${200 + i}`, sku: p.sku, inventoryItem: { id: `gid://shopify/InventoryItem/${300 + i}` } }] },
            })),
          },
        } as any;
      }
      if (query.includes('inventoryActivate')) {
        mutations.push(query);
        return { inventoryActivate: { userErrors: [] } } as any;
      }
      if (query.includes('inventorySetOnHandQuantities')) {
        mutations.push(query);
        const res: any = {};
        const aliases = Array.from(query.matchAll(/(pr|ek)_(idx_\d+):/g));
        for (const m of aliases) {
          const key = `${m[1]}_${m[2]}`;
          const err = opts.userErrorsByAlias?.[key];
          res[key] = { userErrors: err ? [{ field: ['x'], message: err }] : [] };
        }
        return res;
      }
      return {} as any;
    },
    prisma: {
      product: { findMany: async () => opts.products },
      productMapping: {
        findMany: async () => [],
        upsert: async (args: any) => {
          upserts.push({ sku: args.where.zucchettiSku, stock: args.update.lastSyncedStock });
          return {};
        },
      },
    },
  } as any);
  return { svc, upserts, mutations };
}

const mk = (sku: string, stock: number, stockEk: number) => ({ id: sku, sku, stock, stockEk, isFlashPromoLock: false });

describe('syncDifferentialStock: errori per SKU senza loop infinito', () => {
  it('un SKU con userError non blocca la registrazione degli altri SKU del batch', async () => {
    const { svc, upserts } = buildService({
      products: [mk('A1', 5, 0), mk('B2', 3, 2), mk('C3', 1, 0)],
      userErrorsByAlias: { ek_idx_1: 'Generic business failure' },
    });
    const res = await svc.syncDifferentialStock();
    assert.deepEqual(upserts.map(u => u.sku).sort(), ['A1', 'C3']);
    assert.equal(res.updated, 2);
    assert.equal(res.errors, 1);
  });

  it('"not stocked at the location" con quantità 0 viene considerato allineato (niente retry infinito)', async () => {
    const { svc, upserts, mutations } = buildService({
      products: [mk('A1', 4, 0)],
      userErrorsByAlias: { ek_idx_0: 'The specified inventory item is not stocked at the location.' },
    });
    const res = await svc.syncDifferentialStock();
    assert.deepEqual(upserts, [{ sku: 'A1', stock: 4 }]);
    assert.equal(res.errors, 0);
    assert.equal(res.updated, 0);
    assert.equal(res.skipped, 1);
    assert.equal(mutations.some(m => m.includes('inventoryActivate')), false);
  });

  it('"not stocked at the location" con quantità > 0 attiva la location e non registra lo SKU (ripreso al ciclo dopo)', async () => {
    const { svc, upserts, mutations } = buildService({
      products: [mk('B2', 3, 7)],
      userErrorsByAlias: { ek_idx_0: 'The specified inventory item is not stocked at the location.' },
    });
    const res = await svc.syncDifferentialStock();
    assert.equal(upserts.length, 0);
    assert.equal(res.errors, 1);
    assert.equal(mutations.filter(m => m.includes('inventoryActivate')).length, 1);
  });

  it('senza errori registra tutti gli SKU', async () => {
    const { svc, upserts } = buildService({ products: [mk('A1', 5, 1), mk('B2', 0, 0)] });
    const res = await svc.syncDifferentialStock();
    assert.equal(upserts.length, 2);
    assert.equal(res.updated, 2);
    assert.equal(res.errors, 0);
  });

  it('rispetta il limite di costo Shopify GraphQL (< 1000 punti) suddividendo 100 SKU in batch <= 40', async () => {
    const products = Array.from({ length: 100 }, (_, i) => mk(`SKU-${i}`, i, 0));
    const { svc, upserts, mutations } = buildService({ products });
    const res = await svc.syncDifferentialStock();
    assert.equal(res.updated, 100);
    assert.equal(res.errors, 0);
    assert.equal(upserts.length, 100);
    assert.equal(mutations.length, 3);
    for (const m of mutations) {
      const opCount = (m.match(/inventorySetOnHandQuantities/g) || []).length;
      assert.ok(opCount <= 80, `Query cost troppo alto: ${opCount * 10} > 800`);
    }
  });
});
