import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { isDatabaseSafeToWrite, log, shopifyPromoQueue } from '@archelia/core';
import { prisma } from '@archelia/database';

const LOG_MODULE = 'api-gateway:promo';

// Alias semantico richiesto dalla specifica (punta alla coda BullMQ condivisa 'shopify-promo')
const promoQueue = shopifyPromoQueue;

export const PROMO_TYPES = [
  'bxgy',
  'buy_x_get_y',
  'percentuale',
  'fisso',
  'sconto_percentuale',
  'sconto_fisso',
  '3x2',
  'spedizione_gratuita',
  'sconto_ordine',
  'bundle',
  'flash_deal',
  'taglio_prezzo',
] as const;

export type PromoTypeInput = (typeof PROMO_TYPES)[number];

const SkuListInputSchema = z.union([z.array(z.string()), z.string()]);

export const ManualPromoBodySchema = z.object({
  titolo: z.string().min(1),
  descrizione: z.string().optional(),
  tipo_promozione: z.enum(PROMO_TYPES),
  attivo: z.boolean().optional(),
  valore_sconto: z.number().min(0).optional(),
  sconto_percentuale: z.number().min(0).max(100).optional(),
  sconto_fisso: z.number().min(0).optional(),
  quantita_minima: z.number().int().min(1).optional(),
  uses_per_order_limit: z.number().int().min(1).optional(),
  non_cumulabile: z.boolean().optional(),
  codice_sconto: z.string().optional(),
  collezione_target: z.string().optional(),
  famiglia_target: z.string().optional(),
  prodotti_target: SkuListInputSchema.optional(),
  prodotti_target_sku: z.array(z.string()).optional(),
  prodotti_regalo: SkuListInputSchema.optional(),
  prodotti_regalo_sku: z.array(z.string()).optional(),
  data_inizio: z.string().optional(),
  data_fine: z.string().optional(),
  badge_testo: z.string().optional(),
  badge_colore: z.string().optional(),
  priorita: z.number().optional(),
  inviaNotificaPush: z.boolean().optional(),
  mostra_strip: z.boolean().optional(),
  mostra_in_strip: z.boolean().optional(),
  mostra_banner: z.boolean().optional(),
  mostra_in_banner: z.boolean().optional(),
  link_cta: z.string().optional(),
  testo_cta: z.string().optional(),
  target_mode: z.string().optional(),
  regia_ai: z.string().optional(),
});

export const UpdateManualPromoBodySchema = ManualPromoBodySchema.partial();

const PromoIdParamsSchema = z.object({
  id: z.string().min(1),
});

const AlignCombinesWithBodySchema = z.object({
  dryRun: z.boolean().optional(),
});

