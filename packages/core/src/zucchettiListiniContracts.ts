import { randomUUID } from 'node:crypto';
import { env } from './env.js';
import { log } from './logger.js';
import { redis } from './redis.js';

// ============================================================================
// Costanti Coda, Job BullMQ, Listini Ufficiali e Azioni di Pricing Zucchetti
// ============================================================================

export const ZUCCHETTI_LISTINI_QUEUE_NAME = 'zucchetti-listini-queue' as const;

export const ZUCCHETTI_LISTINI_JOBS = {
  SYNC_PRICES_BATCH: 'SYNC_PRICES_BATCH',
  APPLY_INBOUND_DOC: 'APPLY_INBOUND_DOC',
  SIMULATE_ELMARK_DIFF: 'SIMULATE_ELMARK_DIFF',
  SYNC_REGISTRY_ARCODRIC: 'SYNC_REGISTRY_ARCODRIC',
} as const;

export type ZucchettiListiniJobName =
  (typeof ZUCCHETTI_LISTINI_JOBS)[keyof typeof ZUCCHETTI_LISTINI_JOBS];

export const ZUCCHETTI_PRICE_LISTS = [
  'B2B',
  'LVE',
  'ARC',
  'SRAP',
  'VAELK',
  'isi',
  'nous',
  'LISPR',
] as const;

export type ZucchettiPriceListCode = (typeof ZUCCHETTI_PRICE_LISTS)[number];
export type ZucchettiPriceList = ZucchettiPriceListCode;

export const ZUCCHETTI_PRICE_ACTIONS = [
  'SKIP_HIGHER_EXISTING',
  'UPDATE',
  'INSERT',
  'LOCKED',
  'QUARANTINE_JUMP',
  'BLOCKED_UNDERCOST',
  'NOISE_SKIP',
] as const;

export type ZucchettiPriceAction = (typeof ZUCCHETTI_PRICE_ACTIONS)[number];
export type ZucchettiPriceActionType = ZucchettiPriceAction;

export const ZUCCHETTI_INBOUND_ACCOUNTING_MODES = [
  'STOCK_AND_PRICES',
  'ONLY_STOCK_PR',
  'ONLY_PRICES',
] as const;

export type ZucchettiInboundAccountingMode =
  (typeof ZUCCHETTI_INBOUND_ACCOUNTING_MODES)[number];

// ============================================================================
// Interfacce Tipizzate Payload Job BullMQ (zucchetti-listini-queue)
// ============================================================================

export interface ZucchettiPriceTierPayloadItem {
  minQty: number;
  price: number;
  listCode: string;
}

export interface ZucchettiSyncPricesBatchItem {
  sku: string;
  netCost?: number;
  targetLists?: string[];
  tiers?: Array<ZucchettiPriceTierPayloadItem>;
  validFrom?: string;
  validTo?: string;
  forceManualDowngrade?: boolean;
  manualPrices?: Record<string, number>;
  syncArcodric?: boolean;
  arcodric?: string;
}

export interface ZucchettiSyncPricesBatchPayload {
  action?: typeof ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH;
  items: Array<ZucchettiSyncPricesBatchItem>;
  approveQuarantine?: boolean;
  targetSandbox?: boolean;
  applyToDevDb?: boolean;
  writeMode?: 'UPDATE' | 'HISTORICIZE';
  triggeredBy?: string;
  sourceLabel?: string;
}

export interface ZucchettiApplyInboundDocPayload {
  action?: typeof ZUCCHETTI_LISTINI_JOBS.APPLY_INBOUND_DOC;
  documentId: string;
  approveQuarantine?: boolean;
  targetSandbox?: boolean;
  applyToDevDb?: boolean;
  triggeredBy?: string;
}

export interface ZucchettiSimulateElmarkDiffPayload {
  action?: typeof ZUCCHETTI_LISTINI_JOBS.SIMULATE_ELMARK_DIFF;
  groupCode?: string;
  familyCode?: string;
  categoryCode?: string;
  brand?: string;
  search?: string;
  onlyAnomalies?: boolean;
  onlyUpgrades?: boolean;
  limit?: number;
  triggeredBy?: string;
}

