import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOX_DISCOUNT_METAFIELD_VALUE,
  isBoxDiscountEligible,
  syncBoxQuantityDiscounts,
} from '../promo/boxDiscountSync.js';
import { ProductSyncService } from '../sync.js';

function makeEligibleProduct(overrides: Record<string, any> = {}) {
  return {
    sku: 'IL5157.99LED927',
    title: 'Tubo LED T5 20W 1149mm 6400K EK - Alta Efficienza',
    originalName: 'Tubo LED T5 G5 20W 1149mm Luce Fredda Al',
    price: 9.42,
    stock: 0,
    stockEk: 1105,
    brand: 'EK',
    productGroup: 'IL',
    family: 'LA',
    category: 'TL',
    imageUrl: 'https://res.cloudinary.com/dikvomlhu/image/upload/f_webp,q_auto/prodotti/IL5157%20%282%29.webp',
    imageUrls: ['https://res.cloudinary.com/dikvomlhu/image/upload/f_webp,q_auto/prodotti/IL5157%20%282%29.webp'],
    shopifyId: 'gid://shopify/Product/12010579820808',
    ...overrides,
  };
}

describe('Fase 3: Sconto Scatola / Quantità (custom.sconto_box)', () => {
  it('espone il formato esatto del metafield BOX_DISCOUNT_METAFIELD_VALUE = "5:10,10:18"', () => {
    assert.equal(BOX_DISCOUNT_METAFIELD_VALUE, '5:10,10:18');
    assert.match(BOX_DISCOUNT_METAFIELD_VALUE, /^\d+:\d+,\d+:\d+$/);
  });

  it('accetta consumabili elettrici idonei con prezzo < 25 EUR, stock >= 20, foto valida e non in blacklist', () => {
    assert.equal(isBoxDiscountEligible(makeEligibleProduct()), true);
    assert.equal(
      isBoxDiscountEligible(
        makeEligibleProduct({
          sku: 'SC.FRUTTO.01',
          title: 'Presa bipasso serie civile',
          productGroup: 'SC',
          family: 'FR',
          price: 4.5,
          stock: 20,
          stockEk: 0,
        })
      ),
      true
    );
    assert.equal(
      isBoxDiscountEligible(
        makeEligibleProduct({
          sku: 'EL.MORS.10',
          title: 'Morsetto a cappuccio minuteria elettrica',
          productGroup: 'UT',
          family: 'ALTRO',
          price: 2.1,
          stock: 10,
          stockEk: 10,
        })
      ),
      true
    );
  });

  it('rispetta rigorosamente la soglia prezzo (0 < price < 25 EUR)', () => {
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ price: 24.99 })), true);
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ price: 25 })), false);
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ price: 25.01 })), false);
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ price: 0 })), false);
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ price: -3 })), false);
  });

  it('rispetta rigorosamente la soglia stock complessivo (stock + stockEk >= 20)', () => {
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ stock: 10, stockEk: 10 })), true);
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ stock: 0, stockEk: 20 })), true);
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ stock: 10, stockEk: 9 })), false);
    assert.equal(isBoxDiscountEligible(makeEligibleProduct({ stock: 0, stockEk: 0 })), false);
  });

  it('esclude prodotti senza foto, in blacklist o non consumabili', () => {
    assert.equal(
      isBoxDiscountEligible(makeEligibleProduct({ imageUrl: null, imageUrls: [] })),
      false
    );
    assert.equal(
      isBoxDiscountEligible(makeEligibleProduct({ isBlacklisted: true })),
      false
    );
    assert.equal(
      isBoxDiscountEligible(makeEligibleProduct({ b2bBlacklist: true })),
      false
    );
    assert.equal(
      isBoxDiscountEligible(
        makeEligibleProduct({
          title: 'Trapano avvitatore a batteria',
          originalName: 'Trapano avvitatore',
          productGroup: 'EU',
          family: 'LP',
        })
      ),
      false
    );
  });

  it('syncBoxQuantityDiscounts crea i 2 DiscountAutomaticBasic con minimumRequirement e combinesWith corretti', async () => {
    const mutations: Array<{ query: string; variables: any }> = [];
    const eligible = makeEligibleProduct();
    const ineligible = makeEligibleProduct({
      sku: 'EXPENSIVE.01',
      price: 49.9,
      shopifyId: 'gid://shopify/Product/999',
    });

    const mockDeps = {
      isWritesEnabled: () => true,
      loadLookups: async () => ({
        brands: new Map([['EK', 'ELMARK']]),
        groups: new Map([['IL', 'ILLUMINAZIONE']]),
        families: new Map([['LA', 'LAMPADINE']]),
        categories: new Map([['TL', 'TUBI LED']]),
      }),
      prisma: {
        product: {
          findMany: async () => [eligible, ineligible],
        },
        shopifyBlacklistRule: {
          findUnique: async () => ({ brands: [], productGroups: [], families: [], categories: [], products: [] }),
        },
      },
      graphql: async (query: string, variables?: any) => {
        if (query.includes('collectionByHandle(')) {
          return { collectionByHandle: null } as any;
        }
        if (query.includes('collectionCreate(')) {
          return {
            collectionCreate: {
              collection: { id: 'gid://shopify/Collection/777', handle: 'sconto-scatola-quantita', title: 'Sconto Scatola Quantità' },
              userErrors: [],
            },
          } as any;
        }
        if (query.includes('getCollectionProducts')) {
          return { collection: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } as any;
        }
        if (query.includes('collectionAddProducts(')) {
          return { collectionAddProducts: { collection: { id: variables.id }, userErrors: [] } } as any;
        }
        if (query.includes('automaticDiscountNodes(')) {
          return { automaticDiscountNodes: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] } } as any;
        }
        if (query.includes('discountAutomaticBasicCreate(')) {
          mutations.push({ query, variables });
          const title = variables.automaticBasicDiscount.title;
          return {
            discountAutomaticBasicCreate: {
              automaticDiscountNode: {
                id: `gid://shopify/DiscountAutomaticNode/${mutations.length}`,
                automaticDiscount: { title },
              },
              userErrors: [],
            },
          } as any;
        }
        return {} as any;
      },
    };

    const res = await syncBoxQuantityDiscounts({ deps: mockDeps });
    assert.equal(res.eligibleCount, 1);
    assert.deepEqual(res.eligibleProductGids, ['gid://shopify/Product/12010579820808']);
    assert.equal(mutations.length, 2);

    const tier5 = mutations[0].variables.automaticBasicDiscount;
    assert.equal(tier5.title, 'Sconto Scatola 5+ pz (-10%)');
    assert.equal(tier5.minimumRequirement.quantity.greaterThanOrEqualToQuantity, '5');
    assert.deepEqual(tier5.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
    assert.equal(tier5.customerGets.value.percentage, 0.1);
    assert.deepEqual(tier5.customerGets.items.collections.add, [
      'gid://shopify/Collection/777',
    ]);

    const tier10 = mutations[1].variables.automaticBasicDiscount;
    assert.equal(tier10.title, 'Sconto Scatola 10+ pz (-18%)');
    assert.equal(tier10.minimumRequirement.quantity.greaterThanOrEqualToQuantity, '10');
    assert.deepEqual(tier10.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
    assert.equal(tier10.customerGets.value.percentage, 0.18);
  });

  it('syncSingleProduct in sync.ts scrive custom.sconto_box per prodotti idonei e lo omette altrimenti senza toccare handle', async () => {
    const productSetInputs: any[] = [];
    const svc = new ProductSyncService('RETAIL', {
      isWritesEnabled: () => true,
      loadLookups: async () => ({
        brands: new Map([['EK', 'ELMARK']]),
        groups: new Map([['IL', 'ILLUMINAZIONE']]),
        families: new Map([['LA', 'LAMPADINE']]),
        categories: new Map([['TL', 'TUBI LED']]),
      }),
      graphql: async (query: string, variables?: any) => {
        if (query.includes('locations(')) return { locations: { edges: [] } } as any;
        if (query.includes('publications(')) {
          return { publications: { edges: [{ node: { id: 'gid://shopify/Publication/1', name: 'Online Store' } }] } } as any;
        }
        if (query.includes('publishablePublish(')) return { publishablePublish: { userErrors: [] } } as any;
        if (query.includes('metafieldDefinitionCreate(')) {
          return { metafieldDefinitionCreate: { createdDefinition: { id: '1' }, userErrors: [] } } as any;
        }
        if (query.includes('productSet(')) {
          productSetInputs.push(variables.input);
          return {
            productSet: {
              product: {
                id: variables.input.id || 'gid://shopify/Product/12010579820808',
                handle: 'tubo-led-t5-20w-1149mm-6400k-ek-alta-efficienza',
              },
              userErrors: [],
            },
          } as any;
        }
        if (query.includes('product(id:')) {
          return { product: { media: { nodes: [] } } } as any;
        }
        return {} as any;
      },
      prisma: {
        product: { update: async () => ({}) },
        shopifyBlacklistRule: { findUnique: async () => null },
        shopifyCollection: { findMany: async () => [] },
        shopifyProductMapping: { findMany: async () => [], upsert: async () => ({}) },
        productMapping: { findMany: async () => [], upsert: async () => ({}) },
        elmarkProcessedProduct: { findMany: async () => [] },
      },
      variantPromoService: {
        getActivePromoPriceMapForSkus: async () => new Map(),
        computeEffectiveVariantPrice: (basePrice: number) => ({
          price: basePrice,
          priceStr: basePrice.toFixed(2),
          compareAtPrice: null,
          compareAtPriceStr: null,
          isPromoLocked: false,
          appliedLockId: undefined,
        }),
      },
    });

    const batchCtx = {
      lookups: {
        brands: new Map([['EK', 'ELMARK']]),
        groups: new Map([['IL', 'ILLUMINAZIONE']]),
        families: new Map([['LA', 'LAMPADINE']]),
        categories: new Map([['TL', 'TUBI LED']]),
      },
      blacklistCtx: {
        brands: new Set<string>(),
        groups: new Set<string>(),
        families: new Set<string>(),
        categories: new Set<string>(),
        skus: new Set<string>(),
      },
      collectionByHandle: new Map<string, string>(),
      mappingBySku: new Map<string, any>(),
      elmarkHtmlMap: new Map<string, string>(),
      elmarkBarcodeMap: new Map<string, string>(),
      activePromoLocks: new Map(),
    };

    await svc.syncSingleProduct(
      makeEligibleProduct(),
      new Map([['IL5157.99LED927', { id: 'gid://shopify/Product/12010579820808', status: 'ACTIVE' }]]),
      batchCtx
    );
    await svc.syncSingleProduct(
      makeEligibleProduct({ sku: 'INELIGIBLE.PRICE', price: 30 }),
      new Map([['INELIGIBLE.PRICE', { id: 'gid://shopify/Product/2', status: 'ACTIVE' }]]),
      batchCtx
    );

    assert.equal(productSetInputs.length, 2);
    assert.equal(productSetInputs[0].handle, undefined);
    const eligibleMf = productSetInputs[0].metafields.find(
      (m: any) => m.namespace === 'custom' && m.key === 'sconto_box'
    );
    assert.deepEqual(eligibleMf, {
      namespace: 'custom',
      key: 'sconto_box',
      value: '5:10,10:18',
      type: 'single_line_text_field',
    });

    const ineligibleMf = productSetInputs[1].metafields.find(
      (m: any) => m.namespace === 'custom' && m.key === 'sconto_box'
    );
    assert.equal(ineligibleMf, undefined);
  });
});
