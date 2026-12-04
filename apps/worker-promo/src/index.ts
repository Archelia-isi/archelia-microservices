import { Worker, Queue, Job } from 'bullmq';
import IORedis from 'ioredis';
import { env, log } from '@archelia/core';
import {
  shopifyPromoService,
  shopifyDiscountService,
  variantPromoPriceService,
  autoPromoLifecycleService,
  ShopifyPromoPayload,
  SyncAutoPromoStateResult,
} from '@archelia/shopify';
import { runAiBrainCron, triggerImmediateFlashDeal, runGeminiSupervisor } from '@archelia/ai';
import { syncPromotionsToTypesense } from '@archelia/typesense';

const ROME_TIMEZONE = 'Europe/Rome';

export const PROMO_WORKER_CRON_SCHEDULES = {
  VARIANT_LOCKS_LIFECYCLE: {
    jobName: 'PROCESS_VARIANT_PROMO_LOCKS',
    pattern: '*/5 * * * *',
    tz: ROME_TIMEZONE,
    jobId: 'variant-promo-locks-lifecycle-cron',
  },
  NIGHTLY_GEMINI_SUPERVISOR: {
    jobName: 'RUN_GEMINI_SUPERVISOR',
    pattern: '0 0 * * *',
    tz: ROME_TIMEZONE,
    jobId: 'nightly-gemini-supervisor-cron',
  },
  NIGHTLY_EXPIRED_CLEANUP: {
    jobName: 'CLEANUP_EXPIRED_PROMOS',
    pattern: '30 0 * * *',
    tz: ROME_TIMEZONE,
    jobId: 'nightly-expired-promos-cleanup-cron',
  },
  NIGHTLY_AI_BRAIN: {
    jobName: 'RUN_AUTO_PROMO_BRAIN',
    pattern: '0 1 * * *',
    tz: ROME_TIMEZONE,
    jobId: 'nightly-brain-cron',
  },
} as const;

/**
 * Restituisce la data corrente nel fuso Europe/Rome in formato YYYY-MM-DD.
 */
export function getTodayRomeDateStr(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ROME_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const year = parts.find((p) => p.type === 'year')?.value ?? String(now.getUTCFullYear());
  const month = parts.find((p) => p.type === 'month')?.value ?? String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = parts.find((p) => p.type === 'day')?.value ?? String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Normalizza il tipo promozione ricevuto da API Gateway / UI preservando
 * la semantica completa di bxgy, 3x2, percentuale, fisso e altri tipi.
 */
export function normalizeWorkerPromoType(rawTipo?: unknown): string {
  const raw = String(rawTipo ?? '').trim().toLowerCase();
  if (raw === 'bxgy' || raw === 'buy_x_get_y') return 'bxgy';
  if (raw === '3x2') return '3x2';
  if (raw === 'percentuale' || raw === 'sconto_percentuale') return 'percentuale';
  if (raw === 'fisso' || raw === 'sconto_fisso' || raw === 'taglio_prezzo') return 'fisso';
  if (raw.length > 0) return raw;
  return 'percentuale';
}

/**
 * Normalizza un elenco di SKU accettando sia string[] sia stringa CSV.
 */
export function normalizeSkuList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;

  if (Array.isArray(raw)) {
    const cleaned = raw
      .map((item) => String(item ?? '').trim())
      .filter((sku) => sku.length > 0);
    return cleaned.length > 0 ? cleaned : undefined;
  }

  if (typeof raw === 'string') {
    const cleaned = raw
      .split(',')
      .map((sku) => sku.trim())
      .filter((sku) => sku.length > 0);
    return cleaned.length > 0 ? cleaned : undefined;
  }

  return undefined;
}

/**
 * Normalizza collezione_target:
 * - '' / 'all' / undefined -> ''
 * - ID numerico puro -> 'gid://shopify/Collection/<id>'
 * - GID già formattato -> invariato
 */
