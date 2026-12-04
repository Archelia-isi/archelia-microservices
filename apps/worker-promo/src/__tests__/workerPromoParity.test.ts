process.env.WORKER_PROMO_SKIP_BOOT = 'true';

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { logger, redis } from '@archelia/core';
import {
  PROMO_WORKER_CRON_SCHEDULES,
  processPromoWorkerJob,
  setupCronJobs,
  PromoWorkerDeps,
} from '../index.js';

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

function createMockWorkerDeps(overrides: Partial<PromoWorkerDeps> = {}) {
  const typesenseTriggers: string[] = [];
  let autoSyncCalls = 0;
  let supervisorCalls = 0;

  const deps: PromoWorkerDeps = {
    promoService: {
      createPromo: async () => ({ success: true }),
      updatePromo: async () => ({ success: true }),
      deletePromo: async (id: string) => ({ success: true, metaobjectId: id }),
      deleteExpiredPromos: async () => ({ deleted: 0, totalScanned: 0, errors: [] }),
    },
    discountService: {
      alignActiveDiscountsCombinesWith: async () => ({ updated: 0 }),
    },
    variantPriceService: {
      processScheduledAndExpiredLocks: async () => ({
        activated: 0,
        restored: 0,
        affectedSkus: [],
        errors: [],
      }),
    },
    autoPromoLifecycleService: {
      syncAutoPromoState: async () => {
        autoSyncCalls++;
        return {
          scannedOrari: 2,
          scannedGiornalieri: 1,
          expiredDeleted: 1,
          soldOutClosed: 0,
          locksActivated: 0,
          locksRestored: 0,
          orphanLocksRestored: 0,
          activeHourlyCount: 1,
          metafieldAction: 'SET',
          hasChanges: true,
          errors: [],
        };
      },
    },
    syncTypesensePromos: async (trigger: string) => {
      typesenseTriggers.push(trigger);
      return { synced: 10, failed: 0 };
    },
    enqueueMarketingJob: async () => null,
    runAiBrain: async () => ({ success: true }),
    runFlashDeal: async () => ({ success: true }),
    runGeminiSupervisor: async () => {
      supervisorCalls++;
      return { success: true, prioritySkus: ['SKU.1'] };
    },
    ...overrides,
  };

  return {
    deps,
    getAutoSyncCalls: () => autoSyncCalls,
    getSupervisorCalls: () => supervisorCalls,
    typesenseTriggers,
  };
}

describe('worker-promo AutoPromo Parity Dispatcher & Crons', () => {
  it('PROCESS_VARIANT_PROMO_LOCKS esegue anche syncAutoPromoState e aggiorna Typesense se hasChanges=true', async () => {
    const h = createMockWorkerDeps();
    const res = await processPromoWorkerJob('PROCESS_VARIANT_PROMO_LOCKS', {}, h.deps);

    assert.equal(h.getAutoSyncCalls(), 1);
    assert.equal(res.autoPromo.expiredDeleted, 1);
    assert.deepEqual(h.typesenseTriggers, ['PROCESS_VARIANT_PROMO_LOCKS']);
  });

  it('SYNC_AUTO_PROMO_STATE sincronizza i deal e lancia syncPromotionsToTypesense solo se necessario', async () => {
    const h = createMockWorkerDeps();
    await processPromoWorkerJob('SYNC_AUTO_PROMO_STATE', { trigger: 'orders/create' }, h.deps);

    assert.equal(h.getAutoSyncCalls(), 1);
    assert.deepEqual(h.typesenseTriggers, ['SYNC_AUTO_PROMO_STATE']);
  });

  it('DELETE_MANUAL_PROMO invoca anche syncAutoPromoState per riconciliare eventuali orphan Flash locks', async () => {
    const h = createMockWorkerDeps();
    await processPromoWorkerJob('DELETE_MANUAL_PROMO', { id: 'gid://shopify/Metaobject/99' }, h.deps);

    assert.equal(h.getAutoSyncCalls(), 1);
    assert.deepEqual(h.typesenseTriggers, ['DELETE_MANUAL_PROMO']);
  });

  it('RUN_GEMINI_SUPERVISOR esegue il supervisore AI e setupCronJobs registra i 4 cron Europe/Rome incluso 0 0 * * *', async () => {
    const h = createMockWorkerDeps();
    const res = await processPromoWorkerJob('RUN_GEMINI_SUPERVISOR', {}, h.deps);
    assert.equal(h.getSupervisorCalls(), 1);
    assert.deepEqual(res.prioritySkus, ['SKU.1']);

    const addedCrons: Array<{ name: string; opts: any }> = [];
    const fakeQueue = {
      add: async (name: string, _data: any, opts: any) => {
        addedCrons.push({ name, opts });
      },
    } as any;

    await setupCronJobs(fakeQueue);
    assert.equal(addedCrons.length, 4);
    const supervisorCron = addedCrons.find((c) => c.name === 'RUN_GEMINI_SUPERVISOR');
    assert.ok(supervisorCron, 'Cron RUN_GEMINI_SUPERVISOR deve essere registrato');
    assert.equal(supervisorCron.opts.repeat.pattern, '0 0 * * *');
    assert.equal(supervisorCron.opts.repeat.tz, 'Europe/Rome');
    assert.equal(
      PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_GEMINI_SUPERVISOR.jobId,
      'nightly-gemini-supervisor-cron'
    );
  });

  it('P1-07: setupCronJobs rimuove i duplicati CLEANUP_EXPIRED_PROMOS (chiavi hash BullMQ v5) e i legacy UTC, preservando i cron sani', async () => {
    const removed: string[] = [];
    const fakeQueue = {
      getRepeatableJobs: async () => [
        { key: 'h1', name: 'CLEANUP_EXPIRED_PROMOS', id: undefined, pattern: '30 0 * * *', tz: 'Europe/Rome' },
        { key: 'h2', name: 'CLEANUP_EXPIRED_PROMOS', id: undefined, pattern: '30 0 * * *', tz: 'Europe/Rome' },
        { key: 'h3', name: 'RUN_AUTO_PROMO_BRAIN', id: undefined, pattern: '0 1 * * *', tz: null },
        { key: 'h4', name: 'RUN_AUTO_PROMO_BRAIN', id: undefined, pattern: '0 1 * * *', tz: 'Europe/Rome' },
        { key: 'h5', name: 'PROCESS_VARIANT_PROMO_LOCKS', id: undefined, pattern: '*/5 * * * *', tz: 'Europe/Rome' },
        { key: 'h6', name: 'RUN_GEMINI_SUPERVISOR', id: undefined, pattern: '0 0 * * *', tz: 'Europe/Rome' },
      ],
      removeRepeatableByKey: async (key: string) => {
        removed.push(key);
        return true;
      },
      add: async () => undefined,
    } as any;

    await setupCronJobs(fakeQueue);
    assert.deepEqual(removed.sort(), ['h1', 'h2', 'h3', 'h4']);
  });
});
