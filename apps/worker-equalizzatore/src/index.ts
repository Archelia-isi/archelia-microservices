import { Worker, Job } from 'bullmq';
import { logger, createRedisConnection } from '@archelia/core';
import { prisma } from '@archelia/database';
import { PipelineEngine } from './services/PipelineEngine.js';

logger.info('🚀 Avvio worker-equalizzatore in corso...');

// Mappa dei comandi supportati dall'Equalizzatore
const equalizzatoreWorker = new Worker(
  'equalizzatore-commands',
  async (job: Job) => {
    logger.info(`Ricevuto job [${job.name}] (ID: ${job.id}) sulla coda equalizzatore-commands`);
    try {
      switch (job.name) {
        case 'RUN_BATCH':
        case 'process-batch':
          logger.info('Esecuzione Batch Equalizzatore...');
          await PipelineEngine.startBatch();
          break;
        case 'RETRY_ERRORS':
          logger.info('Esecuzione Retry su prodotti in errore...');
          await PipelineEngine.retryAllErrorsBatch();
          break;
        case 'RUN_SINGLE':
        case 'process-single': {
          const requestedCode = String(job.data?.elmarkCode || job.data?.sku || '').trim();
          if (!requestedCode) {
            throw new Error('elmarkCode/sku mancante nel payload RUN_SINGLE');
          }
          let resolvedElmarkCode = requestedCode;
          let resolvedRawData = job.data?.rawData;
          let resolvedImageUrl = job.data?.imageUrl;

          if (!resolvedRawData) {
            let rawRow = await prisma.elmarkRawProduct.findUnique({
              where: { elmarkId: requestedCode },
            });
            if (!rawRow) {
              const proc = await prisma.elmarkProcessedProduct.findFirst({
                where: { OR: [{ sku: requestedCode }, { elmarkCode: requestedCode }] },
                select: { elmarkCode: true },
              });
              if (proc?.elmarkCode) {
                resolvedElmarkCode = proc.elmarkCode;
                rawRow = await prisma.elmarkRawProduct.findUnique({
                  where: { elmarkId: proc.elmarkCode },
                });
              }
            }
            if (!rawRow) {
              throw new Error(`Nessun elmarkRawProduct trovato per codice ${requestedCode}`);
            }
            resolvedRawData = rawRow.rawData;
            if (!resolvedImageUrl && rawRow.rawData) {
              const parsed =
                typeof rawRow.rawData === 'string' ? JSON.parse(rawRow.rawData) : rawRow.rawData;
              resolvedImageUrl = (parsed as any)?.picture_url || undefined;
            }
          }

          logger.info(`Esecuzione singola per prodotto ${resolvedElmarkCode}`);
          await PipelineEngine.processProduct(
            resolvedElmarkCode,
            resolvedRawData,
            resolvedImageUrl,
            job.data?.customInstructions
          );
          break;
        }
        case 'STOP_PIPELINE':
          logger.info('Richiesto stop manuale della pipeline');
          PipelineEngine.stopBatch();
          break;
        default:
          logger.warn(`Job name sconosciuto: ${job.name}`);
      }
    } catch (error: any) {
      logger.error(`Fallimento esecuzione job [${job.name}]: ${error.message}`);
      throw error;
    }
  },
  {
    connection: createRedisConnection() as any,
    concurrency: 1, // L'equalizzatore esegue task pesanti, meglio tenere concorrenza 1 o gestirla internamente
  }
);

equalizzatoreWorker.on('completed', (job: Job) => {
  logger.info(`✅ Job ${job.id} [${job.name}] completato con successo`);
});

equalizzatoreWorker.on('failed', (job: Job | undefined, err: Error) => {
  logger.error(`❌ Job ${job?.id} [${job?.name}] fallito con errore: ${err.message}`);
});

process.on('SIGINT', async () => {
  logger.info('Chiusura worker in corso...');
  await equalizzatoreWorker.close();
  process.exit(0);
});