export function normalizeCollectionTarget(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return '';
  if (trimmed.startsWith('gid://')) return trimmed;
  if (/^\d+$/.test(trimmed)) return `gid://shopify/Collection/${trimmed}`;
  return trimmed;
}

/**
 * Normalizza un ID Metaobject accettando sia ID numerico/slug sia GID completo (anche URL-encoded).
 */
export function normalizeMetaobjectGid(rawId: unknown): string {
  const rawStr = String(rawId ?? '').trim();
  if (!rawStr) {
    throw new Error('metaobjectId mancante nel payload del job.');
  }

  let decoded = rawStr;
  try {
    decoded = decodeURIComponent(rawStr).trim();
  } catch {
    decoded = rawStr;
  }

  if (!decoded) {
    throw new Error('metaobjectId non valido (vuoto dopo decodifica).');
  }

  return decoded.startsWith('gid://') ? decoded : `gid://shopify/Metaobject/${decoded}`;
}

function toOptionalFiniteNumber(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const num = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(num) ? num : undefined;
}

function toOptionalPositiveInt(val: unknown): number | undefined {
  const num = toOptionalFiniteNumber(val);
  if (num === undefined) return undefined;
  const intVal = Math.trunc(num);
  return intVal >= 1 ? intVal : undefined;
}

/**
 * Costruisce il payload completo per shopifyPromoService.createPromo senza perdere alcun campo
 * (inclusi prodotti_regalo_sku per BXGY, sconto_fisso, quantita_minima, uses_per_order_limit, non_cumulabile).
 */
export function buildManualPromoPayload(incomingData: Record<string, any>): ShopifyPromoPayload {
  const rawTipoStr = String(incomingData?.tipo_promozione ?? incomingData?.tipo ?? '').trim();
  const rawTipoLower = rawTipoStr.toLowerCase();
  const normalizedTipo = normalizeWorkerPromoType(rawTipoStr);
  const isFixedDiscount = normalizedTipo === 'fisso';

  const rawValoreSconto = toOptionalFiniteNumber(incomingData?.valore_sconto);
  const explicitPct = toOptionalFiniteNumber(incomingData?.sconto_percentuale);
  const explicitFixed = toOptionalFiniteNumber(incomingData?.sconto_fisso);

  const resolvedScontoPercentuale = isFixedDiscount
    ? explicitPct
    : (explicitPct ?? rawValoreSconto);
  const resolvedScontoFisso = isFixedDiscount
    ? (explicitFixed ?? rawValoreSconto)
    : explicitFixed;

  const targetSkus = normalizeSkuList(
    incomingData?.prodotti_target ?? incomingData?.prodotti_target_sku
  );
  const explicitGiftSkus = normalizeSkuList(
    incomingData?.prodotti_regalo ?? incomingData?.prodotti_regalo_sku
  );
  const resolvedGiftSkus = explicitGiftSkus ?? (rawTipoLower === '3x2' ? targetSkus : undefined);

  const resolvedQuantitaMinima =
    toOptionalPositiveInt(incomingData?.quantita_minima) ??
    (rawTipoLower === '3x2' ? 2 : undefined);
  const resolvedUsesPerOrderLimit = toOptionalPositiveInt(incomingData?.uses_per_order_limit);
  const resolvedNonCumulabile =
    typeof incomingData?.non_cumulabile === 'boolean' ? incomingData.non_cumulabile : undefined;

  const trimmedCoupon =
    typeof incomingData?.codice_sconto === 'string' ? incomingData.codice_sconto.trim() : '';

  const payload: ShopifyPromoPayload = {
    tipo: normalizedTipo,
    titolo: String(incomingData?.titolo ?? '').trim(),
    attivo: incomingData?.attivo ?? true,
    badge_testo: incomingData?.badge_testo,
    badge_colore: incomingData?.badge_colore,
    descrizione: incomingData?.descrizione,
    codice_sconto: trimmedCoupon.length > 0 ? trimmedCoupon : undefined,
    collezione_target: normalizeCollectionTarget(incomingData?.collezione_target),
    prodotti_target_sku: targetSkus,
    ...(Array.isArray(incomingData?.prodotti_target_gid)
      ? { prodotti_target_gid: incomingData.prodotti_target_gid }
      : {}),
    prodotti_regalo_sku: resolvedGiftSkus,
    ...(Array.isArray(incomingData?.prodotti_regalo_gid)
      ? { prodotti_regalo_gid: incomingData.prodotti_regalo_gid }
      : {}),
    link_cta: incomingData?.link_cta,
    testo_cta: incomingData?.testo_cta,
    sconto_percentuale: resolvedScontoPercentuale,
    sconto_fisso: resolvedScontoFisso,
    ...(rawValoreSconto !== undefined ? { valore_sconto: rawValoreSconto } : {}),
    quantita_minima: resolvedQuantitaMinima,
    uses_per_order_limit: resolvedUsesPerOrderLimit,
    non_cumulabile: resolvedNonCumulabile,
    mostra_in_strip: incomingData?.mostra_in_strip ?? incomingData?.mostra_strip ?? true,
    mostra_in_banner: incomingData?.mostra_in_banner ?? incomingData?.mostra_banner ?? true,
    data_inizio: String(incomingData?.data_inizio ?? '').trim() || getTodayRomeDateStr(),
    data_fine: typeof incomingData?.data_fine === 'string' ? incomingData.data_fine.trim() : '',
  };

  return payload;
}

