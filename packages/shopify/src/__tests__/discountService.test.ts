import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { logger, redis } from '@archelia/core';
import {
  ShopifyDiscountService,
  shopifyDiscountService,
  type ShopifyGraphQLPoster,
} from '../promo/DiscountService.js';

// Evita che il logger apra una connessione Redis live durante gli unit test (lazyConnect resta 'wait')
const originalRedisPublish = redis.publish.bind(redis);
(redis as any).publish = async () => 0;

after(async () => {
  (redis as any).publish = originalRedisPublish;
  if (typeof (logger as any).flush === 'function') {
    (logger as any).flush();
  }
  // Unref dei socket/worker idle aperti a top-level da @archelia/core (BullMQ + pino-pretty) senza causare 'Connection is closed'
  setImmediate(() => {
    const handles: any[] = (process as any)._getActiveHandles?.() ?? [];
    for (const h of handles) {
      if (h && typeof h.unref === 'function') {
        h.unref();
      }
    }
  }).unref();
});

interface RecordedCall {
  path: string;
  query: string;
  variables: Record<string, any>;
}

function createMockClient(
  handler: (call: RecordedCall, callIndex: number) => any
): { client: ShopifyGraphQLPoster; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const client: ShopifyGraphQLPoster = {
    async post<T = unknown>(path: string, data: unknown): Promise<T> {
      const payload = data as { query: string; variables?: Record<string, any> };
      const call: RecordedCall = {
        path,
        query: payload.query,
        variables: payload.variables ?? {},
      };
      calls.push(call);
      return handler(call, calls.length - 1) as T;
    },
  };
  return { client, calls };
}

