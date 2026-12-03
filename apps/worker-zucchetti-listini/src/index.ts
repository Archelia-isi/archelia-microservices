import 'dotenv/config';
import { Worker, type Job } from 'bullmq';
import {
  createRedisConnection,
  env,
  ZUCCHETTI_LISTINI_QUEUE_NAME,
  ZUCCHETTI_LISTINI_JOBS,
  type ZucchettiSyncPricesBatchPayload,
  type ZucchettiApplyInboundDocPayload,
  type ZucchettiSimulateElmarkDiffPayload,
  type ZucchettiSyncRegistryArcodricPayload,
} from '@archelia/core';
import { workerLog, persistWorkerAuditLog } from './services/workerLogger.js';
import { processSyncPricesBatchJob } from './processors/syncPricesBatchProcessor.js';
import { processApplyInboundDocJob } from './processors/applyInboundDocProcessor.js';
import { processSimulateElmarkDiffJob } from './processors/simulateElmarkDiffProcessor.js';
import { processSyncRegistryArcodricJob } from './processors/syncRegistryArcodricProcessor.js';

const connection = createRedisConnection();

connection.on('error', (err: Error) => {
  workerLog.warn(`Avviso connessione Redis: ${err.message}`);
});

function resolveJobAction(job: Job): string {
  if (
    job.name === ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH ||
    job.name === ZUCCHETTI_LISTINI_JOBS.APPLY_INBOUND_DOC ||
    job.name === ZUCCHETTI_LISTINI_JOBS.SIMULATE_ELMARK_DIFF ||
    job.name === ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC
  ) {
    return job.name;
  }

  const dataAction = (job.data as { action?: string } | undefined)?.action;
  if (typeof dataAction === 'string' && dataAction.trim()) {
    return dataAction.trim();
  }

  return job.name;
}

const isLiveWrites = process.env.ENABLE_GLOBAL_WRITES === 'true' && env.ENABLE_GLOBAL_WRITES;

workerLog.info(
  `Avvio worker-zucchetti-listini su coda "${ZUCCHETTI_LISTINI_QUEUE_NAME}" [Modalità ERP: ${isLiveWrites ? 'LIVE WRITES' : 'DRY-RUN PROTETTO'}]`,
  {
    queue: ZUCCHETTI_LISTINI_QUEUE_NAME,
    enableGlobalWrites: isLiveWrites,
    persistToDb: true,
  }
);

export const zucchettiListiniWorker = new Worker(
  ZUCCHETTI_LISTINI_QUEUE_NAME,
  async (job: Job) => {
    const action = resolveJobAction(job);
    const startedAt = Date.now();

    workerLog.info(
      `Inizio elaborazione job ${action} (ID: ${job.id})`,
      {
        jobId: job.id,
        action,
        triggeredBy: (job.data as { triggeredBy?: string } | undefined)?.triggeredBy ?? 'system',
      }
    );

    switch (action) {
      case ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH:
        return processSyncPricesBatchJob(
          job as Job<ZucchettiSyncPricesBatchPayload>
        );

      case ZUCCHETTI_LISTINI_JOBS.APPLY_INBOUND_DOC:
        return processApplyInboundDocJob(
          job as Job<ZucchettiApplyInboundDocPayload>
        );

      case ZUCCHETTI_LISTINI_JOBS.SIMULATE_ELMARK_DIFF:
        return processSimulateElmarkDiffJob(
          job as Job<ZucchettiSimulateElmarkDiffPayload>
        );

      case 'AUTO_SYNC_ELMARK_PRICES': {
        const diffRes = await processSimulateElmarkDiffJob({
          ...job,
          data: { limit: 5000, triggeredBy: 'elmark-autopilot' },
        } as Job<ZucchettiSimulateElmarkDiffPayload>);

        const safeUpgradeRows = (diffRes.rows || []).filter((r: any) => {
          const b2bAction = r?.priceActions?.B2B?.action || r?.primaryAction;
          return (
            !r.isLocked &&
            (b2bAction === 'UPDATE' || b2bAction === 'INSERT') &&
            !(r.anomalies || []).includes('QUARANTINE_JUMP') &&
            !(r.anomalies || []).includes('BLOCKED_UNDERCOST') &&
            !(r.anomalies || []).includes('ANOMALY_MATASSA_MULTIPLIER')
          );
        });

        if (safeUpgradeRows.length === 0) {
          workerLog.info(
            `[Autopilot Elmark] Nessun articolo richiede rialzo automatico (${diffRes.skipHigherExistingCount} già più alti non toccati, ${diffRes.quarantineCount} in quarantena).`,
            { persistToDb: true }
          );
          return {
            autoSyncedCount: 0,
            skipHigherExistingCount: diffRes.skipHigherExistingCount,
            quarantineCount: diffRes.quarantineCount,
          };
        }

        return processSyncPricesBatchJob({
          ...job,
          data: {
            items: safeUpgradeRows.map((r: any) => ({
              sku: r.sku,
              netCost: r.effectiveCost,
              syncArcodric: true,
            })),
            approveQuarantine: false,
            triggeredBy: 'elmark-autopilot',
            sourceLabel: 'ELMARK_AUTOPILOT_CRON',
          },
        } as Job<ZucchettiSyncPricesBatchPayload>);
      }

      case ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC:
        return processSyncRegistryArcodricJob(
          job as Job<ZucchettiSyncRegistryArcodricPayload>
        );

      default:
        workerLog.warn(`Azione job sconosciuta su ${ZUCCHETTI_LISTINI_QUEUE_NAME}: "${action}"`, {
          jobId: job.id,
          jobName: job.name,
          durationMs: Date.now() - startedAt,
          persistToDb: true,
        });
        throw new Error(`Job non supportato da worker-zucchetti-listini: "${action}"`);
    }
  },
  {
    connection: connection as any,
    concurrency: 1,
  }
);

zucchettiListiniWorker.on('completed', (job: Job, result: unknown) => {
  const action = resolveJobAction(job);
  workerLog.info(`Job ${action} (ID: ${job.id}) completato con successo`, {
    jobId: job.id,
    action,
    resultSummary: result,
    persistToDb: true,
  });
});

zucchettiListiniWorker.on('failed', (job: Job | undefined, err: Error) => {
  const action = job ? resolveJobAction(job) : 'UNKNOWN';
  workerLog.error(`Job ${action} (ID: ${job?.id ?? 'n/a'}) fallito: ${err.message}`, {
    jobId: job?.id,
    action,
    error: err.message,
    stack: err.stack,
    persistToDb: true,
  });
});

zucchettiListiniWorker.on('error', (err: Error) => {
  workerLog.error(`Errore interno BullMQ worker-zucchetti-listini: ${err.message}`, {
    error: err.message,
    persistToDb: false,
  });
});

let isShuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  workerLog.info(`Ricevuto ${signal}: arresto controllato di worker-zucchetti-listini...`);
  await persistWorkerAuditLog(
    'info',
    `Spegnimento controllato worker-zucchetti-listini (${signal})`
  );

  try {
    await zucchettiListiniWorker.close();
    await connection.quit();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    workerLog.warn(`Avviso durante chiusura worker: ${msg}`, { persistToDb: false });
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});
