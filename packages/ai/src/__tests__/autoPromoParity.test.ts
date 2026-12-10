import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { logger, redis } from '@archelia/core';
import {
  getCombinedCandidateStock,
  getItalyEndOfDayISOString,
  getItalyISOStringForHour,
  getItalyTargetDateString,
  getItalyWeeklyWindow,
  hasNonEmptyImageUrls,
  isProductInB2bBlacklist,
  normalizeAutoPromoProductGid,
  resolveWeeklySelectionDiscount,
  rollbackOrphanPromoMetaobject,
} from '../promo/AutoPromoBrain.js';
import { runGeminiSupervisor } from '../promo/GeminiSupervisor.js';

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

describe('AutoPromoBrain & GeminiSupervisor Parity', () => {
  it('calcola offset dinamico Europe/Rome CET (+01:00) e CEST (+02:00) inclusa fine giornata e rollover 23:00 + 1h', () => {
    // Inverno (CET +01:00): 4 Dicembre 2026
    const winterNow = new Date('2026-12-04T10:00:00.000Z');
    assert.equal(getItalyTargetDateString(true, winterNow), '2026-12-04');
    assert.equal(getItalyTargetDateString(false, winterNow), '2026-12-05');
    assert.equal(getItalyISOStringForHour(0, true, winterNow), '2026-12-04T00:00:00+01:00');
    assert.equal(getItalyEndOfDayISOString(true, winterNow), '2026-12-04T23:59:59+01:00');
    assert.equal(getItalyISOStringForHour(12.5, true, winterNow), '2026-12-04T12:30:00+01:00');
    // Rollover Flash Deal delle 23:00 durata 1h -> 00:00:00 del giorno successivo
    assert.equal(getItalyISOStringForHour(24, true, winterNow), '2026-12-05T00:00:00+01:00');

    // Estate (CEST +02:00): 15 Luglio 2026
    const summerNow = new Date('2026-07-15T10:00:00.000Z');
    assert.equal(getItalyISOStringForHour(0, false, summerNow), '2026-07-16T00:00:00+02:00');
    assert.equal(getItalyEndOfDayISOString(false, summerNow), '2026-07-16T23:59:59+02:00');
  });

  it('normalizza shopifyId GID e calcola lo stock combinato PR + EK', () => {
    assert.equal(normalizeAutoPromoProductGid('123456'), 'gid://shopify/Product/123456');
    assert.equal(
      normalizeAutoPromoProductGid('gid://shopify/Product/123456'),
      'gid://shopify/Product/123456'
    );
    assert.equal(getCombinedCandidateStock({ stock: 1, stockEk: 2 }), 3);
    assert.equal(getCombinedCandidateStock({ stock: 0, stockEk: 5 }), 5);
  });

  it('runGeminiSupervisor esce in sicurezza quando aiAutopilotEnabled è false', async () => {
    const res = await runGeminiSupervisor({
      db: {
        autoPromoSettings: {
          findUnique: async () => ({ id: 'singleton', aiAutopilotEnabled: false }),
        },
      },
    });
    assert.equal(res.success, true);
    assert.deepEqual(res.prioritySkus, []);
  });

  it('runGeminiSupervisor aggrega PRODUCT_VIEWED / PRODUCT_VIEWED_GHOST / SEARCH e aggiorna aiPrioritySkus', async () => {
    let savedSkus: string[] | null = null;
    const res = await runGeminiSupervisor({
      db: {
        autoPromoSettings: {
          findUnique: async () => ({ id: 'singleton', aiAutopilotEnabled: true }),
          update: async ({ data }: any) => {
            savedSkus = data.aiPrioritySkus;
            return { id: 'singleton', aiAutopilotEnabled: true, aiPrioritySkus: savedSkus };
          },
        },
        marketingEvent: {
          findMany: async () => [
            { eventType: 'PRODUCT_VIEWED', payload: { sku: 'BETA.900', title: 'Set Beta' } },
            { eventType: 'PRODUCT_VIEWED_GHOST', payload: [{ sku: 'BETA.900' }, { sku: 'ELM.404' }] },
            { eventType: 'SEARCH', payload: { term: 'chiave dinamometrica' } },
          ],
        },
      },
      isDbSafeToWrite: () => true,
      generateText: async (prompt: string) => {
        assert.ok(prompt.includes('BETA.900'));
        assert.ok(prompt.includes('chiave dinamometrica'));
        return '```json\n["BETA.900", "ELM.404", "x"]\n```';
      },
    });

    assert.equal(res.success, true);
    assert.deepEqual(res.prioritySkus, ['BETA.900', 'ELM.404']);
    assert.deepEqual(savedSkus, ['BETA.900', 'ELM.404']);
  });

  it('P1-01: rollbackOrphanPromoMetaobject elimina il Metaobject quando lo sconto nativo fallisce', async () => {
    const calls: Array<{ query: string; variables: any }> = [];
    const ok = await rollbackOrphanPromoMetaobject('gid://shopify/Metaobject/123', 'Flash Deal', async (query, variables) => {
      calls.push({ query, variables });
      return { metaobjectDelete: { deletedId: variables.id, userErrors: [] } };
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.match(calls[0].query, /metaobjectDelete/);
    assert.deepEqual(calls[0].variables, { id: 'gid://shopify/Metaobject/123' });
  });

  it('P1-01: rollbackOrphanPromoMetaobject ignora gli id dry-run, tollera "does not exist" e non lancia mai', async () => {
    let called = 0;
    const fn = async () => { called++; return {}; };
    assert.equal(await rollbackOrphanPromoMetaobject('gid://shopify/Metaobject/dryrun-1', 'x', fn), false);
    assert.equal(called, 0);

    const notExists = await rollbackOrphanPromoMetaobject('gid://shopify/Metaobject/9', 'x', async () => ({
      metaobjectDelete: { deletedId: null, userErrors: [{ field: ['id'], message: 'Record does not exist' }] },
    }));
    assert.equal(notExists, true);

    const failing = await rollbackOrphanPromoMetaobject('gid://shopify/Metaobject/10', 'x', async () => {
      throw new Error('network down');
    });
    assert.equal(failing, false);

    const userErr = await rollbackOrphanPromoMetaobject('gid://shopify/Metaobject/11', 'x', async () => ({
      metaobjectDelete: { deletedId: null, userErrors: [{ field: ['id'], message: 'Access denied' }] },
    }));
    assert.equal(userErr, false);
  });

  it('calcola la finestra settimanale Europe/Rome (Lun 00:00 -> Dom 23:59) e filtra candidati Selezione Settimanale', () => {
    // Giovedì 10 Dicembre 2026 -> Lun 2026-12-07 / Dom 2026-12-13 (CET +01:00)
    const thuNow = new Date('2026-12-10T10:30:00.000Z');
    const winThu = getItalyWeeklyWindow(thuNow);
    assert.equal(winThu.mondayDateStr, '2026-12-07');
    assert.equal(winThu.sundayDateStr, '2026-12-13');
    assert.equal(winThu.startsAtIso, '2026-12-07T00:00:00+01:00');
    assert.equal(winThu.endsAtIso, '2026-12-13T23:59:59+01:00');

    // Domenica 13 Dicembre 2026 -> stessa settimana 2026-12-07 / 2026-12-13
    const sunNow = new Date('2026-12-13T21:00:00.000Z');
    const winSun = getItalyWeeklyWindow(sunNow);
    assert.equal(winSun.mondayDateStr, '2026-12-07');
    assert.equal(winSun.sundayDateStr, '2026-12-13');

    // imageUrls non vuoto
    assert.equal(hasNonEmptyImageUrls(['https://cdn.example.com/a.jpg']), true);
    assert.equal(hasNonEmptyImageUrls('["https://cdn.example.com/a.jpg"]'), true);
    assert.equal(hasNonEmptyImageUrls([]), false);
    assert.equal(hasNonEmptyImageUrls('[]'), false);
    assert.equal(hasNonEmptyImageUrls(null), false);

    // Sconto settimanale forzato a -12% o -15%
    assert.equal(resolveWeeklySelectionDiscount(7), 12);
    assert.equal(resolveWeeklySelectionDiscount(30), 12);
    assert.equal(resolveWeeklySelectionDiscount(15), 15);

    // Blacklist B2B
    const rule = {
      products: ['BLK.001'],
      brands: ['BETA'],
      productGroups: ['G1'],
      families: ['F1'],
      categories: ['C1'],
    };
    assert.equal(isProductInB2bBlacklist({ sku: 'blk.001' }, rule), true);
    assert.equal(isProductInB2bBlacklist({ sku: 'OK.1', brand: 'beta' }, rule), true);
    assert.equal(isProductInB2bBlacklist({ sku: 'OK.2', brand: 'MAKITA', category: 'ELETTRO' }, rule), false);
  });
});
