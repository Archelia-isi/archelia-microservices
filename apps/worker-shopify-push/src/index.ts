import { log, env, isDatabaseSafeToWrite } from '@archelia/core';
import { prisma } from '@archelia/database';
import { Worker, Job } from 'bullmq';
import Redis from 'ioredis';
import { ProductSyncService, SyncResult } from './sync.js';

// Connessione a Redis
const redisUrl = env.REDIS_URL;
const connection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
});

log.info('🚀 worker-shopify-push in avvio...', { module: 'worker-shopify-push' });

async function persistShopifySyncLog(
  type: 'PRODUCTS' | 'PRICES' | 'INVENTORY',
  storeType: 'RETAIL' | 'B2B',
  startedAt: Date,
  res?: SyncResult,
  errMsg?: string
): Promise<void> {
  if (!isDatabaseSafeToWrite()) return;
  try {
    await prisma.syncLog.create({
      data: {
        type,
        storeType,
        status: errMsg ? 'FAILED' : 'COMPLETED',
        startedAt,
        endedAt: new Date(),
        created: res?.created ?? 0,
        updated: res?.updated ?? 0,
        errors: errMsg ? (res?.errors || 1) : (res?.errors ?? 0),
        error: errMsg ?? null,
      },
    });
  } catch {
    // Non bloccante
  }
}

const worker = new Worker(
  'shopify-commands',
  async (job: Job) => {
    const rawCommand =
      job.name === 'shopify-commands' && typeof job.data?.command === 'string'
        ? job.data.command
        : job.name;
    const isB2bSuffix = rawCommand.endsWith('_B2B');
    const normalizedCommand = isB2bSuffix ? rawCommand.slice(0, -4) : rawCommand;
    const storeType: 'RETAIL' | 'B2B' =
      job.data?.storeType === 'B2B' || isB2bSuffix ? 'B2B' : 'RETAIL';

    log.info(`Ricevuto job ${normalizedCommand} (ID: ${job.id}) [Store: ${storeType}]`, {
      module: 'worker-shopify-push',
      data: job.data,
    });

    const startedAt = new Date();
    const productSyncService = new ProductSyncService(storeType);

    switch (normalizedCommand) {
      case 'SYNC_ALL_PRODUCTS': {
        const res = await productSyncService.syncProducts();
        await persistShopifySyncLog('PRODUCTS', storeType, startedAt, res);
        return res;
      }
      case 'SYNC_STOCK_ONLY': {
        const res = await productSyncService.syncStockOnly();
        await persistShopifySyncLog('INVENTORY', storeType, startedAt, res);
        return res;
      }
      case 'SYNC_DIFFERENTIAL_STOCK': {
        const res = await productSyncService.syncDifferentialStock();
        if (res.updated > 0 || res.errors > 0) {
          await persistShopifySyncLog('INVENTORY', storeType, startedAt, res);
        }
        return res;
      }
      case 'SYNC_DIFFERENTIAL_PRICES': {
        const res = await productSyncService.syncDifferentialPrices();
        if (res.updated > 0 || res.errors > 0) {
          await persistShopifySyncLog('PRICES', storeType, startedAt, res);
        }
        return res;
      }
      case 'SYNC_BARCODES_ONLY':
      case 'BACKFILL_BARCODES':
        return await productSyncService.syncVariantBarcodes();

      default:
        log.warn(`Job name non supportato: ${rawCommand}`, { module: 'worker-shopify-push' });
        return null;
    }
  },
  { connection: connection as any, concurrency: 1, removeOnComplete: { count: 200 }, removeOnFail: { count: 1000 } }
);

worker.on('completed', (job) => {
  log.info(`✅ Job ${job.name} (ID: ${job.id}) completato con successo.`, { module: 'worker-shopify-push' });
});

worker.on('failed', (job, err) => {
  log.error(`❌ Job ${job?.name} (ID: ${job?.id}) fallito: ${err.message}`, { module: 'worker-shopify-push' });
});

const shutdown = async () => {
  log.info('Spegnimento worker-shopify-push...', { module: 'worker-shopify-push' });
  await worker.close();
  await connection.quit().catch(() => undefined);
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
