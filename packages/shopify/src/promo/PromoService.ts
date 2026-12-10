import { shopifyClient } from '../client.js';
import { log as logger, env } from '@archelia/core';
import { prisma, Prisma } from '@archelia/database';
import {
  shopifyDiscountService,
  ShopifyDiscountService,
} from './DiscountService.js';
import {
  variantPromoPriceService,
  VariantPromoPriceService,
  VariantPromoDiscountType,
  ScheduleMultiDayVariantPromoResult,
  RestoreAndCancelLocksResult,
  normalizeProductGid,
  normalizeCollectionGid,
  normalizeMetaobjectGid,
} from './VariantPromoPriceService.js';

export type CanonicalPromoKind =
  | 'sconto_percentuale'
  | 'sconto_fisso'
  | 'bxgy'
  | 'spedizione_gratuita'
  | 'sconto_ordine'
  | 'flash_deal'
  | 'bundle';

export interface ShopifyPromoPayload {
  tipo: string;
  titolo: string;
  attivo?: boolean;
  badge_testo?: string;
  badge_colore?: string;
  descrizione?: string;
  codice_sconto?: string;
  collezione_target?: string;
  prodotti_target_sku?: string[];
  prodotti_target_gid?: string[]; // Valorizzato dopo la query a DB o passato direttamente
  prodotti_regalo_sku?: string[];
  prodotti_regalo_gid?: string[]; // Valorizzato dopo la query a DB o passato direttamente
  link_cta?: string;
  testo_cta?: string;
  sconto_percentuale?: number;
  sconto_fisso?: number;
  valore_sconto?: number;
  quantita_minima?: number;
  uses_per_order_limit?: number;
  non_cumulabile?: boolean;
  mostra_in_strip?: boolean;
  mostra_in_banner?: boolean;
  data_inizio: string;
  data_fine?: string;
}

export type CreatePromoPayload = ShopifyPromoPayload;
export type UpdatePromoPayload = Partial<ShopifyPromoPayload>;

export interface TypesensePromoData {
  is_in_promo: boolean;
  promo_type?: string;
  promo_discount?: number;
  promo_slogan?: string;
  promo_badge?: string;
  promo_badge_color?: string;
  promo_start?: string;
  promo_end?: string;
}

export interface RomeDateBoundary {
  isoString: string;
  date: Date;
}

export interface ShopifyPromoServiceDeps {
  client?: { post<T = unknown>(path: string, data: unknown): Promise<T> };
  db?: typeof prisma;
  discountService?: ShopifyDiscountService;
  variantLockService?: VariantPromoPriceService;
  isWritesEnabled?: () => boolean;
}

/**
 * Normalizza il tipo promozione ricevuto da API Gateway / Worker / UI verso il tipo canonico interno.
 */
export function normalizePromoType(rawTipo: string): CanonicalPromoKind {
  const clean = String(rawTipo ?? '').trim().toLowerCase();
  switch (clean) {
    case 'percentuale':
    case 'sconto_percentuale':
      return 'sconto_percentuale';
    case 'fisso':
    case 'sconto_fisso':
    case 'taglio_prezzo':
      return 'sconto_fisso';
    case 'bxgy':
    case '3x2':
    case 'buy_x_get_y':
      return 'bxgy';
    case 'spedizione_gratuita':
      return 'spedizione_gratuita';
    case 'sconto_ordine':
      return 'sconto_ordine';
    case 'flash_deal':
      return 'flash_deal';
    case 'bundle':
      return 'bundle';
    default:
      throw new Error(`[ShopifyPromoService] Tipo promozione non supportato: "${rawTipo}"`);
  }
}

/**
 * Normalizza il valore del campo `tipo` da salvare sul Metaobject `archelia_promozione`
 * rispettando le choices native dello store Shopify (`percentuale`, `fisso`, `bxgy`, `spedizione_gratuita`, `sconto_ordine`, `bundle`).
 */
export function normalizeMetaobjectTipoChoice(rawTipo: string): string {
  const clean = String(rawTipo ?? '').trim().toLowerCase();
  switch (clean) {
    case 'percentuale':
    case 'sconto_percentuale':
    case 'flash_deal':
      return 'percentuale';
    case 'fisso':
    case 'sconto_fisso':
    case 'taglio_prezzo':
      return 'fisso';
    case 'bxgy':
    case '3x2':
    case 'buy_x_get_y':
      return 'bxgy';
    case 'spedizione_gratuita':
      return 'spedizione_gratuita';
    case 'sconto_ordine':
      return 'sconto_ordine';
    case 'bundle':
      return 'bundle';
    default:
      return clean;
  }
}

function resolveOptionalCollectionGid(rawColl?: string | null): string | undefined {
  const trimmed = String(rawColl ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') {
    return undefined;
  }
  return normalizeCollectionGid(trimmed);
}

function resolveMetaobjectGid(rawId: string): string {
  let decoded = String(rawId ?? '').trim();
  try {
    decoded = decodeURIComponent(decoded).trim();
  } catch {
    // Mantieni stringa originale se non URI-encoded
  }
  if (!decoded) {
    throw new Error('[ShopifyPromoService] metaobjectId obbligatorio.');
  }
  return normalizeMetaobjectGid(decoded);
}

function getRomeOffsetMinutesAtUtc(utcMillis: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Rome',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(new Date(utcMillis));
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  const romeAsUtc = Date.UTC(
    map.year,
    (map.month || 1) - 1,
    map.day || 1,
    map.hour === 24 ? 0 : map.hour || 0,
    map.minute || 0,
    map.second || 0
  );
  return Math.round((romeAsUtc - utcMillis) / 60000);
}

/**
 * Converte una stringa data (`YYYY-MM-DD`, `YYYY-MM-DDTHH:mm:ss` oppure ISO completo con offset)
 * nei boundary esatti del fuso `Europe/Rome` (`+01:00` CET / `+02:00` CEST con cambio ora legale esatto).
 */
export function parseRomeDateBoundary(input: string, isEnd: boolean): RomeDateBoundary {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    throw new Error('[ShopifyPromoService] Data promozione obbligatoria.');
  }

  // Se ha già un offset esplicito (`Z` o `±HH:MM` / `±HHMM`), preserviamo l'istante esatto
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`[ShopifyPromoService] Data ISO non valida: "${input}"`);
    }
    return { isoString: trimmed, date: parsed };
  }

  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!match) {
    throw new Error(`[ShopifyPromoService] Formato data non riconosciuto (atteso YYYY-MM-DD o ISO): "${input}"`);
  }

  const yyyy = Number(match[1]);
  const mm = Number(match[2]);
  const dd = Number(match[3]);
  const hh = match[4] !== undefined ? Number(match[4]) : isEnd ? 23 : 0;
  const mi = match[5] !== undefined ? Number(match[5]) : isEnd ? 59 : 0;
  const ss = match[6] !== undefined ? Number(match[6]) : isEnd ? 59 : 0;

  // Doppio passaggio per convergenza esatta anche nelle notti di transizione DST Europe/Rome
  const firstGuessUtc = Date.UTC(yyyy, mm - 1, dd, hh, mi, ss);
  const offset1 = getRomeOffsetMinutesAtUtc(firstGuessUtc);
  const refinedUtc = firstGuessUtc - offset1 * 60000;
  const offsetMin = getRomeOffsetMinutesAtUtc(refinedUtc);

  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const isoString = `${String(yyyy).padStart(4, '0')}-${pad2(mm)}-${pad2(dd)}T${pad2(hh)}:${pad2(mi)}:${pad2(ss)}${sign}${offH}:${offM}`;
  const date = new Date(isoString);

  if (Number.isNaN(date.getTime())) {
    throw new Error(`[ShopifyPromoService] Impossibile costruire Date valida per "${input}" (${isoString})`);
  }

  return { isoString, date };
}

