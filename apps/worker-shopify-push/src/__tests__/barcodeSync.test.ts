import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeValidGtin,
  extractValidGtinFromText,
  pickPreferredUnitGtin,
  VariantPromoPriceService,
} from '@archelia/shopify';
import { ProductSyncService } from '../sync.js';

describe('GS1 Modulo-10 Validation & Shopify Barcode Sync', () => {
  it('accetta EAN-13, EAN-8, UPC-A e GTIN-14 validi con cifra di controllo GS1 corretta', () => {
    assert.equal(sanitizeValidGtin('3800131253040'), '3800131253040'); // Solis 8kW EAN-13
    assert.equal(sanitizeValidGtin('6920075778045'), '6920075778045'); // Sonoff NSPanel Pro EAN-13
    assert.equal(sanitizeValidGtin(' 8053-3404 77195 '), '8053340477195'); // con spazi e trattini
    assert.equal(sanitizeValidGtin('40170725'), '40170725'); // EAN-8 valido
    assert.equal(sanitizeValidGtin('036000291452'), '036000291452'); // UPC-A valido
    assert.equal(sanitizeValidGtin('10614141000415'), '10614141000415'); // GTIN-14 valido
  });

  it('rifiuta SKU interni, zeri fittizi, prefissi GS1 interni 200-299 e check digit errati restituendo null', () => {
    assert.equal(sanitizeValidGtin(null), null);
    assert.equal(sanitizeValidGtin(''), null);
    assert.equal(sanitizeValidGtin('EA75.NSPANEL86PB'), null); // SKU interno
    assert.equal(sanitizeValidGtin('0000000000000'), null); // tutti zeri
    assert.equal(sanitizeValidGtin('2001234567893'), null); // prefisso interno 200-299 (anche con check digit 3 valido)
    assert.equal(sanitizeValidGtin('3800131253049'), null); // check digit errato (atteso 0)
    assert.equal(sanitizeValidGtin('1234567'), null); // lunghezza non standard GS1
  });

  it('dà priorità all unità di vendita singola (1 pz / PZ / PCS) rispetto a master carton', () => {
    const chosen = pickPreferredUnitGtin(
      [
        { barcode: '3800131236418', uom: 'CF' },
        { barcode: '3800131253040', uom: 'PZ' },
      ],
      'PZ',
      'CF'
    );
    assert.equal(chosen, '3800131253040');
    assert.equal(extractValidGtinFromText('Marca: V-TAC; EAN: 8053340477195; Potenza: 20W'), '8053340477195');
  });

  it('syncSingleProduct invia barcode validato su productSet e null se mancante/invalido', async () => {
    const calls: Array<{ query: string; variables: any }> = [];
    const svc = new ProductSyncService('RETAIL', {
      isWritesEnabled: () => true,
      graphql: async (query: string, variables?: any) => {
        calls.push({ query, variables });
        if (query.includes('locations(')) return { locations: { edges: [] } } as any;
        if (query.includes('publications(')) return { publications: { edges: [] } } as any;
        if (query.includes('productSet(')) {
          return { productSet: { product: { id: 'gid://shopify/Product/999', handle: 'test' }, userErrors: [] } } as any;
        }
        if (query.includes('ProductMedia(')) return { product: { media: { edges: [] } } } as any;
        if (query.includes('ProductCreateMedia(')) return { productCreateMedia: { media: [], mediaUserErrors: [] } } as any;
        return {} as any;
      },
      prisma: {
        product: { update: async () => ({}) },
        productMapping: { upsert: async (args: any) => args.create },
      },
      loadLookups: async () => ({
        brands: new Map([['EK', 'ELMARK']]),
        groups: new Map([['EL', "ELETTRICITA'"]]),
        families: new Map(),
        categories: new Map(),
      }),
    });

    await svc.syncSingleProduct(
      {
        id: 'p1',
        sku: 'E440.423003',
        barcode: '3800131253040',
        title: 'Inverter Solis',
        brand: 'EK',
        productGroup: 'EL',
        price: 100,
        stock: 5,
        imageUrl: 'https://res.cloudinary.com/dikvomlhu/image/upload/test.webp',
      },
      new Map()
    );

    const setCall1 = calls.find((c) => c.query.includes('productSet('));
    assert.ok(setCall1);
    assert.equal(setCall1.variables.input.variants[0].barcode, '3800131253040');

    calls.length = 0;
    await svc.syncSingleProduct(
      {
        id: 'p2',
        sku: 'U43.KO133',
        barcode: 'U43.KO133', // SKU sporco dentro barcode -> deve diventare null!
        title: 'Chiave Kombo',
        brand: 'KO',
        productGroup: 'UT',
        price: 10,
        stock: 3,
        imageUrl: 'https://res.cloudinary.com/dikvomlhu/image/upload/test2.webp',
      },
      new Map()
    );

    const setCall2 = calls.find((c) => c.query.includes('productSet('));
    assert.ok(setCall2);
    assert.equal(setCall2.variables.input.variants[0].barcode, null);
  });

  it('syncVariantBarcodes aggiorna solo barcode senza MAI toccare price o compareAtPrice (promo lock safe)', async () => {
    const bulkVars: any[] = [];
    const svc = new ProductSyncService('RETAIL', {
      isWritesEnabled: () => true,
      graphql: async (query: string, variables?: any) => {
        if (query.includes('products(first: 250')) {
          return {
            products: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'gid://shopify/Product/111',
                  status: 'ACTIVE',
                  variants: {
                    nodes: [
                      {
                        id: 'gid://shopify/ProductVariant/222',
                        sku: 'E440.423003',
                        barcode: null,
                        price: '79.90',
                        compareAtPrice: '99.90',
                      },
                    ],
                  },
                },
              ],
            },
          } as any;
        }
        if (query.includes('BarcodeBulkBatch')) {
          bulkVars.push(variables);
          return { b_0: { productVariants: [{ id: 'gid://shopify/ProductVariant/222', barcode: '3800131253040' }], userErrors: [] } } as any;
        }
        return {} as any;
      },
      prisma: {
        product: {
          findMany: async () => [
            { id: '1', sku: 'E440.423003', barcode: '3800131253040', priceList: 'VAELK', brand: 'SOLI' },
          ],
        },
        elmarkProcessedProduct: { findMany: async () => [] },
        productMapping: { upsert: async () => ({}) },
      },
    });

    const res = await svc.syncVariantBarcodes();
    assert.equal(res.updated, 1);
    assert.equal(bulkVars.length, 1);
    const sentVariant = bulkVars[0].vars_0[0];
    assert.deepEqual(sentVariant, {
      id: 'gid://shopify/ProductVariant/222',
      barcode: '3800131253040',
    });
    assert.equal('price' in sentVariant, false);
    assert.equal('compareAtPrice' in sentVariant, false);
  });

  it('VariantPromoPriceService non invia mai barcode: null durante attivazione/ripristino promo lock', async () => {
    const promoPayloads: any[] = [];
    const promoSvc = new VariantPromoPriceService({
      isWritesEnabled: () => true,
      now: () => new Date('2026-12-04T15:00:00Z'),
      graphql: async (query: string, variables?: any) => {
        if (query.includes('GetProductVariants')) {
          return {
            product: {
              variants: {
                edges: [{ node: { id: 'gid://shopify/ProductVariant/222', sku: 'E440.423003', price: '100.00', compareAtPrice: null } }],
              },
            },
          } as any;
        }
        if (query.includes('productVariantsBulkUpdate')) {
          promoPayloads.push(variables);
          return { productVariantsBulkUpdate: { userErrors: [] } } as any;
        }
        return {} as any;
      },
      prisma: {
        product: {
          findMany: async () => [{ id: '1', sku: 'E440.423003', price: 100, shopifyId: 'gid://shopify/Product/111', shopifyStatus: 'ACTIVE' }],
        },
        shopifyVariantPromoLock: {
          findMany: async () => [],
          create: async ({ data }: any) => ({ id: 'lock1', ...data }),
          update: async ({ data }: any) => ({ id: 'lock1', ...data }),
        },
      },
    });

    await promoSvc.scheduleOrActivateMultiDayVariantPromo({
      metaobjectId: 'gid://shopify/Metaobject/555',
      promoTitle: 'Test Promo',
      discountType: 'PERCENTAGE',
      discountValue: 20,
      startsAt: new Date('2026-12-04T14:00:00Z'),
      endsAt: new Date('2026-12-10T14:00:00Z'),
      targetSkus: ['E440.423003'],
    });

    assert.equal(promoPayloads.length, 1);
    const vInput = promoPayloads[0].variants[0];
    assert.equal('barcode' in vInput, false);
  });
});