describe('ShopifyDiscountService — Intervento 1: combinesWith & Sconto Percentuale / Fisso', () => {
  it('createAutomaticBasicDiscount invia di default combinesWith anti-cumulo { productDiscounts: false, orderDiscounts: false, shippingDiscounts: true } e formatta correttamente [ID:xxxx]', async () => {
    const { client, calls } = createMockClient(() => ({
      data: {
        discountAutomaticBasicCreate: {
          automaticDiscountNode: {
            id: 'gid://shopify/DiscountAutomaticNode/101',
            automaticDiscount: { title: 'Flash Trapano [ID:9988]' },
          },
          userErrors: [],
        },
      },
    }));

    const svc = new ShopifyDiscountService(client, () => true);
    const id = await svc.createAutomaticBasicDiscount({
      title: 'Flash Trapano',
      metaobjectId: 'gid://shopify/Metaobject/9988',
      startsAt: '2026-12-04T10:00:00+01:00',
      endsAt: '2026-12-04T11:00:00+01:00',
      percentage: 0.2,
      productGids: ['gid://shopify/Product/111', 'gid://shopify/Product/222'],
    });

    assert.equal(id, 'gid://shopify/DiscountAutomaticNode/101');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/graphql.json');
    assert.match(calls[0].query, /discountAutomaticBasicCreate/);

    const input = calls[0].variables.automaticBasicDiscount;
    assert.equal(input.title, 'Flash Trapano [ID:9988]');
    assert.deepEqual(input.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
    assert.deepEqual(input.customerGets, {
      value: { percentage: 0.2 },
      items: { products: { productsToAdd: ['gid://shopify/Product/111', 'gid://shopify/Product/222'] } },
    });
  });

  it('supporta discountAmount / fixedAmount serializzando sempre amount a 2 cifre decimali ("10.00") e appliesOnEachItem default true (sovrascrivibile a false)', async () => {
    const { client, calls } = createMockClient((_, idx) => ({
      data:
        idx === 0
          ? {
              discountAutomaticBasicCreate: {
                automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/202' },
                userErrors: [],
              },
            }
          : {
              discountCodeBasicCreate: {
                codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/303' },
                userErrors: [],
              },
            },
    }));

    const svc = new ShopifyDiscountService(client, () => true);

    // 1. AutomaticBasic con fixedAmount numerico intero -> "10.00" e appliesOnEachItem: true
    await svc.createAutomaticBasicDiscount({
      title: 'Taglio 10 Euro',
      metaobjectId: 'gid://shopify/Metaobject/555',
      startsAt: '2026-12-05T00:00:00Z',
      fixedAmount: 10,
      collectionGids: ['gid://shopify/Collection/77'],
    });

    const autoInput = calls[0].variables.automaticBasicDiscount;
    assert.deepEqual(autoInput.customerGets.value, {
      discountAmount: {
        amount: '10.00',
        appliesOnEachItem: true,
      },
    });
    assert.deepEqual(autoInput.customerGets.items, {
      collections: { add: ['gid://shopify/Collection/77'] },
    });

    // 2. CodeBasic con discountAmount oggetto e appliesOnEachItem: false (sconto ordine) + nonCombinable: true
    await svc.createCodeBasicDiscount({
      title: 'Buono Ordine Esclusivo',
      metaobjectId: 'gid://shopify/Metaobject/556',
      code: 'ESCLUSIVO15',
      startsAt: '2026-12-05T00:00:00Z',
      discountAmount: { amount: 15.5, appliesOnEachItem: false },
      nonCombinable: true,
    });

    const codeInput = calls[1].variables.basicCodeDiscount;
    assert.equal(codeInput.code, 'ESCLUSIVO15');
    assert.deepEqual(codeInput.customerGets.value, {
      discountAmount: {
        amount: '15.50',
        appliesOnEachItem: false,
      },
    });
    assert.deepEqual(codeInput.customerGets.items, { all: true });
    assert.deepEqual(codeInput.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: false,
    });
  });

  it('createAutomaticFreeShipping e updateAutomaticFreeShipping inviano esattamente { productDiscounts: true, orderDiscounts: true } senza shippingDiscounts', async () => {
    const { client, calls } = createMockClient((_, idx) => ({
      data:
        idx === 0
          ? {
              discountAutomaticFreeShippingCreate: {
                automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/404' },
                userErrors: [],
              },
            }
          : {
              discountAutomaticFreeShippingUpdate: {
                automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/404' },
                userErrors: [],
              },
            },
    }));

    const svc = new ShopifyDiscountService(client, () => true);

    const shipId = await svc.createAutomaticFreeShipping({
      title: 'Spedizione Gratis Natale',
      metaobjectId: 'gid://shopify/Metaobject/700',
      startsAt: '2026-12-04T00:00:00Z',
      endsAt: '2026-12-25T23:59:59Z',
    });
    assert.equal(shipId, 'gid://shopify/DiscountAutomaticNode/404');

    const createCw = calls[0].variables.freeShippingAutomaticDiscount.combinesWith;
    assert.deepEqual(createCw, {
      productDiscounts: true,
      orderDiscounts: true,
    });
    assert.equal('shippingDiscounts' in createCw, false);

    await svc.updateAutomaticFreeShipping(shipId, {
      endsAt: '2026-12-31T23:59:59Z',
    });

    const updateCw = calls[1].variables.freeShippingAutomaticDiscount.combinesWith;
    assert.deepEqual(updateCw, {
      productDiscounts: true,
      orderDiscounts: true,
    });
    assert.equal('shippingDiscounts' in updateCw, false);
  });

  it('formatTitle non tronca mai il suffisso [ID:xxxx] su titoli lunghi e non lo duplica in update', async () => {
    const { client, calls } = createMockClient(() => ({
      data: {
        discountAutomaticBasicCreate: {
          automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/909' },
          userErrors: [],
        },
      },
    }));

    const svc = new ShopifyDiscountService(client, () => true);
    const longTitle = 'A'.repeat(300);
    await svc.createAutomaticBasicDiscount({
      title: longTitle,
      metaobjectId: 'gid://shopify/Metaobject/123456789',
      startsAt: '2026-12-04T00:00:00Z',
      percentage: 0.1,
    });

    const sentTitle: string = calls[0].variables.automaticBasicDiscount.title;
    assert.ok(sentTitle.length <= 255);
    assert.ok(sentTitle.endsWith(' [ID:123456789]'));
  });
});