const VariantLocksQuerySchema = z.object({
  status: z.enum(['SCHEDULED', 'ACTIVE', 'RESTORED', 'CANCELLED']).optional(),
  registryStatus: z.string().optional(),
  sku: z.string().optional(),
  metaobjectId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

function normalizeSkuList(raw: string[] | string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const items = Array.isArray(raw) ? raw : raw.split(',');
  const cleaned = items.map((s) => s.trim()).filter((s) => s.length > 0);
  if (cleaned.length > 0) return cleaned;
  return Array.isArray(raw) ? [] : undefined;
}

export function normalizeMetaobjectGid(rawId: string): string {
  let decoded = rawId.trim();
  try {
    decoded = decodeURIComponent(decoded).trim();
  } catch {
    // Mantiene il valore trimmato se il percent-encoding non è decodificabile
  }
  if (!decoded) return '';
  if (decoded.startsWith('gid://')) {
    return decoded;
  }
  return `gid://shopify/Metaobject/${decoded}`;
}

type ManualPromoBody = z.infer<typeof ManualPromoBodySchema>;
type UpdateManualPromoBody = z.infer<typeof UpdateManualPromoBodySchema>;

function buildNormalizedPromoQueuePayload(
  body: ManualPromoBody | UpdateManualPromoBody,
  mode: 'create' | 'update'
): Record<string, unknown> {
  const normalizedTipo =
    body.tipo_promozione === 'buy_x_get_y' ? 'bxgy' : body.tipo_promozione;

  const isFixedType =
    normalizedTipo === 'fisso' ||
    normalizedTipo === 'sconto_fisso' ||
    normalizedTipo === 'taglio_prezzo';

  const resolvedScontoFisso =
    body.sconto_fisso ?? (isFixedType ? body.valore_sconto : undefined);

  const resolvedProdottiTarget =
    normalizeSkuList(body.prodotti_target) ??
    normalizeSkuList(body.prodotti_target_sku);

  const resolvedProdottiRegalo =
    normalizeSkuList(body.prodotti_regalo) ??
    normalizeSkuList(body.prodotti_regalo_sku);

  const resolvedMostraStrip = body.mostra_strip ?? body.mostra_in_strip;
  const resolvedMostraBanner = body.mostra_banner ?? body.mostra_in_banner;

  const candidate: Record<string, unknown> = {
    titolo: body.titolo,
    descrizione: body.descrizione,
    tipo_promozione: normalizedTipo,
    attivo: mode === 'create' ? (body.attivo ?? true) : body.attivo,
    valore_sconto: body.valore_sconto,
    sconto_percentuale: body.sconto_percentuale,
    sconto_fisso: resolvedScontoFisso,
    quantita_minima: body.quantita_minima,
    uses_per_order_limit: body.uses_per_order_limit,
    non_cumulabile: body.non_cumulabile,
    codice_sconto: body.codice_sconto,
    collezione_target: body.collezione_target,
    famiglia_target: body.famiglia_target,
    prodotti_target: resolvedProdottiTarget,
    prodotti_regalo: resolvedProdottiRegalo,
    data_inizio: body.data_inizio,
    data_fine: body.data_fine,
    badge_testo: body.badge_testo,
    badge_colore: body.badge_colore,
    priorita: body.priorita,
    inviaNotificaPush: body.inviaNotificaPush,
    mostra_strip: resolvedMostraStrip,
    mostra_banner: resolvedMostraBanner,
    link_cta: body.link_cta,
    testo_cta: body.testo_cta,
  };

  return Object.fromEntries(
    Object.entries(candidate).filter(([, value]) => value !== undefined)
  );
}

export default async function adminPromoRoutes(app: FastifyInstance) {
  const fastify = app.withTypeProvider<ZodTypeProvider>();

  fastify.post(
    '/api/admin/promo/trigger',
    {
      preHandler: [requireAdmin],
      schema: {
        body: z.object({
          action: z.enum(['apply', 'revert']),
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            message: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { action } = request.body;

      await promoQueue.add('promo-trigger', { action });

      return reply.send({
        success: true,
        message: `Azione promo '${action}' accodata con successo!`,
      });
    }
  );

  fastify.get(
    '/api/admin/promo/health',
    {
      preHandler: [requireAdmin],
      schema: {
        response: {
          200: z.object({
            status: z.string(),
          }),
        },
      },
    },
    async (_request, reply) => {
      return reply.send({ status: 'ok' });
    }
  );

  // Creazione promozione manuale (BXGY, Multi-Giorno compare_at_price, Coupon, Spedizione gratuita, ecc.)
  fastify.post(
    '/api/admin/promo/manual',
    {
      preHandler: [requireAdmin],
      schema: {
        body: ManualPromoBodySchema,
      },
    },
    async (request, reply) => {
      const payload = buildNormalizedPromoQueuePayload(request.body, 'create');
      const job = await promoQueue.add('CREATE_MANUAL_PROMO', payload);

      return reply.send({
        success: true,
        jobId: job.id,
        message: 'Creazione promozione manuale accodata.',
      });
    }
  );

  // Allineamento combinesWith sugli sconti automatici attivi
  fastify.post(
    '/api/admin/promo/align-combines-with',
    {
      preHandler: [requireAdmin],
    },
    async (request, reply) => {
      let extraOptions: { dryRun?: boolean } = {};
      if (request.body !== undefined && request.body !== null && request.body !== '') {
        const parsed = AlignCombinesWithBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({
            success: false,
            message: 'Parametri body non validi per align-combines-with.',
            issues: parsed.error.issues,
          });
        }
        if (parsed.data.dryRun !== undefined) {
          extraOptions = { dryRun: parsed.data.dryRun };
        }
      }

      const job = await promoQueue.add('ALIGN_DISCOUNTS_COMBINES_WITH', {
        requestedAt: new Date().toISOString(),
        ...extraOptions,
      });

      return reply.send({
        success: true,
        jobId: job.id,
        message: 'Allineamento combinesWith sconti attivi accodato.',
      });
    }
  );

  // Stato live dei lock prezzi variante (compare_at_price) e del registro promozioni Shopify
  fastify.get(
    '/api/admin/promo/variant-locks',
    {
      preHandler: [requireAdmin],
      schema: {
        querystring: VariantLocksQuerySchema,
      },
    },
    async (request, reply) => {
      try {
        const { status, registryStatus, sku, metaobjectId, limit } = request.query;
        const take = limit ?? 200;

        const lockWhere: Record<string, unknown> = {};
        if (status) {
          lockWhere.status = status;
        }
        if (sku && sku.trim().length > 0) {
          lockWhere.sku = { contains: sku.trim(), mode: 'insensitive' };
        }
        if (metaobjectId && metaobjectId.trim().length > 0) {
          lockWhere.metaobjectId = normalizeMetaobjectGid(metaobjectId);
        }

        const registryWhere: Record<string, unknown> = {};
        if (registryStatus && registryStatus.trim().length > 0) {
          registryWhere.status = registryStatus.trim().toUpperCase();
        }
        if (metaobjectId && metaobjectId.trim().length > 0) {
          registryWhere.metaobjectId = normalizeMetaobjectGid(metaobjectId);
        }

        const [locks, promotions, lockGroups, allRegistryStats] = await Promise.all([
          prisma.shopifyVariantPromoLock.findMany({
            where: lockWhere as any,
            orderBy: [{ updatedAt: 'desc' }],
            take,
          }),
          prisma.shopifyPromotionRegistry.findMany({
            where: registryWhere as any,
            orderBy: [{ updatedAt: 'desc' }],
            take,
          }),
          prisma.shopifyVariantPromoLock.groupBy({
            by: ['status'],
            _count: { _all: true },
          }),
          prisma.shopifyPromotionRegistry.findMany({
            select: {
              status: true,
              promoType: true,
              isCodeDiscount: true,
              usesVariantCompareAt: true,
            },
          }),
        ]);

        const lockStatusCounts: Record<string, number> = {
          SCHEDULED: 0,
          ACTIVE: 0,
          RESTORED: 0,
          CANCELLED: 0,
        };
        let totalLocks = 0;
        for (const group of lockGroups) {
          lockStatusCounts[group.status] = group._count._all;
          totalLocks += group._count._all;
        }

        const registrySummary = {
          total: allRegistryStats.length,
          active: allRegistryStats.filter((r) => r.status === 'ACTIVE').length,
          scheduled: allRegistryStats.filter((r) => r.status === 'SCHEDULED').length,
          usesVariantCompareAt: allRegistryStats.filter((r) => r.usesVariantCompareAt).length,
          codeDiscounts: allRegistryStats.filter((r) => r.isCodeDiscount).length,
          bxgy: allRegistryStats.filter((r) => r.promoType === 'bxgy' || r.promoType === '3x2').length,
        };

        return reply.send({
          success: true,
          summary: {
            locks: {
              scheduled: lockStatusCounts.SCHEDULED || 0,
              active: lockStatusCounts.ACTIVE || 0,
              restored: lockStatusCounts.RESTORED || 0,
              cancelled: lockStatusCounts.CANCELLED || 0,
              total: totalLocks,
            },
            registry: registrySummary,
          },
          locks,
          promotions,
          registry: promotions,
        });
      } catch (e: any) {
        log.error(`Errore lettura variant-locks/registry: ${e.message}`, { module: LOG_MODULE });
        return reply.status(500).send({
          success: false,
          message: 'Errore interno durante la lettura dei lock promozioni.',
        });
      }
    }
  );

  // Avvio manuale Brain AI (Test)
  fastify.post(
    '/api/admin/promo/auto/run',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      await promoQueue.add('RUN_AUTO_PROMO_BRAIN', { isManualToday: true });
      return reply.send({ success: true, message: 'Auto Promo Brain avviato.' });
    }
  );

  // Forzatura Flash Deal immediato
  fastify.post(
    '/api/admin/promo/flash/run',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      await promoQueue.add('TEST_FLASH_DEAL', {});
      return reply.send({ success: true, message: 'Flash Deal forzato avviato.' });
    }
  );

  // Salvataggio impostazioni automazioni promozionali
  fastify.post(
    '/api/admin/promo/auto/settings',
    {
      preHandler: [requireAdmin],
    },
    async (request, reply) => {
      if (!isDatabaseSafeToWrite()) {
        log.info(
          '🛡️ [DRY-RUN] Intercettato salvataggio impostazioni PromoAuto (DB Produzione protetto).',
          { module: LOG_MODULE }
        );
        return reply.send({ success: true, message: 'Dry-run: impostazioni "salvate" nei log.' });
      }

      try {
        const payload = request.body as any;
        await prisma.autoPromoSettings.upsert({
          where: { id: 'singleton' },
          update: payload,
          create: { id: 'singleton', ...payload },
        });
        return reply.send({ success: true, message: 'Impostazioni salvate con successo.' });
      } catch (e: any) {
        log.error(`Errore nel salvataggio delle impostazioni: ${e.message}`, { module: LOG_MODULE });
        return reply.status(500).send({ success: false, message: 'Errore interno.' });
      }
    }
  );

  // Aggiornamento promozione manuale esistente (Metaobject + Discount / VariantPromoLock)
  fastify.put(
    '/api/admin/promo/:id',
    {
      preHandler: [requireAdmin],
      schema: {
        params: PromoIdParamsSchema,
        body: UpdateManualPromoBodySchema,
      },
    },
    async (request, reply) => {
      const metaobjectId = normalizeMetaobjectGid(request.params.id);
      if (!metaobjectId) {
        return reply.status(400).send({
          success: false,
          message: 'ID promozione non valido.',
        });
      }

      const normalizedData = buildNormalizedPromoQueuePayload(request.body, 'update');
      const job = await promoQueue.add('UPDATE_MANUAL_PROMO', {
        metaobjectId,
        ...normalizedData,
      });

      return reply.send({
        success: true,
        jobId: job.id,
        metaobjectId,
        message: 'Aggiornamento promozione accodato.',
      });
    }
  );

  // Eliminazione promozione manuale (ripristino compare_at_price + delete Discount/Metaobject)
  fastify.delete(
    '/api/admin/promo/:id',
    {
      preHandler: [requireAdmin],
      schema: {
        params: PromoIdParamsSchema,
      },
    },
    async (request, reply) => {
      const metaobjectId = normalizeMetaobjectGid(request.params.id);
      if (!metaobjectId) {
        return reply.status(400).send({
          success: false,
          message: 'ID promozione non valido.',
        });
      }

      const job = await promoQueue.add('DELETE_MANUAL_PROMO', { metaobjectId });

      return reply.send({
        success: true,
        jobId: job.id,
        metaobjectId,
        message: 'Eliminazione promozione accodata.',
      });
    }
  );
}
