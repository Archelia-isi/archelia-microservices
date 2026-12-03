import { log, isDatabaseSafeToWrite } from '@archelia/core';
import { prisma, Prisma } from '@archelia/database';

export const WORKER_CATEGORY = 'worker-zucchetti-listini' as const;

export interface WorkerLogMeta {
  [key: string]: unknown;
  storeType?: 'RETAIL' | 'B2B';
  persistToDb?: boolean;
}

function buildPayload(extra?: WorkerLogMeta): Record<string, unknown> {
  return {
    ...(extra || {}),
    module: WORKER_CATEGORY,
    storeType: extra?.storeType ?? 'RETAIL',
  };
}

/**
 * Persiste direttamente su DB (`LogEntry` con `category = 'worker-zucchetti-listini'`)
 * i log di audit importanti (es. XML Dry-Run, esiti batch ERP, carichi DDT/Fatture),
 * così sono consultabili istantaneamente sia in `LogsApp.tsx` sia nella Tab 4 di `ZucchettiListiniApp`.
 */
export async function persistWorkerAuditLog(
  level: 'info' | 'warn' | 'error',
  message: string,
  data?: Record<string, unknown>,
  storeType: 'RETAIL' | 'B2B' = 'RETAIL'
): Promise<void> {
  if (!isDatabaseSafeToWrite()) {
    return;
  }

  try {
    await prisma.logEntry.create({
      data: {
        level,
        storeType,
        category: WORKER_CATEGORY,
        message,
        data: data ? (JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log.warn(`Impossibile salvare LogEntry su DB (${WORKER_CATEGORY}): ${errMsg}`, {
      module: WORKER_CATEGORY,
    });
  }
}

export const workerLog = {
  debug(message: string, extra?: WorkerLogMeta): void {
    log.debug(message, buildPayload(extra));
  },

  info(message: string, extra?: WorkerLogMeta): void {
    const payload = buildPayload(extra);
    log.info(message, payload);
    if (extra?.persistToDb) {
      void persistWorkerAuditLog('info', message, payload, extra.storeType ?? 'RETAIL');
    }
  },

  warn(message: string, extra?: WorkerLogMeta): void {
    const payload = buildPayload(extra);
    log.warn(message, payload);
    if (extra?.persistToDb) {
      void persistWorkerAuditLog('warn', message, payload, extra.storeType ?? 'RETAIL');
    }
  },

  error(message: string, extra?: WorkerLogMeta): void {
    const payload = buildPayload(extra);
    log.error(message, payload);
    if (extra?.persistToDb !== false) {
      void persistWorkerAuditLog('error', message, payload, extra?.storeType ?? 'RETAIL');
    }
  },
};