describe('ShopifyDiscountService — Intervento 3: BXGY ("Compra X Ottieni Y" & Vault Premi)', () => {
  it('createAutomaticBxgyDiscount senza percentage esplicito usa 1.0 (100% omaggio gratuito) e combinesWith anti-cumulo default', async () => {
    const { client, calls } = createMockClient(() => ({
      data: {
        discountAutomaticBxgyCreate: {
          automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/501' },
          userErrors: [],
        },
      },
    }));

    const svc = new ShopifyDiscountService(client, () => true);
    const bxgyId = await svc.createAutomaticBxgyDiscount({
      title: 'Compra Trapano Ricevi Punta Omaggio',
      metaobjectId: 'gid://shopify/Metaobject/8811',
      startsAt: '2026-12-04T00:00:00Z',
      endsAt: '2026-12-15T23:59:59Z',
      buyProductGids: ['gid://shopify/Product/1001'],
      getFreeProductGids: ['gid://shopify/Product/2002'],
    });

    assert.equal(bxgyId, 'gid://shopify/DiscountAutomaticNode/501');
    const bxgyInput = calls[0].variables.automaticBxgyDiscount;

    assert.deepEqual(bxgyInput.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
    assert.deepEqual(bxgyInput.customerBuys, {
      value: { quantity: '1' },
      items: { products: { productsToAdd: ['gid://shopify/Product/1001'] } },
    });
    assert.deepEqual(bxgyInput.customerGets, {
      value: {
        discountOnQuantity: {
          quantity: '1',
          effect: { percentage: 1.0 },
        },
      },
      items: { products: { productsToAdd: ['gid://shopify/Product/2002'] } },
    });
    assert.equal(bxgyInput.usesPerOrderLimit, '1');
  });

  it('createAutomaticBxgyDiscount supporta buyCollectionGids, buyMinQuantity, getQuantity, usesPerOrderLimit e percentage custom (es. 0.5)', async () => {
    const { client, calls } = createMockClient(() => ({
      data: {
        discountAutomaticBxgyCreate: {
          automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/502' },
          userErrors: [],
        },
      },
    }));

    const svc = new ShopifyDiscountService(client, () => true);
    await svc.createAutomaticBxgyDiscount({
      title: 'Prendi 2 Paghi il 3° al 50%',
      metaobjectId: 'gid://shopify/Metaobject/8812',
      startsAt: '2026-12-04T00:00:00Z',
      buyCollectionGids: ['gid://shopify/Collection/300'],
      buyMinQuantity: 2,
      getFreeProductGids: ['gid://shopify/Product/400'],
      getQuantity: 1,
      percentage: 0.5,
      usesPerOrderLimit: 3,
      combinesWith: { shippingDiscounts: false },
    });

    const bxgyInput = calls[0].variables.automaticBxgyDiscount;
    assert.deepEqual(bxgyInput.customerBuys, {
      value: { quantity: '2' },
      items: { collections: { add: ['gid://shopify/Collection/300'] } },
    });
    assert.deepEqual(bxgyInput.customerGets.value, {
      discountOnQuantity: {
        quantity: '1',
        effect: { percentage: 0.5 },
      },
    });
    assert.equal(bxgyInput.usesPerOrderLimit, '3');
    assert.deepEqual(bxgyInput.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: false,
    });
  });

  it('rifiuta createAutomaticBxgyDiscount se mancano buyProductGids/buyCollectionGids o getFreeProductGids', async () => {
    const { client } = createMockClient(() => ({ data: {} }));
    const svc = new ShopifyDiscountService(client, () => true);

    await assert.rejects(
      () =>
        svc.createAutomaticBxgyDiscount({
          title: 'BXGY Senza Target',
          metaobjectId: '1',
          startsAt: '2026-12-04T00:00:00Z',
          buyCollectionGids: ['   '],
          getFreeProductGids: ['gid://shopify/Product/1'],
        }),
      /buyProductGids o buyCollectionGids/
    );

    await assert.rejects(
      () =>
        svc.createAutomaticBxgyDiscount({
          title: 'BXGY Senza Regalo',
          metaobjectId: '1',
          startsAt: '2026-12-04T00:00:00Z',
          buyProductGids: ['gid://shopify/Product/1'],
          getFreeProductGids: [],
        }),
      /getFreeProductGids/
    );
  });
});

