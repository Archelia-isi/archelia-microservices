import { log as logger, env, isDatabaseSafeToWrite } from '@archelia/core';
import { prisma } from '@archelia/database';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { shopifyClient, shopifyDiscountService } from '@archelia/shopify';
import { sanitizeOmnibusSlogan } from './omnibusSanitizer.js';

const ROME_TIMEZONE = 'Europe/Rome';

function getGenAI(): GoogleGenerativeAI {
  return new GoogleGenerativeAI(env.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '');
}

function isGlobalWritesEnabled(): boolean {
  const rawOverride = process.env.ENABLE_GLOBAL_WRITES;
  if (rawOverride !== undefined) {
    const normalized = String(rawOverride).trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return Boolean(env.ENABLE_GLOBAL_WRITES);
}

export function normalizeAutoPromoProductGid(rawId: string | null | undefined): string {
  const trimmed = String(rawId ?? '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('gid://') ? trimmed : `gid://shopify/Product/${trimmed}`;
}

export function getCombinedCandidateStock(product: { stock?: number | null; stockEk?: number | null }): number {
  return Math.max(0, Number(product?.stock ?? 0)) + Math.max(0, Number(product?.stockEk ?? 0));
}

async function gql(query: string, variables: any = {}, attempt: number = 1): Promise<any> {
  const isMutation = query.trim().toLowerCase().startsWith('mutation');

  if (isMutation) {
    if (!isGlobalWritesEnabled()) {
      logger.info(`🛡️ [DRY-RUN] Intercettata GraphQL Mutation: ${query.split('(')[0]?.trim()}`, {
        module: 'auto-promo-brain',
        payload: variables,
      });
      return {
        metaobjectCreate: {
          metaobject: {
            id: `gid://shopify/Metaobject/dryrun-${Date.now()}`,
            handle: `dryrun-${Date.now()}`,
          },
          userErrors: [],
        },
      };
    }

    const res = await shopifyClient.post<{ data?: any; errors?: any }>('/graphql.json', {
      query,
      variables,
    });
    if (res?.errors && res.errors.length > 0) {
      const isThrottled = res.errors.some(
        (e: any) => e?.message === 'Throttled' || e?.extensions?.code === 'THROTTLED'
      );
      if (isThrottled && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return gql(query, variables, attempt + 1);
      }
      throw new Error('GraphQL Errors: ' + JSON.stringify(res.errors));
    }
    return res?.data;
  }

  // Query di sola lettura: usa shopifyClient.fetch per funzionare anche in Dry-Run (ENABLE_GLOBAL_WRITES=false)
  const response = await shopifyClient.fetch('/graphql.json', {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(`Shopify GraphQL HTTP ${response.status}: ${bodyText}`);
  }
  const json = (await response.json()) as { data?: any; errors?: any };
  if (json?.errors && json.errors.length > 0) {
    const isThrottled = json.errors.some(
      (e: any) => e?.message === 'Throttled' || e?.extensions?.code === 'THROTTLED'
    );
    if (isThrottled && attempt < 4) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return gql(query, variables, attempt + 1);
    }
    throw new Error('GraphQL Errors: ' + JSON.stringify(json.errors));
  }
  return json?.data;
}

const CREATE_METAOBJECT = `
  mutation metaobjectCreate($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }
`;

const DELETE_METAOBJECT = `
  mutation metaobjectDelete($id: ID!) {
    metaobjectDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }
`;

/**
 * Rollback P1-01: se la creazione dello sconto nativo `DiscountAutomaticBasic` fallisce dopo aver
 * creato il Metaobject promo, elimina il Metaobject per non lasciare sul sito un banner "-X%"
 * senza sconto reale applicato al carrello (bug storico V1 dei Flash orfani).
 * Non lancia mai: l'esito viene solo loggato. Restituisce true se il rollback è andato a buon fine.
 */
export async function rollbackOrphanPromoMetaobject(
  moId: string,
  context: string,
  gqlFn: (query: string, variables?: any) => Promise<any> = gql
): Promise<boolean> {
  if (!moId || moId.includes('dryrun-')) return false;
  try {
    const res = await gqlFn(DELETE_METAOBJECT, { id: moId });
    const userErrors = (res?.metaobjectDelete?.userErrors || []).filter(
      (e: any) => !String(e?.message || '').toLowerCase().includes('does not exist')
    );
    if (userErrors.length > 0) {
      throw new Error(JSON.stringify(userErrors));
    }
    logger.warn(`↩️ Rollback Metaobject orfano ${moId} (${context}) eseguito: sconto nativo non creato.`, {
      module: 'ai-promo',
    });
    return true;
  } catch (rollbackErr: any) {
    logger.error(
      `❌ Rollback Metaobject ${moId} (${context}) FALLITO: ${rollbackErr?.message || rollbackErr}. Eliminarlo manualmente da PromoAutoApp.`,
      { module: 'ai-promo' }
    );
    return false;
  }
}

function getRandomItem(arr: any[]) {
  if (!arr || arr.length === 0) return '';
  return arr[Math.floor(Math.random() * arr.length)];
}

export async function generateAiSlogan(
  title: string,
  discount: number,
  type: 'Flash Deal' | 'Dead Stock' | 'Hourly Standard Deal' | 'Weekly Selection'
): Promise<{ titolo: string; desc: string }> {
  try {
    const model = getGenAI().getGenerativeModel({ model: 'gemini-2.5-flash' });
    const prompt = `
Sei un esperto copywriter per l'e-commerce di ferramenta "Archelia".
Stiamo applicando uno sconto del ${discount}% (${type}): "${title}".
Scrivi:
1) Un titolo promozionale chiaro e professionale (max 5 parole).
2) Una brevissima descrizione informativa e trasparente per la settimana corrente (max 15 parole).

REGOLE TASSATIVE (Direttiva Omnibus Art. 17-bis):
- È VIETATO usare le espressioni: "a metà prezzo", "prezzo folle", "prezzo choc", "prezzo shock", "a costo zero", "10 bestseller".
- È VIETATO inserire tag tecnici come "[FLASH]" o "[ID:...]".
- Non inventare urgenze false o scarsità fittizie.

Rispondi SOLO in formato JSON:
{"titolo": "...", "desc": "..."}
`;
    const result = await model.generateContent(prompt);
    const text = result.response.text();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return sanitizeOmnibusSlogan(JSON.parse(jsonMatch[0]), discount);
    }
  } catch (e: any) {
    logger.warn(`Gemini ha fallito la generazione slogan. Fallback. Motivo: ${e.message}`, {
      module: 'ai-promo',
    });
  }
  return sanitizeOmnibusSlogan(
    {
      titolo: `Selezione della Settimana -${discount}%`,
      desc: `Articoli selezionati in promozione fino a domenica.`,
    },
    discount
  );
}

function extractRomeCalendarParts(now: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ROME_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const year = Number(parts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? now.getUTCMonth() + 1);
  const day = Number(parts.find((p) => p.type === 'day')?.value ?? now.getUTCDate());
  return { year, month, day };
}

function getRomeOffsetMinutesAtUtc(utcMillis: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: ROME_TIMEZONE,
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

function buildRomeIsoTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): string {
  // Doppio passaggio per convergenza esatta anche nei giorni di cambio ora legale (CET <-> CEST)
  const firstGuessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset1 = getRomeOffsetMinutesAtUtc(firstGuessUtc);
  const refinedUtc = firstGuessUtc - offset1 * 60000;
  const offsetMin = getRomeOffsetMinutesAtUtc(refinedUtc);

  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  const pad2 = (n: number) => String(n).padStart(2, '0');

  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${sign}${offH}:${offM}`;
}

export function getItalyTargetDateString(isToday: boolean, now: Date = new Date()): string {
  const base = extractRomeCalendarParts(now);
  const targetUtcDate = new Date(Date.UTC(base.year, base.month - 1, base.day + (isToday ? 0 : 1)));
  const yyyy = targetUtcDate.getUTCFullYear();
  const mm = String(targetUtcDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(targetUtcDate.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function getItalyISOStringForHour(
  hourValue: number,
  isToday: boolean,
  now: Date = new Date()
): string {
  const base = extractRomeCalendarParts(now);
  const totalMinutes = Math.round(hourValue * 60);
  const extraDays = Math.floor(totalMinutes / 1440);
  const remMinutes = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(remMinutes / 60);
  const m = remMinutes % 60;

  const targetUtcDate = new Date(
    Date.UTC(base.year, base.month - 1, base.day + (isToday ? 0 : 1) + extraDays)
  );

  return buildRomeIsoTimestamp(
    targetUtcDate.getUTCFullYear(),
    targetUtcDate.getUTCMonth() + 1,
    targetUtcDate.getUTCDate(),
    h,
    m,
    0
  );
}

export function getItalyEndOfDayISOString(isToday: boolean, now: Date = new Date()): string {
  const base = extractRomeCalendarParts(now);
  const targetUtcDate = new Date(Date.UTC(base.year, base.month - 1, base.day + (isToday ? 0 : 1)));

  return buildRomeIsoTimestamp(
    targetUtcDate.getUTCFullYear(),
    targetUtcDate.getUTCMonth() + 1,
    targetUtcDate.getUTCDate(),
    23,
    59,
    59
  );
}

export interface WeeklyPromoWindow {
  mondayDateStr: string;
  sundayDateStr: string;
  startsAtIso: string;
  endsAtIso: string;
}

/**
 * Calcola la finestra settimanale corrente in fuso Europe/Rome:
 * Lunedì 00:00:00 -> Domenica 23:59:59.
 */
export function getItalyWeeklyWindow(now: Date = new Date()): WeeklyPromoWindow {
  const base = extractRomeCalendarParts(now);
  const currentUtcMidnight = new Date(Date.UTC(base.year, base.month - 1, base.day));
  const dayOfWeek = currentUtcMidnight.getUTCDay(); // 0=Dom, 1=Lun, ..., 6=Sab
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;

  const mondayUtc = new Date(Date.UTC(base.year, base.month - 1, base.day + diffToMonday));
  const sundayUtc = new Date(Date.UTC(base.year, base.month - 1, base.day + diffToMonday + 6));

  const formatYmd = (d: Date) => {
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  };

  return {
    mondayDateStr: formatYmd(mondayUtc),
    sundayDateStr: formatYmd(sundayUtc),
    startsAtIso: buildRomeIsoTimestamp(
      mondayUtc.getUTCFullYear(),
      mondayUtc.getUTCMonth() + 1,
      mondayUtc.getUTCDate(),
      0,
      0,
      0
    ),
    endsAtIso: buildRomeIsoTimestamp(
      sundayUtc.getUTCFullYear(),
      sundayUtc.getUTCMonth() + 1,
      sundayUtc.getUTCDate(),
      23,
      59,
      59
    ),
  };
}

export function hasNonEmptyImageUrls(imageUrls: unknown): boolean {
  if (Array.isArray(imageUrls)) {
    return imageUrls.some((url) => typeof url === 'string' && url.trim().length > 0);
  }
  if (typeof imageUrls === 'string') {
    const trimmed = imageUrls.trim();
    if (!trimmed || trimmed === '[]' || trimmed === 'null') return false;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.some((url) => typeof url === 'string' && url.trim().length > 0);
      }
    } catch {
      return trimmed.length > 0;
    }
  }
  return false;
}

export function resolveWeeklySelectionDiscount(configuredDiscount?: number | null): 12 | 15 {
  return configuredDiscount === 15 ? 15 : 12;
}

function toUpperStringSet(raw: unknown): Set<string> {
  const set = new Set<string>();
  const arr = Array.isArray(raw) ? raw : [];
  for (const item of arr) {
    const clean = String(item ?? '').trim().toUpperCase();
    if (clean) set.add(clean);
  }
  return set;
}

export function isProductInB2bBlacklist(
  product: {
    sku?: string | null;
    brand?: string | null;
    productGroup?: string | null;
    family?: string | null;
    category?: string | null;
  },
  blacklistRule?: {
    brands?: unknown;
    productGroups?: unknown;
    families?: unknown;
    categories?: unknown;
    products?: unknown;
  } | null
): boolean {
  if (!blacklistRule) return false;
  const skuSet = toUpperStringSet(blacklistRule.products);
  const brandSet = toUpperStringSet(blacklistRule.brands);
  const groupSet = toUpperStringSet(blacklistRule.productGroups);
  const familySet = toUpperStringSet(blacklistRule.families);
  const categorySet = toUpperStringSet(blacklistRule.categories);

  const check = (set: Set<string>, val?: string | null) => {
    const clean = String(val ?? '').trim().toUpperCase();
    return clean.length > 0 && set.has(clean);
  };

  return (
    check(skuSet, product.sku) ||
    check(brandSet, product.brand) ||
    check(groupSet, product.productGroup) ||
    check(familySet, product.family) ||
    check(categorySet, product.category)
  );
}

function normalizeCandidateRow<T extends { shopifyId?: string | null; stock?: number | null; stockEk?: number | null }>(
  row: T
): (T & { shopifyId: string; totalStock: number }) | null {
  const normalizedGid = normalizeAutoPromoProductGid(row.shopifyId);
  if (!normalizedGid) return null;
  return {
    ...row,
    shopifyId: normalizedGid,
    totalStock: getCombinedCandidateStock(row),
  };
}

async function fetchDynamicCandidates(
  baseWhere: any,
  initialMonths: number,
  targetBrands: string[],
  targetGroups: string[],
  targetFamilies: string[],
  targetCategories: string[],
  excludeSkus: string[] = [],
  minRequiredCount: number = 1,
  minCombinedStock: number = 3,
  extraFilter?: (p: any) => boolean
): Promise<any[]> {
  let offsetDays = initialMonths * 30;
  if (offsetDays < 0) offsetDays = 0;

  while (true) {
    const limitDate = new Date();
    limitDate.setDate(limitDate.getDate() - offsetDays);

    const rawCandidates = await prisma.product.findMany({
      where: {
        ...baseWhere,
        createdAt: { lte: limitDate },
      },
      select: {
        title: true,
        shopifyId: true,
        sku: true,
        stock: true,
        stockEk: true,
        price: true,
        brand: true,
        productGroup: true,
        family: true,
        category: true,
        soldCount: true,
        imageUrls: true,
      },
    });

    let candidates = rawCandidates
      .map(normalizeCandidateRow)
      .filter((p): p is NonNullable<typeof p> => p !== null && p.totalStock >= minCombinedStock);

    if (excludeSkus.length > 0) candidates = candidates.filter((p: any) => !excludeSkus.includes(p.sku));
    if (targetBrands.length > 0) candidates = candidates.filter((p: any) => p.brand && targetBrands.includes(p.brand));
    if (targetGroups.length > 0) candidates = candidates.filter((p: any) => p.productGroup && targetGroups.includes(p.productGroup));
    if (targetFamilies.length > 0) candidates = candidates.filter((p: any) => p.family && targetFamilies.includes(p.family));
    if (targetCategories.length > 0) candidates = candidates.filter((p: any) => p.category && targetCategories.includes(p.category));
    if (extraFilter) candidates = candidates.filter(extraFilter);

    if (candidates.length >= minRequiredCount) {
      if (offsetDays < initialMonths * 30) {
        logger.info(
          `⏳ Dynamic Threshold Fallback: Trovati ${candidates.length} prodotti (min richiesto: ${minRequiredCount}) scalando a ~${offsetDays} giorni di fermo residuo.`,
          { module: 'ai-promo' }
        );
      }
      return candidates;
    }

    if (offsetDays <= 0) {
      if (candidates.length > 0) {
        logger.info(
          `⚠️ Fallback Esausto: Trovati solo ${candidates.length} prodotti utilizzabili su ${minRequiredCount} richiesti. Procedo comunque per evitare blocchi.`,
          { module: 'ai-promo' }
        );
      }
      return candidates;
    }

    offsetDays -= 15;
    if (offsetDays < 0) offsetDays = 0;
  }
}

export async function runAiBrainCron(isManualToday: boolean = false) {
  logger.info('🧠 Avvio Motore AI (AutoPromo Brain)...', { module: 'ai-promo' });

  const settings = await prisma.autoPromoSettings.findUnique({ where: { id: 'singleton' } });
  if (!settings || !settings.isActive) {
    logger.info('⛔ AutoPromo Engine SPENTO nelle impostazioni. Esco.', { module: 'ai-promo' });
    return;
  }

  let {
    deadStockDiscount,
    deadStockMonths,
    blacklistedCategories,
    sloganMode,
    staticSlogans,
    dailyDealsEnabled,
    flashDealsEnabled,
    standardHourlyEnabled,
    dailyTargetBrands,
    dailyTargetGroups,
    dailyTargetFamilies,
    dailyTargetCategories,
    aiAutopilotEnabled,
    aiPrioritySkus,
  } = settings;

  // Fase 2 Omnibus: spegnimento definitivo dei 9 slot orari/Flash `archelia_orario`
  if (flashDealsEnabled || standardHourlyEnabled) {
    logger.info(
      '⏭️ Slot orari/Flash `archelia_orario` disattivati definitivamente (Fase 2 Omnibus): skip creazione anche se abilitati nel DB.',
      { module: 'ai-promo' }
    );
  }
  flashDealsEnabled = false;
  standardHourlyEnabled = false;

  const weeklyWindow = getItalyWeeklyWindow();
  const todayRomeStr = getItalyTargetDateString(true);
  const targetDateStr = weeklyWindow.sundayDateStr;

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
  let activeDataPayload: any = null;
  try {
    const activeData = await gql(GET_ACTIVE);
    activeDataPayload = activeData;
    if (dailyDealsEnabled) {
      const existingWeekly = activeData?.giornaliero?.edges?.find((e: any) => {
        const val = String(
          e.node.fields.find((f: any) => f.key === 'giorno_di_validita')?.value ?? ''
        )
          .trim()
          .slice(0, 10);
        return val.length === 10 && val >= todayRomeStr && val <= weeklyWindow.sundayDateStr;
      });
      if (existingWeekly) {
        const existingValidDay = existingWeekly.node.fields.find(
          (f: any) => f.key === 'giorno_di_validita'
        )?.value;
        logger.info(
          `🚫 Selezione della Settimana già attiva e non scaduta per la settimana corrente (valida fino a ${existingValidDay}). Skip rigenerazione.`,
          { module: 'ai-promo' }
        );
        dailyDealsEnabled = false;
      }
    }
    if (!dailyDealsEnabled) {
      logger.info('🛑 Nessuna nuova Selezione della Settimana da generare. Uscita sicura.', {
        module: 'ai-promo',
      });
      return { success: true, skipped: true };
    }
  } catch (e: any) {
    logger.error('Errore durante check idempotenza: ' + e.message, { module: 'ai-promo' });
  }

  const b2bBlacklistRule = await (prisma as any).shopifyBlacklistRule
    ?.findUnique?.({ where: { id: 'singleton' } })
    .catch(() => null);

  let allCandidates: any[] = [];
  if (dailyDealsEnabled) {
    const rawAllCandidates = await prisma.product.findMany({
      where: {
        publishedOnWeb: true,
        OR: [{ stock: { gte: 1 } }, { stockEk: { gte: 1 } }],
        shopifyId: { not: null },
        shopifyStatus: 'ACTIVE',
        ...(blacklistedCategories.length > 0 ? { category: { notIn: blacklistedCategories } } : {}),
        ...(blacklistedCategories.length > 0 ? { family: { notIn: blacklistedCategories } } : {}),
      },
      select: {
        title: true,
        shopifyId: true,
        sku: true,
        stock: true,
        stockEk: true,
        price: true,
        brand: true,
        productGroup: true,
        family: true,
        category: true,
        soldCount: true,
        imageUrls: true,
      },
    });

    allCandidates = rawAllCandidates
      .map(normalizeCandidateRow)
      .filter(
        (p): p is NonNullable<typeof p> =>
          p !== null &&
          p.totalStock >= 5 &&
          hasNonEmptyImageUrls(p.imageUrls) &&
          !isProductInB2bBlacklist(p, b2bBlacklistRule)
      );
  }

  const candidateByGid = new Map<string, any>();
  for (const c of allCandidates) {
    candidateByGid.set(c.shopifyId, c);
  }

  const globalBlacklistSkus: string[] = [];
  const addBlacklistByGid = (rawGid: string) => {
    const gid = normalizeAutoPromoProductGid(rawGid);
    if (!gid) return;
    const found = candidateByGid.get(gid);
    if (found && !globalBlacklistSkus.includes(found.sku)) {
      globalBlacklistSkus.push(found.sku);
    }
  };

  if (activeDataPayload?.promozione?.edges) {
    for (const edge of activeDataPayload.promozione.edges) {
      const f: any = {};
      for (const field of edge.node.fields) {
        if (field) f[field.key] = field;
      }

      if (f.attivo?.value !== 'true') continue;
      if (f.data_inizio?.value && f.data_inizio.value > targetDateStr) continue;
      if (f.data_fine?.value && f.data_fine.value < targetDateStr) continue;

      if (f.prodotti_target?.value) {
        try {
          const targetGids = JSON.parse(f.prodotti_target.value);
          if (Array.isArray(targetGids)) {
            for (const gid of targetGids) addBlacklistByGid(gid);
          }
        } catch {
          // ignore invalid json
        }
      }

      if (f.prodotti_regalo?.value) {
        try {
          const regaliGids = JSON.parse(f.prodotti_regalo.value);
          if (Array.isArray(regaliGids)) {
            for (const gid of regaliGids) addBlacklistByGid(gid);
          }
        } catch {
          // ignore invalid json
        }
      }

      const collId = f.collezione_target?.reference?.id;
      if (collId) {
        try {
          let hasNextCollPage = true;
          let collCursor: string | null = null;
          while (hasNextCollPage) {
            const cursorInsert = collCursor ? `, after: "${collCursor}"` : '';
            const COLL_QUERY = `query { collection(id: "${collId}") { products(first: 250${cursorInsert}) { pageInfo { hasNextPage endCursor } edges { node { id } } } } }`;
            const collData = await gql(COLL_QUERY);

            const productsInColl = collData?.collection?.products?.edges || [];
            for (const p of productsInColl) {
              addBlacklistByGid(p?.node?.id);
            }

            hasNextCollPage = collData?.collection?.products?.pageInfo?.hasNextPage || false;
            collCursor = collData?.collection?.products?.pageInfo?.endCursor || null;
          }
        } catch {
          // ignore collection lookup error
        }
      }
    }
  }

  if (activeDataPayload?.orario?.edges) {
    for (const edge of activeDataPayload.orario.edges) {
      const f = Object.fromEntries(edge.node.fields.map((x: any) => [x.key, x.value]));
      if (f.prodotto) {
        addBlacklistByGid(f.prodotto);
      }
    }
  }
  if (activeDataPayload?.giornaliero?.edges) {
    for (const edge of activeDataPayload.giornaliero.edges) {
      const f = Object.fromEntries(edge.node.fields.map((x: any) => [x.key, x.value]));
      if (f.prodotti) {
        try {
          const arr = JSON.parse(f.prodotti);
          if (Array.isArray(arr)) {
            for (const gid of arr) addBlacklistByGid(gid);
          }
        } catch {
          addBlacklistByGid(f.prodotti);
        }
      }
    }
  }

  if (globalBlacklistSkus.length > 0) {
    logger.info(
      `🛡️ Blacklist Iniziale Completa: Esclusi ${globalBlacklistSkus.length} SKU attualmente presenti in Promozioni (Manuali, Orarie o Giornaliere).`,
      { module: 'ai-promo' }
    );
  }

  let availableAiCandidates: any[] = [];
  if (aiAutopilotEnabled && aiPrioritySkus && aiPrioritySkus.length > 0) {
    availableAiCandidates = allCandidates
      .filter((c) => aiPrioritySkus.includes(c.sku) || aiPrioritySkus.includes(c.title))
      .filter((c) => !globalBlacklistSkus.includes(c.sku));

    if (availableAiCandidates.length > 0) {
      logger.info(
        `🤖 AI Autopilot iniezione: trovati ${availableAiCandidates.length} SKU prioritari idonei per le promozioni!`,
        { module: 'ai-promo' }
      );
    }
  }

  // ─── SELEZIONE DELLA SETTIMANA (7 GIORNI: LUN 00:00 -> DOM 23:59 EUROPE/ROME, SOLO ON-SITE FUORI DA GMC) ───
  if (dailyDealsEnabled) {
    const WEEKLY_TARGET_MIN = 15;
    const WEEKLY_TARGET_MAX = 20;
    const weeklyDiscount = resolveWeeklySelectionDiscount(deadStockDiscount);

    const dailyBaseWhere = {
      publishedOnWeb: true,
      OR: [{ stock: { gte: 1 } }, { stockEk: { gte: 1 } }],
      shopifyId: { not: null },
      shopifyStatus: 'ACTIVE',
      ...(blacklistedCategories.length > 0 ? { category: { notIn: blacklistedCategories } } : {}),
      ...(blacklistedCategories.length > 0 ? { family: { notIn: blacklistedCategories } } : {}),
    };

    const isEligibleWeeklyCandidate = (p: any): boolean =>
      hasNonEmptyImageUrls(p.imageUrls) &&
      !isProductInB2bBlacklist(p, b2bBlacklistRule) &&
      getCombinedCandidateStock(p) >= 5;

    const weeklyCandidates = await fetchDynamicCandidates(
      dailyBaseWhere,
      deadStockMonths,
      dailyTargetBrands,
      dailyTargetGroups,
      dailyTargetFamilies,
      dailyTargetCategories,
      globalBlacklistSkus,
      WEEKLY_TARGET_MAX,
      5,
      isEligibleWeeklyCandidate
    );

    const aiForWeekly = availableAiCandidates
      .filter(isEligibleWeeklyCandidate)
      .slice(0, Math.ceil(WEEKLY_TARGET_MAX * 0.5));
    let weeklyRand = weeklyCandidates.filter(
      (c: any) => !aiForWeekly.some((ai: any) => ai.sku === c.sku)
    );
    weeklyRand = weeklyRand
      .sort(() => 0.5 - Math.random())
      .slice(0, Math.max(0, WEEKLY_TARGET_MAX - aiForWeekly.length));

    const weeklyPool = [...aiForWeekly, ...weeklyRand]
      .slice(0, WEEKLY_TARGET_MAX)
      .sort((a, b) => (a.soldCount || 0) - (b.soldCount || 0));

    if (weeklyPool.length < WEEKLY_TARGET_MIN) {
      logger.warn(
        `⚠️ Selezione della Settimana: trovati solo ${weeklyPool.length} SKU idonei (target ${WEEKLY_TARGET_MIN}-${WEEKLY_TARGET_MAX}, filtri: imageUrls non vuoto, no blacklist B2B, stock+stockEk >= 5).`,
        { module: 'ai-promo' }
      );
    }

    if (weeklyPool.length > 0) {
      weeklyPool.forEach((p) => {
        if (!globalBlacklistSkus.includes(p.sku)) globalBlacklistSkus.push(p.sku);
      });
      logger.info(
        `Generazione Selezione della Settimana (${weeklyWindow.mondayDateStr} -> ${weeklyWindow.sundayDateStr}) con ${weeklyPool.length} prodotti (sconto -${weeklyDiscount}%, solo on-site fuori da GMC)...`,
        { module: 'ai-promo' }
      );

      let copy = sanitizeOmnibusSlogan(
        {
          titolo: `Selezione della Settimana -${weeklyDiscount}%`,
          desc: 'Articoli selezionati in promozione fino a domenica.',
        },
        weeklyDiscount
      );
      if (sloganMode === 'STATIC') {
        const s = getRandomItem(staticSlogans);
        if (s) {
          copy = sanitizeOmnibusSlogan(
            { titolo: s, desc: 'Articoli selezionati validi fino a domenica.' },
            weeklyDiscount
          );
        }
      } else {
        copy = await generateAiSlogan(
          `Selezione della Settimana (${weeklyPool.length} articoli ferramenta e fai da te)`,
          weeklyDiscount,
          'Weekly Selection'
        );
      }

      const gids = weeklyPool.map((p) => normalizeAutoPromoProductGid(p.shopifyId));

      const moResponse = await gql(CREATE_METAOBJECT, {
        metaobject: {
          type: 'archelia_giornaliero',
          capabilities: { publishable: { status: 'ACTIVE' } },
          fields: [
            { key: 'slogan', value: `${copy.titolo} - ${copy.desc}` },
            { key: 'prodotti', value: JSON.stringify(gids) },
            { key: 'sconto', value: weeklyDiscount.toString() },
            { key: 'giorno_di_validita', value: weeklyWindow.sundayDateStr },
          ],
        },
      });

      const moId = moResponse?.metaobjectCreate?.metaobject?.id;
      if (moId) {
        let discountCreated = false;
        try {
          const sAt = weeklyWindow.startsAtIso;
          const eAt = weeklyWindow.endsAtIso;
          const pct = weeklyDiscount / 100;
          await shopifyDiscountService.createAutomaticBasicDiscount({
            title: copy.titolo,
            metaobjectId: moId,
            startsAt: sAt,
            endsAt: eAt,
            percentage: pct,
            productGids: gids,
          });
          discountCreated = true;

          if (isDatabaseSafeToWrite() && isGlobalWritesEnabled()) {
            await prisma.aiPromoEvent.create({
              data: {
                promoType: 'DAILY_DEAL',
                title: copy.titolo,
                description: copy.desc,
                discount: weeklyDiscount,
                productGids: gids,
                shopifyMetaId: moId,
                startsAt: new Date(sAt),
                endsAt: new Date(eAt),
              },
            });
          }
        } catch (e: any) {
          logger.error(
            `Fallita schedulazione Sconto Nativo o DB per Selezione della Settimana: ${e.message}`,
            { module: 'ai-promo' }
          );
          if (!discountCreated) {
            await rollbackOrphanPromoMetaobject(moId, 'Selezione della Settimana');
          }
        }
      }
    }
  }

  logger.info(
    '🧠 Cervello AI: Selezione della Settimana elaborata con successo (slot archelia_orario disattivati).',
    { module: 'ai-promo' }
  );
  return { success: true };
}

export async function triggerImmediateFlashDeal() {
  logger.info(
    '⏭️ triggerImmediateFlashDeal ignorato: slot orari/Flash `archelia_orario` disattivati definitivamente (Fase 2 Omnibus).',
    { module: 'ai-promo' }
  );
  return {
    success: false,
    message: '⛔ Flash Deal / archelia_orario disattivati definitivamente (Fase 2 Omnibus).',
  };
}
