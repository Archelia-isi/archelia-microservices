import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { log, redis, zucchettiListiniQueue } from '@archelia/core';
import { prisma } from '@archelia/database';
import { Queue } from 'bullmq';

const zucchettiQueue = new Queue('zucchetti-commands', { connection: redis as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });
const shopifyQueue = new Queue('shopify-commands', { connection: redis as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });
const marketingQueue = new Queue('marketing-queue', { connection: redis as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });
const promoQueue = new Queue('shopify-promo', { connection: redis as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });
const typesenseQueue = new Queue('typesense-commands', { connection: redis as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });

const ROME_TIMEZONE = 'Europe/Rome';

type JobMapping = { queue: Queue, command: string, legacyCommands?: string[], repeatJobId?: string, label: string, isManualOnly?: boolean, defaultInterval?: number, defaultUnit?: string, storeType?: string, baseId?: string };

const JOB_MAPPINGS: Record<string, JobMapping> = {
  'elmark-auto-listini': { queue: zucchettiListiniQueue, command: 'AUTO_SYNC_ELMARK_PRICES', label: '⚡ Aggiornamento Automatico Prezzi Elmark → Zucchetti', defaultInterval: 1, defaultUnit: 'days' },
  'sync-mid-zuc': { queue: zucchettiQueue, command: 'IMPORT_PRODUCTS', label: '📥 Import Prodotti Zucchetti', defaultInterval: 1, defaultUnit: 'days' },
  'sync-promo': { queue: promoQueue, command: 'CLEANUP_EXPIRED_PROMOS', repeatJobId: 'nightly-expired-promos-cleanup-cron', label: '🧹 Pulizia Promozioni', defaultInterval: 24, defaultUnit: 'hours' },
  'sync-mid-zuc-stock': { queue: zucchettiQueue, command: 'SYNC_INVENTORY', label: '📦 Sync Giacenze', defaultInterval: 30, defaultUnit: 'minutes' },
  'sync-mid-zuc-price': { queue: zucchettiQueue, command: 'SYNC_PRICING', label: '💰 Sync Prezzi', defaultInterval: 3, defaultUnit: 'days' },
  'sync-images': { queue: zucchettiQueue, command: 'SYNC_IMAGES', label: '📸 Sync Immagini', defaultInterval: 24, defaultUnit: 'hours' },
  'sync-shopify-push': { queue: shopifyQueue, command: 'SYNC_ALL_PRODUCTS', label: '🛍️ Sync Shopify (Tutto)', defaultInterval: 1, defaultUnit: 'days', storeType: 'RETAIL' },
  'sync-stock': { queue: shopifyQueue, command: 'SYNC_DIFFERENTIAL_STOCK', legacyCommands: ['SYNC_STOCK_ONLY'], label: '📦 Sync Stock Shopify', defaultInterval: 30, defaultUnit: 'minutes', storeType: 'RETAIL' },
  
  // Varianti isolate per B2B (nomi comando dedicati per isolamento nativo chiavi repeatable BullMQ)
  'sync-shopify-push-b2b': { queue: shopifyQueue, command: 'SYNC_ALL_PRODUCTS_B2B', label: '🛍️ Sync Shopify (Tutto) [B2B]', defaultInterval: 1, defaultUnit: 'days', storeType: 'B2B', baseId: 'sync-shopify-push' },
  'sync-stock-b2b': { queue: shopifyQueue, command: 'SYNC_DIFFERENTIAL_STOCK_B2B', legacyCommands: ['SYNC_STOCK_ONLY_B2B'], label: '📦 Sync Stock Shopify [B2B]', defaultInterval: 30, defaultUnit: 'minutes', storeType: 'B2B', baseId: 'sync-stock' },
  'sync-typesense': { queue: typesenseQueue, command: 'SYNC_TYPESENSE', label: '🔎 Sync Massiva Typesense', defaultInterval: 1, defaultUnit: 'days' },
  'sync-typesense-promo': { queue: typesenseQueue, command: 'SYNC_TYPESENSE_PROMO', label: '⚡ Fast Sync Promozioni', defaultInterval: 30, defaultUnit: 'seconds' },
  'sync-typesense-stock': { queue: typesenseQueue, command: 'SYNC_TYPESENSE_FAST_STOCK', label: '⚡ Fast Sync Stock/Prezzi', defaultInterval: 1, defaultUnit: 'minutes' },
};