/**
 * Costruisce il payload parziale per UPDATE_MANUAL_PROMO preservando intatti i campi omessi.
 */
export function buildUpdatePromoPayload(incomingData: Record<string, any>): {
  metaobjectId: string;
  updatePayload: Partial<ShopifyPromoPayload>;
} {
  const metaobjectId = normalizeMetaobjectGid(incomingData?.metaobjectId ?? incomingData?.id);
  const updatePayload: Partial<ShopifyPromoPayload> = {};

  let rawTipoLower = '';
  if (incomingData?.tipo_promozione !== undefined || incomingData?.tipo !== undefined) {
    const rawTipoStr = String(incomingData.tipo_promozione ?? incomingData.tipo ?? '').trim();
    rawTipoLower = rawTipoStr.toLowerCase();
    updatePayload.tipo = normalizeWorkerPromoType(rawTipoStr);
  }

  const effectiveTipo =
    updatePayload.tipo ??
    (incomingData?.sconto_fisso !== undefined && incomingData?.sconto_percentuale === undefined
      ? 'fisso'
      : undefined);

  if (incomingData?.titolo !== undefined) {
    updatePayload.titolo = String(incomingData.titolo).trim();
  }
  if (typeof incomingData?.attivo === 'boolean') {
    updatePayload.attivo = incomingData.attivo;
  }
  if (incomingData?.badge_testo !== undefined) {
    updatePayload.badge_testo = incomingData.badge_testo;
  }
  if (incomingData?.badge_colore !== undefined) {
    updatePayload.badge_colore = incomingData.badge_colore;
  }
  if (incomingData?.descrizione !== undefined) {
    updatePayload.descrizione = incomingData.descrizione;
  }
  if (incomingData?.codice_sconto !== undefined) {
    updatePayload.codice_sconto =
      typeof incomingData.codice_sconto === 'string' ? incomingData.codice_sconto.trim() : '';
  }
  if (incomingData?.collezione_target !== undefined) {
    updatePayload.collezione_target = normalizeCollectionTarget(incomingData.collezione_target);
  }

  if (incomingData?.prodotti_target !== undefined || incomingData?.prodotti_target_sku !== undefined) {
    const rawTargets = incomingData.prodotti_target ?? incomingData.prodotti_target_sku;
    updatePayload.prodotti_target_sku = normalizeSkuList(rawTargets) ?? [];
  }
  if (Array.isArray(incomingData?.prodotti_target_gid)) {
    updatePayload.prodotti_target_gid = incomingData.prodotti_target_gid;
  }

  if (incomingData?.prodotti_regalo !== undefined || incomingData?.prodotti_regalo_sku !== undefined) {
    const rawGifts = incomingData.prodotti_regalo ?? incomingData.prodotti_regalo_sku;
    updatePayload.prodotti_regalo_sku = normalizeSkuList(rawGifts) ?? [];
  }
  if (Array.isArray(incomingData?.prodotti_regalo_gid)) {
    updatePayload.prodotti_regalo_gid = incomingData.prodotti_regalo_gid;
  }

  if (incomingData?.link_cta !== undefined) {
    updatePayload.link_cta = incomingData.link_cta;
  }
  if (incomingData?.testo_cta !== undefined) {
    updatePayload.testo_cta = incomingData.testo_cta;
  }

  if (incomingData?.sconto_percentuale !== undefined) {
    updatePayload.sconto_percentuale = toOptionalFiniteNumber(incomingData.sconto_percentuale);
  }
  if (incomingData?.sconto_fisso !== undefined) {
    updatePayload.sconto_fisso = toOptionalFiniteNumber(incomingData.sconto_fisso);
  }
  if (incomingData?.valore_sconto !== undefined) {
    const val = toOptionalFiniteNumber(incomingData.valore_sconto);
    updatePayload.valore_sconto = val;
    if (effectiveTipo === 'fisso') {
      if (updatePayload.sconto_fisso === undefined) updatePayload.sconto_fisso = val;
    } else {
      if (updatePayload.sconto_percentuale === undefined) updatePayload.sconto_percentuale = val;
    }
  }

  if (incomingData?.quantita_minima !== undefined) {
    updatePayload.quantita_minima = toOptionalPositiveInt(incomingData.quantita_minima);
  } else if (rawTipoLower === '3x2') {
    updatePayload.quantita_minima = 2;
  }

  if (incomingData?.uses_per_order_limit !== undefined) {
    updatePayload.uses_per_order_limit = toOptionalPositiveInt(incomingData.uses_per_order_limit);
  }
  if (typeof incomingData?.non_cumulabile === 'boolean') {
    updatePayload.non_cumulabile = incomingData.non_cumulabile;
  }

  if (incomingData?.mostra_in_strip !== undefined || incomingData?.mostra_strip !== undefined) {
    updatePayload.mostra_in_strip = Boolean(incomingData.mostra_in_strip ?? incomingData.mostra_strip);
  }
  if (incomingData?.mostra_in_banner !== undefined || incomingData?.mostra_banner !== undefined) {
    updatePayload.mostra_in_banner = Boolean(incomingData.mostra_in_banner ?? incomingData.mostra_banner);
  }

  if (incomingData?.data_inizio !== undefined) {
    updatePayload.data_inizio = String(incomingData.data_inizio).trim();
  }
  if (incomingData?.data_fine !== undefined) {
    updatePayload.data_fine = String(incomingData.data_fine).trim();
  }

  return { metaobjectId, updatePayload };
}

