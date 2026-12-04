import { Worker } from 'bullmq';
import { env, isDatabaseSafeToWrite, logger, redis, shopifyCommandsQueue } from '@archelia/core';
import { prisma } from '@archelia/database';
import { zucchettiPullService } from './services/sync.js';
import { imageService } from './services/imageService.js';

logger.info('🔄 Avvio Worker Zucchetti Pull...');

async function recordSyncLogSafe(params: {
  type: 'PRODUCTS' | 'PRICES' | 'INVENTORY' | 'IMAGES' | 'ZUCCHETTI_SYNC';
  status: 'COMPLETED' | 'FAILED';
  startedAt: Date;
  created?: number;
  updated?: number;
  errors?: number;
  error?: string;
}): Promise<void> {
  if (!isDatabaseSafeToWrite()) return;
  try {
    await prisma.syncLog.create({
      data: {
        type: params.type,
        status: params.status,
        startedAt: params.startedAt,
        endedAt: new Date(),
        created: params.created ?? 0,
        updated: params.updated ?? 0,
        errors: params.errors ?? 0,
        error: params.error ?? null,
      },
    });
  } catch (err: any) {
    logger.warn(`Impossibile salvare SyncLog (${params.type}): ${err.message}`);
  }
}

const pullWorker = new Worker('zucchetti-commands', async job => {
  const command = job.data?.command || job.name;
  const startedAt = new Date();
  
  if (command === 'IMPORT_PRODUCTS') {
    logger.info(`Ricevuto comando ${command} (Job ID: ${job.id})`);
    try {
      const result = await zucchettiPullService.importProducts();
      await recordSyncLogSafe({
        type: 'PRODUCTS',
        status: 'COMPLETED',
        startedAt,
        created: result.created,
        updated: result.updated,
        errors: result.errors,
      });
      return result;
    } catch (err: any) {
      await recordSyncLogSafe({ type: 'PRODUCTS', status: 'FAILED', startedAt, errors: 1, error: err.message });
      throw err;
    }
  }
  
  if (command === 'SYNC_INVENTORY') {
    logger.info(`Ricevuto comando ${command} (Job ID: ${job.id})`);
    try {
      const result = await zucchettiPullService.syncInventory();
      if (result.updated > 0 || result.errors > 0) {
        await recordSyncLogSafe({
          type: 'INVENTORY',
          status: 'COMPLETED',
          startedAt,
          updated: result.updated,
          errors: result.errors,
        });
        if (env.ENABLE_GLOBAL_WRITES && result.updated > 0) {
          const bucket = Math.floor(Date.now() / 15000);
          await shopifyCommandsQueue
            .add(
              'SYNC_DIFFERENTIAL_STOCK',
              { command: 'SYNC_DIFFERENTIAL_STOCK', source: 'zucchetti-inventory-delta', storeType: 'RETAIL' },
              { jobId: `zuc-diff-stock-${bucket}`, removeOnComplete: 50, removeOnFail: 50 }
            )
            .catch(() => undefined);
        }
      }
      return result;
    } catch (err: any) {
      await recordSyncLogSafe({ type: 'INVENTORY', status: 'FAILED', startedAt, errors: 1, error: err.message });
      throw err;
    }
  }

  if (command === 'SYNC_PRICING') {
    logger.info(`Ricevuto comando ${command} (Job ID: ${job.id})`);
    try {
      const result = await zucchettiPullService.syncPricing();
      await recordSyncLogSafe({
        type: 'PRICES',
        status: 'COMPLETED',
        startedAt,
        updated: result.updated,
        errors: result.errors,
      });
      if (env.ENABLE_GLOBAL_WRITES && result.updated > 0) {
        await shopifyCommandsQueue
          .add('SYNC_DIFFERENTIAL_PRICES', {
            command: 'SYNC_DIFFERENTIAL_PRICES',
            source: 'zucchetti-pricing-delta',
            storeType: 'RETAIL',
          })
          .catch(() => undefined);
      }
      return result;
    } catch (err: any) {
      await recordSyncLogSafe({ type: 'PRICES', status: 'FAILED', startedAt, errors: 1, error: err.message });
      throw err;
    }
  }
  
  if (command === 'SYNC_IMAGES') {
    logger.info(`Ricevuto comando ${command} (Job ID: ${job.id})`);
    try {
      const result = await imageService.syncImages();
      await recordSyncLogSafe({
        type: 'IMAGES',
        status: 'COMPLETED',
        startedAt,
        updated: result.updated,
        errors: result.errors ?? 0,
      });
      return result;
    } catch (err: any) {
      await recordSyncLogSafe({ type: 'IMAGES', status: 'FAILED', startedAt, errors: 1, error: err.message });
      throw err;
    }
  }
  
  if (command === 'ZUCCHETTI_INFINITY_DB') {
    logger.info(`Ricevuto comando ${command} (Job ID: ${job.id})`);
    const { processInfinityDbJob } = await import('./jobs/InfinityDbJob.js');
    return processInfinityDbJob(job);
  }
  
  logger.warn(`Comando sconosciuto ricevuto: ${command}`);
  return null;
}, {
  connection: redis as any,
  removeOnComplete: { count: 200 }, removeOnFail: { count: 1000 },
  concurrency: 1 // Solo un import massivo per volta
});

pullWorker.on('completed', (job, result) => {
  logger.info(`✅ Job ${job.id} (${job.data?.command || job.name}) completato con successo. Risultato: ${JSON.stringify(result)}`);
});

pullWorker.on('failed', (job, err) => {
  logger.error(`❌ Job ${job?.id} (${job?.data?.command || job?.name}) fallito: ${err.message}`);
});

logger.info('✅ Worker Zucchetti Pull in ascolto su coda "zucchetti-commands"');

const shutdown = () => {
  logger.info('Spegnimento Worker...');
  pullWorker.close().then(() => {
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