function resolveJobId(id: string, storeType: string): string {
  if (storeType === 'B2B' && (id === 'sync-shopify-push' || id === 'sync-stock')) {
    return `${id}-b2b`;
  }
  return id;
}

function toCronExpression(value: number, unit: string, startTime?: string | null): string {
  let minute = '0';
  let hour = '0';

  if (startTime) {
    const parts = startTime.split(':');
    if (parts.length === 2) {
      hour = parseInt(parts[0], 10).toString();
      minute = parseInt(parts[1], 10).toString();
    }
  }

  switch (unit) {
    case 'minutes': return `*/${value} * * * *`;
    case 'hours':   return value >= 24 ? `${minute} ${hour} * * *` : `${minute} */${value} * * *`;
    case 'days':    return value <= 1 ? `${minute} ${hour} * * *` : `${minute} ${hour} */${value} * *`;
    default:        return `*/${value} * * * *`;
  }
}

async function applyJobSchedule(jobId: string, config: any) {
  const mapping = JOB_MAPPINGS[jobId];
  if (!mapping) return;

  const repeatableJobs = await mapping.queue.getRepeatableJobs();
  const legacyNames = new Set(mapping.legacyCommands || []);

  // Rimuovi sempre eventuali comandi legacy sostituiti (es. SYNC_STOCK_ONLY -> SYNC_DIFFERENTIAL_STOCK)
  for (const rj of repeatableJobs) {
    if (legacyNames.has(rj.name)) {
      await mapping.queue.removeRepeatableByKey(rj.key);
    }
  }

  const matchingRepeatables = repeatableJobs.filter(rj => rj.name === mapping.command);

  if (!config.enabled) {
    for (const rj of matchingRepeatables) {
      await mapping.queue.removeRepeatableByKey(rj.key);
    }
    return;
  }

  if (config.intervalUnit === 'seconds') {
    const targetEveryMs = Math.max(5, Number(config.intervalValue) || 30) * 1000;
    const delayedJobs = await mapping.queue.getDelayed(0, 100);
    const hasScheduledDelayed = delayedJobs.some(dj => dj.name === mapping.command);
    const alreadyHealthy =
      matchingRepeatables.length === 1 &&
      Number(matchingRepeatables[0].every) === targetEveryMs &&
      Boolean(matchingRepeatables[0].next && matchingRepeatables[0].next > Date.now() - 15_000) &&
      hasScheduledDelayed;

    if (alreadyHealthy) {
      log.info(`⏰ Job ${jobId} (${mapping.command}) già attivo e schedulato ogni ${config.intervalValue}s`, { module: 'api-gateway:scheduler' });
      return;
    }

    for (const rj of matchingRepeatables) {
      await mapping.queue.removeRepeatableByKey(rj.key);
    }

    // Non passare jobId statico insieme a repeat.every per evitare collisioni di deduplica in BullMQ v5
    await mapping.queue.add(
      mapping.command,
      { command: mapping.command, source: 'scheduler', storeType: mapping.storeType || 'RETAIL' },
      { repeat: { every: targetEveryMs } }
    );
    log.info(`⏰ Schedulato ${jobId} (${mapping.command}) ogni ${config.intervalValue} secondi`, { module: 'api-gateway:scheduler' });
  } else {
    const cronPattern = toCronExpression(config.intervalValue, config.intervalUnit, config.startTime);
    const delayedJobs = await mapping.queue.getDelayed(0, 100);
    const hasScheduledDelayed = delayedJobs.some(dj => dj.name === mapping.command);
    const alreadyHealthy =
      matchingRepeatables.length === 1 &&
      matchingRepeatables[0].pattern === cronPattern &&
      matchingRepeatables[0].tz === ROME_TIMEZONE &&
      Boolean(matchingRepeatables[0].next && matchingRepeatables[0].next > Date.now() - 15_000) &&
      hasScheduledDelayed;

    if (alreadyHealthy) {
      log.info(`⏰ Job ${jobId} (${mapping.command}) già attivo con cron "${cronPattern}" (${ROME_TIMEZONE})`, { module: 'api-gateway:scheduler' });
      return;
    }

    for (const rj of matchingRepeatables) {
      await mapping.queue.removeRepeatableByKey(rj.key);
    }

    await mapping.queue.add(
      mapping.command,
      { command: mapping.command, source: 'scheduler', storeType: mapping.storeType || 'RETAIL' },
      {
        repeat: { pattern: cronPattern, tz: ROME_TIMEZONE },
        ...(mapping.repeatJobId ? { jobId: mapping.repeatJobId } : {}),
      }
    );
    log.info(`⏰ Schedulato ${jobId} (${mapping.command}) con cron "${cronPattern}" (${ROME_TIMEZONE})`, { module: 'api-gateway:scheduler' });
  }
}

