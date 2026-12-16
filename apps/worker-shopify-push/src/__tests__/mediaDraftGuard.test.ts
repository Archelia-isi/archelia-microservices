import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ProductSyncService } from '../sync.js';

function buildGuardService(opts: {
  blacklistSkus?: string[];
} = {}) {
  const productSetCalls: Array<{ id?: string; status: string; sku: string }> = [];
  const dbUpdates: Array<{ sku: string; shopifyStatus: string }> = [];
  const publishedIds: string[] = [];

  const svc = new ProductSyncService('RETAIL', {
    isWritesEnabled: () => true,
    graphql: async (query: string, variables?: any) => {
      if (query.includes('locations(')) return { locations: { edges: [] } } as any;
      if (query.includes('publications(')) {
        return { publications: { edges: [{ node: { id: 'gid://shopify/Publication/1', name: 'Online Store' } }] } } as any;
      }
      if (query.includes('publishablePublish(')) {
        publishedIds.push(variables.id);
        return { publishablePublish: { userErrors: [] } } as any;
      }
      if (query.includes('productSet(')) {
        const input = variables.input;
        productSetCalls.push({
          id: input.id,
          status: input.status,
          sku: input.variants?.[0]?.inventoryItem?.sku || '',
        });
        return {
          productSet: {
            product: { id: input.id || 'gid://shopify/Product/999', handle: 'test-handle' },
            userErrors: [],
          },
        } as any;
      }
      if (query.includes('ProductMedia(')) return { product: { media: { edges: [] } } } as any;
      if (query.includes('ProductCreateMedia(')) return { productCreateMedia: { media: [], mediaUserErrors: [] } } as any;
      return {} as any;
    },
    prisma: {
      shopifyBlacklistRule: {
        findUnique: async () => ({
          id: 'singleton',
          products: opts.blacklistSkus || [],
          brands: [],
          families: [],
          categories: [],
          productGroups: [],
        }),
      },
      shopifyCollection: { findMany: async () => [] },
      productMapping: {
        findFirst: async () => null,
        upsert: async (args: any) => args.create,
      },
      elmarkProcessedProduct: { findFirst: async () => null },
      shopifyVariantPromoLock: { findMany: async () => [] },
      product: {
        update: async (args: any) => {
          dbUpdates.push({ sku: args.where.sku || args.where.id, shopifyStatus: args.data.shopifyStatus });
          return {};
        },
      },
    },
    loadLookups: async () => ({
      brands: new Map([['EK', 'ELMARK'], ['HA', 'HENERGIA']]),
      groups: new Map([['IL', 'ILLUMINAZIONE']]),
      families: new Map(),
      categories: new Map(),
    }),
  });

  return { svc, productSetCalls, dbUpdates, publishedIds };
}

