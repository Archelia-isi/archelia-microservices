import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireAdmin } from '../auth.js';
import { log, redis, shopifyPromoQueue } from '@archelia/core';
import { Queue } from 'bullmq';

const zucchettiQueue = new Queue('zucchetti-commands', { connection: redis as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });

const shopifyQueue = new Queue('shopify-commands', { connection: redis as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });

export async function adminSyncRoutes(app: FastifyInstance) {
  const fastify = app.withTypeProvider<ZodTypeProvider>();

  // Trigger manuali per Zucchetti e Shopify
  fastify.post('/api/admin/trigger-sync/:type', { 
    preHandler: [requireAdmin],
    schema: {
      params: z.object({
        type: z.string()
      }),
      body: z.object({
        limit: z.coerce.number().optional(),
        dryRun: z.coerce.boolean().optional(),
        skipFamilyCollections: z.coerce.boolean().optional()
      }).optional(),
      response: {
        200: z.object({ success: z.boolean(), message: z.string() }),
        400: z.object({ error: z.string() })
      }
    }
  }, async (request, reply) => {
    const { type } = request.params;
    const body = request.body || {};

    log.info(`🚀 [Admin] Richiesta trigger sync: ${type}`, { payload: body, module: 'api-gateway:sync' });

    if (type === 'import-products') {
      await zucchettiQueue.add('IMPORT_PRODUCTS', { command: 'IMPORT_PRODUCTS', source: 'admin-sync' });
    } else if (type === 'sync-stock') {
      await zucchettiQueue.add('SYNC_INVENTORY', { command: 'SYNC_INVENTORY', source: 'admin-sync' });
    } else if (type === 'sync-prices') {
      await zucchettiQueue.add('SYNC_PRICING', { command: 'SYNC_PRICING', source: 'admin-sync' });
    } else if (type === 'sync-images') {
      await zucchettiQueue.add('SYNC_IMAGES', { command: 'SYNC_IMAGES', source: 'admin-sync' });
    } else if (type === 'sync-shopify') {
      await shopifyQueue.add('SYNC_ALL_PRODUCTS', { command: 'SYNC_ALL_PRODUCTS', source: 'admin-sync' });
    } else if (type === 'sync-shopify-stock') {
      await shopifyQueue.add('SYNC_STOCK_ONLY', { command: 'SYNC_STOCK_ONLY', source: 'admin-sync' });
    } else if (type === 'sync-shopify-diff-stock') {
      await shopifyQueue.add('SYNC_DIFFERENTIAL_STOCK', { command: 'SYNC_DIFFERENTIAL_STOCK', source: 'admin-sync' });
    } else if (type === 'sync-shopify-diff-prices') {
      await shopifyQueue.add('SYNC_DIFFERENTIAL_PRICES', { command: 'SYNC_DIFFERENTIAL_PRICES', source: 'admin-sync' });
    } else if (type === 'sync-shopify-barcodes') {
      await shopifyQueue.add('SYNC_BARCODES_ONLY', { command: 'SYNC_BARCODES_ONLY', source: 'admin-sync' });
    } else if (type === 'clean-promos') {
      await shopifyPromoQueue.add('CLEANUP_EXPIRED_PROMOS', {
        command: 'CLEANUP_EXPIRED_PROMOS',
        source: 'admin-sync',
      });
    } else {
      log.warn(`Trigger per ${type} non ancora implementato su BullMQ. Coda simulata.`);
      return reply.status(400).send({ error: `Tipo sync "${type}" non supportato.` });
    }

    return reply.status(200).send({ 
      success: true, 
      message: `Sync ${type} inserito in coda. Verrà processato dai worker in background.` 
    });
  });
}
