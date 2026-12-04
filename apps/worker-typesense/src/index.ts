import { Worker, Job } from 'bullmq';
import { log, createRedisConnection, isDatabaseSafeToWrite, shopifyCommandsQueue } from '@archelia/core';
import { prisma } from '@archelia/database';
import {
  runBulkSync,
  syncPromotionsToTypesense,
  runFastStockPriceSync,
  syncProductToTypesense,
  deleteProductFromTypesense,
} from '@archelia/typesense';

log.info('🚀 Avvio worker-typesense in corso...', { module: 'worker-typesense' });

const worker = new Worker(
  'typesense-commands',
  async (job: Job) => {
    const command = job.name === 'typesense-commands' && job.data?.command ? job.data.command : job.name;
    log.info(`Ricevuto job [${command}] (ID: ${job.id})`, { module: 'worker-typesense' });
    try {
      switch (command) {
        case 'SYNC_TYPESENSE':
          log.info('Avvio Bulk Sync su Typesense...', { module: 'worker-typesense' });
          await runBulkSync();
          log.info('Bulk Sync Typesense completato.', { module: 'worker-typesense' });
          break;
        case 'SYNC_TYPESENSE_FAST_STOCK':
          log.info('Avvio Fast Sync Stock/Prezzi su Typesense...', { module: 'worker-typesense' });
          await runFastStockPriceSync();
          log.info('Fast Sync Stock/Prezzi Typesense completato.', { module: 'worker-typesense' });
          break;
        case 'SYNC_TYPESENSE_PROMO':
          log.info('Avvio Fast Sync Promozioni su Typesense...', { module: 'worker-typesense' });
          await syncPromotionsToTypesense();
          log.info('Fast Sync Promozioni Typesense completato.', { module: 'worker-typesense' });
          break;
        default:
          log.warn(`Job name sconosciuto: ${command}`, { module: 'worker-typesense' });
      }
    } catch (error: any) {
      log.error(`Fallimento esecuzione job [${command}]: ${error.message}`, { module: 'worker-typesense' });
      throw error;
    }
  },
  {
    connection: createRedisConnection() as any,
    removeOnComplete: { count: 200 }, removeOnFail: { count: 1000 },
    concurrency: 1, // È bene non parallelizzare il bulk sync per evitare di sovraccaricare il DB o Typesense
  }
);

// Worker dedicato ai webhook Shopify `products/create|update|delete` (coda `shopify-products`)
const shopifyProductsWorker = new Worker(
  'shopify-products',
  async (job: Job) => {
    if (job.name === 'SYNC_DIFFERENTIAL_PRICES' || job.name === 'SYNC_DIFFERENTIAL_STOCK') {
      await shopifyCommandsQueue.add(job.name, job.data);
      return { forwardedTo: 'shopify-commands', jobName: job.name };
    }

    const payload = (job.data ?? {}) as Record<string, any>;
    const rawId = payload?.id !== undefined && payload?.id !== null ? String(payload.id).trim() : '';
    if (!rawId) {
      return { skipped: true, reason: 'missing_product_id' };
    }

    const numericId = rawId.startsWith('gid://') ? rawId.split('/').pop() || rawId : rawId;
    const productGid = `gid://shopify/Product/${numericId}`;

    const dbProduct = await prisma.product.findFirst({
      where: {
        OR: [{ shopifyId: productGid }, { shopifyId: numericId }],
      },
    });

    if (!dbProduct) {
      return { skipped: true, reason: 'product_not_in_db', shopifyId: productGid };
    }

    if (job.name === 'product-delete') {
      await deleteProductFromTypesense(String(dbProduct.id));
      log.info(`🗑️ Prodotto eliminato da Typesense via webhook products/delete (${dbProduct.sku})`, {
        module: 'worker-typesense',
      });
      return { deleted: true, sku: dbProduct.sku };
    }

    if (job.name === 'product-create' || job.name === 'product-update') {
      const incomingStatus =
        String(payload.status || '').trim().toLowerCase() === 'active' ? 'ACTIVE' : 'DRAFT';
      const incomingHandle =
        typeof payload.handle === 'string' && payload.handle.trim().length > 0
          ? payload.handle.trim()
          : undefined;

      const statusChanged = dbProduct.shopifyStatus !== incomingStatus;
      const handleChanged = Boolean(incomingHandle && dbProduct.shopifyHandle !== incomingHandle);

      // Se stato/handle non sono cambiati (es. webhook generato da update giacenza), evita scritture ridondanti
      if (!statusChanged && !handleChanged) {
        return { skipped: true, reason: 'unchanged_status_and_handle', sku: dbProduct.sku };
      }

      let productForTypesense: typeof dbProduct = {
        ...dbProduct,
        shopifyStatus: incomingStatus,
        ...(incomingHandle ? { shopifyHandle: incomingHandle } : {}),
      };

      if (isDatabaseSafeToWrite()) {
        productForTypesense = await prisma.product.update({
          where: { id: dbProduct.id },
          data: {
            shopifyStatus: incomingStatus,
            ...(incomingHandle ? { shopifyHandle: incomingHandle } : {}),
          },
        });
      }

      await syncProductToTypesense(productForTypesense);
      log.info(
        `📦 Prodotto ${dbProduct.sku} allineato su Typesense da webhook ${job.name} (status=${incomingStatus})`,
        { module: 'worker-typesense' }
      );
      return { synced: true, sku: dbProduct.sku, status: incomingStatus };
    }

    log.warn(`Job name sconosciuto su shopify-products: ${job.name}`, { module: 'worker-typesense' });
    return { ignored: true, jobName: job.name };
  },
  {
    connection: createRedisConnection() as any,
    removeOnComplete: { count: 200 }, removeOnFail: { count: 1000 },
    concurrency: 5,
  }
);

worker.on('completed', (job: Job) => {
  log.info(`✅ Job ${job.id} [${job.name}] completato con successo`, { module: 'worker-typesense' });
});

worker.on('failed', (job: Job | undefined, err: Error) => {
  log.error(`❌ Job ${job?.id} [${job?.name}] fallito con errore: ${err.message}`, { module: 'worker-typesense' });
});

shopifyProductsWorker.on('failed', (job: Job | undefined, err: Error) => {
  log.error(`❌ Job shopify-products ${job?.id} [${job?.name}] fallito: ${err.message}`, {
    module: 'worker-typesense',
  });
});

const shutdown = async () => {
  log.info('Chiusura worker in corso...', { module: 'worker-typesense' });
  await Promise.allSettled([worker.close(), shopifyProductsWorker.close()]);
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