describe('ShopifyDiscountService — Mutation Update & alignActiveDiscountsCombinesWith()', () => {
  it('updateAutomaticBasicDiscount, updateAutomaticBxgyDiscount e updateCodeBasicDiscount inviano combinesWith anti-cumulo di default e gestiscono update parziali/completi', async () => {
    const { client, calls } = createMockClient((_, idx) => {
      if (idx === 0) {
        return {
          data: {
            discountAutomaticBasicUpdate: {
              automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/1' },
              userErrors: [],
            },
          },
        };
      }
      if (idx === 1) {
        return {
          data: {
            discountAutomaticBxgyUpdate: {
              automaticDiscountNode: { id: 'gid://shopify/DiscountAutomaticNode/2' },
              userErrors: [],
            },
          },
        };
      }
      return {
        data: {
          discountCodeBasicUpdate: {
            codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/3' },
            userErrors: [],
          },
        },
      };
    });

    const svc = new ShopifyDiscountService(client, () => true);

    // 1. Update parziale solo combinesWith
    await svc.updateAutomaticBasicDiscount('gid://shopify/DiscountAutomaticNode/1');
    assert.deepEqual(calls[0].variables, {
      id: 'gid://shopify/DiscountAutomaticNode/1',
      automaticBasicDiscount: {
        combinesWith: {
          productDiscounts: false,
          orderDiscounts: false,
          shippingDiscounts: true,
        },
      },
    });

    // 2. Update completo BXGY
    await svc.updateAutomaticBxgyDiscount('gid://shopify/DiscountAutomaticNode/2', {
      title: 'BXGY Aggiornato [ID:77]',
      metaobjectId: 'gid://shopify/Metaobject/77',
      buyMinQuantity: 3,
      buyProductGids: ['gid://shopify/Product/10'],
      removeBuyProductGids: ['gid://shopify/Product/9'],
      getFreeProductGids: ['gid://shopify/Product/20'],
      percentage: 1.0,
      usesPerOrderLimit: 2,
      endsAt: null,
    });
    const bxgyUpd = calls[1].variables.automaticBxgyDiscount;
    assert.equal(bxgyUpd.title, 'BXGY Aggiornato [ID:77]');
    assert.equal(bxgyUpd.endsAt, null);
    assert.equal(bxgyUpd.usesPerOrderLimit, '2');
    assert.deepEqual(bxgyUpd.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
    assert.deepEqual(bxgyUpd.customerBuys, {
      value: { quantity: '3' },
      items: {
        products: {
          productsToAdd: ['gid://shopify/Product/10'],
          productsToRemove: ['gid://shopify/Product/9'],
        },
      },
    });

    // 3. Update CodeBasic
    await svc.updateCodeBasicDiscount('gid://shopify/DiscountCodeNode/3', {
      code: 'NUOVOCODICE',
      fixedAmount: '25',
    });
    const codeUpd = calls[2].variables.basicCodeDiscount;
    assert.equal(codeUpd.code, 'NUOVOCODICE');
    assert.deepEqual(codeUpd.customerGets.value, {
      discountAmount: { amount: '25.00', appliesOnEachItem: true },
    });
    assert.deepEqual(codeUpd.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
  });

  it('alignActiveDiscountsCombinesWith pagina i nodi, salta quelli già allineati e aggiorna Basic, BXGY e FreeShipping', async () => {
    const { client, calls } = createMockClient((call) => {
      if (call.query.includes('ListActiveAutomaticDiscounts')) {
        if (!call.variables.cursor) {
          return {
            data: {
              discountNodes: {
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/DiscountAutomaticNode/basic-unaligned',
                      discount: {
                        __typename: 'DiscountAutomaticBasic',
                        title: 'Flash [ID:10]',
                        status: 'ACTIVE',
                        combinesWith: {
                          productDiscounts: false,
                          orderDiscounts: false,
                          shippingDiscounts: false,
                        },
                      },
                    },
                  },
                  {
                    node: {
                      id: 'gid://shopify/DiscountAutomaticNode/basic-already-ok',
                      discount: {
                        __typename: 'DiscountAutomaticBasic',
                        title: 'Daily [ID:11]',
                        status: 'ACTIVE',
                        combinesWith: {
                          productDiscounts: false,
                          orderDiscounts: false,
                          shippingDiscounts: true,
                        },
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        return {
          data: {
            discountNodes: {
              pageInfo: { hasNextPage: false, endCursor: null },
              edges: [
                {
                  node: {
                    id: 'gid://shopify/DiscountAutomaticNode/bxgy-unaligned',
                    discount: {
                      __typename: 'DiscountAutomaticBxgy',
                      title: 'Vault [ID:12]',
                      status: 'ACTIVE',
                      combinesWith: {
                        productDiscounts: true,
                        orderDiscounts: false,
                        shippingDiscounts: true,
                      },
                    },
                  },
                },
                {
                  node: {
                    id: 'gid://shopify/DiscountAutomaticNode/ship-unaligned',
                    discount: {
                      __typename: 'DiscountAutomaticFreeShipping',
                      title: 'Spedizione [ID:13]',
                      status: 'SCHEDULED',
                      combinesWith: {
                        productDiscounts: false,
                        orderDiscounts: true,
                        shippingDiscounts: false,
                      },
                    },
                  },
                },
                {
                  node: {
                    id: 'gid://shopify/DiscountCodeNode/code-skip',
                    discount: {
                      __typename: 'DiscountCodeBasic',
                      title: 'Coupon [ID:14]',
                    },
                  },
                },
              ],
            },
          },
        };
      }

      if (call.query.includes('discountAutomaticBasicUpdate')) {
        return {
          data: {
            discountAutomaticBasicUpdate: {
              automaticDiscountNode: { id: call.variables.id },
              userErrors: [],
            },
          },
        };
      }
      if (call.query.includes('discountAutomaticBxgyUpdate')) {
        return {
          data: {
            discountAutomaticBxgyUpdate: {
              automaticDiscountNode: { id: call.variables.id },
              userErrors: [],
            },
          },
        };
      }
      if (call.query.includes('discountAutomaticFreeShippingUpdate')) {
        return {
          data: {
            discountAutomaticFreeShippingUpdate: {
              automaticDiscountNode: { id: call.variables.id },
              userErrors: [],
            },
          },
        };
      }
      throw new Error(`Query non attesa: ${call.query}`);
    });

    const svc = new ShopifyDiscountService(client, () => true);
    const res = await svc.alignActiveDiscountsCombinesWith();

    assert.equal(res.scanned, 5);
    assert.equal(res.updated, 3);
    assert.equal(res.alreadyAligned, 1);
    assert.equal(res.skipped, 1);
    assert.equal(res.errors.length, 0);
    assert.equal(res.dryRun, false);

    // 2 pagine query + 3 mutation update (basic-already-ok e code-skip NON generano mutation)
    assert.equal(calls.length, 5);
    const shipUpdCall = calls.find((c) => c.query.includes('discountAutomaticFreeShippingUpdate'));
    assert.ok(shipUpdCall);
    assert.deepEqual(shipUpdCall.variables.freeShippingAutomaticDiscount.combinesWith, {
      productDiscounts: true,
      orderDiscounts: true,
    });
  });
});

describe('ShopifyDiscountService — Sicurezza Dry-Run (ENABLE_GLOBAL_WRITES=false)', () => {
  it('non crasha quando shopifyClient.post restituisce {} in Dry-Run e genera GID sintetici coerenti', async () => {
    const basicId = await shopifyDiscountService.createAutomaticBasicDiscount({
      title: 'DryRun Basic',
      metaobjectId: 'gid://shopify/Metaobject/dry1',
      startsAt: '2026-12-04T00:00:00Z',
      percentage: 0.15,
    });
    assert.match(basicId, /^gid:\/\/shopify\/DiscountAutomaticNode\/dryrun-basic-\d+$/);

    const bxgyId = await shopifyDiscountService.createAutomaticBxgyDiscount({
      title: 'DryRun BXGY',
      metaobjectId: 'gid://shopify/Metaobject/dry2',
      startsAt: '2026-12-04T00:00:00Z',
      buyProductGids: ['gid://shopify/Product/1'],
      getFreeProductGids: ['gid://shopify/Product/2'],
    });
    assert.match(bxgyId, /^gid:\/\/shopify\/DiscountAutomaticNode\/dryrun-bxgy-\d+$/);

    const codeId = await shopifyDiscountService.createCodeBasicDiscount({
      title: 'DryRun Code',
      metaobjectId: 'gid://shopify/Metaobject/dry3',
      code: 'DRYCODE10',
      startsAt: '2026-12-04T00:00:00Z',
      fixedAmount: 10,
    });
    assert.match(codeId, /^gid:\/\/shopify\/DiscountCodeNode\/dryrun-code-\d+$/);

    const alignRes = await shopifyDiscountService.alignActiveDiscountsCombinesWith();
    assert.equal(alignRes.dryRun, true);
    assert.equal(alignRes.updated, 0);
  });

  it('rispetta onlyArcheliaTagged: true, isola userErrors per nodo e gestisce generateWinbackDiscount / deleteDiscountsLinkedToMetaobject', async () => {
    const { client, calls } = createMockClient((call) => {
      if (call.query.includes('ListActiveAutomaticDiscounts')) {
        return {
          data: {
            discountNodes: {
              pageInfo: { hasNextPage: false, endCursor: null },
              edges: [
                {
                  node: {
                    id: 'gid://shopify/DiscountAutomaticNode/manual-shopify',
                    discount: {
                      __typename: 'DiscountAutomaticBasic',
                      title: 'Sconto Manuale Senza Tag',
                      status: 'ACTIVE',
                      combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false },
                    },
                  },
                },
                {
                  node: {
                    id: 'gid://shopify/DiscountAutomaticNode/archelia-err',
                    discount: {
                      __typename: 'DiscountAutomaticBasic',
                      title: 'Flash [ID:99]',
                      status: 'ACTIVE',
                      combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false },
                    },
                  },
                },
              ],
            },
          },
        };
      }
      if (call.query.includes('discountAutomaticBasicUpdate')) {
        return {
          data: {
            discountAutomaticBasicUpdate: {
              automaticDiscountNode: null,
              userErrors: [{ field: ['combinesWith'], message: 'Simulated Shopify error' }],
            },
          },
        };
      }
      if (call.query.includes('discountCodeBasicCreate')) {
        return {
          data: {
            discountCodeBasicCreate: {
              codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/winback1' },
              userErrors: [],
            },
          },
        };
      }
      if (call.query.includes('searchDiscounts')) {
        return {
          data: {
            discountNodes: {
              edges: [{ node: { id: 'gid://shopify/DiscountAutomaticNode/del1', discount: { title: 'Test [ID:42]' } } }],
            },
          },
        };
      }
      if (call.query.includes('discountAutomaticDelete')) {
        return {
          data: {
            discountAutomaticDelete: {
              deletedAutomaticDiscountId: 'gid://shopify/DiscountAutomaticNode/del1',
              userErrors: [],
            },
          },
        };
      }
      return { data: {} };
    });

    const svc = new ShopifyDiscountService(client, () => true);

    const alignTagged = await svc.alignActiveDiscountsCombinesWith({
      onlyArcheliaTagged: true,
      includeScheduled: false,
    });
    assert.equal(calls[0].variables.query, 'status:active');
    assert.equal(alignTagged.scanned, 2);
    assert.equal(alignTagged.skipped, 1);
    assert.equal(alignTagged.updated, 0);
    assert.equal(alignTagged.errors.length, 1);
    assert.match(alignTagged.errors[0], /Simulated Shopify error/);

    const winbackCode = await svc.generateWinbackDiscount();
    assert.match(winbackCode, /^WINBACK-[A-Z0-9]+$/);
    const winbackCreateCall = calls.find((c) => c.query.includes('discountCodeBasicCreate'));
    assert.ok(winbackCreateCall);
    assert.deepEqual(winbackCreateCall.variables.basicCodeDiscount.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });

    const deletedCount = await svc.deleteDiscountsLinkedToMetaobject('gid://shopify/Metaobject/42');
    assert.equal(deletedCount, 1);
  });

  it('createCodeBasicDiscount supporta minimumSubtotal (es. BENVENUTO10 EUR 60.00) e appliesOncePerCustomer', async () => {
    const { client, calls } = createMockClient(() => ({
      data: {
        discountCodeBasicCreate: {
          codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/777' },
          userErrors: [],
        },
      },
    }));

    const svc = new ShopifyDiscountService(client, () => true);
    const id = await svc.createCodeBasicDiscount({
      title: 'Benvenuto 10%',
      metaobjectId: 'gid://shopify/Metaobject/777',
      code: 'BENVENUTO10',
      percentage: 0.1,
      startsAt: '2026-12-10T00:00:00Z',
      appliesOncePerCustomer: true,
      minimumSubtotal: 60,
    });

    assert.equal(id, 'gid://shopify/DiscountCodeNode/777');
    const input = calls[0].variables.basicCodeDiscount;
    assert.equal(input.appliesOncePerCustomer, true);
    assert.deepEqual(input.minimumRequirement, {
      subtotal: { greaterThanOrEqualToSubtotal: '60.00' },
    });
    assert.deepEqual(input.combinesWith, {
      productDiscounts: false,
      orderDiscounts: false,
      shippingDiscounts: true,
    });
  });
});
