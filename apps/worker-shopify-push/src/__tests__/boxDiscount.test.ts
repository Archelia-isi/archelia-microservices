import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  KIT_SMART_COLLECTIONS,
  KIT_DISCOUNT_TIERS,
  KIT_COMBINES_WITH,
  syncKitQuantityDiscounts,
} from '../promo/boxDiscountSync.js';
import { ProductSyncService } from '../sync.js';

describe('Kit Risparmio Quantità per Fasce Prezzo (Smart Collections)', () => {
  it('definisce esattamente i 7 tier sulle 3 Smart Collections con combinesWith anti-cumulo', () => {
    assert.equal(KIT_DISCOUNT_TIERS.length, 7);
    assert.deepEqual(KIT_COMBINES_WITH, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
    const upTo5 = KIT_DISCOUNT_TIERS.filter((t) => t.collectionId === KIT_SMART_COLLECTIONS.UP_TO_5);
    const from5To10 = KIT_DISCOUNT_TIERS.filter((t) => t.collectionId === KIT_SMART_COLLECTIONS.FROM_5_TO_10);
    const from10To20 = KIT_DISCOUNT_TIERS.filter((t) => t.collectionId === KIT_SMART_COLLECTIONS.FROM_10_TO_20);
    assert.equal(upTo5.length, 3);
    assert.equal(from5To10.length, 2);
    assert.equal(from10To20.length, 2);
  });

  it('syncKitQuantityDiscounts crea i tier mancanti con minimumRequirement e combinesWith anti-cumulo', async () => {
    const mutations: Array<{ query: string; variables: any }> = [];
    let seq = 1;
    const res = await syncKitQuantityDiscounts({
      deps: {
        isWritesEnabled: () => true,
        graphql: (async (query: string, variables?: any) => {
          mutations.push({ query, variables });
          if (query.includes('discountNodes')) {
            return { discountNodes: { edges: [] } };
          }
          return {
            discountAutomaticBasicCreate: {
              automaticDiscountNode: { id: `gid://shopify/DiscountAutomaticNode/${seq++}` },
              userErrors: [],
            },
          };
        }) as any,
      },
    });

    assert.equal(res.dryRun, false);
    assert.equal(res.tiers.length, 7);
    const creates = mutations.filter((m) => m.query.includes('discountAutomaticBasicCreate'));
    assert.equal(creates.length, 7);
    assert.deepEqual(creates[0].variables.automaticBasicDiscount.combinesWith, KIT_COMBINES_WITH);
    assert.equal(creates[2].variables.automaticBasicDiscount.minimumRequirement.quantity.greaterThanOrEqualToQuantity, '15');
    assert.equal(creates[2].variables.automaticBasicDiscount.customerGets.value.percentage, 0.20);
  });

  it('syncSingleProduct non scrive più custom.sconto_box in automatico (resta solo override manuale)', async () => {
    const capturedInputs: any[] = [];
    const prod = {
      id: 'prod_kit_1',
      sku: 'IL5157.99LED927',
      title: 'Tubo LED T5 20W 1149mm 6400K EK',
      originalName: 'Tubo LED T5 20W',
      description: 'Tubo LED alta efficienza',
      technicalDesc: '20W 6400K',
      price: 9.42,
      compareAtPrice: null,
      stock: 0,
      stockEk: 1105,
      brand: 'EK',
      productGroup: 'IL',
      family: 'LA',
      category: 'TL',
      unit: 'PZ',
      priceList: 'B2C',
      zucchettiCode: 'Z1',
      barcode: null,
      isFlashPromoLock: false,
      publishedOnWeb: true,
      imageUrl: 'https://elmarkstore.eu/img/tubo.jpg',
      imageUrls: ['https://elmarkstore.eu/img/tubo.jpg'],
      shopifyId: 'gid://shopify/Product/12010579820808',
      shopifyHandle: 'tubo-led-t5-20w-1149mm-6400k-ek-alta-efficienza',
      shopifyStatus: 'ACTIVE',
      mapping: {
        shopifyProductId: 'gid://shopify/Product/12010579820808',
        shopifyVariantId: 'gid://shopify/ProductVariant/999',
        lastDataHash: 'stale-hash',
        lastSyncedImageHash: 'same-img-hash',
      },
    };

    const mockPrisma: any = {
      product: { findMany: async () => [prod], update: async () => prod },
      shopifyBlacklistRule: { findUnique: async () => null },
      shopifyCollection: { findMany: async () => [] },
      productMapping: { findMany: async () => [], findFirst: async () => null, upsert: async () => ({}) },
      elmarkProcessedProduct: { findMany: async () => [], findFirst: async () => null },
      shopifyVariantPromoLock: { findMany: async () => [] },
    };
    const mockShopifyGraphQL: any = async (query: string, variables?: any) => {
      if (query.includes('locations(')) return { locations: { edges: [] } };
      if (query.includes('productSet')) {
        capturedInputs.push(variables.input);
        return {
          productSet: {
            product: {
              id: prod.shopifyId,
              handle: prod.shopifyHandle,
              variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/999' } }] },
            },
            userErrors: [],
          },
        };
      }
      if (query.includes('metafieldDefinitions')) {
        return { metafieldDefinitions: { edges: [] } };
      }
      if (query.includes('publications')) {
        return { publications: { edges: [] } };
      }
      return {};
    };

    const service = new ProductSyncService('RETAIL', {
      prisma: mockPrisma,
      graphql: mockShopifyGraphQL,
      isWritesEnabled: () => true,
      loadLookups: async () => ({
        brands: new Map([['EK', 'ELMARK']]),
        groups: new Map([['IL', 'ILLUMINAZIONE']]),
        families: new Map([['LA', 'LAMPADINE']]),
        categories: new Map([['TL', 'TUBI LED']]),
      }),
      variantPromoService: {
        getEffectiveVariantPrice: async () => ({ price: '9.42', compareAtPrice: null }),
        getActivePromoPriceMapForSkus: async () => new Map(),
        computeEffectiveVariantPrice: () => ({ price: '9.42', compareAtPrice: null }),
      } as any,
      computeMediaHash: () => 'same-img-hash',
    });

    await service.syncSingleProduct(
      prod,
      new Map([[prod.sku, { id: prod.shopifyId, status: 'ACTIVE' }]])
    );
    assert.equal(capturedInputs.length, 1);
    const scontoBoxMeta = (capturedInputs[0].metafields || []).find(
      (m: any) => m.namespace === 'custom' && m.key === 'sconto_box'
    );
    assert.equal(scontoBoxMeta, undefined);
  });
});
