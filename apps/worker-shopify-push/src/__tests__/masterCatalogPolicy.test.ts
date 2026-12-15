import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMasterTitlePrefix,
  buildMasterTags,
  buildShopifyWeightMeasurement,
  calculateTaxableWeightKg,
  isExcludedNonItCivilSeries,
  loadMasterCatalogDirectives,
  type MasterCatalogDirective,
} from '../catalog/masterCatalogPolicy.js';
import {
  buildMasterDiscountBasicInput,
  MASTER_KIT_DISCOUNT_SPECS,
} from '../promo/boxDiscountSync.js';
import { ProductSyncService } from '../sync.js';

describe('Master Catalogo 10.888 SKU (Piano Operativo 14/12/2026)', () => {
  it('calcola correttamente il peso tassabile ARC vs VAELK con fattore imballo 1.25x', () => {
    const arcKg = calculateTaxableWeightKg({
      grossWeight: 0.2,
      length: 10,
      width: 10,
      height: 20,
      priceList: 'ARC',
    });
    // 2000 * 1.25 / 3333 = 0.750 kg (> 0.2 kg)
    assert.equal(arcKg, 0.75);

    const vaelkHeavyVolKg = calculateTaxableWeightKg({
      grossWeight: 2.0,
      length: 30,
      width: 30,
      height: 30,
      priceList: 'VAELK',
    });
    // 27000 * 1.25 = 33750 cm3 > 16665 -> max(5.1, 33750 / 5000) = 6.75 kg
    assert.equal(vaelkHeavyVolKg, 6.75);
    assert.deepEqual(buildShopifyWeightMeasurement(vaelkHeavyVolKg), {
      weight: { value: 6.75, unit: 'KILOGRAMS' },
    });
  });

  it('prepone Prefisso_Titolo_Shopify senza duplicazioni', () => {
    assert.equal(
      applyMasterTitlePrefix('Strip LED 5m 24V', 'Bobina 5 Metri — '),
      'Bobina 5 Metri — Strip LED 5m 24V'
    );
    assert.equal(
      applyMasterTitlePrefix('Bobina 5 Metri — Strip LED 5m 24V', 'Bobina 5 Metri — '),
      'Bobina 5 Metri — Strip LED 5m 24V'
    );
  });

  it('syncSingleProduct applica DRAFT Serie Civile no-IT, lampadina ibrida (min_qty_kit) e peso measurement', async () => {
    const capturedInputs: any[] = [];
    const directives = new Map<string, MasterCatalogDirective>([
      [
        'ELM.PLACCA.NOIT',
        {
          sku: 'ELM.PLACCA.NOIT',
          statoOperativoFinale: 'DRAFT_ESCLUSO_SERIE_CIVILE_NO_IT',
          nUnitaVarianteShopify: 1,
          minQtyKitBaseMetafield: 1,
          prefissoTitoloShopify: '',
          nuovoPrezzoVarianteEur: 2.5,
          stockVendibileShopify: 100,
          multipackGoogleMerchant: null,
          pesoTassabileVarianteKg: 0.15,
          colloLungoOver120cm: false,
        },
      ],
      [
        'LED.LAMP.3PZ',
        {
          sku: 'LED.LAMP.3PZ',
          statoOperativoFinale: 'ACTIVE_LAMPADINA_KIT_BASE_PIU_SINGOLA',
          nUnitaVarianteShopify: 1,
          minQtyKitBaseMetafield: 3,
          prefissoTitoloShopify: '',
          nuovoPrezzoVarianteEur: 4.45,
          stockVendibileShopify: 45,
          multipackGoogleMerchant: 3,
          pesoTassabileVarianteKg: 0.25,
          colloLungoOver120cm: false,
        },
      ],
    ]);

    assert.equal(isExcludedNonItCivilSeries(directives.get('ELM.PLACCA.NOIT')), true);

    const mockPrisma: any = {
      product: { update: async () => ({}) },
      shopifyBlacklistRule: { findUnique: async () => null },
      shopifyCollection: { findMany: async () => [] },
      productMapping: { findFirst: async () => null, upsert: async () => ({}) },
      elmarkProcessedProduct: { findFirst: async () => null },
      shopifyVariantPromoLock: { findMany: async () => [] },
    };

    const mockGraphql: any = async (query: string, variables?: any) => {
      if (query.includes('locations(')) return { locations: { edges: [] } };
      if (query.includes('publications(')) return { publications: { edges: [] } };
      if (query.includes('metafieldDefinitions')) return { metafieldDefinitions: { edges: [] } };
      if (query.includes('productSet(')) {
        capturedInputs.push(variables.input);
        return {
          productSet: {
            product: {
              id: variables.input.id || 'gid://shopify/Product/1',
              handle: 'test-handle',
              variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/1', inventoryItem: { id: 'gid://shopify/InventoryItem/1' } } }] },
            },
            userErrors: [],
          },
        };
      }
      return {};
    };

    const service = new ProductSyncService('RETAIL', {
      prisma: mockPrisma,
      graphql: mockGraphql,
      isWritesEnabled: () => true,
      loadLookups: async () => ({
        brands: new Map([['EK', 'ELMARK']]),
        groups: new Map([['IL', 'ILLUMINAZIONE']]),
        families: new Map(),
        categories: new Map(),
      }),
      variantPromoService: {
        getEffectiveVariantPrice: async () => ({ price: '4.45', compareAtPrice: null }),
        getActivePromoPriceMapForSkus: async () => new Map(),
        computeEffectiveVariantPrice: (p: number) => ({ price: p.toFixed(2), compareAtPrice: null }),
      } as any,
      computeMediaHash: () => 'same-hash',
      masterDirectives: directives,
    });

    // 1. Placca ELMARK non-IT -> forzata a DRAFT
    const resDraft = await service.syncSingleProduct(
      {
        id: '1',
        sku: 'ELM.PLACCA.NOIT',
        title: 'Placca ELMARK 1M',
        brand: 'EK',
        productGroup: 'IL',
        price: 2.5,
        stock: 100,
        stockEk: 0,
        shopifyId: 'gid://shopify/Product/101',
        imageUrl: 'https://example.com/a.jpg',
        imageUrls: ['https://example.com/a.jpg'],
      },
      new Map([['ELM.PLACCA.NOIT', { id: 'gid://shopify/Product/101', status: 'ACTIVE' }]])
    );
    assert.equal(resDraft.status, 'DRAFT');

    // 2. Lampadina Ibrida -> ACTIVE con custom.min_qty_kit=3, multipack=3 e measurement.weight=0.25kg
    const resLamp = await service.syncSingleProduct(
      {
        id: '2',
        sku: 'LED.LAMP.3PZ',
        title: 'Lampadina LED E27 12W',
        brand: 'EK',
        productGroup: 'IL',
        price: 4.45,
        stock: 0,
        stockEk: 45,
        shopifyId: 'gid://shopify/Product/102',
        imageUrl: 'https://example.com/b.jpg',
        imageUrls: ['https://example.com/b.jpg'],
      },
      new Map([['LED.LAMP.3PZ', { id: 'gid://shopify/Product/102', status: 'ACTIVE' }]])
    );
    assert.equal(resLamp.status, 'ACTIVE');
    const lampInput = capturedInputs[1];
    assert.deepEqual(lampInput.variants[0].inventoryItem.measurement, {
      weight: { value: 0.25, unit: 'KILOGRAMS' },
    });
    const minQtyMeta = lampInput.metafields.find((m: any) => m.namespace === 'custom' && m.key === 'min_qty_kit');
    const multipackMeta = lampInput.metafields.find((m: any) => m.namespace === 'mm-google-shopping' && m.key === 'multipack');
    assert.equal(minQtyMeta?.value, '3');
    assert.equal(minQtyMeta?.type, 'number_integer');
    assert.equal(multipackMeta?.value, '3');
  });

  it('MASTER_KIT_DISCOUNT_SPECS include soglie valore per Lampadine Ibride e anti-cumulo', () => {
    const lamp20 = MASTER_KIT_DISCOUNT_SPECS.find((s) => s.key === 'KIT_LAMPADINE_20')!;
    const input = buildMasterDiscountBasicInput(lamp20, 'gid://shopify/Collection/999', '2026-12-14T22:00:00Z');
    assert.deepEqual(input.minimumRequirement, { subtotal: { greaterThanOrEqualToSubtotal: '20.00' } });
    assert.equal(input.customerGets.value.percentage, 0.08);
    assert.deepEqual(input.combinesWith, { productDiscounts: false, orderDiscounts: false, shippingDiscounts: true });
  });

  it('loadMasterCatalogDirectives carica automaticamente tutti i 10.888 SKU con 0 pesi mancanti', () => {
    const map = loadMasterCatalogDirectives();
    assert.equal(map.size, 10888);
    let draftCount = 0;
    let lampCount = 0;
    let over120Count = 0;
    let zeroWeightCount = 0;
    for (const d of map.values()) {
      if (d.statoOperativoFinale === 'DRAFT_ESCLUSO_SERIE_CIVILE_NO_IT') draftCount++;
      if (d.statoOperativoFinale === 'ACTIVE_LAMPADINA_KIT_BASE_PIU_SINGOLA') lampCount++;
      if (d.colloLungoOver120cm) over120Count++;
      if (!(d.pesoTassabileVarianteKg > 0)) zeroWeightCount++;
    }
    assert.equal(draftCount, 667);
    assert.equal(lampCount, 368);
    assert.equal(over120Count, 288);
    assert.equal(zeroWeightCount, 0);
    const sample = map.get('CA1.KOSH001')!;
    assert.deepEqual(buildMasterTags(sample), ['master_fascia:1B_SINGOLO_SOTTO_10_MIX_REPARTO']);
  });
});