export interface PromoWorkerDeps {
  promoService: {
    createPromo: (payload: ShopifyPromoPayload) => Promise<any>;
    updatePromo: (metaobjectId: string, payload: Partial<ShopifyPromoPayload>) => Promise<any>;
    deletePromo: (metaobjectId: string) => Promise<any>;
    deleteExpiredPromos: () => Promise<{ deleted: number; totalScanned: number; errors: string[] }>;
  };
  discountService: {
    alignActiveDiscountsCombinesWith: () => Promise<any>;
  };
  variantPriceService: {
    processScheduledAndExpiredLocks: () => Promise<{
      activated: number;
      restored: number;
      affectedSkus: string[];
      errors: string[];
    }>;
  };
  autoPromoLifecycleService?: {
    syncAutoPromoState: () => Promise<SyncAutoPromoStateResult>;
  };
  syncTypesensePromos: (trigger: string) => Promise<{ synced: number; failed: number }>;
  enqueueMarketingJob: (name: string, data: Record<string, any>) => Promise<any>;
  runAiBrain: (isManualToday: boolean) => Promise<any>;
  runFlashDeal: () => Promise<any>;
  runGeminiSupervisor?: () => Promise<any>;
}

let activeMarketingQueue: Queue | null = null;

export async function runTypesensePromoSync(trigger: string): Promise<{ synced: number; failed: number }> {
  try {
    log.info(`🔄 Avvio syncPromotionsToTypesense (trigger: ${trigger})...`, { module: 'worker-promo' });
    const syncRes = await syncPromotionsToTypesense();
    log.info(
      `✅ syncPromotionsToTypesense completato (${trigger}): synced=${syncRes.synced}, failed=${syncRes.failed}`,
      { module: 'worker-promo' }
    );
    return syncRes;
  } catch (err: any) {
    log.error(
      `⚠️ Errore durante syncPromotionsToTypesense (${trigger}): ${err?.message || String(err)}`,
      { module: 'worker-promo' }
    );
    return { synced: 0, failed: 0 };
  }
}