function getTodayRomeDateString(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value || '1970';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

function extractDateOnlyRome(date: Date): string {
  return getTodayRomeDateString(date);
}

/**
 * Funzioni GraphQL e Orchestrazione Promozioni per `@archelia/shopify`:
 * - Campagne Multi-Giorno senza coupon -> `VariantPromoPriceService` (`compare_at_price`, zero `DiscountAutomaticBasic`)
 * - Campagne con coupon (`codice_sconto`) -> `DiscountCodeBasic` (zero scritture su `compareAtPrice`)
 * - Offerte Lampo Orarie (`archelia_orario`) / Pool Giornaliero (`archelia_giornaliero`) / `flash_deal` -> `DiscountAutomaticBasic` (`combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: true }`)
 * - `BXGY` (`bxgy` / `3x2` / `buy_x_get_y`) -> `DiscountAutomaticBxgy` (`percentage: 1.0` default omaggio Vault Premi, `combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: true }`)
 * - Registro persistente `ShopifyPromotionRegistry` + `updatePromo` / `deletePromo` / `deleteExpiredPromos`.
 */
export class ShopifyPromoService {
  private promoCache: Map<string, TypesensePromoData> | null = null;
  private promoCacheTimestamp: number = 0;
  private readonly CACHE_TTL_MS = 5 * 60 * 1000; // 5 minuti

  private readonly client: { post<T = unknown>(path: string, data: unknown): Promise<T> };
  private readonly db: typeof prisma;
  private readonly discounts: ShopifyDiscountService;
  private readonly variantLocks: VariantPromoPriceService;
  private readonly isWritesEnabledFn: () => boolean;

  constructor(deps: ShopifyPromoServiceDeps = {}) {
    this.client = deps.client ?? shopifyClient;
    this.db = deps.db ?? prisma;
    this.discounts = deps.discountService ?? shopifyDiscountService;
    this.variantLocks = deps.variantLockService ?? variantPromoPriceService;
    this.isWritesEnabledFn = deps.isWritesEnabled ?? (() => Boolean(env.ENABLE_GLOBAL_WRITES));
  }

  /**
   * Costruisce i `fields` per `metaobjectCreate` / `metaobjectUpdate` su `archelia_promozione`.
   * Quando `partial === true`, include esclusivamente i campi effettivamente presenti in `data`.
   */
  private buildMetaobjectFields(data: Partial<ShopifyPromoPayload>, partial: boolean = false) {
    const fields: Array<{ key: string; value: string }> = [];
    const addField = (key: string, value: unknown) => {
      if (value !== undefined && value !== null && value !== '') {
        fields.push({ key, value: String(value) });
      }
    };

    if (data.tipo !== undefined) {
      addField('tipo', normalizeMetaobjectTipoChoice(data.tipo));
    }
    if (data.titolo !== undefined) {
      addField('titolo', data.titolo);
    }

    if (!partial || data.attivo !== undefined) {
      const attivoStr = data.attivo !== false ? 'true' : 'false';
      fields.push({ key: 'attivo', value: attivoStr });
    }

    if (data.badge_testo !== undefined) addField('badge_testo', data.badge_testo);
    if (data.badge_colore !== undefined) addField('badge_colore', data.badge_colore);
    if (data.descrizione !== undefined) addField('descrizione', data.descrizione);

    if (data.codice_sconto !== undefined) {
      const trimmedCode = data.codice_sconto.trim();
      if (trimmedCode.length > 0) {
        addField('codice_sconto', trimmedCode);
      } else if (partial) {
        fields.push({ key: 'codice_sconto', value: '' });
      }
    }

    if (data.collezione_target !== undefined) {
      const normalizedColl = resolveOptionalCollectionGid(data.collezione_target);
      if (normalizedColl) {
        addField('collezione_target', normalizedColl);
      }
    }

    if (data.prodotti_target_gid && data.prodotti_target_gid.length > 0) {
      fields.push({
        key: 'prodotti_target',
        value: JSON.stringify(data.prodotti_target_gid.map(normalizeProductGid)),
      });
    }

    if (data.prodotti_regalo_gid && data.prodotti_regalo_gid.length > 0) {
      fields.push({
        key: 'prodotti_regalo',
        value: JSON.stringify(data.prodotti_regalo_gid.map(normalizeProductGid)),
      });
    }

    if (data.link_cta !== undefined && data.link_cta.trim() !== '') {
      let finalUrl = data.link_cta.trim();
      if (finalUrl.startsWith('/')) {
        const storeHost = env.SHOPIFY_STORE_URL || 'archelia.it';
        finalUrl = `https://${storeHost}${finalUrl}`;
      } else if (!/^(https?|mailto|tel|sms):/i.test(finalUrl)) {
        finalUrl = `https://${finalUrl}`;
      }
      addField('link_cta', finalUrl);
    }

    if (data.testo_cta !== undefined) addField('testo_cta', data.testo_cta);

    if (data.sconto_percentuale !== undefined && data.sconto_percentuale > 0) {
      addField('sconto_percentuale', data.sconto_percentuale);
    }

    if (!partial || data.mostra_in_strip !== undefined) {
      fields.push({ key: 'mostra_in_strip', value: (data.mostra_in_strip ?? true) ? 'true' : 'false' });
    }
    if (!partial || data.mostra_in_banner !== undefined) {
      fields.push({ key: 'mostra_in_banner', value: (data.mostra_in_banner ?? true) ? 'true' : 'false' });
    }

    if (data.data_inizio !== undefined && data.data_inizio.trim() !== '') {
      // Metaobject archelia_promozione accetta YYYY-MM-DD su data_inizio / data_fine
      const dateOnlyStart = data.data_inizio.trim().slice(0, 10);
      addField('data_inizio', dateOnlyStart);
    }
    if (data.data_fine !== undefined && data.data_fine.trim() !== '') {
      const dateOnlyEnd = data.data_fine.trim().slice(0, 10);
      addField('data_fine', dateOnlyEnd);
    }

    return fields;
  }

  /**
   * Risolve e valida una lista di SKU su `prisma.product`, verificando:
   * - assenza di conflitti con `busySkus`
   * - `String(p.shopifyStatus || '').toUpperCase() === 'ACTIVE'`
   * - normalizzazione `p.shopifyId` a GID completo `gid://shopify/Product/...`
   */
  private async resolveAndValidateSkusToGids(
    rawSkus: string[],
    roleLabel: 'TARGET' | 'REGALO',
    busySkusUpper: Set<string>
  ): Promise<string[]> {
    const cleanSkus = rawSkus
      .map((s) => String(s ?? '').trim().toUpperCase())
      .filter((s) => s.length > 0);

    if (cleanSkus.length === 0) {
      return [];
    }

    const conflictingSkus = cleanSkus.filter((sku) => busySkusUpper.has(sku));
    if (conflictingSkus.length > 0) {
      throw new Error(
        `Impossibile procedere. I seguenti prodotti ${roleLabel} sono già impegnati in un'altra promozione attiva: ${conflictingSkus.join(', ')}`
      );
    }

    logger.info(
      `Verifica di ${cleanSkus.length} SKU ${roleLabel} su database Prisma...`,
      { module: 'shopify-promo' }
    );

    const products = await this.db.product.findMany({
      where: {
        OR: cleanSkus.map((sku) => ({ sku: { startsWith: sku, mode: 'insensitive' as const } })),
      },
      select: { sku: true, shopifyId: true, shopifyStatus: true },
    });

    const invalidSkus: string[] = [];
    const validGids = new Set<string>();

    for (const sku of cleanSkus) {
      const matched = products.filter((p) =>
        String(p.sku || '').toUpperCase().startsWith(sku)
      );
      const validMatched = matched.filter(
        (p) =>
          Boolean(p.shopifyId && String(p.shopifyId).trim().length > 0) &&
          String(p.shopifyStatus || '').toUpperCase() === 'ACTIVE'
      );

      if (validMatched.length === 0) {
        invalidSkus.push(sku);
      } else {
        for (const p of validMatched) {
          validGids.add(normalizeProductGid(String(p.shopifyId)));
        }
      }
    }

    if (invalidSkus.length > 0) {
      const errMsg = `Impossibile procedere. I seguenti prodotti ${roleLabel} non sono idonei (sono in 'DRAFT' o non sincronizzati su Shopify): ${invalidSkus.join(', ')}`;
      logger.error(errMsg, { module: 'shopify-promo' });
      throw new Error(errMsg);
    }

    return Array.from(validGids);
  }

  /**
   * Recupera tutti gli SKU impegnati in promozioni attive (Manuali, Flash, Daily, Hourly + Lock Varianti DB).
   * Accetta opzionalmente `excludeMetaobjectId` per evitare auto-conflitti durante `updatePromo`.
   */
  async getBusySkus(excludeMetaobjectId?: string): Promise<string[]> {
    const now = new Date();
    const targetDateStr = getTodayRomeDateString(now);
    const normalizedExcludeId = excludeMetaobjectId
      ? resolveMetaobjectGid(excludeMetaobjectId)
      : undefined;

    const busySkusSet = new Set<string>();

    // 1. Controlla i lock attivi su DB (`ShopifyVariantPromoLock`) — funziona anche in Dry-Run!
    try {
      const activeDbLocks = await this.db.shopifyVariantPromoLock.findMany({
        where: {
          status: 'ACTIVE',
          startsAt: { lte: now },
          OR: [{ endsAt: null }, { endsAt: { gt: now } }],
          ...(normalizedExcludeId ? { metaobjectId: { not: normalizedExcludeId } } : {}),
        },
        select: { sku: true },
      });
      for (const lock of activeDbLocks) {
        if (lock.sku) {
          busySkusSet.add(lock.sku.toUpperCase());
        }
      }
    } catch (dbErr: any) {
      logger.warn(`Impossibile interrogare ShopifyVariantPromoLock in getBusySkus: ${dbErr.message}`, {
        module: 'shopify-promo',
      });
    }

    // 2. Controlla i Metaobject attivi su Shopify GraphQL
    const GET_ACTIVE = `
      query {
        orario: metaobjects(type: "archelia_orario", first: 50) {
          edges { node { id fields { key value } } }
        }
        giornaliero: metaobjects(type: "archelia_giornaliero", first: 50) {
          edges { node { id fields { key value } } }
        }
        promozione: metaobjects(type: "archelia_promozione", first: 50) {
          edges { node { id fields { key value reference { ... on Collection { id } } } } }
        }
      }
    `;

    const activeData = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', {
      query: GET_ACTIVE,
    });
    const activeDataPayload = activeData?.data;
    if (!activeDataPayload) {
      return Array.from(busySkusSet);
    }

    const allCandidates = await this.db.product.findMany({
      where: { shopifyId: { not: null } },
      select: { shopifyId: true, sku: true },
    });

    const gidToSkuMap = new Map<string, string>();
    for (const c of allCandidates) {
      if (c.shopifyId && c.sku) {
        gidToSkuMap.set(normalizeProductGid(c.shopifyId), c.sku.toUpperCase());
      }
    }

    const addGid = (rawGid: string) => {
      if (!rawGid) return;
      const normalized = normalizeProductGid(rawGid);
      const sku = gidToSkuMap.get(normalized);
      if (sku) busySkusSet.add(sku);
    };

    if (activeDataPayload?.promozione?.edges) {
      for (const edge of activeDataPayload.promozione.edges) {
        const nodeId = edge?.node?.id ? normalizeMetaobjectGid(edge.node.id) : undefined;
        if (normalizedExcludeId && nodeId === normalizedExcludeId) {
          continue;
        }

        const f: Record<string, any> = {};
        for (const field of edge.node.fields || []) {
          if (field) f[field.key] = field;
        }
        if (f.attivo?.value !== 'true') continue;
        if (f.data_inizio?.value && f.data_inizio.value > targetDateStr) continue;
        if (f.data_fine?.value && f.data_fine.value < targetDateStr) continue;

        if (f.prodotti_target?.value) {
          try {
            const gids = JSON.parse(f.prodotti_target.value);
            for (const gid of gids) addGid(gid);
          } catch {}
        }
        if (f.prodotti_regalo?.value) {
          try {
            const gids = JSON.parse(f.prodotti_regalo.value);
            for (const gid of gids) addGid(gid);
          } catch {}
        }

        const collId = f.collezione_target?.reference?.id;
        if (collId) {
          try {
            let hasNextCollPage = true;
            let collCursor: string | null = null;
            while (hasNextCollPage) {
              const cursorInsert: string = collCursor ? `, after: "${collCursor}"` : '';
              const COLL_QUERY: string = `query { collection(id: "${collId}") { products(first: 250${cursorInsert}) { pageInfo { hasNextPage endCursor } edges { node { id } } } } }`;
              const collResponse = await this.client.post<{ data?: any }>('/graphql.json', {
                query: COLL_QUERY,
              });
              const productsInColl = collResponse?.data?.collection?.products?.edges || [];
              for (const p of productsInColl) {
                if (p.node?.id) addGid(p.node.id);
              }
              hasNextCollPage =
                collResponse?.data?.collection?.products?.pageInfo?.hasNextPage || false;
              collCursor = collResponse?.data?.collection?.products?.pageInfo?.endCursor || null;
            }
          } catch {
            // Ignora errori di fetch collezione in aggregazione busySkus
          }
        }
      }
    }

    if (activeDataPayload?.orario?.edges) {
      for (const edge of activeDataPayload.orario.edges) {
        const f = Object.fromEntries((edge.node.fields || []).map((x: any) => [x.key, x.value]));
        if (f.prodotto) addGid(f.prodotto);
      }
    }

    if (activeDataPayload?.giornaliero?.edges) {
      for (const edge of activeDataPayload.giornaliero.edges) {
        const f = Object.fromEntries((edge.node.fields || []).map((x: any) => [x.key, x.value]));
        if (f.prodotti) {
          try {
            const gids = JSON.parse(f.prodotti);
            for (const gid of gids) addGid(gid);
          } catch {}
        }
      }
    }

    return Array.from(busySkusSet);
  }

  /**
   * Recupera una mappa di tutti i GID prodotto attualmente in promozione con i relativi dettagli promozionali.
   * Integra sia i Metaobject Shopify live sia i lock `ACTIVE` in `ShopifyVariantPromoLock` (per reattività immediata del cron ogni 5 min e supporto Dry-Run).
   */
  async getActivePromosMap(useCache: boolean = true): Promise<Map<string, TypesensePromoData>> {
    const nowTimestamp = Date.now();
    if (useCache && this.promoCache && nowTimestamp - this.promoCacheTimestamp < this.CACHE_TTL_MS) {
      return this.promoCache;
    }

    const now = new Date(nowTimestamp);
    const targetDateStr = getTodayRomeDateString(now);
    const promoMap = new Map<string, TypesensePromoData>();

    const addPromoData = (rawGid: string, data: TypesensePromoData) => {
      if (!rawGid) return;
      const gid = normalizeProductGid(rawGid);
      if (!promoMap.has(gid)) {
        promoMap.set(gid, data);
      }
    };

    try {
      // 0. Integra lock varianti multi-giorno attualmente ACTIVE su DB (così Typesense rispecchia al secondo attivazioni/scadenze del cron ogni 5 min)
      try {
        const activeLocks = await this.db.shopifyVariantPromoLock.findMany({
          where: {
            status: 'ACTIVE',
            startsAt: { lte: now },
            OR: [{ endsAt: null }, { endsAt: { gt: now } }],
          },
        });
        for (const lock of activeLocks) {
          addPromoData(lock.shopifyProductId, {
            is_in_promo: true,
            promo_type: 'MANUAL',
            promo_discount: lock.discountValue,
            promo_slogan: lock.promoTitle || '',
            promo_badge: '',
            promo_badge_color: '',
            promo_start: extractDateOnlyRome(lock.startsAt),
            promo_end: lock.endsAt ? extractDateOnlyRome(lock.endsAt) : '',
          });
        }
      } catch (lockErr: any) {
        logger.warn(`Impossibile leggere ShopifyVariantPromoLock in getActivePromosMap: ${lockErr.message}`, {
          module: 'shopify-promo',
        });
      }

      const GET_ACTIVE = `
        query {
          orario: metaobjects(type: "archelia_orario", first: 50) {
            edges { node { fields { key value } } }
          }
          giornaliero: metaobjects(type: "archelia_giornaliero", first: 50) {
            edges { node { fields { key value } } }
          }
          promozione: metaobjects(type: "archelia_promozione", first: 50) {
            edges { node { fields { key value reference { ... on Collection { id } } } } }
          }
        }
      `;

      const activeData = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', {
        query: GET_ACTIVE,
      });
      const activeDataPayload = activeData?.data;

      if (activeDataPayload) {
        // 1. PROMOZIONI MANUALI
        if (activeDataPayload?.promozione?.edges) {
          for (const edge of activeDataPayload.promozione.edges) {
            const f: Record<string, any> = {};
            for (const field of edge.node.fields || []) {
              if (field) f[field.key] = field;
            }
            if (f.attivo?.value !== 'true') continue;
            if (f.data_inizio?.value && f.data_inizio.value > targetDateStr) continue;
            if (f.data_fine?.value && f.data_fine.value < targetDateStr) continue;

            const promoData: TypesensePromoData = {
              is_in_promo: true,
              promo_type: 'MANUAL',
              promo_discount: f.sconto_percentuale?.value
                ? parseFloat(f.sconto_percentuale.value)
                : undefined,
              promo_slogan: f.titolo?.value || '',
              promo_badge: f.badge_testo?.value || '',
              promo_badge_color: f.badge_colore?.value || '',
              promo_start: f.data_inizio?.value || '',
              promo_end: f.data_fine?.value || '',
            };

            if (f.prodotti_target?.value) {
              try {
                const gids = JSON.parse(f.prodotti_target.value);
                for (const gid of gids) {
                  // Arricchisce eventuale entry da lock DB con badge_testo / badge_colore del Metaobject
                  const normalized = normalizeProductGid(gid);
                  const existing = promoMap.get(normalized);
                  if (existing) {
                    promoMap.set(normalized, {
                      ...existing,
                      promo_badge: promoData.promo_badge || existing.promo_badge,
                      promo_badge_color: promoData.promo_badge_color || existing.promo_badge_color,
                      promo_slogan: promoData.promo_slogan || existing.promo_slogan,
                    });
                  } else {
                    addPromoData(normalized, promoData);
                  }
                }
              } catch {}
            }
            if (f.prodotti_regalo?.value) {
              try {
                const gids = JSON.parse(f.prodotti_regalo.value);
                for (const gid of gids) addPromoData(gid, promoData);
              } catch {}
            }

            const collId = f.collezione_target?.reference?.id;
            if (collId) {
              try {
                let hasNextCollPage = true;
                let collCursor: string | null = null;
                while (hasNextCollPage) {
                  const cursorInsert: string = collCursor ? `, after: "${collCursor}"` : '';
                  const COLL_QUERY: string = `query { collection(id: "${collId}") { products(first: 250${cursorInsert}) { pageInfo { hasNextPage endCursor } edges { node { id } } } } }`;
                  const collResponse = await this.client.post<{ data?: any }>('/graphql.json', {
                    query: COLL_QUERY,
                  });
                  const productsInColl = collResponse?.data?.collection?.products?.edges || [];
                  for (const p of productsInColl) {
                    if (p.node?.id) addPromoData(p.node.id, promoData);
                  }
                  hasNextCollPage =
                    collResponse?.data?.collection?.products?.pageInfo?.hasNextPage || false;
                  collCursor =
                    collResponse?.data?.collection?.products?.pageInfo?.endCursor || null;
                }
              } catch {}
            }
          }
        }

        // 2. DAILY DEALS (`archelia_giornaliero`)
        if (activeDataPayload?.giornaliero?.edges) {
          for (const edge of activeDataPayload.giornaliero.edges) {
            const f = Object.fromEntries((edge.node.fields || []).map((x: any) => [x.key, x.value]));
            if (f.giorno_di_validita && f.giorno_di_validita !== targetDateStr) continue;

            const promoData: TypesensePromoData = {
              is_in_promo: true,
              promo_type: 'DAILY_DEAL',
              promo_discount: f.sconto ? parseFloat(f.sconto) : undefined,
              promo_slogan: f.slogan || '',
              promo_start: f.giorno_di_validita || '',
              promo_end: f.giorno_di_validita || '',
            };

            if (f.prodotti) {
              try {
                const gids = JSON.parse(f.prodotti);
                for (const gid of gids) addPromoData(gid, promoData);
              } catch {}
            }
          }
        }

        // 3. FLASH / HOURLY DEALS (`archelia_orario`)
        if (activeDataPayload?.orario?.edges) {
          for (const edge of activeDataPayload.orario.edges) {
            const f = Object.fromEntries((edge.node.fields || []).map((x: any) => [x.key, x.value]));

            let isValidNow = true;
            if (f.inizio && f.fine) {
              const startDt = new Date(f.inizio);
              const endDt = new Date(f.fine);
              if (nowTimestamp < startDt.getTime() || nowTimestamp > endDt.getTime()) {
                isValidNow = false;
              }
            }
            if (!isValidNow) continue;

            const isFlash = Boolean(f.slogan && String(f.slogan).includes('[FLASH]'));
            const promoData: TypesensePromoData = {
              is_in_promo: true,
              promo_type: isFlash ? 'FLASH_DEAL' : 'STANDARD_HOURLY',
              promo_discount: f.sconto ? parseFloat(f.sconto) : undefined,
              promo_slogan: f.slogan || '',
              promo_start: f.inizio || '',
              promo_end: f.fine || '',
            };

            if (f.prodotto) addPromoData(f.prodotto, promoData);
          }
        }
      }

      this.promoCache = promoMap;
      this.promoCacheTimestamp = Date.now();
    } catch (e: any) {
      logger.error('Error fetching active promos map: ' + e.message, { module: 'shopify-promo' });
    }

    return promoMap;
  }

  /**
   * Risolve il valore numerico dello sconto (percentuale 1..100 o fisso in €) validandolo.
   */
  private resolveDiscountNumericValue(
    canonicalType: CanonicalPromoKind,
    payload: Partial<ShopifyPromoPayload>,
    fallbackValue?: number
  ): { pctValue?: number; fixedValue?: number } {
    if (canonicalType === 'sconto_percentuale' || canonicalType === 'flash_deal' || canonicalType === 'bundle') {
      const rawPct = payload.sconto_percentuale ?? payload.valore_sconto ?? fallbackValue;
      const numPct = Number(rawPct);
      if (!Number.isFinite(numPct) || numPct <= 0 || numPct > 100) {
        throw new Error(
          `[ShopifyPromoService] Percentuale sconto non valida (${rawPct}): attesa tra 0 (escluso) e 100.`
        );
      }
      return { pctValue: numPct };
    }

    if (canonicalType === 'sconto_fisso') {
      const rawFixed =
        payload.sconto_fisso ??
        payload.valore_sconto ??
        payload.sconto_percentuale ??
        fallbackValue;
      const numFixed = Number(rawFixed);
      if (!Number.isFinite(numFixed) || numFixed <= 0) {
        throw new Error(
          `[ShopifyPromoService] Importo sconto fisso non valido (${rawFixed}): deve essere > 0.`
        );
      }
      return { fixedValue: numFixed };
    }

    if (canonicalType === 'sconto_ordine') {
      if (payload.sconto_fisso !== undefined && payload.sconto_fisso !== null && payload.sconto_fisso > 0) {
        return { fixedValue: Number(payload.sconto_fisso) };
      }
      const rawPct = payload.sconto_percentuale ?? payload.valore_sconto ?? fallbackValue ?? 10;
      const numPct = Number(rawPct);
      if (!Number.isFinite(numPct) || numPct <= 0 || numPct > 100) {
        throw new Error(
          `[ShopifyPromoService] Valore sconto_ordine non valido (${rawPct}).`
        );
      }
      return { pctValue: numPct };
    }

    return {};
  }

  /**
   * Crea il Metaobject `archelia_promozione` su Shopify e orchestra:
   * - `VariantPromoPriceService` (`compare_at_price`, zero `DiscountAutomaticBasic`) per campagne multi-giorno senza coupon
   * - `DiscountCodeBasic` per campagne con `codice_sconto` o `sconto_ordine`
   * - `DiscountAutomaticBxgy` (`percentage: 1.0` di default per Vault Premi) per `bxgy` / `3x2`
   * - `DiscountAutomaticFreeShipping` per `spedizione_gratuita`
   * - `DiscountAutomaticBasic` per `flash_deal` / `bundle`
   * salvando lo stato completo in `prisma.shopifyPromotionRegistry`.
   */
  async createPromo(payload: CreatePromoPayload): Promise<{
    success: boolean;
    metaobject: { id: string; handle: string };
    discountId: string | null;
    variantLocks: ScheduleMultiDayVariantPromoResult | null;
    registry: any;
  }> {
    if (!payload.titolo || !payload.titolo.trim()) {
      throw new Error('[ShopifyPromoService] Il campo titolo è obbligatorio.');
    }

    const rawTipoLower = String(payload.tipo ?? '').trim().toLowerCase();
    const is3x2Alias = rawTipoLower === '3x2';
    const canonicalType = normalizePromoType(payload.tipo);

    logger.info(
      `Preparazione creazione Promozione "${payload.titolo}" (tipo raw: "${payload.tipo}" -> canonico: "${canonicalType}")`,
      { module: 'shopify-promo' }
    );

    const startBound = parseRomeDateBoundary(payload.data_inizio, false);
    const endBound =
      payload.data_fine && payload.data_fine.trim().length > 0
        ? parseRomeDateBoundary(payload.data_fine, true)
        : undefined;

    if (endBound && endBound.date.getTime() <= startBound.date.getTime()) {
      throw new Error(
        `[ShopifyPromoService] data_fine (${endBound.isoString}) deve essere successiva a data_inizio (${startBound.isoString}).`
      );
    }

    // Regola #1 @plan-gatekeeper (#285): codice_sconto "" vuoto NON è un coupon!
    const hasCouponCode = Boolean(payload.codice_sconto && payload.codice_sconto.trim().length > 0);
    const couponCode = hasCouponCode ? payload.codice_sconto!.trim() : undefined;

    const busySkus = await this.getBusySkus();
    const busySkusUpper = new Set(busySkus.map((s) => s.toUpperCase()));

    const workingPayload: ShopifyPromoPayload = {
      ...payload,
      titolo: payload.titolo.trim(),
      codice_sconto: couponCode,
    };

    // Validazione & Risoluzione SKU Target -> GID
    if (workingPayload.prodotti_target_sku && workingPayload.prodotti_target_sku.length > 0) {
      workingPayload.prodotti_target_gid = await this.resolveAndValidateSkusToGids(
        workingPayload.prodotti_target_sku,
        'TARGET',
        busySkusUpper
      );
    } else if (workingPayload.prodotti_target_gid && workingPayload.prodotti_target_gid.length > 0) {
      workingPayload.prodotti_target_gid = workingPayload.prodotti_target_gid.map(normalizeProductGid);
    }

    // Validazione & Risoluzione SKU Regalo -> GID
    if (workingPayload.prodotti_regalo_sku && workingPayload.prodotti_regalo_sku.length > 0) {
      workingPayload.prodotti_regalo_gid = await this.resolveAndValidateSkusToGids(
        workingPayload.prodotti_regalo_sku,
        'REGALO',
        busySkusUpper
      );
    } else if (workingPayload.prodotti_regalo_gid && workingPayload.prodotti_regalo_gid.length > 0) {
      workingPayload.prodotti_regalo_gid = workingPayload.prodotti_regalo_gid.map(normalizeProductGid);
    }

    const collectionGid = resolveOptionalCollectionGid(workingPayload.collezione_target);
    const hasProductTargets = Boolean(
      workingPayload.prodotti_target_gid && workingPayload.prodotti_target_gid.length > 0
    );

    // Pre-validazione parametri sconto PRIMA di creare il Metaobject su Shopify (fail-fast anti-orfani)
    const { pctValue, fixedValue } = this.resolveDiscountNumericValue(canonicalType, workingPayload);

    const isMultiDayVariantCompareAt =
      (canonicalType === 'sconto_percentuale' || canonicalType === 'sconto_fisso') && !hasCouponCode;

    if (isMultiDayVariantCompareAt) {
      if (canonicalType === 'sconto_percentuale' && pctValue !== undefined && pctValue >= 100) {
        throw new Error(
          `[ShopifyPromoService] Per una campagna compare_at_price la percentuale di sconto deve essere < 100 (ricevuto ${pctValue}%).`
        );
      }
      if (!hasProductTargets && !collectionGid) {
        throw new Error(
          '[ShopifyPromoService] Campagna multi-giorno compare_at_price richiede almeno un target (prodotti_target_sku / prodotti_target_gid oppure collezione_target).'
        );
      }
    }

    let bxgyFreeProductGids: string[] = [];
    if (canonicalType === 'bxgy') {
      if (!hasProductTargets && !collectionGid) {
        throw new Error(
          '[ShopifyPromoService] Promo BXGY richiede almeno un target acquisto (prodotti_target_sku / prodotti_target_gid oppure collezione_target).'
        );
      }
      bxgyFreeProductGids =
        workingPayload.prodotti_regalo_gid && workingPayload.prodotti_regalo_gid.length > 0
          ? workingPayload.prodotti_regalo_gid
          : is3x2Alias && workingPayload.prodotti_target_gid && workingPayload.prodotti_target_gid.length > 0
            ? workingPayload.prodotti_target_gid
            : [];
      if (bxgyFreeProductGids.length === 0) {
        throw new Error(
          '[ShopifyPromoService] Promo BXGY richiede almeno un prodotto omaggio/regalo valido in prodotti_regalo_sku / prodotti_regalo_gid.'
        );
      }
    }

    // 1. Creazione Metaobject `archelia_promozione`
    const fields = this.buildMetaobjectFields(workingPayload, false);
    const createMutation = `
      mutation CreateMetaobject($metaobject: MetaobjectCreateInput!) {
        metaobjectCreate(metaobject: $metaobject) {
          metaobject {
            id
            handle
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    logger.info(`Chiamata GraphQL metaobjectCreate (campi: ${fields.length})`, {
      module: 'shopify-promo',
    });
    const response = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', {
      query: createMutation,
      variables: {
        metaobject: {
          type: 'archelia_promozione',
          fields,
        },
      },
    });

    if (response?.errors) {
      throw new Error(`Errore API Shopify metaobjectCreate: ${JSON.stringify(response.errors)}`);
    }

    const userErrors = response?.data?.metaobjectCreate?.userErrors || [];
    if (userErrors.length > 0) {
      throw new Error(`Errore GraphQL metaobjectCreate: ${JSON.stringify(userErrors)}`);
    }

    const rawResult = response?.data?.metaobjectCreate?.metaobject;
    let metaobject: { id: string; handle: string };

    if (rawResult?.id) {
      metaobject = {
        id: normalizeMetaobjectGid(rawResult.id),
        handle: rawResult.handle || String(rawResult.id).split('/').pop() || 'promo',
      };
      logger.info(
        `✅ Metaobject Promozione creato con successo! Handle: ${metaobject.handle}, ID: ${metaobject.id}`,
        { module: 'shopify-promo' }
      );
    } else if (!this.isWritesEnabledFn()) {
      const dryTs = Date.now();
      const randSuffix = Math.random().toString(36).slice(2, 6);
      metaobject = {
        id: `gid://shopify/Metaobject/dryrun-${dryTs}-${randSuffix}`,
        handle: `dryrun-promo-${dryTs}-${randSuffix}`,
      };
      logger.info(
        `🛡️ [DRY-RUN PromoService] Simulato metaobjectCreate -> ${metaobject.id}`,
        { module: 'shopify-promo' }
      );
    } else {
      throw new Error('Errore creazione Metaobject Shopify: risposta priva di metaobject.id');
    }

    // 2. Orchestrazione Prezzi Variante / Sconti Nativi + Persistenza `ShopifyPromotionRegistry`
    // Regola #3 @plan-gatekeeper (#285): NON silenziare mai gli errori; in caso di errore pulisci il metaobject orfano e rilancia!
    try {
      let discountId: string | null = null;
      let isCodeDiscount = false;
      let usesVariantCompareAt = false;
      let combinesWithJson: Prisma.InputJsonValue | typeof Prisma.DbNull = Prisma.DbNull;
      let variantLockResult: ScheduleMultiDayVariantPromoResult | null = null;
      let registryStatus: string =
        workingPayload.attivo === false
          ? 'INACTIVE'
          : startBound.date.getTime() <= Date.now()
            ? 'ACTIVE'
            : 'SCHEDULED';

      const nonCombinable = workingPayload.non_cumulabile === true;

      if (isMultiDayVariantCompareAt) {
        // INTERVENTO 2: Campagna Multi-Giorno SENZA coupon -> compare_at_price sulle varianti, ZERO DiscountAutomaticBasic!
        const discountType: VariantPromoDiscountType =
          canonicalType === 'sconto_percentuale' ? 'PERCENTAGE' : 'FIXED';
        const discountValue =
          discountType === 'PERCENTAGE' ? Number(pctValue) : Number(fixedValue);

        usesVariantCompareAt = true;

        if (workingPayload.attivo !== false) {
          variantLockResult = await this.variantLocks.scheduleOrActivateMultiDayVariantPromo({
            metaobjectId: metaobject.id,
            promoTitle: workingPayload.titolo,
            discountType,
            discountValue,
            startsAt: startBound.date,
            endsAt: endBound ? endBound.date : null,
            targetSkus: workingPayload.prodotti_target_sku,
            targetProductGids: workingPayload.prodotti_target_gid,
            targetCollectionGid: hasProductTargets ? undefined : collectionGid,
          });

          if (
            variantLockResult.locksCreated === 0 &&
            (hasProductTargets || variantLockResult.skippedSkus.length > 0)
          ) {
            const reasons = variantLockResult.skippedSkus
              .map((s) => `${s.sku}: ${s.reason}`)
              .join('; ');
            throw new Error(
              `[ShopifyPromoService] Nessuna variante idonea per compare_at_price${reasons ? ` (${reasons})` : ''}.`
            );
          }

          registryStatus = variantLockResult.status;
        }
      } else if (
        (canonicalType === 'sconto_percentuale' || canonicalType === 'sconto_fisso') &&
        hasCouponCode
      ) {
        // Campagna CON codice_sconto -> DiscountCodeBasic, senza toccare compareAtPrice!
        isCodeDiscount = true;
        const resolvedCw = this.discounts.resolveCombinesWith({ nonCombinable });
        combinesWithJson = resolvedCw as unknown as Prisma.InputJsonValue;

        discountId = await this.discounts.createCodeBasicDiscount({
          title: workingPayload.titolo,
          metaobjectId: metaobject.id,
          code: couponCode!,
          ...(canonicalType === 'sconto_percentuale'
            ? { percentage: Number(pctValue) / 100 }
            : { fixedAmount: Number(fixedValue), appliesOnEachItem: true }),
          collectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          productGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          startsAt: startBound.isoString,
          endsAt: endBound?.isoString ?? null,
          nonCombinable,
        });
      } else if (canonicalType === 'bxgy') {
        // INTERVENTO 3: BXGY -> percentage = 1.0 di default (omaggio gratuito Vault Premi) o sconto_percentuale / 100
        const percentage =
          workingPayload.sconto_percentuale !== undefined && workingPayload.sconto_percentuale > 0
            ? workingPayload.sconto_percentuale / 100
            : 1.0;
        const buyMinQuantity = workingPayload.quantita_minima ?? (is3x2Alias ? 2 : 1);
        const usesPerOrderLimit = workingPayload.uses_per_order_limit ?? 1;
        const resolvedCw = this.discounts.resolveCombinesWith({ nonCombinable });
        combinesWithJson = resolvedCw as unknown as Prisma.InputJsonValue;

        discountId = await this.discounts.createAutomaticBxgyDiscount({
          title: workingPayload.titolo,
          metaobjectId: metaobject.id,
          startsAt: startBound.isoString,
          endsAt: endBound?.isoString ?? null,
          buyCollectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          buyProductGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          buyMinQuantity,
          getFreeProductGids: bxgyFreeProductGids,
          percentage,
          usesPerOrderLimit,
          nonCombinable,
        });
      } else if (canonicalType === 'sconto_ordine') {
        isCodeDiscount = true;
        const resolvedCode = couponCode || `PROMO-${Date.now()}`;
        const resolvedCw = this.discounts.resolveCombinesWith({ nonCombinable });
        combinesWithJson = resolvedCw as unknown as Prisma.InputJsonValue;

        discountId = await this.discounts.createCodeBasicDiscount({
          title: workingPayload.titolo,
          metaobjectId: metaobject.id,
          code: resolvedCode,
          ...(fixedValue !== undefined
            ? { fixedAmount: fixedValue, appliesOnEachItem: false }
            : { percentage: Number(pctValue) / 100 }),
          startsAt: startBound.isoString,
          endsAt: endBound?.isoString ?? null,
          nonCombinable,
        });
      } else if (canonicalType === 'spedizione_gratuita') {
        const resolvedCw = this.discounts.resolveFreeShippingCombinesWith({ nonCombinable });
        combinesWithJson = resolvedCw as unknown as Prisma.InputJsonValue;

        discountId = await this.discounts.createAutomaticFreeShipping({
          title: workingPayload.titolo,
          metaobjectId: metaobject.id,
          startsAt: startBound.isoString,
          endsAt: endBound?.isoString ?? null,
          nonCombinable,
        });
      } else if (canonicalType === 'flash_deal' || canonicalType === 'bundle') {
        // Flash deal / bundle brevi -> DiscountAutomaticBasic (default anti-cumulo: productDiscounts=false, orderDiscounts=false, shippingDiscounts=true), senza toccare compareAtPrice
        const resolvedCw = this.discounts.resolveCombinesWith({ nonCombinable });
        combinesWithJson = resolvedCw as unknown as Prisma.InputJsonValue;

        if (hasCouponCode) {
          isCodeDiscount = true;
          discountId = await this.discounts.createCodeBasicDiscount({
            title: workingPayload.titolo,
            metaobjectId: metaobject.id,
            code: couponCode!,
            percentage: Number(pctValue) / 100,
            collectionGids: hasProductTargets
              ? undefined
              : collectionGid
                ? [collectionGid]
                : undefined,
            productGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
            startsAt: startBound.isoString,
            endsAt: endBound?.isoString ?? null,
            nonCombinable,
          });
        } else {
          discountId = await this.discounts.createAutomaticBasicDiscount({
            title: workingPayload.titolo,
            metaobjectId: metaobject.id,
            startsAt: startBound.isoString,
            endsAt: endBound?.isoString ?? null,
            percentage: Number(pctValue) / 100,
            collectionGids: hasProductTargets
              ? undefined
              : collectionGid
                ? [collectionGid]
                : undefined,
            productGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
            nonCombinable,
          });
        }
      }

      const registry = await this.db.shopifyPromotionRegistry.upsert({
        where: { metaobjectId: metaobject.id },
        create: {
          metaobjectId: metaobject.id,
          handle: metaobject.handle,
          title: workingPayload.titolo,
          promoType: canonicalType,
          shopifyDiscountId: discountId,
          isCodeDiscount,
          usesVariantCompareAt,
          combinesWith: combinesWithJson,
          startsAt: startBound.date,
          endsAt: endBound ? endBound.date : null,
          status: registryStatus,
        },
        update: {
          handle: metaobject.handle,
          title: workingPayload.titolo,
          promoType: canonicalType,
          shopifyDiscountId: discountId,
          isCodeDiscount,
          usesVariantCompareAt,
          combinesWith: combinesWithJson,
          startsAt: startBound.date,
          endsAt: endBound ? endBound.date : null,
          status: registryStatus,
        },
      });

      this.promoCache = null;

      return {
        success: true,
        metaobject,
        discountId,
        variantLocks: variantLockResult,
        registry,
      };
    } catch (stepErr: any) {
      logger.error(
        `❌ Errore orchestrazione post-metaobject per ${metaobject.id}: ${stepErr.message}`,
        { module: 'shopify-promo' }
      );
      if (this.isWritesEnabledFn() && !metaobject.id.includes('/dryrun-')) {
        try {
          await this.deleteMetaobjectGraphQL(metaobject.id);
          logger.warn(`🧹 Rollback Metaobject orfano eseguito per ${metaobject.id}`, {
            module: 'shopify-promo',
          });
        } catch (rbErr: any) {
          logger.warn(
            `Impossibile eseguire rollback del Metaobject ${metaobject.id}: ${rbErr.message}`,
            { module: 'shopify-promo' }
          );
        }
      }
      throw stepErr;
    }
  }

  /**
   * Aggiorna una promozione esistente (`metaobjectUpdate`) e riallinea contestualmente:
   * - i lock `ShopifyVariantPromoLock` tramite `VariantPromoPriceService` (se campagna multi-giorno senza coupon)
   * - oppure il nodo sconto nativo (`updateAutomaticBxgyDiscount` / `updateCodeBasicDiscount` / `updateAutomaticBasicDiscount` / `updateAutomaticFreeShipping`)
   * aggiornando `prisma.shopifyPromotionRegistry`.
   */
  async updatePromo(
    metaobjectId: string,
    payload: UpdatePromoPayload
  ): Promise<{
    success: boolean;
    metaobjectId: string;
    discountId: string | null;
    variantLocks: ScheduleMultiDayVariantPromoResult | RestoreAndCancelLocksResult | null;
    registry: any;
  }> {
    const normalizedMetaId = resolveMetaobjectGid(metaobjectId);
    logger.info(`Aggiornamento Promozione ${normalizedMetaId}...`, { module: 'shopify-promo' });

    const existingRegistry = await this.db.shopifyPromotionRegistry.findUnique({
      where: { metaobjectId: normalizedMetaId },
    });

    const existingLocks = await this.db.shopifyVariantPromoLock.findMany({
      where: {
        metaobjectId: normalizedMetaId,
        status: { in: ['ACTIVE', 'SCHEDULED'] },
      },
    });

    const busySkus = await this.getBusySkus(normalizedMetaId);
    const busySkusUpper = new Set(busySkus.map((s) => s.toUpperCase()));

    const workingPayload: UpdatePromoPayload = { ...payload };

    if (workingPayload.prodotti_target_sku && workingPayload.prodotti_target_sku.length > 0) {
      workingPayload.prodotti_target_gid = await this.resolveAndValidateSkusToGids(
        workingPayload.prodotti_target_sku,
        'TARGET',
        busySkusUpper
      );
    } else if (workingPayload.prodotti_target_gid && workingPayload.prodotti_target_gid.length > 0) {
      workingPayload.prodotti_target_gid = workingPayload.prodotti_target_gid.map(normalizeProductGid);
    }

    if (workingPayload.prodotti_regalo_sku && workingPayload.prodotti_regalo_sku.length > 0) {
      workingPayload.prodotti_regalo_gid = await this.resolveAndValidateSkusToGids(
        workingPayload.prodotti_regalo_sku,
        'REGALO',
        busySkusUpper
      );
    } else if (workingPayload.prodotti_regalo_gid && workingPayload.prodotti_regalo_gid.length > 0) {
      workingPayload.prodotti_regalo_gid = workingPayload.prodotti_regalo_gid.map(normalizeProductGid);
    }

    // 1. Aggiorna i campi passati sul Metaobject Shopify
    const partialFields = this.buildMetaobjectFields(workingPayload, true);
    if (partialFields.length > 0) {
      const updateMutation = `
        mutation UpdateMetaobject($id: ID!, $metaobject: MetaobjectUpdateInput!) {
          metaobjectUpdate(id: $id, metaobject: $metaobject) {
            metaobject {
              id
              handle
            }
            userErrors {
              field
              message
            }
          }
        }
      `;

      const updateRes = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', {
        query: updateMutation,
        variables: {
          id: normalizedMetaId,
          metaobject: { fields: partialFields },
        },
      });

      if (updateRes?.errors) {
        throw new Error(`Errore API Shopify metaobjectUpdate: ${JSON.stringify(updateRes.errors)}`);
      }
      const uErrors = updateRes?.data?.metaobjectUpdate?.userErrors || [];
      if (uErrors.length > 0) {
        throw new Error(`Errore GraphQL metaobjectUpdate: ${JSON.stringify(uErrors)}`);
      }
    }

    // 2. Costruisce lo stato effettivo post-merge
    const rawTipo = workingPayload.tipo ?? existingRegistry?.promoType ?? 'sconto_percentuale';
    const is3x2Alias = String(rawTipo).trim().toLowerCase() === '3x2';
    const canonicalType = normalizePromoType(rawTipo);
    const effectiveTitle = (workingPayload.titolo ?? existingRegistry?.title ?? 'Promozione Archelia').trim();

    const startBound = workingPayload.data_inizio
      ? parseRomeDateBoundary(workingPayload.data_inizio, false)
      : existingRegistry?.startsAt
        ? { isoString: existingRegistry.startsAt.toISOString(), date: existingRegistry.startsAt }
        : parseRomeDateBoundary(getTodayRomeDateString(), false);

    let endBound: RomeDateBoundary | undefined;
    if (workingPayload.data_fine !== undefined) {
      endBound =
        workingPayload.data_fine.trim().length > 0
          ? parseRomeDateBoundary(workingPayload.data_fine, true)
          : undefined;
    } else if (existingRegistry?.endsAt) {
      endBound = { isoString: existingRegistry.endsAt.toISOString(), date: existingRegistry.endsAt };
    }

    if (endBound && endBound.date.getTime() <= startBound.date.getTime()) {
      throw new Error(
        `[ShopifyPromoService] data_fine (${endBound.isoString}) deve essere successiva a data_inizio (${startBound.isoString}).`
      );
    }

    // Se `codice_sconto` viene passato nel payload, vale il nuovo; altrimenti eredita eventuale stato coupon da registry
    const hasCouponCode =
      workingPayload.codice_sconto !== undefined
        ? Boolean(workingPayload.codice_sconto && workingPayload.codice_sconto.trim().length > 0)
        : Boolean(existingRegistry?.isCodeDiscount && canonicalType !== 'sconto_ordine');
    const couponCode =
      workingPayload.codice_sconto !== undefined && workingPayload.codice_sconto.trim().length > 0
        ? workingPayload.codice_sconto.trim()
        : undefined;

    // 3. Caso disattivazione esplicita (`attivo === false`)
    if (workingPayload.attivo === false) {
      const lockRestore = await this.variantLocks.restoreAndCancelPromoLocksByMetaobject(
        normalizedMetaId
      );
      if (existingRegistry?.shopifyDiscountId) {
        try {
          await this.discounts.deleteDiscountById(
            existingRegistry.shopifyDiscountId,
            existingRegistry.isCodeDiscount
          );
        } catch (delErr: any) {
          logger.warn(
            `Impossibile eliminare sconto ${existingRegistry.shopifyDiscountId} in disattivazione promo: ${delErr.message}`,
            { module: 'shopify-promo' }
          );
        }
      }

      const registry = await this.db.shopifyPromotionRegistry.upsert({
        where: { metaobjectId: normalizedMetaId },
        create: {
          metaobjectId: normalizedMetaId,
          handle: existingRegistry?.handle ?? null,
          title: effectiveTitle,
          promoType: canonicalType,
          shopifyDiscountId: null,
          isCodeDiscount: hasCouponCode || canonicalType === 'sconto_ordine',
          usesVariantCompareAt: false,
          combinesWith: Prisma.DbNull,
          startsAt: startBound.date,
          endsAt: endBound ? endBound.date : null,
          status: 'INACTIVE',
        },
        update: {
          title: effectiveTitle,
          promoType: canonicalType,
          shopifyDiscountId: null,
          startsAt: startBound.date,
          endsAt: endBound ? endBound.date : null,
          status: 'INACTIVE',
        },
      });

      this.promoCache = null;
      return {
        success: true,
        metaobjectId: normalizedMetaId,
        discountId: null,
        variantLocks: lockRestore,
        registry,
      };
    }

    const collectionGid = resolveOptionalCollectionGid(workingPayload.collezione_target);
    const hasProductTargets = Boolean(
      workingPayload.prodotti_target_gid && workingPayload.prodotti_target_gid.length > 0
    );
    const nonCombinable =
      workingPayload.non_cumulabile !== undefined
        ? workingPayload.non_cumulabile === true
        : existingRegistry?.combinesWith &&
            typeof existingRegistry.combinesWith === 'object' &&
            (existingRegistry.combinesWith as any).productDiscounts === false &&
            (existingRegistry.combinesWith as any).orderDiscounts === false &&
            (existingRegistry.combinesWith as any).shippingDiscounts === false
          ? true
          : false;

    const isMultiDayVariantCompareAt =
      (canonicalType === 'sconto_percentuale' || canonicalType === 'sconto_fisso') && !hasCouponCode;

    // 4. Riallineamento Campagna Multi-Giorno `compare_at_price`
    if (isMultiDayVariantCompareAt) {
      if (existingRegistry?.shopifyDiscountId) {
        await this.discounts.deleteDiscountById(
          existingRegistry.shopifyDiscountId,
          existingRegistry.isCodeDiscount
        );
      }

      const fallbackLockValue = existingLocks[0]?.discountValue;
      const { pctValue, fixedValue } = this.resolveDiscountNumericValue(
        canonicalType,
        workingPayload,
        fallbackLockValue
      );
      const discountType: VariantPromoDiscountType =
        canonicalType === 'sconto_percentuale' ? 'PERCENTAGE' : 'FIXED';
      const discountValue =
        discountType === 'PERCENTAGE' ? Number(pctValue) : Number(fixedValue);

      const effectiveTargetSkus =
        workingPayload.prodotti_target_sku && workingPayload.prodotti_target_sku.length > 0
          ? workingPayload.prodotti_target_sku
          : !hasProductTargets && !collectionGid && existingLocks.length > 0
            ? existingLocks.map((l) => l.sku)
            : undefined;

      const effectiveTargetProductGids =
        workingPayload.prodotti_target_gid && workingPayload.prodotti_target_gid.length > 0
          ? workingPayload.prodotti_target_gid
          : !effectiveTargetSkus && !collectionGid && existingLocks.length > 0
            ? Array.from(new Set(existingLocks.map((l) => l.shopifyProductId)))
            : undefined;

      const lockResult = await this.variantLocks.scheduleOrActivateMultiDayVariantPromo({
        metaobjectId: normalizedMetaId,
        promoTitle: effectiveTitle,
        discountType,
        discountValue,
        startsAt: startBound.date,
        endsAt: endBound ? endBound.date : null,
        targetSkus: effectiveTargetSkus,
        targetProductGids: effectiveTargetProductGids,
        targetCollectionGid: hasProductTargets ? undefined : collectionGid,
      });

      const registry = await this.db.shopifyPromotionRegistry.upsert({
        where: { metaobjectId: normalizedMetaId },
        create: {
          metaobjectId: normalizedMetaId,
          handle: existingRegistry?.handle ?? null,
          title: effectiveTitle,
          promoType: canonicalType,
          shopifyDiscountId: null,
          isCodeDiscount: false,
          usesVariantCompareAt: true,
          combinesWith: Prisma.DbNull,
          startsAt: startBound.date,
          endsAt: endBound ? endBound.date : null,
          status: lockResult.status,
        },
        update: {
          title: effectiveTitle,
          promoType: canonicalType,
          shopifyDiscountId: null,
          isCodeDiscount: false,
          usesVariantCompareAt: true,
          combinesWith: Prisma.DbNull,
          startsAt: startBound.date,
          endsAt: endBound ? endBound.date : null,
          status: lockResult.status,
        },
      });

      this.promoCache = null;
      return {
        success: true,
        metaobjectId: normalizedMetaId,
        discountId: null,
        variantLocks: lockResult,
        registry,
      };
    }

    // 5. Riallineamento Sconto Nativo Shopify (BXGY / Coupon / Sconto Ordine / Free Shipping / Flash)
    if (existingRegistry?.usesVariantCompareAt || existingLocks.length > 0) {
      await this.variantLocks.restoreAndCancelPromoLocksByMetaobject(normalizedMetaId);
    }

    let discountId: string | null = existingRegistry?.shopifyDiscountId ?? null;
    let isCodeDiscount = hasCouponCode || canonicalType === 'sconto_ordine';
    let combinesWithJson: Prisma.InputJsonValue = (
      canonicalType === 'spedizione_gratuita'
        ? this.discounts.resolveFreeShippingCombinesWith({ nonCombinable })
        : this.discounts.resolveCombinesWith({ nonCombinable })
    ) as unknown as Prisma.InputJsonValue;

    // Se il tipo di sconto Shopify è cambiato in modo incompatibile (es. Code <-> Automatic oppure BXGY <-> Basic), ricrea pulito
    const sameDiscountFamily =
      Boolean(discountId) &&
      existingRegistry?.promoType === canonicalType &&
      existingRegistry?.isCodeDiscount === isCodeDiscount;

    if (discountId && !sameDiscountFamily) {
      try {
        await this.discounts.deleteDiscountById(discountId, Boolean(existingRegistry?.isCodeDiscount));
      } catch (err: any) {
        logger.warn(`Pulizia vecchio discountId ${discountId} fallita: ${err.message}`, {
          module: 'shopify-promo',
        });
      }
      discountId = null;
    }

    if (canonicalType === 'bxgy') {
      const percentage =
        workingPayload.sconto_percentuale !== undefined && workingPayload.sconto_percentuale > 0
          ? workingPayload.sconto_percentuale / 100
          : workingPayload.sconto_percentuale === 0
            ? 1.0
            : !discountId
              ? 1.0
              : undefined;

      const freeGids =
        workingPayload.prodotti_regalo_gid && workingPayload.prodotti_regalo_gid.length > 0
          ? workingPayload.prodotti_regalo_gid
          : is3x2Alias && workingPayload.prodotti_target_gid && workingPayload.prodotti_target_gid.length > 0
            ? workingPayload.prodotti_target_gid
            : undefined;

      if (discountId) {
        discountId = await this.discounts.updateAutomaticBxgyDiscount(discountId, {
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          buyCollectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          buyProductGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          buyMinQuantity: workingPayload.quantita_minima,
          getFreeProductGids: freeGids,
          percentage,
          usesPerOrderLimit: workingPayload.uses_per_order_limit,
          nonCombinable,
        });
      } else {
        if (!freeGids || freeGids.length === 0) {
          throw new Error(
            '[ShopifyPromoService] Creazione sconto BXGY in updatePromo richiede prodotti_regalo_sku / prodotti_regalo_gid.'
          );
        }
        discountId = await this.discounts.createAutomaticBxgyDiscount({
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          buyCollectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          buyProductGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          buyMinQuantity: workingPayload.quantita_minima ?? (is3x2Alias ? 2 : 1),
          getFreeProductGids: freeGids,
          percentage: percentage ?? 1.0,
          usesPerOrderLimit: workingPayload.uses_per_order_limit ?? 1,
          nonCombinable,
        });
      }
    } else if (isCodeDiscount) {
      const hasDiscountChange =
        workingPayload.sconto_percentuale !== undefined ||
        workingPayload.sconto_fisso !== undefined ||
        workingPayload.valore_sconto !== undefined ||
        !discountId;

      const resolvedVal = hasDiscountChange
        ? this.resolveDiscountNumericValue(canonicalType, workingPayload)
        : {};

      if (discountId) {
        discountId = await this.discounts.updateCodeBasicDiscount(discountId, {
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          ...(couponCode ? { code: couponCode } : {}),
          ...(resolvedVal.fixedValue !== undefined
            ? {
                fixedAmount: resolvedVal.fixedValue,
                appliesOnEachItem: canonicalType !== 'sconto_ordine',
              }
            : resolvedVal.pctValue !== undefined
              ? { percentage: resolvedVal.pctValue / 100 }
              : {}),
          collectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          productGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          nonCombinable,
        });
      } else {
        const finalCode = couponCode || `PROMO-${Date.now()}`;
        discountId = await this.discounts.createCodeBasicDiscount({
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          code: finalCode,
          ...(resolvedVal.fixedValue !== undefined
            ? {
                fixedAmount: resolvedVal.fixedValue,
                appliesOnEachItem: canonicalType !== 'sconto_ordine',
              }
            : { percentage: Number(resolvedVal.pctValue ?? 10) / 100 }),
          collectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          productGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          nonCombinable,
        });
      }
    } else if (canonicalType === 'spedizione_gratuita') {
      if (discountId) {
        discountId = await this.discounts.updateAutomaticFreeShipping(discountId, {
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          nonCombinable,
        });
      } else {
        discountId = await this.discounts.createAutomaticFreeShipping({
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          nonCombinable,
        });
      }
    } else {
      // flash_deal / bundle automatic basic
      const hasPct =
        workingPayload.sconto_percentuale !== undefined ||
        workingPayload.valore_sconto !== undefined ||
        !discountId;
      const { pctValue } = hasPct
        ? this.resolveDiscountNumericValue(canonicalType, workingPayload, 10)
        : { pctValue: undefined };

      if (discountId) {
        discountId = await this.discounts.updateAutomaticBasicDiscount(discountId, {
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          ...(pctValue !== undefined ? { percentage: pctValue / 100 } : {}),
          collectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          productGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          nonCombinable,
        });
      } else {
        discountId = await this.discounts.createAutomaticBasicDiscount({
          title: effectiveTitle,
          metaobjectId: normalizedMetaId,
          startsAt: startBound.isoString,
          endsAt: endBound ? endBound.isoString : null,
          percentage: Number(pctValue ?? 10) / 100,
          collectionGids: hasProductTargets
            ? undefined
            : collectionGid
              ? [collectionGid]
              : undefined,
          productGids: hasProductTargets ? workingPayload.prodotti_target_gid : undefined,
          nonCombinable,
        });
      }
    }

    const updatedStatus = startBound.date.getTime() <= Date.now() ? 'ACTIVE' : 'SCHEDULED';

    const registry = await this.db.shopifyPromotionRegistry.upsert({
      where: { metaobjectId: normalizedMetaId },
      create: {
        metaobjectId: normalizedMetaId,
        handle: existingRegistry?.handle ?? null,
        title: effectiveTitle,
        promoType: canonicalType,
        shopifyDiscountId: discountId,
        isCodeDiscount,
        usesVariantCompareAt: false,
        combinesWith: combinesWithJson,
        startsAt: startBound.date,
        endsAt: endBound ? endBound.date : null,
        status: updatedStatus,
      },
      update: {
        title: effectiveTitle,
        promoType: canonicalType,
        shopifyDiscountId: discountId,
        isCodeDiscount,
        usesVariantCompareAt: false,
        combinesWith: combinesWithJson,
        startsAt: startBound.date,
        endsAt: endBound ? endBound.date : null,
        status: updatedStatus,
      },
    });

    this.promoCache = null;

    return {
      success: true,
      metaobjectId: normalizedMetaId,
      discountId,
      variantLocks: null,
      registry,
    };
  }

  /**
   * Elimina una promozione in modo atomico e pulito:
   * 1) Elimina `shopifyDiscountId` registrato in `ShopifyPromotionRegistry` (con fallback a `deleteDiscountsLinkedToMetaobject` per promo storiche V1);
   * 2) Ripristina immediatamente `price` al listino corrente e `compareAtPrice = null` tramite `variantPromoPriceService.restoreAndCancelPromoLocksByMetaobject(metaobjectId)`;
   * 3) Elimina il Metaobject su Shopify e marca `DELETED` in `ShopifyPromotionRegistry`.
   */
  async deletePromo(metaobjectId: string): Promise<{
    success: boolean;
    metaobjectId: string;
    deletedDiscountId: string | null;
    variantLocks: RestoreAndCancelLocksResult;
  }> {
    const normalizedMetaId = resolveMetaobjectGid(metaobjectId);
    logger.info(`🗑️ Eliminazione Promozione ${normalizedMetaId}...`, { module: 'shopify-promo' });

    const registry = await this.db.shopifyPromotionRegistry.findUnique({
      where: { metaobjectId: normalizedMetaId },
    });

    let deletedDiscountId: string | null = null;

    if (registry?.shopifyDiscountId) {
      try {
        await this.discounts.deleteDiscountById(
          registry.shopifyDiscountId,
          registry.isCodeDiscount
        );
        deletedDiscountId = registry.shopifyDiscountId;
      } catch (err: any) {
        logger.warn(
          `Fallback deleteDiscountsLinkedToMetaobject per ${normalizedMetaId} (deleteDiscountById fallita su ${registry.shopifyDiscountId}: ${err.message})`,
          { module: 'shopify-promo' }
        );
        await this.discounts.deleteDiscountsLinkedToMetaobject(normalizedMetaId);
      }
    } else if (!registry || !registry.usesVariantCompareAt) {
      await this.discounts.deleteDiscountsLinkedToMetaobject(normalizedMetaId);
    }

    // Ripristina sempre eventuali varianti con compareAtPrice attivo e cancella lock SCHEDULED
    const variantLocks = await this.variantLocks.restoreAndCancelPromoLocksByMetaobject(
      normalizedMetaId
    );

    await this.deleteMetaobjectGraphQL(normalizedMetaId);

    if (registry) {
      await this.db.shopifyPromotionRegistry.update({
        where: { metaobjectId: normalizedMetaId },
        data: {
          status: 'DELETED',
          shopifyDiscountId: null,
        },
      });
    }

    this.promoCache = null;

    return {
      success: true,
      metaobjectId: normalizedMetaId,
      deletedDiscountId,
      variantLocks,
    };
  }

  private async deleteMetaobjectGraphQL(metaobjectId: string): Promise<void> {
    const deleteQuery = `
      mutation metaobjectDelete($id: ID!) {
        metaobjectDelete(id: $id) {
          deletedId
          userErrors {
            field
            message
          }
        }
      }
    `;

    const delRes = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', {
      query: deleteQuery,
      variables: { id: metaobjectId },
    });

    if (!delRes?.data && !this.isWritesEnabledFn()) {
      logger.info(`🛡️ [DRY-RUN PromoService] Simulato metaobjectDelete -> ${metaobjectId}`, {
        module: 'shopify-promo',
      });
      return;
    }

    if (delRes?.errors) {
      throw new Error(`Errore API Shopify metaobjectDelete: ${JSON.stringify(delRes.errors)}`);
    }

    const userErrors = delRes?.data?.metaobjectDelete?.userErrors || [];
    const realErrors = userErrors.filter(
      (e: any) => !String(e?.message || '').toLowerCase().includes('does not exist')
    );
    if (realErrors.length > 0) {
      throw new Error(`Errore GraphQL metaobjectDelete: ${JSON.stringify(realErrors)}`);
    }
  }

  /**
   * Recupera la lista di tutte le Collezioni Shopify
   */
  async getCollections(): Promise<{ id: string; title: string; handle: string }[]> {
    logger.info(`Recupero liste collezioni da Shopify per Wizard Promozioni...`, {
      module: 'shopify-promo',
    });
    const query = `
      query GetCollectionsForPromoWizard {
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
    `;

    const response = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', {
      query,
    });

    if (response?.errors) {
      throw new Error(`Errore API Shopify getCollections: ${JSON.stringify(response.errors)}`);
    }

    const edges = response?.data?.collections?.edges || [];
    return edges.map((e: any) => ({
      id: e.node.id,
      title: e.node.title,
      handle: e.node.handle,
    }));
  }

  /**
   * Recupera i Tipi di Promozione (le validazioni choices) ammessi su Shopify.
   */
  async getPromoTypes(): Promise<string[]> {
    logger.info(`Recupero tipi promozione validi (choices) dal Metaobject Shopify...`, {
      module: 'shopify-promo',
    });
    const query = `
      query GetPromoTypesValidation {
        metaobjectDefinitionByType(type: "archelia_promozione") {
          fieldDefinitions {
            key
            validations {
              name
              value
            }
          }
        }
      }
    `;

    const response = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', {
      query,
    });
    if (response?.errors) {
      throw new Error(`Errore API Shopify getPromoTypes: ${JSON.stringify(response.errors)}`);
    }

    const fields = response?.data?.metaobjectDefinitionByType?.fieldDefinitions || [];
    const tipoField = fields.find((f: any) => f.key === 'tipo');
    if (!tipoField) return [];

    const choicesValidation = tipoField.validations?.find((v: any) => v.name === 'choices');
    if (choicesValidation && choicesValidation.value) {
      try {
        return JSON.parse(choicesValidation.value);
      } catch {
        logger.warn("Impossibile parsare le choices per 'tipo' da Shopify.", {
          module: 'shopify-promo',
        });
        return [];
      }
    }
    return [];
  }

  /**
   * Pulizia automatica (Spazzino Notturno): recupera tutti i metaobject e le voci scadute in `ShopifyPromotionRegistry`,
   * controlla `data_fine` rispetto al fuso `Europe/Rome` e distrugge quelli scaduti ripristinando eventuali `compareAtPrice`.
   */
  async deleteExpiredPromos(): Promise<{
    deleted: number;
    totalScanned: number;
    errors: string[];
  }> {
    logger.info(`🚀 [Admin] Avvio procedura MASSIVA di CLEANUP promozioni scadute su Shopify...`, {
      module: 'shopify-promo',
    });
    const errors: string[] = [];
    let deletedCount = 0;
    let totalScanned = 0;
    const deletedIds = new Set<string>();

    const now = new Date();
    const todayRomeStr = getTodayRomeDateString(now);

    const targets = [
      { type: 'archelia_promozione', dateField: 'data_fine', isIso: false },
      { type: 'archelia_orario', dateField: 'fine', isIso: true },
      { type: 'archelia_giornaliero', dateField: 'giorno_di_validita', isIso: false },
    ];

    try {
      // 1. Pulizia voci scadute tracciate in `ShopifyPromotionRegistry` (funziona anche in Dry-Run!)
      const expiredRegistryRows = await this.db.shopifyPromotionRegistry.findMany({
        where: {
          status: { in: ['ACTIVE', 'SCHEDULED'] },
          endsAt: { not: null, lte: now },
        },
      });

      for (const row of expiredRegistryRows) {
        totalScanned++;
        try {
          await this.deletePromo(row.metaobjectId);
          deletedIds.add(row.metaobjectId);
          deletedCount++;
        } catch (regErr: any) {
          const msg = `Errore cancellazione registry promo ${row.metaobjectId}: ${regErr.message}`;
          logger.error(msg, { module: 'shopify-promo' });
          errors.push(msg);
        }
      }

      // 2. Scansione Metaobject su Shopify GraphQL (per orario, giornaliero e promo storiche V1 non in registry)
      let iterCount = 0;
      for (const target of targets) {
        logger.info(`🔄 [Admin] Inizio scansione per pulizia: [${target.type}]`, {
          module: 'shopify-promo',
        });
        let hasNextPage = true;
        let endCursor: string | null = null;
        let loopScanned = 0;
        let loopDeleted = 0;

        while (hasNextPage && iterCount < 1000) {
          iterCount++;
          const query = `
            query GetActivePromos($cursor: String, $type: String!) {
              metaobjects(type: $type, first: 250, after: $cursor) {
                edges {
                  node {
                    id
                    handle
                    fields {
                      key
                      value
                    }
                  }
                }
                pageInfo {
                  hasNextPage
                  endCursor
                }
              }
            }
          `;

          const response: any = await this.client.post<{ data?: any; errors?: any }>(
            '/graphql.json',
            {
              query,
              variables: { cursor: endCursor, type: target.type },
            }
          );

          if (response?.errors) {
            throw new Error(JSON.stringify(response.errors));
          }

          const data: any = response?.data?.metaobjects;
          if (!data) break;

          const edges = data.edges || [];
          if (edges.length === 0) {
            hasNextPage = false;
            break;
          }

          loopScanned += edges.length;

          for (const edge of edges) {
            const nodeId = normalizeMetaobjectGid(edge.node.id);
            if (deletedIds.has(nodeId)) continue;

            const fields = edge.node.fields || [];
            const dateFieldObj = fields.find((f: any) => f.key === target.dateField);
            const dateStr = dateFieldObj?.value;

            if (!dateStr) continue;

            let isExpired = false;
            if (target.isIso) {
              const dt = new Date(dateStr);
              if (dt.getTime() < now.getTime()) isExpired = true;
            } else {
              // Confronto lessicografico YYYY-MM-DD nel fuso Europe/Rome
              if (String(dateStr).slice(0, 10) < todayRomeStr) isExpired = true;
            }

            if (isExpired) {
              try {
                if (target.type === 'archelia_promozione') {
                  await this.deletePromo(nodeId);
                } else {
                  await this.discounts.deleteDiscountsLinkedToMetaobject(nodeId);
                  await this.deleteMetaobjectGraphQL(nodeId);
                }
                deletedIds.add(nodeId);
                loopDeleted++;
                deletedCount++;
              } catch (delErr: any) {
                const msg = `Errore cancellazione [${target.type}] ${edge.node.handle}: ${delErr.message}`;
                logger.error(msg, { module: 'shopify-promo' });
                errors.push(msg);
              }
            }
          }

          if (endCursor === data.pageInfo?.endCursor) break;
          hasNextPage = Boolean(data.pageInfo?.hasNextPage);
          endCursor = data.pageInfo?.endCursor ?? null;
        }

        totalScanned += loopScanned;
        logger.info(
          `✅ Fine scansione [${target.type}]: scansionati ${loopScanned}, eliminati ${loopDeleted}`,
          { module: 'shopify-promo' }
        );
      }

      this.promoCache = null;
    } catch (e: any) {
      logger.error('Errore globale durante la pulizia promozioni: ' + e.message, {
        module: 'shopify-promo',
      });
      errors.push('Errore globale: ' + e.message);
    }

    return { deleted: deletedCount, totalScanned, errors };
  }
}

export const shopifyPromoService = new ShopifyPromoService();