export async function initScheduler() {
  try {
    const configs = await prisma.schedulerConfig.findMany();
    log.info(`Sincronizzazione ${configs.length} job schedulati dal DB verso BullMQ (Redis)...`, { module: 'api-gateway:scheduler' });
    
    for (const config of configs) {
      if (config.enabled) {
        await applyJobSchedule(config.jobId, config);
      }
    }
    log.info(`✅ Sincronizzazione scheduler completata.`, { module: 'api-gateway:scheduler' });
  } catch (err: any) {
    log.error(`Errore durante initScheduler: ${err.message}`, { module: 'api-gateway:scheduler' });
  }
}

export async function adminSchedulerRoutes(app: FastifyInstance) {
  const fastify = app.withTypeProvider<ZodTypeProvider>();

  // Stato dello Scheduler
  fastify.get('/api/v1/admin/scheduler', { 
    preHandler: [requireAdmin],
    schema: {
      response: { 200: z.array(z.any()) }
    }
  }, async (request, reply) => {
    const storeType = (request.headers['x-store-context'] as string) || 'RETAIL';
    const configs = await prisma.schedulerConfig.findMany();
    const configMap = new Map(configs.map(c => [c.jobId, c]));

    // Fetch all repeatable jobs to find next run times
    const queues = [zucchettiQueue, shopifyQueue, promoQueue, typesenseQueue, zucchettiListiniQueue];
    const allRepeatableJobs = (await Promise.all(queues.map(q => q.getRepeatableJobs()))).flat();

    const state = Object.keys(JOB_MAPPINGS)
      .filter(jobId => {
        const mapping = JOB_MAPPINGS[jobId];
        if (storeType === 'B2B') {
          // Nel B2B nascondiamo i job esclusivi Retail (quelli con storeType RETAIL, e mostriamo quelli B2B)
          if (mapping.storeType === 'RETAIL') return false;
        } else {
          // Nel Retail nascondiamo i job esclusivi B2B
          if (mapping.storeType === 'B2B') return false;
        }
        return true;
      })
      .map(jobId => {
        const mapping = JOB_MAPPINGS[jobId];
        const c = configMap.get(jobId);
        
        // Find if it has an active repeatable job (matching the exact id logic if possible, or name)
        // Since we might have multiple jobs with same command but different storeType, 
        // we should look for the one with the correct jobId. But BullMQ getRepeatableJobs doesn't return our custom jobId easily.
        // We will just do best-effort for now.
        const activeRepeatableJob = allRepeatableJobs.find(rj => rj.name === mapping.command);

        return {
          id: mapping.baseId || jobId, // UI always sees the base ID (e.g. sync-stock)
          label: mapping.label,
          enabled: c?.enabled || false,
          intervalValue: c?.intervalValue || mapping.defaultInterval || 30,
          intervalUnit: c?.intervalUnit || mapping.defaultUnit || 'minutes',
          startTime: c?.startTime || null,
          status: c?.enabled ? 'active' : 'idle',
          isManualOnly: mapping.isManualOnly || false,
          cronExpression: activeRepeatableJob
            ? (activeRepeatableJob.pattern || (activeRepeatableJob.every ? `every ${Math.round(Number(activeRepeatableJob.every) / 1000)}s` : null))
            : null,
          nextRun: activeRepeatableJob ? activeRepeatableJob.next : null,
        };
      });

    return reply.status(200).send(state);
  });

  // Toggle Job
  fastify.post('/api/v1/admin/scheduler/toggle', { 
    preHandler: [requireAdmin],
    schema: {
      body: z.object({ id: z.string(), enabled: z.boolean() }),
      response: { 200: z.object({ success: z.boolean() }) }
    }
  }, async (request, reply) => {
    let { id, enabled } = request.body as any;
    const storeType = (request.headers['x-store-context'] as string) || 'RETAIL';
    id = resolveJobId(id, storeType);

    log.info(`Toggling scheduler job ${id} -> ${enabled}`, { module: 'api-gateway:scheduler' });

    const config = await prisma.schedulerConfig.upsert({
      where: { jobId: id },
      update: { enabled },
      create: { jobId: id, enabled, intervalValue: 30, intervalUnit: 'minutes' }
    });

    await applyJobSchedule(id, config);
    return reply.status(200).send({ success: true });
  });

  // Aggiorna Intervallo
  fastify.post('/api/v1/admin/scheduler/update-interval', { 
    preHandler: [requireAdmin],
    schema: {
      body: z.object({ id: z.string(), intervalValue: z.number(), intervalUnit: z.string(), startTime: z.string().nullable().optional() }),
      response: { 200: z.object({ success: z.boolean() }) }
    }
  }, async (request, reply) => {
    let { id, intervalValue, intervalUnit, startTime } = request.body as any;
    const storeType = (request.headers['x-store-context'] as string) || 'RETAIL';
    id = resolveJobId(id, storeType);

    log.info(`Updating interval for ${id} to ${intervalValue} ${intervalUnit} (startTime: ${startTime})`, { module: 'api-gateway:scheduler' });

    const config = await prisma.schedulerConfig.upsert({
      where: { jobId: id },
      update: { intervalValue, intervalUnit, startTime: startTime || null },
      create: { jobId: id, enabled: false, intervalValue, intervalUnit, startTime: startTime || null }
    });

    await applyJobSchedule(id, config);
    return reply.status(200).send({ success: true });
  });

  // Esegui Subito
  fastify.post('/api/v1/admin/scheduler/run-now', { 
    preHandler: [requireAdmin],
    schema: {
      body: z.object({ id: z.string() }),
      response: { 200: z.object({ success: z.boolean(), message: z.string() }) }
    }
  }, async (request, reply) => {
    let { id } = request.body as any;
    const storeType = (request.headers['x-store-context'] as string) || 'RETAIL';
    id = resolveJobId(id, storeType);

    const mapping = JOB_MAPPINGS[id];
    if (!mapping) return reply.status(200).send({ success: false, message: 'Job ID non valido' });

    log.info(`Running job immediately ${id}`, { module: 'api-gateway:scheduler' });
    await mapping.queue.add(mapping.command, { command: mapping.command, source: 'manual', storeType: mapping.storeType || 'RETAIL' });
    
    return reply.status(200).send({ success: true, message: 'Job avviato in background' });
  });
}