export interface ZucchettiSyncRegistryArcodricPayload {
  action?: typeof ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC;
  ruleIds?: string[];
  skus?: string[];
  targetSandbox?: boolean;
  triggeredBy?: string;
}

export type ZucchettiListiniJobPayload =
  | ZucchettiSyncPricesBatchPayload
  | ZucchettiApplyInboundDocPayload
  | ZucchettiSimulateElmarkDiffPayload
  | ZucchettiSyncRegistryArcodricPayload;

// ============================================================================
// Distributed Redis Mutex per Token Single-Session Zucchetti BO REST (Soapserv)
// ============================================================================

export const ZUCCHETTI_SOAPSERV_LOCK_KEY = 'archelia:lock:zucchetti:soapserv' as const;

export const ZUCCHETTI_LOCK_RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export const ZUCCHETTI_LOCK_EXTEND_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

export interface ZucchettiRedisLockClient {
  status?: string;
  connect?: () => Promise<unknown>;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  set(
    key: string,
    value: string,
    pxToken: 'PX',
    ttlMs: number,
    nxToken: 'NX'
  ): Promise<string | null>;
  eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
}

export interface ZucchettiSoapservLockOptions {
  /** Durata del lease del lock in millisecondi (default: 60000 ms). */
  ttlMs?: number;
  /** Tempo massimo di attesa per acquisire il lock in millisecondi (default: 45000 ms). */
  maxWaitMs?: number;
  /** Chiave Redis del lock (default: 'archelia:lock:zucchetti:soapserv'). */
  lockKey?: string;
  /** Se true, fallisce immediatamente qualora Redis non sia raggiungibile anche in Dry-Run. */
  strictRedis?: boolean;
  /** Client Redis opzionale (default: connessione condivisa `redis` di `@archelia/core`). */
  redisClient?: ZucchettiRedisLockClient;
}

const inMemoryLocks = new Map<string, { owner: string; expiresAt: number }>();
let warnedInMemoryFallback = false;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function withCommandTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout comando Redis (${label}) dopo ${timeoutMs}ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function ensureRedisReady(
  client: ZucchettiRedisLockClient,
  graceMs: number
): Promise<boolean> {
  if (!client.status || client.status === 'ready') {
    return true;
  }

  if (client.status === 'wait' && typeof client.connect === 'function') {
    client.connect().catch(() => {});
  }

  if ((client.status as string) === 'ready') {
    return true;
  }

  if (typeof client.once === 'function' && typeof client.removeListener === 'function') {
    return new Promise<boolean>((resolve) => {
      const onReady = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        client.removeListener?.('ready', onReady);
        resolve(client.status === 'ready');
      }, graceMs);
      client.once!('ready', onReady);
    });
  }

  return client.status === 'ready';
}

async function runWithInMemoryFallbackLock<T>(
  fn: () => Promise<T>,
  lockKey: string,
  ttlMs: number,
  maxWaitMs: number
): Promise<T> {
  const owner = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const deadline = Date.now() + maxWaitMs;

  while (true) {
    const now = Date.now();
    const current = inMemoryLocks.get(lockKey);
    if (!current || current.expiresAt <= now) {
      inMemoryLocks.set(lockKey, { owner, expiresAt: now + ttlMs });
      break;
    }

    const remainingMs = deadline - now;
    if (remainingMs <= 0) {
      throw new Error(
        `Timeout acquisizione lock Zucchetti Soapserv (${lockKey}) dopo ${maxWaitMs}ms`
      );
    }
    await sleepMs(Math.min(remainingMs, 100 + Math.floor(Math.random() * 50)));
  }

  try {
    return await fn();
  } finally {
    const held = inMemoryLocks.get(lockKey);
    if (held && held.owner === owner) {
      inMemoryLocks.delete(lockKey);
    }
  }
}

/**
 * Protegge le sessioni Business Object REST di Zucchetti AHRW V3.6 (`Soapserv`),
 * che consentono un solo token attivo per utente tecnico evitando l'invalidazione
 * reciproca tra worker concorrenti (`SET key token PX ttl NX` + rilascio atomico Lua).
 */
