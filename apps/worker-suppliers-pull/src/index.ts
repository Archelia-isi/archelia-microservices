import { Worker, Queue } from 'bullmq';
import { connection } from './config/redis.js';
import { log as logger } from '@archelia/core';
import { ElmarkStrategy } from './strategies/ElmarkStrategy.js';

// Esempio coda base
const QUEUE_NAME = 'suppliers-pull-queue';

async function bootstrap() {
  logger.info(`[Worker Suppliers Pull] Avvio in corso... Coda in ascolto: ${QUEUE_NAME}`, { module: 'worker' });

  const pullQueue = new Queue(QUEUE_NAME, { connection: connection as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });

  // Schedulazione Cron Job: ogni notte alle 01:00 per Elmark (prima di worker-zucchetti-pull delle 02:00)
  await pullQueue.add('pull-elmark-nightly', { supplier: 'ELMARK', action: 'FULL_SYNC' }, {
    repeat: { pattern: '0 1 * * *' },
    jobId: 'cron-elmark-pull'
  });

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      logger.info(`[Worker Suppliers Pull] Inizio elaborazione Job ${job.id} - ${job.name}`, { data: job.data, module: 'worker' });
      
      const { supplier, action } = job.data;
      
      try {
        if (!supplier) {
          throw new Error('Parametro supplier mancante nel job data');
        }

        let strategy;
        if (supplier === 'ELMARK') {
          strategy = new ElmarkStrategy();
        } else {
          throw new Error(`Strategia non trovata per il fornitore: ${supplier}`);
        }

        logger.info(`[Worker Suppliers Pull] Esecuzione strategia per il fornitore: ${supplier}`, { module: 'worker' });
        
        // Se non è specificata un'azione o è FULL_SYNC, esegue tutto in catena
        if (!action || action === 'FULL_SYNC') {
          await strategy.importCatalog(job);
          if (strategy.syncStockAndPrices) await strategy.syncStockAndPrices(job);
          if (strategy.syncImages) await strategy.syncImages(job);
        } else if (action === 'IMPORT_CATALOG') {
          await strategy.importCatalog(job);
        } else if (action === 'STOCK_PRICES') {
          if (strategy.pullFastStockAndPrices) await strategy.pullFastStockAndPrices(job);
          if (strategy.syncStockAndPrices) await strategy.syncStockAndPrices(job);
        } else if (action === 'SYNC_STOCK' && strategy.syncStockAndPrices) {
          await strategy.syncStockAndPrices(job);
        } else if (action === 'SYNC_IMAGES' && strategy.syncImages) {
          await strategy.syncImages(job);
        }
        
        return { success: true, supplier, action };
      } catch (error: any) {
        logger.error(`[Worker Suppliers Pull] Errore nel job ${job.id}: ${error.message}`, { error, module: 'worker' });
        throw error;
      }
    },
    { 
      connection: connection as any,
      concurrency: 1 // Evita conflitti sul DB per il pull massivo
    }
  );

  worker.on('completed', (job) => {
    logger.info(`[Worker Suppliers Pull] Job ${job.id} completato con successo.`, { module: 'worker' });
  });

  worker.on('failed', (job, err) => {
    logger.error(`[Worker Suppliers Pull] Job ${job?.id} fallito: ${err.message}`, { error: err, module: 'worker' });
  });
  
  // Gestione chiusura graziosa
  process.on('SIGINT', async () => {
    logger.info('[Worker Suppliers Pull] Chiusura in corso...', { module: 'worker' });
    await worker.close();
    await connection.quit();
    process.exit(0);
  });
}

bootstrap().catch(err => {
  logger.error('[Worker Suppliers Pull] Fatal error in bootstrap', { error: err, module: 'worker' });
  process.exit(1);
});