function createDefaultDeps(): PromoWorkerDeps {
  return {
    promoService: shopifyPromoService,
    discountService: shopifyDiscountService,
    variantPriceService: variantPromoPriceService,
    autoPromoLifecycleService,
    syncTypesensePromos: runTypesensePromoSync,
    enqueueMarketingJob: async (name: string, data: Record<string, any>) => {
      if (activeMarketingQueue) {
        return activeMarketingQueue.add(name, data);
      }
      return null;
    },
    runAiBrain: runAiBrainCron,
    runFlashDeal: triggerImmediateFlashDeal,
    runGeminiSupervisor,
  };
}

/**
 * Dispatcher centrale dei job della coda `shopify-promo` (testabile anche in isolamento via DI).
 */
export async function processPromoWorkerJob(
  jobName: string,
  jobData: any,
  deps: PromoWorkerDeps = createDefaultDeps()
): Promise<any> {
  const lifecycleService = deps.autoPromoLifecycleService ?? autoPromoLifecycleService;
  const supervisorRunner = deps.runGeminiSupervisor ?? runGeminiSupervisor;
  const effectiveJobName =
    jobName === 'promo-commands' && typeof jobData?.command === 'string'
      ? jobData.command
      : jobName;

  switch (effectiveJobName) {
    case 'CREATE_MANUAL_PROMO': {
      const incomingData = (jobData ?? {}) as Record<string, any>;
      const payload = buildManualPromoPayload(incomingData);

      const result = await deps.promoService.createPromo(payload);

      if (incomingData.inviaNotificaPush) {
        log.info('Richiesta invio Web Push Promozionale - Accodo job per worker-marketing...', {
          module: 'worker-promo',
        });
        await deps.enqueueMarketingJob('SEND_WEB_PUSH', {
          title: payload.titolo,
          message: payload.descrizione || "Guarda l'offerta!",
          iconUrl: payload.badge_colore,
          link: payload.link_cta || '/',
        });
      }

      await deps.syncTypesensePromos('CREATE_MANUAL_PROMO');
      return result;
    }

    case 'UPDATE_MANUAL_PROMO': {
      const incomingData = (jobData ?? {}) as Record<string, any>;
      const { metaobjectId, updatePayload } = buildUpdatePromoPayload(incomingData);

      const result = await deps.promoService.updatePromo(metaobjectId, updatePayload);
      await deps.syncTypesensePromos('UPDATE_MANUAL_PROMO');
      return result;
    }

    case 'DELETE_MANUAL_PROMO': {
      const metaobjectId = normalizeMetaobjectGid(jobData?.metaobjectId ?? jobData?.id);

      const result = await deps.promoService.deletePromo(metaobjectId);
      // Se è stato eliminato un [FLASH] o un'offerta oraria attiva da UI, riconcilia subito orphan isFlashPromoLock e flash_deals_json
      const autoPromoSync = deps.autoPromoLifecycleService
        ? await deps.autoPromoLifecycleService.syncAutoPromoState()
        : await lifecycleService.syncAutoPromoState();
      await deps.syncTypesensePromos('DELETE_MANUAL_PROMO');
      return { ...result, autoPromoSync };
    }

    case 'ALIGN_DISCOUNTS_COMBINES_WITH': {
      const result = await deps.discountService.alignActiveDiscountsCombinesWith();
      await deps.syncTypesensePromos('ALIGN_DISCOUNTS_COMBINES_WITH');
      return result;
    }

    case 'PROCESS_VARIANT_PROMO_LOCKS': {
      const lockResult = await deps.variantPriceService.processScheduledAndExpiredLocks();
      const autoPromoResult = await lifecycleService.syncAutoPromoState();

      log.info(
        `⏱️ Lifecycle promo 5m completato: compareAt(activated=${lockResult.activated}, restored=${lockResult.restored}), autoPromo(expired=${autoPromoResult.expiredDeleted}, soldOut=${autoPromoResult.soldOutClosed}, flashLocks=${autoPromoResult.locksActivated}/${autoPromoResult.locksRestored}, metafield=${autoPromoResult.metafieldAction})`,
        { module: 'worker-promo' }
      );

      if (
        lockResult.activated > 0 ||
        lockResult.restored > 0 ||
        autoPromoResult.hasChanges ||
        jobData?.forceTypesenseSync === true
      ) {
        await deps.syncTypesensePromos('PROCESS_VARIANT_PROMO_LOCKS');
      }

      return {
        ...lockResult,
        autoPromo: autoPromoResult,
      };
    }

    case 'SYNC_AUTO_PROMO_STATE': {
      const autoPromoResult = await lifecycleService.syncAutoPromoState();
      log.info(
        `⚡ SYNC_AUTO_PROMO_STATE completato (trigger=${jobData?.trigger || 'direct'}): expired=${autoPromoResult.expiredDeleted}, soldOut=${autoPromoResult.soldOutClosed}, flashLocks=${autoPromoResult.locksActivated}/${autoPromoResult.locksRestored}, metafield=${autoPromoResult.metafieldAction}`,
        { module: 'worker-promo' }
      );

      if (autoPromoResult.hasChanges || jobData?.forceTypesenseSync === true) {
        await deps.syncTypesensePromos('SYNC_AUTO_PROMO_STATE');
      }

      return autoPromoResult;
    }

    case 'RUN_GEMINI_SUPERVISOR': {
      const result = await supervisorRunner();
      log.info(
        `🤖 RUN_GEMINI_SUPERVISOR completato: success=${Boolean(result?.success)}, skus=${
          Array.isArray(result?.prioritySkus) ? result.prioritySkus.length : 0
        }`,
        { module: 'worker-promo' }
      );
      return result;
    }

    case 'CLEANUP_EXPIRED_PROMOS': {
      const lockResult = await deps.variantPriceService.processScheduledAndExpiredLocks();
      const result = await deps.promoService.deleteExpiredPromos();
      const autoPromoResult = await lifecycleService.syncAutoPromoState();
      log.info(
        `🧹 Spazzino Notturno completato: ${result.deleted} promo eliminate, lock attivati=${lockResult.activated}, lock ripristinati=${lockResult.restored}, autoPromo hasChanges=${autoPromoResult.hasChanges}.`,
        { module: 'worker-promo' }
      );

      if (
        result.deleted > 0 ||
        lockResult.activated > 0 ||
        lockResult.restored > 0 ||
        autoPromoResult.hasChanges
      ) {
        await deps.syncTypesensePromos('CLEANUP_EXPIRED_PROMOS');
      }

      return {
        ...result,
        locksActivated: lockResult.activated,
        locksRestored: lockResult.restored,
        autoPromo: autoPromoResult,
      };
    }

    case 'RUN_AUTO_PROMO_BRAIN': {
      const isManual = Boolean(jobData?.isManualToday);
      const result = await deps.runAiBrain(isManual);

      if (result?.success) {
        await deps.enqueueMarketingJob('SYNC_PROMO_PUSHES', {});
        if (isManual) {
          await deps.syncTypesensePromos('RUN_AUTO_PROMO_BRAIN_MANUAL');
        }
      }

      return result;
    }

    case 'TEST_FLASH_DEAL': {
      const result = await deps.runFlashDeal();
      await deps.syncTypesensePromos('TEST_FLASH_DEAL');
      return result;
    }

    case 'promo-trigger': {
      const lockResult = await deps.variantPriceService.processScheduledAndExpiredLocks();
      const autoPromoResult = await lifecycleService.syncAutoPromoState();
      await deps.syncTypesensePromos('promo-trigger');
      return {
        ...lockResult,
        autoPromo: autoPromoResult,
      };
    }

    default:
      log.warn(`Job name sconosciuto: ${jobName}`, { module: 'worker-promo' });
      throw new Error(`Job name sconosciuto: ${jobName}`);
  }
}

