import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { env, isDatabaseSafeToWrite, log, shopifyPromoQueue } from '@archelia/core';
import { prisma } from '@archelia/database';
import { shopifyGraphQL } from '@archelia/shopify';
import { generatePromoCopy } from '@archelia/ai';

const LOG_MODULE = 'api-gateway:promo';
const ROME_TIMEZONE = 'Europe/Rome';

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

const AiCopyBodySchema = z.object({
  tipo_promozione: z.string().min(1),
  valore_sconto: z.coerce.number().optional(),
  regia_ai: z.string().optional(),
  target: z.string().optional(),
  field: z.enum(['all', 'titolo', 'descrizione', 'badge']).optional(),
});

const AutopilotToggleBodySchema = z.object({
  enabled: z.boolean(),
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

function extractNumericShopifyId(rawId: string | null | undefined): string {
  if (!rawId) return '';
  const trimmed = String(rawId).trim();
  if (!trimmed) return '';
  const parts = trimmed.split('/');
  return parts[parts.length - 1] || trimmed;
}

function normalizeProductGid(rawId: string | null | undefined): string {
  const num = extractNumericShopifyId(rawId);
  if (!num) return '';
  if (String(rawId).trim().startsWith('gid://shopify/Product/')) {
    return String(rawId).trim();
  }
  return `gid://shopify/Product/${num}`;
}

function getTodayRomeDateStr(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ROME_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const year = parts.find((p) => p.type === 'year')?.value ?? String(now.getUTCFullYear());
  const month =
    parts.find((p) => p.type === 'month')?.value ??
    String(now.getUTCMonth() + 1).padStart(2, '0');
  const day =
    parts.find((p) => p.type === 'day')?.value ?? String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item ?? '').trim()).filter(Boolean);
    }
  } catch {
    // Se non è JSON array, tratta come singolo valore o CSV
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const DEFAULT_AUTO_PROMO_SETTINGS = {
  id: 'singleton',
  isActive: false,
  aiAutopilotEnabled: false,
  aiPrioritySkus: [] as string[],
  dailyDealsEnabled: true,
  flashDealsEnabled: true,
  standardHourlyEnabled: true,
  deadStockDiscount: 30,
  deadStockMonths: 6,
  deadStockItemCount: 10,
  flashDealDiscount: 40,
  flashDealsPerDay: 4,
  flashDealDurations: '1,1,1,1',
  flashDealHours: '10,14,18,21',
  standardHourlyDiscount: 30,
  standardHourlyPerDay: 4,
  standardHourlyMonths: 6,
  standardHourlyDurations: '1,1,1,1',
  standardHourlyHours: '11,15,19,22',
  blacklistedCategories: [] as string[],
  sloganMode: 'STATIC',
  staticSlogans: [] as string[],
  dailyTargetBrands: [] as string[],
  dailyTargetGroups: [] as string[],
  dailyTargetFamilies: [] as string[],
  dailyTargetCategories: [] as string[],
  flashTargetBrands: [] as string[],
  flashTargetGroups: [] as string[],
  flashTargetFamilies: [] as string[],
  flashTargetCategories: [] as string[],
  stdTargetBrands: [] as string[],
  stdTargetGroups: [] as string[],
  stdTargetFamilies: [] as string[],
  stdTargetCategories: [] as string[],
};

function sanitizeStringArrayField(val: unknown): string[] | undefined {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) {
    return val.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  if (typeof val === 'string') {
    return val
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return undefined;
}

function sanitizeAutoPromoSettingsUpdate(raw: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};

  const boolKeys = [
    'isActive',
    'aiAutopilotEnabled',
    'dailyDealsEnabled',
    'flashDealsEnabled',
    'standardHourlyEnabled',
  ] as const;
  for (const key of boolKeys) {
    if (typeof raw[key] === 'boolean') {
      out[key] = raw[key];
    }
  }

  const intKeys = [
    'deadStockDiscount',
    'deadStockMonths',
    'deadStockItemCount',
    'flashDealDiscount',
    'flashDealsPerDay',
    'standardHourlyDiscount',
    'standardHourlyPerDay',
    'standardHourlyMonths',
  ] as const;
  for (const key of intKeys) {
    if (raw[key] !== undefined && raw[key] !== null && raw[key] !== '') {
      const n = Number(raw[key]);
      if (Number.isFinite(n)) {
        out[key] = Math.round(n);
      }
    }
  }

  const strKeys = [
    'flashDealDurations',
    'flashDealHours',
    'standardHourlyDurations',
    'standardHourlyHours',
    'sloganMode',
  ] as const;
  for (const key of strKeys) {
    if (typeof raw[key] === 'string') {
      out[key] = raw[key].trim();
    }
  }

  const arrayKeys = [
    'aiPrioritySkus',
    'blacklistedCategories',
    'staticSlogans',
    'dailyTargetBrands',
    'dailyTargetGroups',
    'dailyTargetFamilies',
    'dailyTargetCategories',
    'flashTargetBrands',
    'flashTargetGroups',
    'flashTargetFamilies',
    'flashTargetCategories',
    'stdTargetBrands',
    'stdTargetGroups',
    'stdTargetFamilies',
    'stdTargetCategories',
  ] as const;
  for (const key of arrayKeys) {
    const arr = sanitizeStringArrayField(raw[key]);
    if (arr !== undefined) {
      out[key] = arr;
    }
  }

  return out;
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

interface EnrichedPromoProduct {
  gid: string;
  sku: string;
  title: string;
  price: number;
  imageUrl: string | null;
  stock: number;
  stockEk: number;
  isFlashPromoLock: boolean;
  source: 'ZUCCHETTI' | 'ELMARK';
}

type LiveOfferStatus = 'ACTIVE_NOW' | 'SCHEDULED' | 'EXPIRED' | 'PAUSED';

function buildFallbackBadge(tipo: string, valoreSconto?: number): string {
  const clean = tipo.toLowerCase();
  if (clean.includes('spedizione')) return 'SPEDIZIONE FREE';
  if (clean.includes('bxgy') || clean.includes('buy_x') || clean.includes('3x2')) {
    return 'OMAGGIO IN CARRELLO';
  }
  if (clean.includes('fisso') || clean.includes('taglio')) {
    return valoreSconto && valoreSconto > 0 ? `SCONTO -€${valoreSconto}` : 'TAGLIO PREZZO';
  }
  return valoreSconto && valoreSconto > 0 ? `PROMO -${valoreSconto}%` : 'SUPER OFFERTA';
}

function buildFallbackCopy(
  tipo: string,
  valoreSconto?: number,
  target?: string
): { titolo: string; descrizione: string; badge_testo: string } {
  const cleanTarget = target?.trim() || 'Selezione Professionale';
  const clean = tipo.toLowerCase();

  if (clean.includes('spedizione')) {
    return {
      titolo: `Spedizione Gratuita su ${cleanTarget}`,
      descrizione: `Approfitta ora della spedizione gratuita dedicata a ${cleanTarget}. Offerta valida per un periodo limitato fino a esaurimento disponibilità.`,
      badge_testo: 'SPEDIZIONE FREE',
    };
  }
  if (clean.includes('bxgy') || clean.includes('buy_x') || clean.includes('3x2')) {
    return {
      titolo: `Speciale Vault Premi: Omaggio su ${cleanTarget}`,
      descrizione: `Acquista i prodotti selezionati di ${cleanTarget} e ricevi subito il tuo premio omaggio direttamente nel carrello.`,
      badge_testo: 'OMAGGIO IN CARRELLO',
    };
  }
  if (clean.includes('fisso') || clean.includes('taglio')) {
    const amt = valoreSconto && valoreSconto > 0 ? `€${valoreSconto}` : 'Extra';
    return {
      titolo: `Taglio Prezzo ${amt} su ${cleanTarget}`,
      descrizione: `Risparmio immediato di ${amt} sui migliori articoli ${cleanTarget}. Blocca il prezzo scontato prima della scadenza.`,
      badge_testo: buildFallbackBadge(tipo, valoreSconto),
    };
  }

  const pct = valoreSconto && valoreSconto > 0 ? `-${valoreSconto}%` : 'Speciale';
  return {
    titolo: `Speciale ${cleanTarget} ${pct}`,
    descrizione: `Occasione imperdibile su ${cleanTarget}: approfitta subito dello sconto ${pct} riservato agli ordini online.`,
    badge_testo: buildFallbackBadge(tipo, valoreSconto),
  };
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

  // Lettura impostazioni automazioni promozionali + opzioni tassonomia reali
  fastify.get(
    '/api/admin/promo/auto/settings',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      try {
        let settings = await prisma.autoPromoSettings.findUnique({
          where: { id: 'singleton' },
        });

        if (!settings) {
          if (isDatabaseSafeToWrite()) {
            settings = await prisma.autoPromoSettings.create({
              data: { id: 'singleton' },
            });
          } else {
            settings = {
              ...DEFAULT_AUTO_PROMO_SETTINGS,
              updatedAt: new Date(),
            } as any;
          }
        }

        const [
          webProducts,
          brandsRows,
          productGroupsRows,
          productCategoriesRows,
          familiesRows,
          categoriesRows,
        ] = await Promise.all([
          prisma.product.findMany({
            where: { publishedOnWeb: true },
            select: {
              brand: true,
              productGroup: true,
              family: true,
              category: true,
            },
            distinct: ['brand', 'productGroup', 'family', 'category'],
          }),
          prisma.brand.findMany({ orderBy: { name: 'asc' } }),
          prisma.productGroup.findMany({ orderBy: { name: 'asc' } }),
          prisma.productCategory.findMany({ orderBy: { name: 'asc' } }),
          prisma.family.findMany({ orderBy: { name: 'asc' } }),
          prisma.homogeneousCategory.findMany({ orderBy: { name: 'asc' } }),
        ]);

        const activeBrandCodes = new Set(
          webProducts.map((p) => p.brand?.trim()).filter(Boolean) as string[]
        );
        const activeGroupCodes = new Set(
          webProducts.map((p) => p.productGroup?.trim()).filter(Boolean) as string[]
        );
        const activeFamilyCodes = new Set(
          webProducts.map((p) => p.family?.trim()).filter(Boolean) as string[]
        );
        const activeCategoryCodes = new Set(
          webProducts.map((p) => p.category?.trim()).filter(Boolean) as string[]
        );

        const brandNameMap = new Map(brandsRows.map((b) => [b.code, b.name]));
        const groupNameMap = new Map<string, string>();
        for (const pg of productCategoriesRows) groupNameMap.set(pg.code, pg.name);
        for (const pg of productGroupsRows) groupNameMap.set(pg.code, pg.name);
        const familyNameMap = new Map(familiesRows.map((f) => [f.code, f.name]));
        const categoryNameMap = new Map(categoriesRows.map((c) => [c.code, c.name]));

        const buildOptions = (
          activeCodes: Set<string>,
          nameMap: Map<string, string>,
          fallbackRows: Array<{ code: string; name: string }>
        ) => {
          const codes =
            activeCodes.size > 0
              ? Array.from(activeCodes)
              : fallbackRows.map((r) => r.code);
          return codes
            .map((code) => ({
              code,
              name: nameMap.get(code) || code,
            }))
            .sort((a, b) => a.name.localeCompare(b.name, 'it', { sensitivity: 'base' }));
        };

        const taxonomy = {
          brands: buildOptions(activeBrandCodes, brandNameMap, brandsRows),
          productGroups: buildOptions(
            activeGroupCodes,
            groupNameMap,
            productGroupsRows.length > 0 ? productGroupsRows : productCategoriesRows
          ),
          families: buildOptions(activeFamilyCodes, familyNameMap, familiesRows),
          categories: buildOptions(activeCategoryCodes, categoryNameMap, categoriesRows),
        };

        return reply.send({
          success: true,
          settings,
          data: settings,
          taxonomy,
          dryRunMode: !env.ENABLE_GLOBAL_WRITES,
        });
      } catch (e: any) {
        log.error(`Errore lettura auto/settings: ${e.message}`, { module: LOG_MODULE });
        return reply.status(500).send({
          success: false,
          message: 'Errore interno durante la lettura delle impostazioni promozioni.',
          error: e.message,
        });
      }
    }
  );

  // Panoramica Live Completa (Shopify Metaobjects + AiPromoEvent + Registry/Locks + Collezioni)
  fastify.get(
    '/api/admin/promo/live-overview',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      try {
        const now = new Date();
        const nowMs = now.getTime();
        const todayRomeStr = getTodayRomeDateStr(now);

        const LIVE_OVERVIEW_GQL = `
          query GetLivePromoOverview {
            promozione: metaobjects(type: "archelia_promozione", first: 50) {
              edges {
                node {
                  id
                  handle
                  updatedAt
                  fields {
                    key
                    value
                    reference {
                      ... on Collection {
                        id
                        title
                        handle
                      }
                    }
                  }
                }
              }
            }
            giornaliero: metaobjects(type: "archelia_giornaliero", first: 20) {
              edges {
                node {
                  id
                  handle
                  updatedAt
                  fields {
                    key
                    value
                  }
                }
              }
            }
            orario: metaobjects(type: "archelia_orario", first: 50) {
              edges {
                node {
                  id
                  handle
                  updatedAt
                  fields {
                    key
                    value
                  }
                }
              }
            }
          }
        `;

        const [gqlOutcome, aiEventsOutcome, registryOutcome, locksOutcome, collectionsOutcome] =
          await Promise.allSettled([
            shopifyGraphQL<{
              promozione?: { edges?: Array<{ node: any }> };
              giornaliero?: { edges?: Array<{ node: any }> };
              orario?: { edges?: Array<{ node: any }> };
            }>(LIVE_OVERVIEW_GQL),
            prisma.aiPromoEvent.findMany({
              orderBy: { startsAt: 'desc' },
              take: 100,
            }),
            prisma.shopifyPromotionRegistry.findMany({
              orderBy: { updatedAt: 'desc' },
              take: 150,
            }),
            prisma.shopifyVariantPromoLock.findMany({
              where: { status: { in: ['ACTIVE', 'SCHEDULED'] } },
              orderBy: { updatedAt: 'desc' },
            }),
            prisma.shopifyCollection.findMany({
              where: { shopifyId: { not: null }, toDelete: false },
              orderBy: { title: 'asc' },
            }),
          ]);

        let shopifyWarning: string | null = null;
        const gqlData: {
          promozione?: { edges?: Array<{ node: any }> };
          giornaliero?: { edges?: Array<{ node: any }> };
          orario?: { edges?: Array<{ node: any }> };
        } =
          gqlOutcome.status === 'fulfilled'
            ? gqlOutcome.value
            : (() => {
                shopifyWarning =
                  gqlOutcome.reason?.message || 'Impossibile contattare Shopify GraphQL';
                log.warn(`Lettura GraphQL live-overview parziale: ${shopifyWarning}`, {
                  module: LOG_MODULE,
                });
                return {};
              })();

        const aiEvents = aiEventsOutcome.status === 'fulfilled' ? aiEventsOutcome.value : [];
        const registryRows = registryOutcome.status === 'fulfilled' ? registryOutcome.value : [];
        const activeOrScheduledLocks =
          locksOutcome.status === 'fulfilled' ? locksOutcome.value : [];
        let dbCollections =
          collectionsOutcome.status === 'fulfilled' ? collectionsOutcome.value : [];

        // Se la tabella locale shopify_collections fosse vuota, fallback diretto alle collezioni Shopify GraphQL
        if (dbCollections.length === 0) {
          try {
            const collGql = await shopifyGraphQL<{
              collections?: {
                edges?: Array<{ node: { id: string; title: string; handle: string } }>;
              };
            }>(`
              query GetFallbackCollections {
                collections(first: 250, sortKey: TITLE) {
                  edges {
                    node {
                      id
                      title
                      handle
                    }
                  }
                }
              }
            `);
            const edges = collGql?.collections?.edges || [];
            dbCollections = edges.map((e) => ({
              handle: e.node.handle,
              title: e.node.title,
              shopifyId: e.node.id,
              productIds: [],
              toDelete: false,
              createdAt: now,
              updatedAt: now,
            }));
          } catch {
            // Ignora fallback collezioni se Shopify non risponde
          }
        }

        const promoEdges = gqlData?.promozione?.edges || [];
        const dailyEdges = gqlData?.giornaliero?.edges || [];
        const hourlyEdges = gqlData?.orario?.edges || [];

        // Raccogli tutti i GID/ID numerici prodotto referenziati per arricchirli in un unico batch DB
        const rawReferencedIds = new Set<string>();
        const collectIdVariants = (raw: string | null | undefined) => {
          if (!raw) return;
          const num = extractNumericShopifyId(raw);
          if (num) {
            rawReferencedIds.add(num);
            rawReferencedIds.add(`gid://shopify/Product/${num}`);
          }
        };

        for (const edge of promoEdges) {
          const fieldsMap: Record<string, string> = {};
          for (const f of edge?.node?.fields || []) {
            if (f?.key) fieldsMap[f.key] = f.value ?? '';
          }
          for (const g of parseJsonStringArray(fieldsMap.prodotti_target)) collectIdVariants(g);
          for (const g of parseJsonStringArray(fieldsMap.skus_target)) collectIdVariants(g);
          for (const g of parseJsonStringArray(fieldsMap.prodotti_regalo)) collectIdVariants(g);
        }

        for (const edge of dailyEdges) {
          const fieldsMap: Record<string, string> = {};
          for (const f of edge?.node?.fields || []) {
            if (f?.key) fieldsMap[f.key] = f.value ?? '';
          }
          for (const g of parseJsonStringArray(fieldsMap.prodotti)) collectIdVariants(g);
        }

        for (const edge of hourlyEdges) {
          const fieldsMap: Record<string, string> = {};
          for (const f of edge?.node?.fields || []) {
            if (f?.key) fieldsMap[f.key] = f.value ?? '';
          }
          if (fieldsMap.prodotto) collectIdVariants(fieldsMap.prodotto);
          for (const g of parseJsonStringArray(fieldsMap.prodotti)) collectIdVariants(g);
        }

        for (const ev of aiEvents) {
          if (Array.isArray(ev.productGids)) {
            for (const g of ev.productGids) {
              if (typeof g === 'string') collectIdVariants(g);
            }
          }
        }

        const productByNumericId = new Map<string, EnrichedPromoProduct>();
        if (rawReferencedIds.size > 0) {
          const idQueryList = Array.from(rawReferencedIds);
          const dbProducts = await prisma.product.findMany({
            where: { shopifyId: { in: idQueryList } },
            select: {
              shopifyId: true,
              sku: true,
              title: true,
              originalName: true,
              price: true,
              imageUrl: true,
              imageUrls: true,
              stock: true,
              stockEk: true,
              isFlashPromoLock: true,
            },
          });

          for (const p of dbProducts) {
            const num = extractNumericShopifyId(p.shopifyId);
            if (!num) continue;
            const firstImgFromArr =
              Array.isArray(p.imageUrls) && typeof p.imageUrls[0] === 'string'
                ? p.imageUrls[0]
                : null;
            productByNumericId.set(num, {
              gid: normalizeProductGid(p.shopifyId),
              sku: p.sku,
              title: p.title || p.originalName || p.sku,
              price: p.price || 0,
              imageUrl: p.imageUrl || firstImgFromArr,
              stock: p.stock || 0,
              stockEk: p.stockEk || 0,
              isFlashPromoLock: Boolean(p.isFlashPromoLock),
              source: 'ZUCCHETTI',
            });
          }

          // Fallback su ElmarkProcessedProduct per i GID non presenti in prisma.product
          const missingQueryIds = idQueryList.filter(
            (candidate) => !productByNumericId.has(extractNumericShopifyId(candidate))
          );
          if (missingQueryIds.length > 0) {
            const elmarkProducts = await prisma.elmarkProcessedProduct.findMany({
              where: { shopifyId: { in: missingQueryIds } },
              select: {
                shopifyId: true,
                elmarkCode: true,
                sku: true,
                title: true,
                originalName: true,
                price: true,
                imageUrl: true,
                imageUrls: true,
                stock: true,
                stockEk: true,
                isFlashPromoLock: true,
              },
            });

            for (const ep of elmarkProducts) {
              const num = extractNumericShopifyId(ep.shopifyId);
              if (!num || productByNumericId.has(num)) continue;
              const firstImgFromArr =
                Array.isArray(ep.imageUrls) && typeof ep.imageUrls[0] === 'string'
                  ? ep.imageUrls[0]
                  : null;
              const effectiveSku = ep.elmarkCode || ep.sku;
              productByNumericId.set(num, {
                gid: normalizeProductGid(ep.shopifyId),
                sku: effectiveSku,
                title: ep.title || ep.originalName || effectiveSku,
                price: ep.price || 0,
                imageUrl: ep.imageUrl || firstImgFromArr,
                stock: ep.stock || 0,
                stockEk: ep.stockEk || 0,
                isFlashPromoLock: Boolean(ep.isFlashPromoLock),
                source: 'ELMARK',
              });
            }
          }
        }

        const resolveEnrichedProducts = (rawGids: string[]): EnrichedPromoProduct[] => {
          const out: EnrichedPromoProduct[] = [];
          const seen = new Set<string>();
          for (const raw of rawGids) {
            const num = extractNumericShopifyId(raw);
            if (!num || seen.has(num)) continue;
            seen.add(num);
            const found = productByNumericId.get(num);
            if (found) {
              out.push(found);
            } else {
              out.push({
                gid: normalizeProductGid(raw),
                sku: `GID-${num}`,
                title: `Prodotto Shopify #${num}`,
                price: 0,
                imageUrl: null,
                stock: 0,
                stockEk: 0,
                isFlashPromoLock: false,
                source: 'ZUCCHETTI',
              });
            }
          }
          return out;
        };

        // Indicizza Registry e VariantLocks per metaobjectId normalizzato
        const registryByMetaId = new Map<string, (typeof registryRows)[number]>();
        for (const r of registryRows) {
          registryByMetaId.set(normalizeMetaobjectGid(r.metaobjectId), r);
        }

        const locksByMetaId = new Map<
          string,
          { active: number; scheduled: number; sampleSkus: string[] }
        >();
        for (const l of activeOrScheduledLocks) {
          const mId = normalizeMetaobjectGid(l.metaobjectId);
          const curr = locksByMetaId.get(mId) || { active: 0, scheduled: 0, sampleSkus: [] };
          if (l.status === 'ACTIVE') curr.active += 1;
          if (l.status === 'SCHEDULED') curr.scheduled += 1;
          if (l.sku && curr.sampleSkus.length < 8 && !curr.sampleSkus.includes(l.sku)) {
            curr.sampleSkus.push(l.sku);
          }
          locksByMetaId.set(mId, curr);
        }

        const collectionsByGid = new Map<string, { title: string; handle: string }>();
        for (const c of dbCollections) {
          if (c.shopifyId) {
            const num = extractNumericShopifyId(c.shopifyId);
            collectionsByGid.set(`gid://shopify/Collection/${num}`, {
              title: c.title,
              handle: c.handle,
            });
          }
        }

        // 1. Parse Offerte Automatiche: archelia_giornaliero + archelia_orario
        const autoOffers: any[] = [];

        for (const edge of dailyEdges) {
          const node = edge.node;
          const metaId = normalizeMetaobjectGid(node.id);
          const numericId = extractNumericShopifyId(node.id);
          const f: Record<string, string> = {};
          for (const field of node.fields || []) {
            if (field?.key) f[field.key] = field.value ?? '';
          }

          const validDate = (f.giorno_di_validita || '').slice(0, 10);
          let liveState: LiveOfferStatus = 'ACTIVE_NOW';
          if (validDate) {
            if (validDate < todayRomeStr) liveState = 'EXPIRED';
            else if (validDate > todayRomeStr) liveState = 'SCHEDULED';
            else liveState = 'ACTIVE_NOW';
          }

          const gids = parseJsonStringArray(f.prodotti);
          const enrichedProducts = resolveEnrichedProducts(gids);
          const discountNum = parseFloat(f.sconto || '0') || 0;

          autoOffers.push({
            id: metaId,
            numericId,
            handle: node.handle || numericId,
            metaobjectType: 'archelia_giornaliero',
            category: 'DAILY_DEAL',
            typeLabel: 'Giornaliera (Dead Stock)',
            title: f.slogan || 'Selezione Giornaliera',
            slogan: f.slogan || '',
            discount: discountNum,
            discountLabel: `-${discountNum}%`,
            startsAt: validDate ? `${validDate}T00:00:00` : null,
            endsAt: validDate ? `${validDate}T23:59:59` : null,
            validDate: validDate || todayRomeStr,
            liveState,
            productCount: gids.length,
            products: enrichedProducts,
            isFlash: false,
            updatedAt: node.updatedAt || null,
          });
        }

        for (const edge of hourlyEdges) {
          const node = edge.node;
          const metaId = normalizeMetaobjectGid(node.id);
          const numericId = extractNumericShopifyId(node.id);
          const f: Record<string, string> = {};
          for (const field of node.fields || []) {
            if (field?.key) f[field.key] = field.value ?? '';
          }

          const slogan = f.slogan || '';
          const isFlash = slogan.toUpperCase().includes('[FLASH]');
          const startsAtStr = f.inizio || null;
          const endsAtStr = f.fine || null;
          const startMs = startsAtStr ? new Date(startsAtStr).getTime() : NaN;
          const endMs = endsAtStr ? new Date(endsAtStr).getTime() : NaN;

          let liveState: LiveOfferStatus = 'ACTIVE_NOW';
          if (Number.isFinite(endMs) && nowMs >= endMs) {
            liveState = 'EXPIRED';
          } else if (Number.isFinite(startMs) && nowMs < startMs) {
            liveState = 'SCHEDULED';
          } else {
            liveState = 'ACTIVE_NOW';
          }

          const gids = f.prodotto
            ? [f.prodotto, ...parseJsonStringArray(f.prodotti)]
            : parseJsonStringArray(f.prodotti);
          const enrichedProducts = resolveEnrichedProducts(gids);
          const discountNum = parseFloat(f.sconto || '0') || 0;

          autoOffers.push({
            id: metaId,
            numericId,
            handle: node.handle || numericId,
            metaobjectType: 'archelia_orario',
            category: isFlash ? 'FLASH_DEAL' : 'STANDARD_HOURLY',
            typeLabel: isFlash ? 'Flash Deal (1 pz)' : 'Oraria Standard',
            title: slogan || (isFlash ? '[FLASH] Offerta Lampo' : 'Offerta a Tempo'),
            slogan,
            discount: discountNum,
            discountLabel: `-${discountNum}%`,
            startsAt: startsAtStr,
            endsAt: endsAtStr,
            validDate: startsAtStr ? getTodayRomeDateStr(new Date(startsAtStr)) : todayRomeStr,
            liveState,
            productCount: enrichedProducts.length || gids.length,
            products: enrichedProducts,
            isFlash,
            updatedAt: node.updatedAt || null,
          });
        }

        const stateOrder: Record<LiveOfferStatus, number> = {
          ACTIVE_NOW: 0,
          SCHEDULED: 1,
          PAUSED: 2,
          EXPIRED: 3,
        };
        autoOffers.sort((a, b) => {
          const diffState = stateOrder[a.liveState as LiveOfferStatus] - stateOrder[b.liveState as LiveOfferStatus];
          if (diffState !== 0) return diffState;
          const tA = a.startsAt ? new Date(a.startsAt).getTime() : 0;
          const tB = b.startsAt ? new Date(b.startsAt).getTime() : 0;
          return tA - tB;
        });

        // 2. Parse Campagne Manuali: archelia_promozione (+ eventuali voci Dry-Run dal Registry)
        const manualCampaigns: any[] = [];
        const seenManualMetaIds = new Set<string>();

        for (const edge of promoEdges) {
          const node = edge.node;
          const metaId = normalizeMetaobjectGid(node.id);
          const numericId = extractNumericShopifyId(node.id);
          seenManualMetaIds.add(metaId);

          const f: Record<string, any> = {};
          for (const field of node.fields || []) {
            if (field?.key) f[field.key] = field;
          }

          const rawTipo = String(f.tipo?.value || 'percentuale').toLowerCase();
          const isActiveFlag = f.attivo?.value !== 'false';
          const startDate = f.data_inizio?.value ? String(f.data_inizio.value).slice(0, 10) : '';
          const endDate = f.data_fine?.value ? String(f.data_fine.value).slice(0, 10) : '';

          let liveState: LiveOfferStatus = 'ACTIVE_NOW';
          if (!isActiveFlag) {
            liveState = 'PAUSED';
          } else if (endDate && endDate < todayRomeStr) {
            liveState = 'EXPIRED';
          } else if (startDate && startDate > todayRomeStr) {
            liveState = 'SCHEDULED';
          }

          const pctVal = f.sconto_percentuale?.value
            ? parseFloat(f.sconto_percentuale.value)
            : f.sconto?.value
              ? parseFloat(f.sconto.value)
              : null;
          const fixedVal = f.sconto_fisso?.value ? parseFloat(f.sconto_fisso.value) : null;

          let discountLabel = '';
          if (rawTipo === 'spedizione_gratuita') {
            discountLabel = 'Spedizione Gratuita';
          } else if (rawTipo === 'bxgy' || rawTipo === '3x2' || rawTipo === 'buy_x_get_y') {
            discountLabel =
              pctVal && pctVal < 100 ? `BXGY (-${pctVal}%)` : 'BXGY (Omaggio 100%)';
          } else if (rawTipo === 'fisso' || rawTipo === 'sconto_fisso' || fixedVal !== null) {
            discountLabel = fixedVal !== null ? `-€${fixedVal}` : 'Sconto Fisso';
          } else {
            discountLabel = pctVal !== null ? `-${pctVal}%` : 'Promo';
          }

          const targetGids = [
            ...parseJsonStringArray(f.prodotti_target?.value),
            ...parseJsonStringArray(f.skus_target?.value),
          ];
          const giftGids = parseJsonStringArray(f.prodotti_regalo?.value);

          const targetProducts = resolveEnrichedProducts(targetGids);
          const giftProducts = resolveEnrichedProducts(giftGids);

          const refColl = f.collezione_target?.reference;
          const rawCollVal = f.collezione_target?.value || '';
          const normalizedCollGid = rawCollVal
            ? `gid://shopify/Collection/${extractNumericShopifyId(rawCollVal)}`
            : refColl?.id || '';
          const collMeta = normalizedCollGid ? collectionsByGid.get(normalizedCollGid) : undefined;

          const reg = registryByMetaId.get(metaId) || null;
          const lockStats = locksByMetaId.get(metaId) || {
            active: 0,
            scheduled: 0,
            sampleSkus: [],
          };

          const couponCode = f.codice_sconto?.value?.trim() || '';
          const usesCompareAt =
            Boolean(reg?.usesVariantCompareAt) ||
            lockStats.active > 0 ||
            lockStats.scheduled > 0 ||
            ((rawTipo === 'percentuale' || rawTipo === 'fisso') && !couponCode && !reg?.shopifyDiscountId);

          let engineMode: 'COMPARE_AT_PRICE' | 'BXGY_DISCOUNT' | 'COUPON_CODE' | 'FREE_SHIPPING' | 'NATIVE_DISCOUNT' =
            'NATIVE_DISCOUNT';
          if (rawTipo === 'bxgy' || rawTipo === '3x2' || rawTipo === 'buy_x_get_y') {
            engineMode = 'BXGY_DISCOUNT';
          } else if (rawTipo === 'spedizione_gratuita') {
            engineMode = 'FREE_SHIPPING';
          } else if (couponCode || reg?.isCodeDiscount) {
            engineMode = 'COUPON_CODE';
          } else if (usesCompareAt) {
            engineMode = 'COMPARE_AT_PRICE';
          }

          manualCampaigns.push({
            id: metaId,
            numericId,
            handle: node.handle || numericId,
            metaobjectType: 'archelia_promozione',
            title: f.titolo?.value || reg?.title || node.handle || 'Campagna Manuale',
            description: f.descrizione?.value || '',
            promoType: rawTipo,
            attivo: isActiveFlag,
            liveState,
            discountPct: pctVal,
            discountFixed: fixedVal,
            discountLabel,
            couponCode: couponCode || null,
            nonCombinable: f.non_cumulabile?.value === 'true',
            minQuantity: f.quantita_minima?.value ? Number(f.quantita_minima.value) : null,
            usesPerOrderLimit: f.uses_per_order_limit?.value
              ? Number(f.uses_per_order_limit.value)
              : null,
            startsAt: startDate || null,
            endsAt: endDate || null,
            badgeText: f.badge_testo?.value || '',
            badgeColor: f.badge_colore?.value || '#E53935',
            ctaText: f.testo_cta?.value || '',
            ctaLink: f.link_cta?.value || '',
            mostraStrip: f.mostra_in_strip?.value !== 'false',
            mostraBanner: f.mostra_in_banner?.value !== 'false',
            collectionTarget: normalizedCollGid
              ? {
                  id: normalizedCollGid,
                  title: refColl?.title || collMeta?.title || normalizedCollGid,
                  handle: refColl?.handle || collMeta?.handle || '',
                }
              : null,
            productCount: targetProducts.length,
            targetProducts,
            giftProductCount: giftProducts.length,
            giftProducts,
            engineMode,
            usesVariantCompareAt: usesCompareAt,
            variantLocksActive: lockStats.active,
            variantLocksScheduled: lockStats.scheduled,
            variantLockSampleSkus: lockStats.sampleSkus,
            shopifyDiscountId: reg?.shopifyDiscountId || null,
            registryStatus: reg?.status || null,
            isDryRunOnly: false,
            updatedAt: node.updatedAt || reg?.updatedAt || null,
          });
        }

        // Aggiungi eventuali campagne registrate in DB in Dry-Run non presenti su Shopify
        for (const reg of registryRows) {
          if (reg.status !== 'ACTIVE' && reg.status !== 'SCHEDULED') continue;
          const metaId = normalizeMetaobjectGid(reg.metaobjectId);
          if (seenManualMetaIds.has(metaId)) continue;

          const lockStats = locksByMetaId.get(metaId) || {
            active: 0,
            scheduled: 0,
            sampleSkus: [],
          };
          const startStr = reg.startsAt ? getTodayRomeDateStr(reg.startsAt) : null;
          const endStr = reg.endsAt ? getTodayRomeDateStr(reg.endsAt) : null;

          let liveState: LiveOfferStatus = reg.status === 'SCHEDULED' ? 'SCHEDULED' : 'ACTIVE_NOW';
          if (endStr && endStr < todayRomeStr) liveState = 'EXPIRED';

          manualCampaigns.push({
            id: metaId,
            numericId: extractNumericShopifyId(metaId),
            handle: reg.handle || extractNumericShopifyId(metaId),
            metaobjectType: 'archelia_promozione',
            title: reg.title,
            description: '',
            promoType: reg.promoType,
            attivo: true,
            liveState,
            discountPct: null,
            discountFixed: null,
            discountLabel: reg.promoType.toUpperCase(),
            couponCode: null,
            nonCombinable: false,
            minQuantity: null,
            usesPerOrderLimit: null,
            startsAt: startStr,
            endsAt: endStr,
            badgeText: '',
            badgeColor: '#E53935',
            ctaText: '',
            ctaLink: '',
            mostraStrip: true,
            mostraBanner: true,
            collectionTarget: null,
            productCount: lockStats.active + lockStats.scheduled,
            targetProducts: [],
            giftProductCount: 0,
            giftProducts: [],
            engineMode: reg.usesVariantCompareAt
              ? 'COMPARE_AT_PRICE'
              : reg.promoType === 'bxgy'
                ? 'BXGY_DISCOUNT'
                : reg.isCodeDiscount
                  ? 'COUPON_CODE'
                  : 'NATIVE_DISCOUNT',
            usesVariantCompareAt: reg.usesVariantCompareAt,
            variantLocksActive: lockStats.active,
            variantLocksScheduled: lockStats.scheduled,
            variantLockSampleSkus: lockStats.sampleSkus,
            shopifyDiscountId: reg.shopifyDiscountId,
            registryStatus: reg.status,
            isDryRunOnly: metaId.includes('dryrun-'),
            updatedAt: reg.updatedAt,
          });
        }

        manualCampaigns.sort((a, b) => {
          const diff = stateOrder[a.liveState as LiveOfferStatus] - stateOrder[b.liveState as LiveOfferStatus];
          if (diff !== 0) return diff;
          return String(b.startsAt || '').localeCompare(String(a.startsAt || ''));
        });

        const enrichedAiEvents = aiEvents.map((ev) => {
          const gids = Array.isArray(ev.productGids)
            ? (ev.productGids.filter((g) => typeof g === 'string') as string[])
            : [];
          const sMs = new Date(ev.startsAt).getTime();
          const eMs = new Date(ev.endsAt).getTime();
          let liveState: LiveOfferStatus = 'ACTIVE_NOW';
          if (nowMs >= eMs) liveState = 'EXPIRED';
          else if (nowMs < sMs) liveState = 'SCHEDULED';

          return {
            ...ev,
            productCount: gids.length,
            products: resolveEnrichedProducts(gids.slice(0, 20)),
            liveState,
          };
        });

        const formattedCollections = dbCollections
          .filter((c) => Boolean(c.shopifyId))
          .map((c) => {
            const num = extractNumericShopifyId(c.shopifyId);
            return {
              id: `gid://shopify/Collection/${num}`,
              numericId: num,
              handle: c.handle,
              title: c.title,
              productCount: Array.isArray(c.productIds) ? c.productIds.length : 0,
            };
          });

        const kpis = {
          autoActiveNow: autoOffers.filter((o) => o.liveState === 'ACTIVE_NOW').length,
          autoScheduled: autoOffers.filter((o) => o.liveState === 'SCHEDULED').length,
          autoExpiredOnShopify: autoOffers.filter((o) => o.liveState === 'EXPIRED').length,
          autoTotalLiveAndScheduled: autoOffers.filter(
            (o) => o.liveState === 'ACTIVE_NOW' || o.liveState === 'SCHEDULED'
          ).length,
          manualActiveNow: manualCampaigns.filter((c) => c.liveState === 'ACTIVE_NOW').length,
          manualScheduled: manualCampaigns.filter((c) => c.liveState === 'SCHEDULED').length,
          manualTotal: manualCampaigns.length,
          variantLocksActive: activeOrScheduledLocks.filter((l) => l.status === 'ACTIVE').length,
          variantLocksScheduled: activeOrScheduledLocks.filter((l) => l.status === 'SCHEDULED')
            .length,
          collectionsCount: formattedCollections.length,
        };

        return reply.send({
          success: true,
          dryRunMode: !env.ENABLE_GLOBAL_WRITES,
          romeToday: todayRomeStr,
          serverTimeIso: now.toISOString(),
          shopifyWarning,
          kpis,
          autoOffers,
          manualCampaigns,
          aiEvents: enrichedAiEvents,
          registry: registryRows,
          variantLocks: activeOrScheduledLocks,
          collections: formattedCollections,
        });
      } catch (e: any) {
        log.error(`Errore in GET /api/admin/promo/live-overview: ${e.message}`, {
          module: LOG_MODULE,
        });
        return reply.status(500).send({
          success: false,
          message: 'Errore interno durante il caricamento della panoramica promozioni.',
          error: e.message,
        });
      }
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

  // Generazione Copywriting AI (Titolo, Descrizione, Badge) tramite Gemini per PromoManualApp
  fastify.post(
    '/api/admin/promo/ai-copy',
    {
      preHandler: [requireAdmin],
      schema: {
        body: AiCopyBodySchema,
      },
    },
    async (request, reply) => {
      const { tipo_promozione, valore_sconto, regia_ai, target, field = 'all' } = request.body;
      const fallback = buildFallbackCopy(tipo_promozione, valore_sconto, target);

      try {
        let titolo = fallback.titolo;
        let descrizione = fallback.descrizione;
        const badge_testo = buildFallbackBadge(tipo_promozione, valore_sconto);

        if (field === 'all' || field === 'titolo') {
          titolo = await generatePromoCopy(
            'titolo',
            tipo_promozione,
            target,
            valore_sconto,
            regia_ai
          );
        }

        if (field === 'all' || field === 'descrizione') {
          descrizione = await generatePromoCopy(
            'descrizione',
            tipo_promozione,
            target,
            valore_sconto,
            regia_ai
          );
        }

        return reply.send({
          success: true,
          titolo,
          descrizione,
          badge_testo,
          usedFallback: false,
        });
      } catch (e: any) {
        log.warn(
          `Fallback AI copy attivato per promo manuale (${e?.message || 'errore Gemini'}): uso copy deterministico.`,
          { module: LOG_MODULE }
        );
        return reply.send({
          success: true,
          ...fallback,
          usedFallback: true,
          warning: e?.message || 'Servizio Gemini temporaneamente non disponibile.',
        });
      }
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

  // Avvio manuale Brain AI per Oggi
  fastify.post(
    '/api/admin/promo/auto/run',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      const job = await promoQueue.add('RUN_AUTO_PROMO_BRAIN', { isManualToday: true });
      return reply.send({
        success: true,
        jobId: job.id,
        message: 'Auto Promo Brain avviato per la giornata odierna.',
      });
    }
  );

  // Sincronizzazione stato offerte automatiche (pulizia scadute + riallineamento lock inventario/prezzi)
  fastify.post(
    '/api/admin/promo/auto/sync-state',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      const job = await promoQueue.add('SYNC_AUTO_PROMO_STATE', {
        trigger: 'ADMIN_UI',
        forceTypesenseSync: true,
        requestedAt: new Date().toISOString(),
      });
      return reply.send({
        success: true,
        jobId: job.id,
        message: 'Pulizia offerte scadute e riallineamento lock accodati su worker-promo.',
      });
    }
  );

  // Forzatura Flash Deal immediato
  fastify.post(
    '/api/admin/promo/flash/run',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      const job = await promoQueue.add('TEST_FLASH_DEAL', {});
      return reply.send({
        success: true,
        jobId: job.id,
        message: 'Flash Deal forzato avviato.',
      });
    }
  );

  // Salvataggio impostazioni automazioni promozionali
  fastify.post(
    '/api/admin/promo/auto/settings',
    {
      preHandler: [requireAdmin],
    },
    async (request, reply) => {
      const rawBody = (request.body ?? {}) as Record<string, any>;
      const sanitizedUpdate = sanitizeAutoPromoSettingsUpdate(rawBody);

      if (!isDatabaseSafeToWrite()) {
        log.info(
          '🛡️ [DRY-RUN] Intercettato salvataggio impostazioni PromoAuto (DB Produzione protetto).',
          { module: LOG_MODULE }
        );
        return reply.send({
          success: true,
          message: 'Dry-run: impostazioni "salvate" nei log.',
          settings: { ...DEFAULT_AUTO_PROMO_SETTINGS, ...sanitizedUpdate },
        });
      }

      try {
        const settings = await prisma.autoPromoSettings.upsert({
          where: { id: 'singleton' },
          update: sanitizedUpdate,
          create: { id: 'singleton', ...sanitizedUpdate },
        });
        return reply.send({
          success: true,
          message: 'Impostazioni salvate con successo.',
          settings,
        });
      } catch (e: any) {
        log.error(`Errore nel salvataggio delle impostazioni: ${e.message}`, { module: LOG_MODULE });
        return reply.status(500).send({
          success: false,
          message: 'Errore interno nel salvataggio delle impostazioni.',
          error: e.message,
        });
      }
    }
  );

  // === ROTTE AUTOPILOT GEMINI (Parità 1:1 Dashboard / PromoAutoApp) ===
  fastify.get(
    '/api/admin/analytics/autopilot/status',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      try {
        const settings = await prisma.autoPromoSettings.findUnique({
          where: { id: 'singleton' },
          select: { aiAutopilotEnabled: true, aiPrioritySkus: true, updatedAt: true },
        });
        return reply.send({
          success: true,
          autopilotEnabled: settings?.aiAutopilotEnabled ?? false,
          prioritySkus: settings?.aiPrioritySkus ?? [],
          updatedAt: settings?.updatedAt ?? null,
        });
      } catch (e: any) {
        log.error(`Errore lettura autopilot/status: ${e.message}`, { module: LOG_MODULE });
        return reply.status(500).send({
          success: false,
          error: e.message,
        });
      }
    }
  );

  fastify.post(
    '/api/admin/analytics/autopilot/toggle',
    {
      preHandler: [requireAdmin],
      schema: {
        body: AutopilotToggleBodySchema,
      },
    },
    async (request, reply) => {
      const { enabled } = request.body;
      if (!isDatabaseSafeToWrite()) {
        log.info(`🛡️ [DRY-RUN] Simulato toggle Autopilot -> ${enabled}`, { module: LOG_MODULE });
        return reply.send({
          success: true,
          autopilotEnabled: enabled,
          dryRun: true,
        });
      }

      try {
        const settings = await prisma.autoPromoSettings.upsert({
          where: { id: 'singleton' },
          update: { aiAutopilotEnabled: enabled },
          create: { id: 'singleton', aiAutopilotEnabled: enabled },
        });
        return reply.send({
          success: true,
          autopilotEnabled: settings.aiAutopilotEnabled,
        });
      } catch (e: any) {
        log.error(`Errore toggle autopilot: ${e.message}`, { module: LOG_MODULE });
        return reply.status(500).send({
          success: false,
          error: e.message,
        });
      }
    }
  );

  fastify.post(
    '/api/admin/analytics/autopilot/trigger',
    {
      preHandler: [requireAdmin],
    },
    async (_request, reply) => {
      try {
        const job = await promoQueue.add('RUN_GEMINI_SUPERVISOR', {
          trigger: 'ADMIN_UI',
          requestedAt: new Date().toISOString(),
        });
        return reply.send({
          success: true,
          jobId: job.id,
          message: 'Analisi Gemini Marketing Supervisor accodata su worker-promo.',
        });
      } catch (e: any) {
        log.error(`Errore trigger autopilot: ${e.message}`, { module: LOG_MODULE });
        return reply.status(500).send({
          success: false,
          error: e.message,
        });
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

  // Eliminazione promozione (ripristino compare_at_price + delete Discount/Metaobject)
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