describe('Media-Draft Guard (nessun prodotto senza foto può restare ACTIVE)', () => {
  it('prodotto già ACTIVE su Shopify ma senza foto con stock > 0 (es. IL224.HG023) viene forzato a DRAFT', async () => {
    const { svc, productSetCalls, dbUpdates, publishedIds } = buildGuardService();
    const skuMap = new Map([
      ['IL224.HG023', { id: 'gid://shopify/Product/1001', status: 'ACTIVE' }],
    ]);

    const res = await svc.syncSingleProduct(
      {
        id: 'IL224.HG023',
        sku: 'IL224.HG023',
        title: 'Asta Treppiede',
        brand: 'HA',
        productGroup: 'IL',
        price: 29.28,
        stock: 29,
        stockEk: 0,
        shopifyId: 'gid://shopify/Product/1001',
        shopifyStatus: 'ACTIVE',
        imageUrl: null,
        imageUrls: null,
      },
      skuMap
    );

    assert.equal(res.action, 'updated');
    assert.equal(res.status, 'DRAFT');
    assert.equal(productSetCalls[0].status, 'DRAFT');
    assert.equal(dbUpdates[0].shopifyStatus, 'DRAFT');
    assert.equal(publishedIds.length, 0);
  });

  it('prodotto già ACTIVE su Shopify ma senza foto con stock 0 viene forzato a DRAFT', async () => {
    const { svc, productSetCalls, publishedIds } = buildGuardService();
    const skuMap = new Map([
      ['IL218.HG585', { id: 'gid://shopify/Product/1002', status: 'ACTIVE' }],
    ]);

    const res = await svc.syncSingleProduct(
      {
        id: 'IL218.HG585',
        sku: 'IL218.HG585',
        title: 'Giunto Trifase',
        brand: 'HA',
        productGroup: 'IL',
        price: 36.89,
        stock: 0,
        stockEk: 0,
        shopifyId: 'gid://shopify/Product/1002',
        shopifyStatus: 'ACTIVE',
        imageUrl: '',
        imageUrls: [],
      },
      skuMap
    );

    assert.equal(res.action, 'updated');
    assert.equal(res.status, 'DRAFT');
    assert.equal(productSetCalls[0].status, 'DRAFT');
    assert.equal(publishedIds.length, 0);
  });

  it('prodotto già DRAFT senza foto resta DRAFT anche con stock 0', async () => {
    const { svc, productSetCalls } = buildGuardService();
    const skuMap = new Map([
      ['DRAFT.NOFOTO', { id: 'gid://shopify/Product/1003', status: 'DRAFT' }],
    ]);

    const res = await svc.syncSingleProduct(
      {
        id: 'DRAFT.NOFOTO',
        sku: 'DRAFT.NOFOTO',
        title: 'Prodotto Senza Foto',
        brand: 'EK',
        price: 10,
        stock: 0,
        stockEk: 0,
        shopifyId: 'gid://shopify/Product/1003',
        shopifyStatus: 'DRAFT',
        imageUrl: null,
        imageUrls: null,
      },
      skuMap
    );

    assert.equal(res.status, 'DRAFT');
    assert.equal(productSetCalls[0].status, 'DRAFT');
  });

  it('prodotto DRAFT con foto valida, stock 0 e NON in blacklist passa ad ACTIVE (Esaurito SEO)', async () => {
    const { svc, productSetCalls, dbUpdates, publishedIds } = buildGuardService();
    const skuMap = new Map([
      ['E9999.MOCKVALID', { id: 'gid://shopify/Product/1004', status: 'DRAFT' }],
    ]);

    const res = await svc.syncSingleProduct(
      {
        id: 'E9999.MOCKVALID',
        sku: 'E9999.MOCKVALID',
        title: 'Interruttore Magnetotermico',
        brand: 'EK',
        price: 50.49,
        stock: 0,
        stockEk: 0,
        shopifyId: 'gid://shopify/Product/1004',
        shopifyStatus: 'DRAFT',
        imageUrl: 'https://res.cloudinary.com/dikvomlhu/image/upload/f_webp,q_auto/prodotti/40283JVL1.webp',
        imageUrls: ['https://res.cloudinary.com/dikvomlhu/image/upload/f_webp,q_auto/prodotti/40283JVL1.webp'],
      },
      skuMap
    );

    assert.equal(res.action, 'updated');
    assert.equal(res.status, 'ACTIVE');
    assert.equal(productSetCalls[0].status, 'ACTIVE');
    assert.equal(dbUpdates[0].shopifyStatus, 'ACTIVE');
    assert.equal(publishedIds.length, 1);
  });

  it('prodotto con foto valida ma in blacklist viene forzato a DRAFT', async () => {
    const { svc, productSetCalls, publishedIds } = buildGuardService({
      blacklistSkus: ['BLACK.001'],
    });
    const skuMap = new Map([
      ['BLACK.001', { id: 'gid://shopify/Product/1005', status: 'ACTIVE' }],
    ]);

    const res = await svc.syncSingleProduct(
      {
        id: 'BLACK.001',
        sku: 'BLACK.001',
        title: 'Prodotto Blacklistato',
        brand: 'EK',
        price: 15,
        stock: 10,
        stockEk: 0,
        shopifyId: 'gid://shopify/Product/1005',
        shopifyStatus: 'ACTIVE',
        imageUrl: 'https://www.elmarkstore.eu/service/images/original/BLACK.png',
      },
      skuMap
    );

    assert.equal(res.status, 'DRAFT');
    assert.equal(productSetCalls[0].status, 'DRAFT');
    assert.equal(publishedIds.length, 0);
  });

  it('nuovo prodotto senza foto viene skippato e non creato su Shopify', async () => {
    const { svc, productSetCalls } = buildGuardService();
    const res = await svc.syncSingleProduct(
      {
        id: 'NEW.NOFOTO',
        sku: 'NEW.NOFOTO',
        title: 'Nuovo Senza Foto',
        brand: 'EK',
        price: 12,
        stock: 10,
        stockEk: 0,
        imageUrl: null,
        imageUrls: null,
      },
      new Map()
    );

    assert.equal(res.action, 'skipped');
    assert.equal(productSetCalls.length, 0);
  });
});