/**
 * Registra i 4 Cron Repeatable su BullMQ (fuso Europe/Rome):
 * 1) ogni 5 min (0,5,10... * * * *) -> PROCESS_VARIANT_PROMO_LOCKS (compare_at_price + AutoPromoLifecycleService)
 * 2) 0 0 * * *   -> RUN_GEMINI_SUPERVISOR (Gemini Marketing Supervisor parità 1:1 con V1)
 * 3) 30 0 * * *  -> CLEANUP_EXPIRED_PROMOS (Spazzino Notturno parità 1:1 con V1)
 * 4) 0 1 * * *   -> RUN_AUTO_PROMO_BRAIN (Brain AI Notturno)
 */
export async function setupCronJobs(promoQueue: Queue): Promise<void> {
  // Pulizia preventiva di eventuali vecchi repeatable duplicati senza timezone Europe/Rome (es. UTC legacy)
  if (
    typeof promoQueue.getRepeatableJobs === 'function' &&
    typeof promoQueue.removeRepeatableByKey === 'function'
  ) {
    try {
      const expectedByJobName = new Map<string, { pattern: string; tz: string; jobId: string }>(
        Object.values(PROMO_WORKER_CRON_SCHEDULES).map((c) => [
          c.jobName,
          { pattern: c.pattern, tz: c.tz, jobId: c.jobId },
        ])
      );
      const existingRepeatables = await promoQueue.getRepeatableJobs();
      // BullMQ v5 restituisce `key` come hash MD5 e `id` undefined: non è possibile riconoscere il jobId dalla chiave.
      // Regola deterministica: se per uno dei 4 cron esiste più di un repeatable (es. copia api-gateway senza jobId)
      // oppure pattern/tz non coincidono, li rimuoviamo tutti e li ricreiamo sotto con il jobId canonico.
      const countByName = new Map<string, number>();
      for (const rj of existingRepeatables) {
        countByName.set(rj.name, (countByName.get(rj.name) || 0) + 1);
      }
      for (const rj of existingRepeatables) {
        const expected = expectedByJobName.get(rj.name);
        if (
          expected &&
          (rj.tz !== expected.tz ||
            rj.pattern !== expected.pattern ||
            (rj.id != null && rj.id !== expected.jobId) ||
            (countByName.get(rj.name) || 0) > 1)
        ) {
          await promoQueue.removeRepeatableByKey(rj.key);
          log.info(
            `🧹 Rimosso repeatable legacy duplicato su shopify-promo: ${rj.name} (${rj.pattern} tz=${rj.tz || 'UTC'} key=${rj.key})`,
            { module: 'worker-promo' }
          );
        }
      }
    } catch (err: any) {
      log.warn(`Avviso pulizia repeatable legacy in setupCronJobs: ${err?.message || String(err)}`, {
        module: 'worker-promo',
      });
    }
  }

  await promoQueue.add(
    PROMO_WORKER_CRON_SCHEDULES.VARIANT_LOCKS_LIFECYCLE.jobName,
    {},
    {
      repeat: {
        pattern: PROMO_WORKER_CRON_SCHEDULES.VARIANT_LOCKS_LIFECYCLE.pattern,
        tz: PROMO_WORKER_CRON_SCHEDULES.VARIANT_LOCKS_LIFECYCLE.tz,
      },
      jobId: PROMO_WORKER_CRON_SCHEDULES.VARIANT_LOCKS_LIFECYCLE.jobId,
    }
  );
  log.info(
    `🕒 Schedulatore Lifecycle Promo 5m impostato (${PROMO_WORKER_CRON_SCHEDULES.VARIANT_LOCKS_LIFECYCLE.pattern} ${ROME_TIMEZONE})`,
    { module: 'worker-promo' }
  );

  await promoQueue.add(
    PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_GEMINI_SUPERVISOR.jobName,
    {},
    {
      repeat: {
        pattern: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_GEMINI_SUPERVISOR.pattern,
        tz: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_GEMINI_SUPERVISOR.tz,
      },
      jobId: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_GEMINI_SUPERVISOR.jobId,
    }
  );
  log.info(
    `🤖 Schedulatore Gemini Supervisor impostato (${PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_GEMINI_SUPERVISOR.pattern} ${ROME_TIMEZONE})`,
    { module: 'worker-promo' }
  );

  await promoQueue.add(
    PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_EXPIRED_CLEANUP.jobName,
    {},
    {
      repeat: {
        pattern: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_EXPIRED_CLEANUP.pattern,
        tz: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_EXPIRED_CLEANUP.tz,
      },
      jobId: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_EXPIRED_CLEANUP.jobId,
    }
  );
  log.info(
    `🧹 Schedulatore Spazzino Notturno impostato (${PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_EXPIRED_CLEANUP.pattern} ${ROME_TIMEZONE})`,
    { module: 'worker-promo' }
  );

  await promoQueue.add(
    PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_AI_BRAIN.jobName,
    { isManualToday: false },
    {
      repeat: {
        pattern: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_AI_BRAIN.pattern,
        tz: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_AI_BRAIN.tz,
      },
      jobId: PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_AI_BRAIN.jobId,
    }
  );
  log.info(
    `🧠 Schedulatore Brain Notturno impostato (${PROMO_WORKER_CRON_SCHEDULES.NIGHTLY_AI_BRAIN.pattern} ${ROME_TIMEZONE})`,
    { module: 'worker-promo' }
  );
}

