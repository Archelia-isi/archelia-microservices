import { Worker, Job } from 'bullmq';
import { log, env, createRedisConnection } from '@archelia/core';
import { CartSyncJob } from './jobs/CartSyncJob.js';
import { StorefrontSpyJob } from './jobs/StorefrontSpyJob.js';
import { EmailSenderJob } from './jobs/EmailSenderJob.js';
import { PushNotificationJob } from './jobs/PushNotificationJob.js';
import { ManualPushJob } from './jobs/ManualPushJob.js';
import { JobPlanter } from './utils/JobPlanter.js';
import { MarketingScheduler } from './scheduler.js';

export async function dispatchTrackingJob(job: Job) {
  log.info(`Elaborazione job tracking: ${job.name} (ID: ${job.id})`, { module: 'worker-marketing' });

  const hasAppCartEnvelope =
    Boolean(job.data) &&
    typeof job.data === 'object' &&
    'cartData' in job.data &&
    (job.data as any).cartData !== undefined &&
    (job.data as any).customerId !== undefined;

  if (job.name === 'app-cart-sync' || ((job.name === 'cart-update' || job.name === 'checkout-update') && hasAppCartEnvelope)) {
    return await CartSyncJob.process(job);
  }

  if (
    job.name === 'custom-cart-spy' ||
    job.name === 'custom-browse-spy' ||
    job.name === 'analytics-spy' ||
    job.name === 'metaobject-update' ||
    job.name === 'cart-update' ||
    job.name === 'checkout-update' ||
    job.name === 'checkout-create' ||
    job.name === 'order-completed'
  ) {
    return await StorefrontSpyJob.process(job);
  }

  log.warn(`Job name non gestito dal worker marketing (tracking): ${job.name}`, {
    module: 'worker-marketing',
  });
  return { ignored: true, jobName: job.name };
}

async function startWorkers() {
  const connection = createRedisConnection();
  log.info('📣 Avvio Worker Marketing...', { module: 'worker-marketing' });

  // 1. Worker per il Tracking di Shopify (Cart Sync, Storefront Spies, Analytics, Metaobject Delete)
  const trackingWorker = new Worker(
    'shopify-tracking',
    async (job) => {
      return await dispatchTrackingJob(job);
    },
    { connection: connection as any, removeOnComplete: { count: 200 }, removeOnFail: { count: 1000 } }
  );

  trackingWorker.on('completed', (job) => {
    log.info(`✅ Job ${job.name} completato con successo`, { module: 'worker-marketing' });
  });

  trackingWorker.on('failed', (job, err) => {
    log.error(`❌ Job ${job?.name} fallito: ${err.message}`, { error: err, module: 'worker-marketing' });
  });

  // 2. Worker per il Marketing vero e proprio (Email, Loop, Push)
  const marketingWorker = new Worker('marketing-queue', async (job) => {
    log.info(`Elaborazione job marketing: ${job.name} (ID: ${job.id})`, { module: 'worker-marketing' });
    
    if (job.name === 'EMAIL') {
       return await EmailSenderJob.process(job);
    }
    if (job.name === 'PUSH') {
       return await PushNotificationJob.process(job);
    }
    if (job.name === 'SEND_WEB_PUSH') {
       return await ManualPushJob.process(job);
    }
    if (job.name === 'SYNC_PROMO_PUSHES') {
       await JobPlanter.syncPromoPushes();
       return { success: true };
    }

    log.warn(`Job name non gestito dal worker marketing (marketing): ${job.name}`);
  }, { connection: connection as any, removeOnComplete: { count: 200 }, removeOnFail: { count: 1000 } });

  marketingWorker.on('completed', (job) => {
    log.info(`✅ Job Marketing ${job.name} completato con successo`, { module: 'worker-marketing' });
  });

  marketingWorker.on('failed', (job, err) => {
    log.error(`❌ Job Marketing ${job?.name} fallito: ${err.message}`, { error: err, module: 'worker-marketing' });
  });

  // 3. Avvio Scheduler per le automazioni
  log.info('🕒 Avvio Marketing Scheduler (ogni 5 minuti)', { module: 'worker-marketing' });
  setInterval(async () => {
    await MarketingScheduler.processPendingJobs();
  }, 5 * 60 * 1000); // Ogni 5 minuti
  // Esecuzione immediata al boot
  setTimeout(() => MarketingScheduler.processPendingJobs(), 2000);
}

if (process.env.ARCHELIA_SKIP_WORKER_AUTOSTART !== 'true') {
  startWorkers().catch(err => {
    log.fatal(`Errore irreversibile avvio worker: ${err.message}`, { error: err, module: 'worker-marketing' });
    process.exit(1);
  });
}