export async function withZucchettiSoapservLock<T>(
  fn: () => Promise<T>,
  options?: ZucchettiSoapservLockOptions
): Promise<T> {
  const ttlMs = Math.max(1000, Math.floor(options?.ttlMs ?? 60_000));
  const maxWaitMs = Math.max(0, Math.floor(options?.maxWaitMs ?? 45_000));
  const lockKey = options?.lockKey || ZUCCHETTI_SOAPSERV_LOCK_KEY;
  const client: ZucchettiRedisLockClient =
    options?.redisClient ?? (redis as unknown as ZucchettiRedisLockClient);
  const liveWritesEnabled = process.env.ENABLE_GLOBAL_WRITES === 'true';
  const strictRedis = options?.strictRedis === true || liveWritesEnabled;

  if (!options?.redisClient && !env.REDIS_URL) {
    if (strictRedis) {
      throw new Error(
        `REDIS_URL mancante: impossibile acquisire il lock distribuito Zucchetti Soapserv (${lockKey})`
      );
    }
    return runWithInMemoryFallbackLock(fn, lockKey, ttlMs, maxWaitMs);
  }

  const readyGraceMs = Math.min(Math.max(maxWaitMs, 250), 2000);
  const isReady = await ensureRedisReady(client, readyGraceMs);
  if (!isReady) {
    if (strictRedis) {
      throw new Error(
        `Connessione Redis non pronta (status=${client.status ?? 'unknown'}): lock Zucchetti Soapserv (${lockKey}) rifiutato`
      );
    }
    if (!warnedInMemoryFallback) {
      warnedInMemoryFallback = true;
      log.warn(
        `Redis non raggiungibile in ambiente locale/dry-run (status=${client.status ?? 'unknown'}): fallback su mutex in-memory per ${lockKey}`,
        { module: 'worker-zucchetti-listini', lockKey }
      );
    }
    return runWithInMemoryFallbackLock(fn, lockKey, ttlMs, maxWaitMs);
  }

  const ownerToken = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const deadline = Date.now() + maxWaitMs;
  let acquired = false;

  while (true) {
    const cmdTimeoutMs = Math.min(Math.max(deadline - Date.now(), 1000), 4000);
    const setRes = await withCommandTimeout(
      client.set(lockKey, ownerToken, 'PX', ttlMs, 'NX'),
      cmdTimeoutMs,
      `SET ${lockKey}`
    );

    if (setRes === 'OK') {
      acquired = true;
      break;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `Timeout acquisizione lock Redis Zucchetti Soapserv (${lockKey}) dopo ${maxWaitMs}ms`
      );
    }

    const jitterMs = Math.floor(Math.random() * 75);
    const waitStepMs = Math.min(remainingMs, 175 + jitterMs);
    await sleepMs(waitStepMs);
  }

  // Heartbeat di rinnovo automatico del lease finché fn() è in esecuzione
  const heartbeatIntervalMs = Math.max(500, Math.floor(ttlMs * 0.5));
  const heartbeatTimer = setInterval(() => {
    withCommandTimeout(
      client.eval(ZUCCHETTI_LOCK_EXTEND_LUA, 1, lockKey, ownerToken, String(ttlMs)),
      3000,
      `PEXPIRE ${lockKey}`
    ).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`Errore rinnovo TTL lock Zucchetti Soapserv (${lockKey}): ${message}`, {
        module: 'worker-zucchetti-listini',
      });
    });
  }, heartbeatIntervalMs);

  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  try {
    return await fn();
  } finally {
    clearInterval(heartbeatTimer);
    if (acquired) {
      try {
        await withCommandTimeout(
          client.eval(ZUCCHETTI_LOCK_RELEASE_LUA, 1, lockKey, ownerToken),
          4000,
          `RELEASE ${lockKey}`
        );
      } catch (releaseErr: unknown) {
        const message =
          releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
        log.warn(
          `Errore rilascio atomico lock Redis Zucchetti Soapserv (${lockKey}): ${message}`,
          { module: 'worker-zucchetti-listini' }
        );
      }
    }
  }
}