if (process.env.WORKER_PROMO_SKIP_BOOT !== 'true') {
  const REDIS_URL = env.REDIS_URL || 'redis://localhost:6379';
  const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });

  activeMarketingQueue = new Queue('marketing-queue', { connection: connection as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });
  const shopifyPromoQueue = new Queue('shopify-promo', { connection: connection as any, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });

  log.info('🎁 Worker Promo in avvio...', { module: 'worker-promo' });

  setupCronJobs(shopifyPromoQueue).catch((err: any) => {
    log.error(`Errore inizializzazione Cron Jobs in worker-promo: ${err?.message || String(err)}`, {
      module: 'worker-promo',
    });
  });

  const worker = new Worker(
    'shopify-promo',
    async (job: Job) => {
      log.info(`Elaborazione job ${job.id} - ${job.name}`, { module: 'worker-promo' });
      return processPromoWorkerJob(job.name, job.data);
    },
    {
      connection: connection as any,
      concurrency: 1,
      removeOnComplete: { count: 200 }, removeOnFail: { count: 1000 },
    }
  );

  worker.on('completed', (job: Job) => {
    log.info(`Job ${job.id} (${job.name}) completato con successo`, { module: 'worker-promo' });
  });

  worker.on('failed', (job: Job | undefined, err: Error) => {
    log.error(`Job ${job?.id} (${job?.name}) fallito: ${err.message}`, { module: 'worker-promo' });
  });

  const shutdown = async () => {
    log.info('Spegnimento Worker Promo in corso...', { module: 'worker-promo' });
    await Promise.allSettled([
      worker.close(),
      shopifyPromoQueue.close(),
      activeMarketingQueue?.close(),
    ]);
    await connection.quit().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
