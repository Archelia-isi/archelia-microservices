import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { log, redis, zucchettiListiniQueue } from '@archelia/core';
import { prisma } from '@archelia/database';
import { Queue } from 'bullmq';

const zucchettiQueue = new Queue('zucchetti-commands', { connection: redis as any });
const shopifyQueue = new Queue('shopify-commands', { connection: redis as any });
const marketingQueue = new Queue('marketing-queue', { connection: redis as any });
const promoQueue = new Queue('shopify-promo', { connection: redis as any });
const typesenseQueue = new Queue('typesense-commands', { connection: redis as any });

type JobMapping = { queue: Queue, command: string, label: string, isManualOnly?: boolean, defaultInterval?: number, defaultUnit?: string, storeType?: string, baseId?: string };

const JOB_MAPPINGS: Record<string, JobMapping> = {
  'elmark-auto-listini': { queue: zucchettiListiniQueue, command: 'AUTO_SYNC_ELMARK_PRICES', label: '⚡ Aggiornamento Automatico Prezzi Elmark → Zucchetti', defaultInterval: 1, defaultUnit: 'days' },
  'sync-mid-zuc': { queue: zucchettiQueue, command: 'IMPORT_PRODUCTS', label: '📥 Import Prodotti Zucchetti', defaultInterval: 1, defaultUnit: 'days' },
  'sync-promo': { queue: promoQueue, command: 'CLEANUP_EXPIRED_PROMOS', label: '🧹 Pulizia Promozioni', defaultInterval: 24, defaultUnit: 'hours' },
  'sync-mid-zuc-stock': { queue: zucchettiQueue, command: 'SYNC_INVENTORY', label: '📦 Sync Giacenze', defaultInterval: 30, defaultUnit: 'minutes' },
  'sync-mid-zuc-price': { queue: zucchettiQueue, command: 'SYNC_PRICING', label: '💰 Sync Prezzi', defaultInterval: 3, defaultUnit: 'days' },
  'sync-images': { queue: zucchettiQueue, command: 'SYNC_IMAGES', label: '📸 Sync Immagini', defaultInterval: 24, defaultUnit: 'hours' },
  'sync-shopify-push': { queue: shopifyQueue, command: 'SYNC_ALL_PRODUCTS', label: '🛍️ Sync Shopify (Tutto)', defaultInterval: 1, defaultUnit: 'days', storeType: 'RETAIL' },
  'sync-stock': { queue: shopifyQueue, command: 'SYNC_STOCK_ONLY', label: '📦 Sync Stock Shopify', defaultInterval: 30, defaultUnit: 'minutes', storeType: 'RETAIL' },
  
  // Varianti isolate per B2B
  'sync-shopify-push-b2b': { queue: shopifyQueue, command: 'SYNC_ALL_PRODUCTS', label: '🛍️ Sync Shopify (Tutto) [B2B]', defaultInterval: 1, defaultUnit: 'days', storeType: 'B2B', baseId: 'sync-shopify-push' },
  'sync-stock-b2b': { queue: shopifyQueue, command: 'SYNC_STOCK_ONLY', label: '📦 Sync Stock Shopify [B2B]', defaultInterval: 30, defaultUnit: 'minutes', storeType: 'B2B', baseId: 'sync-stock' },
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
    case 'hours':   return `${minute} */${value} * * *`;
    case 'days':    return `${minute} ${hour} */${value} * *`;
    default:        return `*/${value} * * * *`;
  }
}

async function applyJobSchedule(jobId: string, config: any) {
  const mapping = JOB_MAPPINGS[jobId];
  if (!mapping) return;

  // Rimuovi eventuali job ripetibili precedenti per questo ID
  const repeatableJobs = await mapping.queue.getRepeatableJobs();
  for (const rj of repeatableJobs) {
    if (rj.name === mapping.command) {
      await mapping.queue.removeRepeatableByKey(rj.key);
    }
  }

  // Se disabilitato, abbiamo già rimosso, quindi ok.
  if (!config.enabled) return;

  if (config.intervalUnit === 'seconds') {
    await mapping.queue.add(mapping.command, { command: mapping.command, source: 'scheduler', storeType: mapping.storeType || 'RETAIL' }, {
      repeat: { every: config.intervalValue * 1000 },
      jobId: `${mapping.command}_${jobId}` // distinguish between retail and b2b in repeatable keys if possible, but bullmq uses name
    });
    log.info(`⏰ Schedulato ${jobId} ogni ${config.intervalValue} secondi`, { module: 'api-gateway:scheduler' });
  } else {
    const cronPattern = toCronExpression(config.intervalValue, config.intervalUnit, config.startTime);
    await mapping.queue.add(mapping.command, { command: mapping.command, source: 'scheduler', storeType: mapping.storeType || 'RETAIL' }, {
      repeat: { pattern: cronPattern },
      jobId: `${mapping.command}_${jobId}`
    });
    log.info(`⏰ Schedulato ${jobId} con cron "${cronPattern}"`, { module: 'api-gateway:scheduler' });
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
        const activeRepeatableJob = allRepeatableJobs.find(rj => rj.name === mapping.command && rj.id === `${mapping.command}_${jobId}`);

        return {
          id: mapping.baseId || jobId, // UI always sees the base ID (e.g. sync-stock)
          label: mapping.label,
          enabled: c?.enabled || false,
          intervalValue: c?.intervalValue || mapping.defaultInterval || 30,
          intervalUnit: c?.intervalUnit || mapping.defaultUnit || 'minutes',
          startTime: c?.startTime || null,
          status: c?.enabled ? 'active' : 'idle',
          isManualOnly: mapping.isManualOnly || false,
          cronExpression: activeRepeatableJob ? activeRepeatableJob.pattern : null,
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
