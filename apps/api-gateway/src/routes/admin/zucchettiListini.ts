import { FastifyInstance, FastifyRequest } from 'fastify';
import {
  env,
  isListiniErpWriteEnabled,
  log,
  zucchettiListiniQueue,
  ZUCCHETTI_LISTINI_JOBS,
  ZUCCHETTI_PRICE_LISTS,
  type ZucchettiPriceAction,
  type ZucchettiSyncPricesBatchItem,
  type ZucchettiSyncPricesBatchPayload,
  type ZucchettiApplyInboundDocPayload,
  type ZucchettiSyncRegistryArcodricPayload,
} from '@archelia/core';
import { prisma, seedOfficialMarkupRegistry } from '@archelia/database';
import * as zucchettiPkg from '@archelia/zucchetti';
import { authenticate, type JwtPayload } from '../auth.js';

let cachedAiPkg: typeof import('@archelia/ai') | null = null;
async function getAiPkg(): Promise<typeof import('@archelia/ai')> {
  if (!cachedAiPkg) {
    cachedAiPkg = await import('@archelia/ai');
  }
  return cachedAiPkg;
}

const LOG_MODULE = 'api-gateway:zucchetti-listini';

export const STATUS_LABELS: Record<string, string> = {
  SKIP_HIGHER_EXISTING: '✅ Listino esistente già più alto — Non toccato',
  UPDATE: '⬆️ Da aggiornare (Calcolato > Esistente)',
  INSERT: '🆕 Nuovo inserimento listino',
  QUARANTINE_JUMP: '⚠️ Quarantena sbalzo > 20%',
  BLOCKED_UNDERCOST: '🛑 Blocco Sottocosto B2B',
  LOCKED: '🔒 Bloccato da Price Lock',
  NOISE_SKIP: '➖ Variazione minima (< €0,05 / 0,5%) — Ignorato',
  ONLY_STOCK_SKIP: '📦 Solo Carico Giacenza PR — Prezzi invariati',
  UNMATCHED: '❓ SKU Zucchetti da abbinare',
};

const VALID_SCOPE_TYPES = new Set([
  'EXACT_PATH',
  'CATEGORY_CODE',
  'GROUP_FAMILY',
  'GROUP',
  'GLOBAL_DEFAULT',
]);

const VALID_ACCOUNTING_MODES = new Set([
  'STOCK_AND_PRICES',
  'ONLY_STOCK_PR',
  'ONLY_PRICES',
]);

const VALID_COST_BASIS_MODES = new Set(['LAST_COST', 'WEIGHTED_AVG']);

const DEFAULT_PRIORITY_BY_SCOPE: Record<string, number> = {
  EXACT_PATH: 500,
  CATEGORY_CODE: 450,
  GROUP_FAMILY: 300,
  GROUP: 200,
  GLOBAL_DEFAULT: 100,
};

function isDryRunMode(): boolean {
  return !isListiniErpWriteEnabled();
}

function getCallerUsername(request: FastifyRequest): string {
  const user = (request as any).user as JwtPayload | undefined;
  return user?.username || 'admin';
}

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Su `Product`, quando `unit2` è valorizzato e `unitMultiplier > 0 && !== 1`,
 * `price` e `priceB2b` sono espressi a confezione/bobina (`liprezzo * unitMultiplier`),
 * mentre i costi unitari e i listini Zucchetti sono riferiti all'unità base `arunmis1` (`unit`).
 */
function getProductPackDivisor(
  prod: { unit2?: string | null; unitMultiplier?: number | null } | null | undefined
): number {
  return prod?.unit2 && Number(prod.unitMultiplier) > 0 && Number(prod.unitMultiplier) !== 1
    ? Number(prod.unitMultiplier)
    : 1;
}

function normalizeCode(raw: unknown): string | null {
  if (raw == null) return null;
  const s = String(raw).trim().toUpperCase();
  return s.length > 0 ? s : null;
}

function parseBooleanParam(raw: unknown, fallback = false): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (['true', '1', 'yes', 'si', 'on'].includes(lower)) return true;
    if (['false', '0', 'no', 'off', ''].includes(lower)) return false;
  }
  return fallback;
}

function parseNumberParam(raw: unknown, fallback = 0): number {
  if (raw == null || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.').trim());
  return Number.isFinite(n) ? n : fallback;
}

function stripBase64Prefix(rawBase64: string): string {
  const trimmed = String(rawBase64 || '').trim();
  const match = trimmed.match(/^data:[^;]+;base64,(.+)$/is);
  return match ? match[1].trim() : trimmed;
}

function localNormalizeVat(vat: string | null | undefined): string {
  const fn = (cachedAiPkg as any)?.normalizeSupplierVat;
  if (typeof fn === 'function') return fn(vat);
  if (!vat) return '';
  const cleaned = String(vat).trim().replace(/[\s.-]+/g, '').toUpperCase();
  return /^IT\d{11}$/.test(cleaned) ? cleaned.slice(2) : cleaned;
}

function localNormalizeDdt(ddt: string | null | undefined): string {
  const fn = (cachedAiPkg as any)?.normalizeDdtNumber;
  if (typeof fn === 'function') return fn(ddt);
  if (!ddt) return '';
  let s = String(ddt)
    .trim()
    .toUpperCase()
    .replace(/^(?:DDT|BOLLA|DOC\.?)\s*(?:N\.?|NR\.?|NUM\.?)?\s*[:#-]?\s*/i, '')
    .replace(/\s+/g, '');
  s = s
    .split(/([/-])/)
    .map((part) => (/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, '') : part))
    .join('');
  return s;
}

// ============================================================================
// Auto-Seed Idempotente Registro Ufficiale Ricarichi al Primo Avvio
// ============================================================================

let activeSeedPromise: Promise<void> | null = null;

async function ensureOfficialRegistrySeeded(): Promise<void> {
  const existingCount = await prisma.zucchettiPriceListRule.count();
  if (existingCount > 0) return;

  if (!activeSeedPromise) {
    activeSeedPromise = (async () => {
      try {
        const countCheck = await prisma.zucchettiPriceListRule.count();
        if (countCheck === 0) {
          log.info('🌱 Tabella ZucchettiPriceListRule vuota: avvio auto-seed Registro Ufficiale Ricarichi...', {
            module: LOG_MODULE,
          });
          await seedOfficialMarkupRegistry(prisma as any);
        }
      } finally {
        activeSeedPromise = null;
      }
    })();
  }
  await activeSeedPromise;
}

// ============================================================================
// Adapter Sicuro verso @archelia/zucchetti (pricingEngine & catalogSimulator)
// ============================================================================

interface NormalizedPriceActionDetail {
  listCode: string;
  action: ZucchettiPriceAction | 'ONLY_STOCK_SKIP';
  statusLabel: string;
  existingPrice: number | null;
  calculatedPrice: number;
  finalPrice: number;
  deltaAmount: number;
  deltaPct: number | null;
  shouldWriteErp: boolean;
  reason: string;
}

function resolveRuleForProductAdapter(
  product: {
    sku: string;
    groupCode?: string | null;
    familyCode?: string | null;
    categoryCode?: string | null;
    brandCode?: string | null;
    supplierCode?: string | null;
    arcodric?: string | null;
  },
  rules: any[],
  locks: any[]
): {
  rule: any;
  lock: any | null;
  kMap: Record<string, number>;
  minNetMarginB2b: number;
} {
  const activeLocks = locks.filter((l) => l.isActive !== false);
  const matchedLock =
    activeLocks.find(
      (l) => String(l.sku || '').trim().toUpperCase() === String(product.sku || '').trim().toUpperCase()
    ) || null;

  const pkgResolve = (zucchettiPkg as any).resolveMarkupRule;
  if (typeof pkgResolve === 'function') {
    try {
      const res = pkgResolve(
        {
          sku: product.sku,
          groupCode: product.groupCode ?? null,
          familyCode: product.familyCode ?? null,
          categoryCode: product.categoryCode ?? null,
          brandCode: product.brandCode ?? null,
          supplierCode: product.supplierCode ?? null,
          arcodric: product.arcodric ?? null,
        },
        rules,
        activeLocks
      );
      if (res) {
        const ruleObj = res.rule || res;
        const kB2b = Number(res.kB2b ?? ruleObj.kB2b ?? 3.0);
        const kLve = Number(res.kLve ?? ruleObj.kLve ?? 3.0);
        const kArc = Number(res.kArc ?? ruleObj.kArc ?? roundTo(kLve * 1.22, 2));
        const kSrap = Number(res.kSrap ?? ruleObj.kSrap ?? 1.5);
        const kVaelk = Number(res.kVaelk ?? ruleObj.kVaelk ?? 3.5);
        const kIsi = Number(res.kIsi ?? ruleObj.kIsi ?? 1.2);
        const kNous = Number(res.kNous ?? ruleObj.kNous ?? 3.3);
        const kLispr = Number(res.kLispr ?? ruleObj.kLispr ?? 5.0);
        return {
          rule: {
            id: ruleObj.id ?? null,
            name: ruleObj.name ?? res.ruleName ?? 'Regola Applicata',
            scopeType: ruleObj.scopeType ?? res.scopeType ?? 'GLOBAL_DEFAULT',
            kB2b,
            kLve,
            kArc,
            kSrap,
            kVaelk,
            kIsi,
            kNous,
            kLispr,
            zucchettiClassCode: ruleObj.zucchettiClassCode ?? res.zucchettiClassCode ?? null,
          },
          lock: res.lock ?? matchedLock,
          kMap: {
            B2B: kB2b,
            LVE: kLve,
            ARC: kArc,
            SRAP: kSrap,
            VAELK: kVaelk,
            isi: kIsi,
            nous: kNous,
            LISPR: kLispr,
          },
          minNetMarginB2b: Number(res.minNetMarginB2b ?? ruleObj.minNetMarginB2b ?? 0.1),
        };
      }
    } catch (err) {
      log.warn('Fallback locale su resolveMarkupRule adapter', {
        error: err instanceof Error ? err.message : String(err),
        module: LOG_MODULE,
      });
    }
  }

  // Fallback gerarchico deterministico a 5 livelli su rules DB
  const g = normalizeCode(product.groupCode);
  const f = normalizeCode(product.familyCode);
  const c = normalizeCode(product.categoryCode);
  const b = normalizeCode(product.brandCode);
  const activeRules = rules
    .filter((r) => r.isActive !== false)
    .sort((a, bRule) => (bRule.priority ?? 100) - (a.priority ?? 100));

  const matchesBrand = (r: any) => !r.brandCode || normalizeCode(r.brandCode) === b;

  const matched =
    activeRules.find(
      (r) =>
        r.scopeType === 'EXACT_PATH' &&
        normalizeCode(r.groupCode) === g &&
        normalizeCode(r.familyCode) === f &&
        normalizeCode(r.categoryCode) === c &&
        matchesBrand(r)
    ) ||
    activeRules.find(
      (r) => r.scopeType === 'CATEGORY_CODE' && c && normalizeCode(r.categoryCode) === c && matchesBrand(r)
    ) ||
    activeRules.find(
      (r) =>
        r.scopeType === 'GROUP_FAMILY' &&
        g &&
        f &&
        normalizeCode(r.groupCode) === g &&
        normalizeCode(r.familyCode) === f &&
        matchesBrand(r)
    ) ||
    activeRules.find(
      (r) => r.scopeType === 'GROUP' && g && normalizeCode(r.groupCode) === g && matchesBrand(r)
    ) ||
    activeRules.find((r) => r.scopeType === 'GLOBAL_DEFAULT') || {
      id: null,
      name: 'Default Aziendale (× 3,00)',
      scopeType: 'GLOBAL_DEFAULT',
      kB2b: 3.0,
      kLve: 3.0,
      kArc: 3.66,
      kSrap: 1.5,
      kVaelk: 3.5,
      kIsi: 1.2,
      kNous: 3.3,
      kLispr: 5.0,
      minNetMarginB2b: 0.1,
      zucchettiClassCode: '200',
    };

  let kB2b = Number(matched.kB2b ?? 3.0);
  if (product.arcodric && matched.scopeType === 'GLOBAL_DEFAULT') {
    const parsedArc = Number(product.arcodric);
    if (Number.isFinite(parsedArc) && parsedArc > 0) {
      const kFromArc = roundTo(1 + parsedArc / 100, 4);
      if (kFromArc > kB2b) kB2b = kFromArc;
    }
  }
  const kLve = Number(matched.kLve ?? 3.0);
  const kArc = Number(matched.kArc ?? roundTo(kLve * 1.22, 2));
  const kSrap = Number(matched.kSrap ?? 1.5);
  const kVaelk = Number(matched.kVaelk ?? 3.5);
  const kIsi = Number(matched.kIsi ?? 1.2);
  const kNous = Number(matched.kNous ?? 3.3);
  const kLispr = Number(matched.kLispr ?? 5.0);

  return {
    rule: {
      id: matched.id ?? null,
      name: matched.name,
      scopeType: matched.scopeType,
      kB2b,
      kLve,
      kArc,
      kSrap,
      kVaelk,
      kIsi,
      kNous,
      kLispr,
      zucchettiClassCode: matched.zucchettiClassCode ?? null,
    },
    lock: matchedLock,
    kMap: {
      B2B: kB2b,
      LVE: kLve,
      ARC: kArc,
      SRAP: kSrap,
      VAELK: kVaelk,
      isi: kIsi,
      nous: kNous,
      LISPR: kLispr,
    },
    minNetMarginB2b: Number(matched.minNetMarginB2b ?? 0.1),
  };
}

function roundPriceForChannel(value: number, listCode: string, unit?: string | null): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const isPerMeterOrSmall = value < 1.0 || String(unit || '').toUpperCase() === 'MT';
  if (listCode === 'B2B' || listCode === 'LVE' || listCode === 'SRAP' || listCode === 'isi') {
    return roundTo(value, isPerMeterOrSmall ? 4 : 2);
  }
  return roundTo(value, isPerMeterOrSmall ? 4 : 2);
}

/**
 * Calcola la valutazione completa dei listini e dei 5 Guardrail per una riga/articolo,
 * rispettando rigorosamente la Regola Sezione 2.3 ("Solo al Rialzo": se esistente >= calcolato -> SKIP_HIGHER_EXISTING).
 */
function evaluateProductPricingSimulation(params: {
  sku: string;
  effectiveUnitCost: number;
  previousNetCost?: number | null;
  existingPrices: Record<string, number | null | undefined>;
  productMeta: {
    groupCode?: string | null;
    familyCode?: string | null;
    categoryCode?: string | null;
    brandCode?: string | null;
    unit?: string | null;
    isFlashPromoLock?: boolean;
    arcodric?: string | null;
  };
  rules: any[];
  locks: any[];
  preserveHistoricalMargin?: boolean;
  forceManualDowngrade?: boolean;
  manualOverridePrices?: Record<string, number> | null;
  accountingMode?: string;
  targetLists?: readonly string[];
}) {
  const {
    sku,
    effectiveUnitCost,
    previousNetCost,
    existingPrices,
    productMeta,
    rules,
    locks,
    preserveHistoricalMargin = false,
    forceManualDowngrade = false,
    manualOverridePrices = null,
    accountingMode = 'STOCK_AND_PRICES',
    targetLists = ['B2B', 'LVE', 'ARC', 'VAELK', 'SRAP', 'isi'],
  } = params;

  // Delega primaria al motore ufficiale `evaluateArticlePricing` di @archelia/zucchetti (pricingEngine.ts)
  const pkgEvalArticle = (zucchettiPkg as any).evaluateArticlePricing;
  if (typeof pkgEvalArticle === 'function' && accountingMode !== 'ONLY_STOCK_PR') {
    try {
      const engineEval = pkgEvalArticle({
        article: {
          sku,
          groupCode: productMeta.groupCode ?? null,
          familyCode: productMeta.familyCode ?? null,
          categoryCode: productMeta.categoryCode ?? null,
          brandCode: productMeta.brandCode ?? null,
          arcodric: productMeta.arcodric ?? null,
        },
        netCost: effectiveUnitCost,
        previousUnitCost: previousNetCost ?? null,
        existingPrices,
        rules,
        locks,
        targetLists,
        unit: productMeta.unit ?? null,
        preserveHistoricalMargin,
        manualOverridePrices,
        forceManualDowngrade,
        isFlashPromoLock: Boolean(productMeta.isFlashPromoLock),
      });

      const priceActions: Record<string, NormalizedPriceActionDetail> = {};
      for (const listCode of targetLists) {
        const ev = engineEval.evaluations?.[listCode];
        if (!ev) continue;
        priceActions[listCode] = {
          listCode,
          action: ev.action,
          statusLabel: STATUS_LABELS[ev.action] || ev.reason || ev.action,
          existingPrice: ev.existingPrice ?? null,
          calculatedPrice: ev.calculatedPrice,
          finalPrice: ev.finalPrice,
          deltaAmount:
            ev.existingPrice != null
              ? roundTo(ev.calculatedPrice - ev.existingPrice, 4)
              : ev.calculatedPrice,
          deltaPct: ev.deltaPct != null ? roundTo(Number(ev.deltaPct) * 100, 2) : null,
          shouldWriteErp: Boolean(ev.shouldWriteErp),
          reason: ev.reason,
        };
      }

      const actionValues = Object.values(priceActions);
      let primaryStatus: string = 'SKIP_HIGHER_EXISTING';
      if (engineEval.hasBlockedUndercost || actionValues.some((a) => a.action === 'BLOCKED_UNDERCOST')) {
        primaryStatus = 'BLOCKED_UNDERCOST';
      } else if (engineEval.hasQuarantine || actionValues.some((a) => a.action === 'QUARANTINE_JUMP')) {
        primaryStatus = 'QUARANTINE_JUMP';
      } else if (priceActions.B2B?.action === 'LOCKED') {
        primaryStatus = 'LOCKED';
      } else if (priceActions.B2B?.action === 'INSERT') {
        primaryStatus = 'INSERT';
      } else if (priceActions.B2B?.action === 'UPDATE' || actionValues.some((a) => a.action === 'UPDATE')) {
        primaryStatus = 'UPDATE';
      } else if (actionValues.some((a) => a.action === 'INSERT')) {
        primaryStatus = 'INSERT';
      } else if (priceActions.B2B?.action === 'NOISE_SKIP') {
        primaryStatus = 'NOISE_SKIP';
      } else {
        primaryStatus = 'SKIP_HIGHER_EXISTING';
      }

      const matchedLock =
        locks.find(
          (l) =>
            l.isActive !== false &&
            String(l.sku || '').trim().toUpperCase() === String(sku || '').trim().toUpperCase()
        ) || null;

      return {
        ruleApplied: {
          id: engineEval.ruleApplied?.ruleId ?? null,
          name: engineEval.ruleApplied?.name ?? 'Regola Applicata',
          scopeType: engineEval.ruleApplied?.scopeType ?? 'GLOBAL_DEFAULT',
          kB2b: engineEval.ruleApplied?.kB2b ?? 3.0,
          kLve: engineEval.ruleApplied?.kLve ?? 3.0,
          kArc: engineEval.ruleApplied?.kArc ?? 3.66,
          kSrap: engineEval.ruleApplied?.kSrap ?? 1.5,
          kVaelk: engineEval.ruleApplied?.kVaelk ?? 3.5,
          kIsi: engineEval.ruleApplied?.kIsi ?? 1.2,
          zucchettiClassCode: engineEval.ruleApplied?.zucchettiClassCode ?? null,
        },
        lock: matchedLock,
        isLocked: Boolean(engineEval.ruleApplied?.isSkuLocked || matchedLock),
        existingPrices: engineEval.existingPrices,
        calculatedPrices: engineEval.calculatedPrices,
        finalPrices: engineEval.finalPrices,
        priceActions,
        status: primaryStatus,
        primaryAction: primaryStatus,
        statusLabel: STATUS_LABELS[primaryStatus] || primaryStatus,
        anomalies: Array.isArray(engineEval.guardrailsTriggered) ? engineEval.guardrailsTriggered : [],
        warnings: Array.isArray(engineEval.warnings) ? engineEval.warnings : [],
        shouldWriteErp: Boolean(engineEval.hasAnyErpWrite),
      };
    } catch (engineErr) {
      log.warn('Fallback su valutazione locale in evaluateProductPricingSimulation', {
        error: engineErr instanceof Error ? engineErr.message : String(engineErr),
        module: LOG_MODULE,
      });
    }
  }

  const resolved = resolveRuleForProductAdapter(
    {
      sku,
      groupCode: productMeta.groupCode,
      familyCode: productMeta.familyCode,
      categoryCode: productMeta.categoryCode,
      brandCode: productMeta.brandCode,
      arcodric: productMeta.arcodric,
    },
    rules,
    locks
  );

  const lockedListSet = new Set<string>(
    (resolved.lock?.lockedLists || []).map((l: string) => String(l).trim())
  );
  const lockAll = Boolean(resolved.lock && lockedListSet.size === 0);

  const calculatedPrices: Record<string, number> = {};
  const finalPrices: Record<string, number> = {};
  const priceActions: Record<string, NormalizedPriceActionDetail> = {};
  const anomalies: string[] = [];

  for (const listCode of targetLists) {
    const k = resolved.kMap[listCode] ?? 3.0;
    const existingRaw = existingPrices[listCode];
    const existingPrice =
      existingRaw != null && Number.isFinite(Number(existingRaw)) && Number(existingRaw) > 0
        ? roundTo(Number(existingRaw), 4)
        : null;

    let rawCalculated = effectiveUnitCost > 0 ? effectiveUnitCost * k : 0;

    // Opzione Mantenimento Proporzionale Margine Storico se il vecchio prezzo era superiore al K standard
    if (
      preserveHistoricalMargin &&
      existingPrice != null &&
      previousNetCost != null &&
      previousNetCost > 0 &&
      effectiveUnitCost > previousNetCost
    ) {
      const historicalK = existingPrice / previousNetCost;
      if (historicalK > k) {
        rawCalculated = effectiveUnitCost * historicalK;
      }
    }

    let calculatedPrice =
      listCode === 'ARC' && calculatedPrices.LVE
        ? roundPriceForChannel(calculatedPrices.LVE * 1.22, 'ARC', productMeta.unit)
        : roundPriceForChannel(rawCalculated, listCode, productMeta.unit);

    // Eventuale override manuale esplicito dell'operatore su questo listino
    const hasManualOverride =
      manualOverridePrices != null &&
      manualOverridePrices[listCode] != null &&
      Number.isFinite(Number(manualOverridePrices[listCode])) &&
      Number(manualOverridePrices[listCode]) > 0;

    if (hasManualOverride) {
      calculatedPrice = roundTo(Number(manualOverridePrices![listCode]), 4);
    }

    calculatedPrices[listCode] = calculatedPrice;

    // Modalità 2 (ONLY_STOCK_PR): nessuna modifica ai prezzi
    if (accountingMode === 'ONLY_STOCK_PR') {
      const finalP = existingPrice ?? calculatedPrice;
      finalPrices[listCode] = finalP;
      priceActions[listCode] = {
        listCode,
        action: 'ONLY_STOCK_SKIP',
        statusLabel: STATUS_LABELS.ONLY_STOCK_SKIP,
        existingPrice,
        calculatedPrice,
        finalPrice: finalP,
        deltaAmount: 0,
        deltaPct: 0,
        shouldWriteErp: false,
        reason: 'Modalità Solo Giacenza PR attiva: listini non toccati',
      };
      continue;
    }

    // Livello 1: SKU Price Lock
    const isListLocked =
      !hasManualOverride &&
      Boolean(resolved.lock && (lockAll || lockedListSet.has(listCode) || lockedListSet.has('ALL')));

    // Guardrail 4: Promo Flash attiva blocca i listini Retail
    const isRetailPromoLocked =
      !hasManualOverride &&
      Boolean(productMeta.isFlashPromoLock) &&
      ['LVE', 'ARC', 'VAELK'].includes(listCode);

    if (isListLocked || isRetailPromoLocked) {
      const finalP = existingPrice ?? calculatedPrice;
      finalPrices[listCode] = finalP;
      priceActions[listCode] = {
        listCode,
        action: 'LOCKED',
        statusLabel: STATUS_LABELS.LOCKED,
        existingPrice,
        calculatedPrice,
        finalPrice: finalP,
        deltaAmount: 0,
        deltaPct: 0,
        shouldWriteErp: false,
        reason: isRetailPromoLocked
          ? 'Bloccato da Promo Flash attiva su Retail'
          : `Bloccato da Price Lock SKU (${resolved.lock?.reason || 'blocco manuale'})`,
      };
      continue;
    }

    // REGOLA TASSATIVA SEZIONE 2.3: Se Prezzo Esistente >= Prezzo Calcolato -> NON VA TOCCATO!
    if (
      existingPrice != null &&
      existingPrice >= calculatedPrice &&
      !forceManualDowngrade &&
      !hasManualOverride
    ) {
      finalPrices[listCode] = existingPrice;
      const deltaAmount = roundTo(calculatedPrice - existingPrice, 4);
      const deltaPct = existingPrice > 0 ? roundTo((deltaAmount / existingPrice) * 100, 2) : 0;
      priceActions[listCode] = {
        listCode,
        action: 'SKIP_HIGHER_EXISTING',
        statusLabel: STATUS_LABELS.SKIP_HIGHER_EXISTING,
        existingPrice,
        calculatedPrice,
        finalPrice: existingPrice,
        deltaAmount,
        deltaPct,
        shouldWriteErp: false,
        reason: 'Listino esistente già più alto o uguale — Non toccato',
      };
      continue;
    }

    // Se override manuale più basso ma senza forceManualDowngrade -> proteggi comunque salvo flag
    if (existingPrice != null && calculatedPrice < existingPrice && !forceManualDowngrade) {
      finalPrices[listCode] = existingPrice;
      priceActions[listCode] = {
        listCode,
        action: 'SKIP_HIGHER_EXISTING',
        statusLabel: STATUS_LABELS.SKIP_HIGHER_EXISTING,
        existingPrice,
        calculatedPrice,
        finalPrice: existingPrice,
        deltaAmount: roundTo(calculatedPrice - existingPrice, 4),
        deltaPct: roundTo(((calculatedPrice - existingPrice) / existingPrice) * 100, 2),
        shouldWriteErp: false,
        reason: 'Ribasso bloccato: attiva "Forza ribasso manuale" per confermare un prezzo inferiore',
      };
      continue;
    }

    const candidateFinal = calculatedPrice;
    const deltaAmount = existingPrice != null ? roundTo(candidateFinal - existingPrice, 4) : candidateFinal;
    const deltaPct =
      existingPrice != null && existingPrice > 0
        ? roundTo(((candidateFinal - existingPrice) / existingPrice) * 100, 2)
        : null;

    // Guardrail 2: Scudo Anti-Sottocosto B2B (post sconto max 50%+10% -> × 0.45)
    if (listCode === 'B2B' && effectiveUnitCost > 0) {
      const minSafeNetAfterMaxDiscount = effectiveUnitCost * (1 + resolved.minNetMarginB2b);
      if (candidateFinal * 0.45 <= minSafeNetAfterMaxDiscount) {
        finalPrices[listCode] = candidateFinal;
        anomalies.push('BLOCKED_UNDERCOST');
        priceActions[listCode] = {
          listCode,
          action: 'BLOCKED_UNDERCOST',
          statusLabel: STATUS_LABELS.BLOCKED_UNDERCOST,
          existingPrice,
          calculatedPrice,
          finalPrice: candidateFinal,
          deltaAmount,
          deltaPct,
          shouldWriteErp: false,
          reason: `Rischio sottocosto B2B: €${candidateFinal.toFixed(2)} × 0,45 = €${(
            candidateFinal * 0.45
          ).toFixed(2)} <= costo netto + margine min (€${minSafeNetAfterMaxDiscount.toFixed(2)})`,
        };
        continue;
      }
    }

    // Guardrail 1: Filtro Anti-Rumore su variazioni microscopiche (< €0.05 o < 0.5%) su listino già presente
    if (
      existingPrice != null &&
      !hasManualOverride &&
      (Math.abs(deltaAmount) < 0.05 || (deltaPct != null && Math.abs(deltaPct) < 0.5))
    ) {
      finalPrices[listCode] = existingPrice;
      priceActions[listCode] = {
        listCode,
        action: 'NOISE_SKIP',
        statusLabel: STATUS_LABELS.NOISE_SKIP,
        existingPrice,
        calculatedPrice,
        finalPrice: existingPrice,
        deltaAmount,
        deltaPct,
        shouldWriteErp: false,
        reason: 'Variazione inferiore alla soglia anti-rumore (€0,05 / 0,5%)',
      };
      continue;
    }

    // Guardrail 3: Tetto Sbalzo Anomalo (> ±20% rispetto al listino attuale)
    if (existingPrice != null && deltaPct != null && Math.abs(deltaPct) > 20 && !hasManualOverride) {
      finalPrices[listCode] = candidateFinal;
      if (!anomalies.includes('QUARANTINE_JUMP')) anomalies.push('QUARANTINE_JUMP');
      priceActions[listCode] = {
        listCode,
        action: 'QUARANTINE_JUMP',
        statusLabel: STATUS_LABELS.QUARANTINE_JUMP,
        existingPrice,
        calculatedPrice,
        finalPrice: candidateFinal,
        deltaAmount,
        deltaPct,
        shouldWriteErp: false,
        reason: `Sbalzo prezzo ${deltaPct > 0 ? '+' : ''}${deltaPct.toFixed(1)}% (> 20%) — Richiede approvazione umana`,
      };
      continue;
    }

    // Inserimento o Sostituzione al rialzo (o ribasso manuale esplicitamente forzato)
    const actionType: ZucchettiPriceAction = existingPrice == null ? 'INSERT' : 'UPDATE';
    finalPrices[listCode] = candidateFinal;
    priceActions[listCode] = {
      listCode,
      action: actionType,
      statusLabel: STATUS_LABELS[actionType],
      existingPrice,
      calculatedPrice,
      finalPrice: candidateFinal,
      deltaAmount,
      deltaPct,
      shouldWriteErp: candidateFinal > 0,
      reason:
        actionType === 'INSERT'
          ? 'Listino mancante su articolo — Primo inserimento'
          : forceManualDowngrade && candidateFinal < (existingPrice ?? 0)
            ? 'Ribasso manuale forzato dall’operatore'
            : 'Prezzo calcolato superiore al listino esistente — Da aggiornare',
    };
  }

  // Guardrail 5: Coerenza B2B vs Retail imponibile (ARC / 1.22)
  if (finalPrices.B2B > 0 && finalPrices.ARC > 0) {
    const retailNet = roundTo(finalPrices.ARC / 1.22, 2);
    if (finalPrices.B2B > retailNet + 0.02) {
      anomalies.push('B2B_EXCEEDS_RETAIL_NET');
    }
  }

  // Determinazione stato primario della riga (focus su B2B e guardrail bloccanti)
  const actionValues = Object.values(priceActions);
  let primaryStatus: string = 'SKIP_HIGHER_EXISTING';
  if (actionValues.some((a) => a.action === 'BLOCKED_UNDERCOST')) {
    primaryStatus = 'BLOCKED_UNDERCOST';
  } else if (actionValues.some((a) => a.action === 'QUARANTINE_JUMP')) {
    primaryStatus = 'QUARANTINE_JUMP';
  } else if (priceActions.B2B?.action === 'LOCKED') {
    primaryStatus = 'LOCKED';
  } else if (accountingMode === 'ONLY_STOCK_PR') {
    primaryStatus = 'ONLY_STOCK_SKIP';
  } else if (priceActions.B2B?.action === 'INSERT') {
    primaryStatus = 'INSERT';
  } else if (priceActions.B2B?.action === 'UPDATE' || actionValues.some((a) => a.action === 'UPDATE')) {
    primaryStatus = 'UPDATE';
  } else if (actionValues.some((a) => a.action === 'INSERT')) {
    primaryStatus = 'INSERT';
  } else if (priceActions.B2B?.action === 'NOISE_SKIP') {
    primaryStatus = 'NOISE_SKIP';
  } else {
    primaryStatus = 'SKIP_HIGHER_EXISTING';
  }

  return {
    ruleApplied: resolved.rule,
    lock: resolved.lock,
    isLocked: Boolean(resolved.lock),
    existingPrices: {
      B2B: existingPrices.B2B ?? null,
      LVE: existingPrices.LVE ?? null,
      ARC: existingPrices.ARC ?? null,
      VAELK: existingPrices.VAELK ?? null,
      SRAP: existingPrices.SRAP ?? null,
      isi: existingPrices.isi ?? null,
    },
    calculatedPrices,
    finalPrices,
    priceActions,
    status: primaryStatus,
    primaryAction: primaryStatus,
    statusLabel: STATUS_LABELS[primaryStatus] || primaryStatus,
    anomalies,
    shouldWriteErp: actionValues.some((a) => a.shouldWriteErp),
  };
}

// ============================================================================
// Helper Ricalcolo Completo Righe Documento Fornitore (DDT / Fattura)
// ============================================================================

async function recalculateAndPersistDocumentRows(documentId: string) {
  const doc = await prisma.inboundSupplierDocument.findUnique({
    where: { id: documentId },
    include: {
      rows: { orderBy: { lineNumber: 'asc' } },
    },
  });

  if (!doc) return null;

  await ensureOfficialRegistrySeeded();

  const matchedSkus = Array.from(
    new Set(
      doc.rows
        .map((r) => (r.zucchettiSku ? String(r.zucchettiSku).trim() : ''))
        .filter((s) => s.length > 0)
    )
  );

  const [rules, locks, dbProducts, elmarkProducts] = await Promise.all([
    prisma.zucchettiPriceListRule.findMany({ where: { isActive: true } }),
    prisma.zucchettiSkuPriceLock.findMany({ where: { isActive: true } }),
    matchedSkus.length > 0
      ? prisma.product.findMany({
          where: { sku: { in: matchedSkus } },
          select: {
            id: true,
            sku: true,
            title: true,
            originalName: true,
            brand: true,
            productGroup: true,
            family: true,
            category: true,
            unit: true,
            unit2: true,
            unitMultiplier: true,
            price: true,
            priceB2b: true,
            stock: true,
            rawStock: true,
            stockEk: true,
            isFlashPromoLock: true,
          },
        })
      : Promise.resolve([]),
    matchedSkus.length > 0
      ? prisma.elmarkProcessedProduct.findMany({
          where: { OR: [{ sku: { in: matchedSkus } }, { elmarkCode: { in: matchedSkus } }] },
          select: {
            sku: true,
            elmarkCode: true,
            brand: true,
            productGroup: true,
            family: true,
            category: true,
            unit: true,
            unitMultiplier: true,
            purchasePrice: true,
            lastSyncedPurchasePrice: true,
            lastSyncedPrice: true,
            isFlashPromoLock: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const productBySku = new Map<string, any>();
  for (const p of dbProducts) {
    productBySku.set(p.sku.trim().toUpperCase(), p);
  }
  const elmarkBySku = new Map<string, any>();
  for (const ep of elmarkProducts) {
    if (ep.sku) elmarkBySku.set(ep.sku.trim().toUpperCase(), ep);
    if (ep.elmarkCode) elmarkBySku.set(ep.elmarkCode.trim().toUpperCase(), ep);
  }

  // Totale merce imponibile per ripartizione pro-quota spese di trasporto
  const totalMerchandiseValue = doc.rows.reduce((sum, r) => {
    const lineVal = Math.max(0, Number(r.netUnitCost || 0) * Number(r.quantityRaw || 0));
    return sum + lineVal;
  }, 0);

  const freightToAllocate =
    doc.allocateFreightProRata && Number(doc.freightCost || 0) > 0 ? Number(doc.freightCost) : 0;

  const updates = doc.rows.map((row) => {
    const packMult = Math.max(0.0001, Number(row.packMultiplier || 1));
    const qtyRaw = Math.max(0, Number(row.quantityRaw || 0));
    const quantityNormalized = roundTo(qtyRaw * packMult, 4);

    // Costo netto unitario per unità Zucchetti (diviso per packMultiplier se bolla a confezione!)
    const baseNormalizedUnitCost = roundTo(Math.max(0, Number(row.netUnitCost || 0)) / packMult, 5);

    const lineValue = Math.max(0, Number(row.netUnitCost || 0) * qtyRaw);
    const allocatedFreightLine =
      freightToAllocate > 0 && totalMerchandiseValue > 0
        ? (lineValue / totalMerchandiseValue) * freightToAllocate
        : 0;
    const allocatedFreightUnit =
      quantityNormalized > 0 ? roundTo(allocatedFreightLine / quantityNormalized, 5) : 0;

    const invoiceEffectiveUnitCost = roundTo(baseNormalizedUnitCost + allocatedFreightUnit, 5);

    const matchedSkuClean = row.zucchettiSku ? String(row.zucchettiSku).trim() : '';
    if (!matchedSkuClean) {
      return prisma.inboundSupplierDocumentRow.update({
        where: { id: row.id },
        data: {
          packMultiplier: packMult,
          quantityNormalized,
          allocatedFreightUnit,
          effectiveUnitCost: invoiceEffectiveUnitCost,
          rowStatus: 'UNMATCHED',
        },
      });
    }

    const prod = productBySku.get(matchedSkuClean.toUpperCase()) || null;
    const ep = elmarkBySku.get(matchedSkuClean.toUpperCase()) || null;
    const prodPackDivisor = getProductPackDivisor(prod);

    const normalizedProdB2b =
      prod?.priceB2b && prod.priceB2b > 0
        ? roundTo(Number(prod.priceB2b) / prodPackDivisor, 5)
        : null;
    const normalizedProdArc =
      prod?.price && prod.price > 0 ? roundTo(Number(prod.price) / prodPackDivisor, 5) : null;

    const prevKnownCost =
      ep?.lastSyncedPurchasePrice ??
      ep?.purchasePrice ??
      (normalizedProdB2b != null && normalizedProdB2b > 0
        ? roundTo(normalizedProdB2b / 3.0, 4)
        : null);

    // Scelta Costo Base: LAST_COST vs WEIGHTED_AVG con giacenza attuale PR
    let effectiveUnitCost = invoiceEffectiveUnitCost;
    if (
      doc.costBasisMode === 'WEIGHTED_AVG' &&
      prod &&
      Number(prod.rawStock || 0) > 0 &&
      prevKnownCost != null &&
      prevKnownCost > 0 &&
      quantityNormalized > 0
    ) {
      const currentStock = Math.max(0, Number(prod.rawStock));
      effectiveUnitCost = roundTo(
        (currentStock * prevKnownCost + quantityNormalized * invoiceEffectiveUnitCost) /
          (currentStock + quantityNormalized),
        5
      );
    }

    const existingArc = normalizedProdArc;
    const existingB2b = normalizedProdB2b;
    const existingLve =
      existingArc != null ? roundTo(existingArc / 1.22, existingArc < 1 ? 4 : 2) : null;
    const prevExistingJson = (row.existingPricesJson as Record<string, any> | null) || {};

    const existingPrices = {
      B2B: existingB2b ?? prevExistingJson.B2B ?? null,
      LVE: existingLve ?? prevExistingJson.LVE ?? null,
      ARC: existingArc ?? prevExistingJson.ARC ?? null,
      VAELK: (ep?.lastSyncedPrice && ep.lastSyncedPrice > 0 ? Number(ep.lastSyncedPrice) : null) ?? prevExistingJson.VAELK ?? null,
      SRAP: prevExistingJson.SRAP ?? null,
      isi: prevExistingJson.isi ?? null,
    };

    const sim = evaluateProductPricingSimulation({
      sku: matchedSkuClean,
      effectiveUnitCost,
      previousNetCost: prevKnownCost,
      existingPrices,
      productMeta: {
        groupCode: prod?.productGroup ?? ep?.productGroup ?? null,
        familyCode: prod?.family ?? ep?.family ?? null,
        categoryCode: prod?.category ?? ep?.category ?? null,
        brandCode: prod?.brand ?? ep?.brand ?? null,
        unit: prod?.unit ?? ep?.unit ?? row.unitRaw ?? null,
        isFlashPromoLock: Boolean(prod?.isFlashPromoLock || ep?.isFlashPromoLock),
      },
      rules,
      locks,
      preserveHistoricalMargin: doc.preserveHistoricalMargin,
      forceManualDowngrade: row.forceManualDowngrade,
      manualOverridePrices: (row.manualOverridePricesJson as Record<string, number> | null) || null,
      accountingMode: doc.accountingMode,
    });

    let rowStatus = 'MATCHED';
    if (sim.status === 'BLOCKED_UNDERCOST') {
      rowStatus = 'BLOCKED_UNDERCOST';
    } else if (sim.status === 'QUARANTINE_JUMP') {
      rowStatus = 'QUARANTINE';
    } else if (sim.status === 'LOCKED') {
      rowStatus = 'LOCKED';
    } else if (sim.status === 'SKIP_HIGHER_EXISTING') {
      rowStatus = 'SKIP_HIGHER_EXISTING';
    } else if (sim.status === 'UPDATE' || sim.status === 'INSERT') {
      rowStatus = 'READY_UPGRADE';
    }

    return prisma.inboundSupplierDocumentRow.update({
      where: { id: row.id },
      data: {
        packMultiplier: packMult,
        quantityNormalized,
        allocatedFreightUnit,
        effectiveUnitCost,
        existingPricesJson: sim.existingPrices as any,
        calculatedPricesJson: {
          ...sim.calculatedPrices,
          _ruleApplied: sim.ruleApplied,
        } as any,
        priceActionsJson: sim.priceActions as any,
        rowStatus,
      },
    });
  });

  await prisma.$transaction(updates);

  const refreshed = await prisma.inboundSupplierDocument.findUnique({
    where: { id: documentId },
    include: {
      rows: { orderBy: { lineNumber: 'asc' } },
    },
  });

  if (!refreshed) return null;

  // Aggiorna status testata se ancora in fase di preparazione (non sovrascrive QUEUED/APPLIED*)
  if (['DRAFT', 'READY', 'QUARANTINE'].includes(refreshed.status)) {
    const hasUnmatched = refreshed.rows.some((r) => !r.zucchettiSku || r.rowStatus === 'UNMATCHED');
    const hasQuarantineOrUndercost = refreshed.rows.some((r) =>
      ['QUARANTINE', 'BLOCKED_UNDERCOST'].includes(r.rowStatus)
    );
    const nextDocStatus = hasUnmatched
      ? 'DRAFT'
      : hasQuarantineOrUndercost
        ? 'QUARANTINE'
        : 'READY';

    if (nextDocStatus !== refreshed.status) {
      await prisma.inboundSupplierDocument.update({
        where: { id: documentId },
        data: { status: nextDocStatus },
      });
      refreshed.status = nextDocStatus;
    }
  }

  return formatDocumentDetailResponse(refreshed);
}

async function formatDocumentDetailResponse(doc: any) {
  const matchedSkus = Array.from(
    new Set(
      (doc.rows || [])
        .map((r: any) => (r.zucchettiSku ? String(r.zucchettiSku).trim() : ''))
        .filter(Boolean)
    )
  ) as string[];

  const products =
    matchedSkus.length > 0
      ? await prisma.product.findMany({
          where: { sku: { in: matchedSkus } },
          select: {
            sku: true,
            title: true,
            originalName: true,
            unit: true,
            unit2: true,
            unitMultiplier: true,
            stock: true,
            rawStock: true,
            priceB2b: true,
            price: true,
            productGroup: true,
            family: true,
            category: true,
            brand: true,
          },
        })
      : [];

  const prodMap = new Map(products.map((p) => [p.sku.trim().toUpperCase(), p]));

  const matchedDdtDocs =
    Array.isArray(doc.matchedDdtDocIds) && doc.matchedDdtDocIds.length > 0
      ? await prisma.inboundSupplierDocument.findMany({
          where: { id: { in: doc.matchedDdtDocIds } },
          select: {
            id: true,
            docNumber: true,
            docDate: true,
            supplierName: true,
            status: true,
            erpSerialNumber: true,
          },
        })
      : [];

  let matchedRowsCount = 0;
  let unmatchedRowsCount = 0;
  let quarantineRowsCount = 0;
  let blockedUndercostCount = 0;
  let upgradeRowsCount = 0;
  let skipHigherRowsCount = 0;

  const enrichedRows = (doc.rows || []).map((r: any) => {
    const prod = r.zucchettiSku ? prodMap.get(String(r.zucchettiSku).trim().toUpperCase()) : null;
    const actions = (r.priceActionsJson as Record<string, any> | null) || {};
    const b2bAction = actions.B2B?.action || r.rowStatus;
    const calcJson = (r.calculatedPricesJson as Record<string, any> | null) || {};
    const ruleApplied = calcJson._ruleApplied || null;
    const suggestions = Array.isArray(calcJson._suggestions) ? calcJson._suggestions : [];

    if (!r.zucchettiSku || r.rowStatus === 'UNMATCHED') {
      unmatchedRowsCount++;
    } else {
      matchedRowsCount++;
      if (r.rowStatus === 'QUARANTINE' || b2bAction === 'QUARANTINE_JUMP') quarantineRowsCount++;
      else if (r.rowStatus === 'BLOCKED_UNDERCOST' || b2bAction === 'BLOCKED_UNDERCOST')
        blockedUndercostCount++;
      else if (r.rowStatus === 'READY_UPGRADE' || ['UPDATE', 'INSERT'].includes(b2bAction))
        upgradeRowsCount++;
      else if (r.rowStatus === 'SKIP_HIGHER_EXISTING' || b2bAction === 'SKIP_HIGHER_EXISTING')
        skipHigherRowsCount++;
    }

    const statusKey = !r.zucchettiSku ? 'UNMATCHED' : b2bAction || r.rowStatus;

    return {
      ...r,
      productTitle: prod?.title || prod?.originalName || null,
      zucchettiUnit: prod?.unit || null,
      zucchettiUnit2: prod?.unit2 || null,
      zucchettiArmoltip: prod?.unitMultiplier || 1,
      currentStockPr: prod?.stock ?? 0,
      ruleApplied,
      suggestions,
      status: statusKey,
      statusLabel: STATUS_LABELS[statusKey] || STATUS_LABELS[r.rowStatus] || r.rowStatus,
    };
  });

  const antiDoubleLoadDetected =
    doc.docType === 'INVOICE_DEFERRED' ||
    (Array.isArray(doc.matchedDdtDocIds) && doc.matchedDdtDocIds.length > 0);

  const summary = {
    totalRows: enrichedRows.length,
    matchedRowsCount,
    unmatchedRowsCount,
    quarantineRowsCount,
    blockedUndercostCount,
    upgradeRowsCount,
    skipHigherRowsCount,
    canConfirm: matchedRowsCount > 0,
  };

  return {
    document: {
      ...doc,
      rows: enrichedRows,
    },
    summary,
    antiDoubleLoadDetected,
    matchedDdtDocs,
  };
}

// ============================================================================
// Registrazione Rotte Fastify: /api/admin/zucchetti-listini/*
// ============================================================================

export async function adminZucchettiListiniRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  // --------------------------------------------------------------------------
  // 1. GET /api/admin/zucchetti-listini/overview
  // --------------------------------------------------------------------------
  fastify.get('/api/admin/zucchetti-listini/overview', async (_request, reply) => {
    try {
      await ensureOfficialRegistrySeeded();

      const [
        allRules,
        lockedSkusCount,
        supplierMapsCount,
        pendingDocsCount,
        quarantineRowsCount,
        productTaxonomyGroups,
      ] = await Promise.all([
        prisma.zucchettiPriceListRule.findMany({
          orderBy: [{ priority: 'desc' }, { kB2b: 'desc' }],
        }),
        prisma.zucchettiSkuPriceLock.count({ where: { isActive: true } }),
        prisma.supplierProductMap.count(),
        prisma.inboundSupplierDocument.count({
          where: { status: { in: ['DRAFT', 'READY', 'QUEUED', 'QUARANTINE', 'PROCESSING'] } },
        }),
        prisma.inboundSupplierDocumentRow.count({
          where: { rowStatus: { in: ['QUARANTINE', 'BLOCKED_UNDERCOST'] } },
        }),
        prisma.product.groupBy({
          by: ['productGroup', 'family', 'category'],
          _count: { _all: true },
        }),
      ]);

      const activeRules = allRules.filter((r) => r.isActive);
      const higherRules = activeRules.filter((r) => Number(r.kB2b) > 3.0001);

      const unmapped = computeUnmappedCategories(productTaxonomyGroups, activeRules);

      const tier350Rules = higherRules.filter((r) => Math.abs(Number(r.kB2b) - 3.5) < 0.05);
      const tier320Rules = higherRules.filter((r) => Math.abs(Number(r.kB2b) - 3.2) < 0.05);
      const otherHigherRules = higherRules.filter(
        (r) => Math.abs(Number(r.kB2b) - 3.5) >= 0.05 && Math.abs(Number(r.kB2b) - 3.2) >= 0.05
      );

      const extractRuleCodes = (arr: any[]) =>
        Array.from(
          new Set(
            arr
              .map((r) =>
                r.scopeType === 'EXACT_PATH'
                  ? [r.groupCode, r.familyCode, r.categoryCode].filter(Boolean).join(' > ')
                  : r.categoryCode || r.familyCode || r.groupCode || r.name
              )
              .filter(Boolean)
          )
        );

      const approvedHigherCategoriesSummary = [
        {
          tier: 'B2B_350',
          label: 'Rincaro B2B × 3,50 (+250% · Classe 250)',
          kB2b: 3.5,
          zucchettiClassCode: '250',
          rulesCount: tier350Rules.length,
          categories: extractRuleCodes(tier350Rules),
        },
        {
          tier: 'B2B_320',
          label: 'Rincaro B2B × 3,20 (+220% · Classe 220)',
          kB2b: 3.2,
          zucchettiClassCode: '220',
          rulesCount: tier320Rules.length,
          categories: extractRuleCodes(tier320Rules),
        },
        ...(otherHigherRules.length > 0
          ? [
              {
                tier: 'B2B_CUSTOM_HIGHER',
                label: 'Altri Rincari Personalizzati (> × 3,00)',
                kB2b: Number(otherHigherRules[0].kB2b),
                zucchettiClassCode: otherHigherRules[0].zucchettiClassCode || null,
                rulesCount: otherHigherRules.length,
                categories: extractRuleCodes(otherHigherRules),
              },
            ]
          : []),
      ];

      return reply.status(200).send({
        totalRules: allRules.length,
        activeRulesCount: activeRules.length,
        higherMarkupRulesCount: higherRules.length,
        lockedSkusCount,
        supplierMapsCount,
        pendingDocsCount,
        quarantineRowsCount,
        unmappedCategoriesCount: unmapped.length,
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
        approvedHigherCategoriesSummary,
      });
    } catch (error: any) {
      log.error('Errore GET /overview zucchetti-listini', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore caricamento overview' });
    }
  });

  // --------------------------------------------------------------------------
  // 2. GET /api/admin/zucchetti-listini/registry
  // --------------------------------------------------------------------------
  fastify.get('/api/admin/zucchetti-listini/registry', async (_request, reply) => {
    try {
      await ensureOfficialRegistrySeeded();

      const [rules, locks, productCombos, groups, prodCategories, families, homCategories, brands] =
        await Promise.all([
          prisma.zucchettiPriceListRule.findMany({
            orderBy: [{ priority: 'desc' }, { kB2b: 'desc' }, { name: 'asc' }],
          }),
          prisma.zucchettiSkuPriceLock.findMany({
            orderBy: { updatedAt: 'desc' },
          }),
          prisma.product.groupBy({
            by: ['productGroup', 'family', 'category'],
            _count: { _all: true },
          }),
          prisma.productGroup.findMany({ orderBy: { code: 'asc' } }),
          prisma.productCategory.findMany({ orderBy: { code: 'asc' } }),
          prisma.family.findMany({ orderBy: { code: 'asc' } }),
          prisma.homogeneousCategory.findMany({ orderBy: { code: 'asc' } }),
          prisma.brand.findMany({ orderBy: { code: 'asc' } }),
        ]);

      const groupNameMap = new Map<string, string>();
      for (const g of prodCategories) groupNameMap.set(g.code.toUpperCase(), g.name);
      for (const g of groups) groupNameMap.set(g.code.toUpperCase(), g.name);
      const familyNameMap = new Map<string, string>(
        families.map((f) => [f.code.toUpperCase(), f.name])
      );
      const categoryNameMap = new Map<string, string>(
        homCategories.map((c) => [c.code.toUpperCase(), c.name])
      );

      const rawUnmapped = computeUnmappedCategories(
        productCombos,
        rules.filter((r) => r.isActive)
      );

      const unmappedCategories = rawUnmapped.map((item) => ({
        ...item,
        groupName: item.groupCode ? groupNameMap.get(item.groupCode) || item.groupCode : null,
        familyName: item.familyCode ? familyNameMap.get(item.familyCode) || item.familyCode : null,
        categoryName: item.categoryCode
          ? categoryNameMap.get(item.categoryCode) || item.categoryCode
          : null,
        pathLabel: [item.groupCode, item.familyCode, item.categoryCode].filter(Boolean).join(' > '),
      }));

      const mergedGroups = Array.from(groupNameMap.entries())
        .map(([code, name]) => ({ code, name }))
        .sort((a, b) => a.code.localeCompare(b.code));

      return reply.status(200).send({
        rules,
        locks,
        unmappedCategories,
        taxonomy: {
          groups: mergedGroups,
          families,
          categories: homCategories,
          brands,
        },
      });
    } catch (error: any) {
      log.error('Errore GET /registry zucchetti-listini', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore caricamento registro' });
    }
  });

  // --------------------------------------------------------------------------
  // 3. CRUD Registro Ricarichi + Reseed Ufficiale
  // --------------------------------------------------------------------------
  fastify.post('/api/admin/zucchetti-listini/registry', async (request, reply) => {
    try {
      const body = (request.body || {}) as Record<string, any>;
      const scopeType = String(body.scopeType || 'CATEGORY_CODE').trim().toUpperCase();
      if (!VALID_SCOPE_TYPES.has(scopeType)) {
        return reply.status(400).send({ error: `scopeType non valido: ${scopeType}` });
      }

      const name = String(body.name || '').trim();
      if (!name) {
        return reply.status(400).send({ error: 'Il campo name della regola è obbligatorio' });
      }

      const kB2b = parseNumberParam(body.kB2b, 3.0);
      const kLve = parseNumberParam(body.kLve, 3.0);
      const kArc =
        body.kArc != null && body.kArc !== ''
          ? parseNumberParam(body.kArc, roundTo(kLve * 1.22, 2))
          : roundTo(kLve * 1.22, 2);

      const priority =
        body.priority != null && body.priority !== ''
          ? Math.round(parseNumberParam(body.priority, DEFAULT_PRIORITY_BY_SCOPE[scopeType] ?? 100))
          : DEFAULT_PRIORITY_BY_SCOPE[scopeType] ?? 100;

      const rule = await prisma.zucchettiPriceListRule.create({
        data: {
          name,
          scopeType,
          groupCode: normalizeCode(body.groupCode),
          familyCode: normalizeCode(body.familyCode),
          categoryCode: normalizeCode(body.categoryCode),
          brandCode: normalizeCode(body.brandCode),
          supplierCode: normalizeCode(body.supplierCode),
          zucchettiClassCode: body.zucchettiClassCode
            ? String(body.zucchettiClassCode).trim()
            : String(Math.round((kB2b - 1) * 100)),
          kB2b,
          kLve,
          kArc,
          kSrap: parseNumberParam(body.kSrap, 1.5),
          kVaelk: parseNumberParam(body.kVaelk, 3.5),
          kIsi: parseNumberParam(body.kIsi, 1.2),
          kNous: parseNumberParam(body.kNous, 3.3),
          kLispr: parseNumberParam(body.kLispr, 5.0),
          minNetMarginB2b: parseNumberParam(body.minNetMarginB2b, 0.1),
          priority,
          isActive: body.isActive !== undefined ? parseBooleanParam(body.isActive, true) : true,
          notes: body.notes ? String(body.notes).trim() : null,
        },
      });

      if (parseBooleanParam(body.syncArcodric, false)) {
        const payload: ZucchettiSyncRegistryArcodricPayload = {
          action: ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC,
          ruleIds: [rule.id],
          triggeredBy: getCallerUsername(request),
        };
        await zucchettiListiniQueue.add(ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC, payload);
      }

      return reply.status(200).send({ success: true, rule });
    } catch (error: any) {
      log.error('Errore POST /registry', { error: error?.message || String(error), module: LOG_MODULE });
      return reply.status(500).send({ error: error?.message || 'Errore creazione regola' });
    }
  });

  fastify.put('/api/admin/zucchetti-listini/registry/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body || {}) as Record<string, any>;

      const existing = await prisma.zucchettiPriceListRule.findUnique({ where: { id } });
      if (!existing) {
        return reply.status(404).send({ error: 'Regola non trovata' });
      }

      const nextScope = body.scopeType
        ? String(body.scopeType).trim().toUpperCase()
        : existing.scopeType;
      if (!VALID_SCOPE_TYPES.has(nextScope)) {
        return reply.status(400).send({ error: `scopeType non valido: ${nextScope}` });
      }

      const nextKLve =
        body.kLve !== undefined ? parseNumberParam(body.kLve, existing.kLve) : existing.kLve;
      const nextKB2b =
        body.kB2b !== undefined ? parseNumberParam(body.kB2b, existing.kB2b) : existing.kB2b;

      const rule = await prisma.zucchettiPriceListRule.update({
        where: { id },
        data: {
          name: body.name !== undefined ? String(body.name).trim() : existing.name,
          scopeType: nextScope,
          groupCode: body.groupCode !== undefined ? normalizeCode(body.groupCode) : existing.groupCode,
          familyCode:
            body.familyCode !== undefined ? normalizeCode(body.familyCode) : existing.familyCode,
          categoryCode:
            body.categoryCode !== undefined
              ? normalizeCode(body.categoryCode)
              : existing.categoryCode,
          brandCode: body.brandCode !== undefined ? normalizeCode(body.brandCode) : existing.brandCode,
          supplierCode:
            body.supplierCode !== undefined
              ? normalizeCode(body.supplierCode)
              : existing.supplierCode,
          zucchettiClassCode:
            body.zucchettiClassCode !== undefined
              ? body.zucchettiClassCode
                ? String(body.zucchettiClassCode).trim()
                : null
              : existing.zucchettiClassCode,
          kB2b: nextKB2b,
          kLve: nextKLve,
          kArc:
            body.kArc !== undefined
              ? body.kArc != null && body.kArc !== ''
                ? parseNumberParam(body.kArc, roundTo(nextKLve * 1.22, 2))
                : roundTo(nextKLve * 1.22, 2)
              : roundTo(nextKLve * 1.22, 2),
          kSrap:
            body.kSrap !== undefined ? parseNumberParam(body.kSrap, existing.kSrap) : existing.kSrap,
          kVaelk:
            body.kVaelk !== undefined
              ? parseNumberParam(body.kVaelk, existing.kVaelk)
              : existing.kVaelk,
          kIsi: body.kIsi !== undefined ? parseNumberParam(body.kIsi, existing.kIsi) : existing.kIsi,
          kNous:
            body.kNous !== undefined ? parseNumberParam(body.kNous, existing.kNous) : existing.kNous,
          kLispr:
            body.kLispr !== undefined
              ? parseNumberParam(body.kLispr, existing.kLispr)
              : existing.kLispr,
          minNetMarginB2b:
            body.minNetMarginB2b !== undefined
              ? parseNumberParam(body.minNetMarginB2b, existing.minNetMarginB2b)
              : existing.minNetMarginB2b,
          priority:
            body.priority !== undefined
              ? Math.round(parseNumberParam(body.priority, existing.priority))
              : existing.priority,
          isActive:
            body.isActive !== undefined
              ? parseBooleanParam(body.isActive, existing.isActive)
              : existing.isActive,
          notes:
            body.notes !== undefined
              ? body.notes
                ? String(body.notes).trim()
                : null
              : existing.notes,
        },
      });

      if (parseBooleanParam(body.syncArcodric, false)) {
        const payload: ZucchettiSyncRegistryArcodricPayload = {
          action: ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC,
          ruleIds: [rule.id],
          triggeredBy: getCallerUsername(request),
        };
        await zucchettiListiniQueue.add(ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC, payload);
      }

      return reply.status(200).send({ success: true, rule });
    } catch (error: any) {
      log.error('Errore PUT /registry/:id', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore aggiornamento regola' });
    }
  });

  fastify.delete('/api/admin/zucchetti-listini/registry/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      await prisma.zucchettiPriceListRule.delete({ where: { id } });
      return reply.status(200).send({ success: true, deletedId: id });
    } catch (error: any) {
      log.error('Errore DELETE /registry/:id', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore eliminazione regola' });
    }
  });

  fastify.post('/api/admin/zucchetti-listini/registry/reseed', async (_request, reply) => {
    try {
      const seedRes: any = await seedOfficialMarkupRegistry(prisma as any);
      const rules = await prisma.zucchettiPriceListRule.findMany({
        orderBy: [{ priority: 'desc' }, { kB2b: 'desc' }, { name: 'asc' }],
      });
      return reply.status(200).send({
        success: true,
        seededCount:
          typeof seedRes === 'number'
            ? seedRes
            : Number(
                seedRes?.totalOfficialRules ??
                  seedRes?.totalActiveInDb ??
                  seedRes?.totalRules ??
                  seedRes?.count ??
                  rules.length
              ),
        rules,
      });
    } catch (error: any) {
      log.error('Errore POST /registry/reseed', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore ripristino regole ufficiali' });
    }
  });

  fastify.post('/api/admin/zucchetti-listini/registry/sync-arcodric', async (request, reply) => {
    try {
      const body = (request.body || {}) as { ruleIds?: string[]; targetSandbox?: boolean };
      const payload: ZucchettiSyncRegistryArcodricPayload = {
        action: ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC,
        ruleIds: Array.isArray(body.ruleIds) ? body.ruleIds : undefined,
        targetSandbox: parseBooleanParam(body.targetSandbox, false),
        triggeredBy: getCallerUsername(request),
      };
      const job = await zucchettiListiniQueue.add(
        ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC,
        payload
      );
      return reply.status(200).send({
        success: true,
        jobId: String(job.id),
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
      });
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message || 'Errore accodamento sync ARCODRIC' });
    }
  });

  // --------------------------------------------------------------------------
  // 4. Price Locks per singolo SKU
  // --------------------------------------------------------------------------
  fastify.post('/api/admin/zucchetti-listini/locks', async (request, reply) => {
    try {
      const body = (request.body || {}) as {
        sku?: string;
        lockedLists?: string[];
        reason?: string;
        isActive?: boolean;
      };
      const sku = String(body.sku || '').trim();
      if (!sku) {
        return reply.status(400).send({ error: 'SKU obbligatorio per creare un Price Lock' });
      }

      const lockedLists =
        Array.isArray(body.lockedLists) && body.lockedLists.length > 0
          ? body.lockedLists.map((l) => String(l).trim()).filter(Boolean)
          : ['B2B', 'LVE', 'ARC', 'VAELK'];

      const lock = await prisma.zucchettiSkuPriceLock.upsert({
        where: { sku },
        create: {
          sku,
          lockedLists,
          reason: body.reason ? String(body.reason).trim() : 'Blocco manuale prezzo da Archelia OS',
          lockedBy: getCallerUsername(request),
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : true,
        },
        update: {
          lockedLists,
          reason: body.reason ? String(body.reason).trim() : 'Blocco manuale prezzo da Archelia OS',
          lockedBy: getCallerUsername(request),
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : true,
        },
      });

      return reply.status(200).send({ success: true, lock });
    } catch (error: any) {
      log.error('Errore POST /locks', { error: error?.message || String(error), module: LOG_MODULE });
      return reply.status(500).send({ error: error?.message || 'Errore salvataggio Price Lock' });
    }
  });

  fastify.delete('/api/admin/zucchetti-listini/locks/:sku', async (request, reply) => {
    try {
      const rawSku = (request.params as { sku: string }).sku;
      const sku = decodeURIComponent(rawSku || '').trim();
      await prisma.zucchettiSkuPriceLock.deleteMany({
        where: { sku: { equals: sku, mode: 'insensitive' } },
      });
      return reply.status(200).send({ success: true, sku });
    } catch (error: any) {
      log.error('Errore DELETE /locks/:sku', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore rimozione Price Lock' });
    }
  });

  // --------------------------------------------------------------------------
  // 5. POST /api/admin/zucchetti-listini/elmark/simulate
  // --------------------------------------------------------------------------
  fastify.post('/api/admin/zucchetti-listini/elmark/simulate', async (request, reply) => {
    try {
      await ensureOfficialRegistrySeeded();

      const body = (request.body || {}) as {
        groupCode?: string;
        familyCode?: string;
        categoryCode?: string;
        brand?: string;
        search?: string;
        onlyAnomalies?: boolean;
        onlyUpgrades?: boolean;
        limit?: number;
      };

      const groupCode = normalizeCode(body.groupCode);
      const familyCode = normalizeCode(body.familyCode);
      const categoryCode = normalizeCode(body.categoryCode);
      const brand = normalizeCode(body.brand);
      const search = String(body.search || '').trim();
      const onlyAnomalies = parseBooleanParam(body.onlyAnomalies, false);
      const onlyUpgrades = parseBooleanParam(body.onlyUpgrades, false);
      const limit = Math.min(500, Math.max(1, Math.round(parseNumberParam(body.limit, 120))));

      const productWhere: any = {};
      if (groupCode) productWhere.productGroup = groupCode;
      if (familyCode) productWhere.family = familyCode;
      if (categoryCode) productWhere.category = categoryCode;
      if (brand) productWhere.brand = brand;
      if (search) {
        productWhere.OR = [
          { sku: { contains: search, mode: 'insensitive' } },
          { title: { contains: search, mode: 'insensitive' } },
          { originalName: { contains: search, mode: 'insensitive' } },
        ];
      }

      const [rules, locks, products, elmarkRecords] = await Promise.all([
        prisma.zucchettiPriceListRule.findMany({ where: { isActive: true } }),
        prisma.zucchettiSkuPriceLock.findMany({ where: { isActive: true } }),
        prisma.product.findMany({
          where: productWhere,
          select: {
            id: true,
            sku: true,
            zucchettiCode: true,
            title: true,
            originalName: true,
            brand: true,
            productGroup: true,
            family: true,
            category: true,
            unit: true,
            unit2: true,
            unitMultiplier: true,
            price: true,
            priceB2b: true,
            stock: true,
            stockEk: true,
            isFlashPromoLock: true,
          },
          orderBy: { sku: 'asc' },
          take: 20000,
        }),
        prisma.elmarkProcessedProduct.findMany({
          where: {
            ...(groupCode ? { productGroup: groupCode } : {}),
            ...(familyCode ? { family: familyCode } : {}),
            ...(categoryCode ? { category: categoryCode } : {}),
          },
          select: {
            id: true,
            sku: true,
            elmarkCode: true,
            title: true,
            originalName: true,
            brand: true,
            productGroup: true,
            family: true,
            category: true,
            unit: true,
            unit2: true,
            unitMultiplier: true,
            price: true,
            purchasePrice: true,
            lastSyncedPrice: true,
            lastSyncedPurchasePrice: true,
            discountPct: true,
            discgroup: true,
            stock: true,
            stockEk: true,
            isFlashPromoLock: true,
          },
          take: 20000,
        }),
      ]);

      const elmarkMap = new Map<string, any>();
      for (const ep of elmarkRecords) {
        if (ep.sku) elmarkMap.set(ep.sku.trim().toUpperCase(), ep);
        if (ep.elmarkCode) elmarkMap.set(ep.elmarkCode.trim().toUpperCase(), ep);
      }

      // Usa simulateCatalogPricingBatch di @archelia/zucchetti se disponibile, normalizzando l'output per UI
      const pkgSimulate = (zucchettiPkg as any).simulateCatalogPricingBatch;
      let rawSimulatedRows: any[] | null = null;
      let pkgSummary: Record<string, any> | null = null;

      if (typeof pkgSimulate === 'function') {
        try {
          const pkgRes = await pkgSimulate({
            products,
            elmarkProducts: elmarkRecords,
            rules,
            locks,
            groupCode: groupCode ?? undefined,
            familyCode: familyCode ?? undefined,
            categoryCode: categoryCode ?? undefined,
            brand: brand ?? undefined,
            search: search || undefined,
            onlyAnomalies,
            onlyUpgrades,
            limit,
          });
          if (pkgRes && Array.isArray(pkgRes.rows)) {
            rawSimulatedRows = pkgRes.rows;
            pkgSummary = pkgRes.summary || null;
          }
        } catch (simErr) {
          log.warn('Fallback su simulatore interno in /elmark/simulate', {
            error: simErr instanceof Error ? simErr.message : String(simErr),
            module: LOG_MODULE,
          });
        }
      }

      const normalizedRows: any[] = [];
      let skipHigherExistingCount = 0;
      let updateCount = 0;
      let insertCount = 0;
      let quarantineCount = 0;
      let blockedUndercostCount = 0;
      let lockedCount = 0;
      let anomalyMatassaCount = 0;

      if (rawSimulatedRows) {
        for (const r of rawSimulatedRows) {
          const status =
            r.status ||
            r.primaryAction ||
            r.priceActions?.B2B?.action ||
            r.listActions?.B2B?.action ||
            'SKIP_HIGHER_EXISTING';

          if (status === 'SKIP_HIGHER_EXISTING') skipHigherExistingCount++;
          else if (status === 'UPDATE') updateCount++;
          else if (status === 'INSERT') insertCount++;
          else if (status === 'QUARANTINE_JUMP') quarantineCount++;
          else if (status === 'BLOCKED_UNDERCOST') blockedUndercostCount++;
          else if (status === 'LOCKED') lockedCount++;

          const rowAnomalies: string[] = Array.isArray(r.anomalies) ? r.anomalies : [];
          if (rowAnomalies.includes('ANOMALY_MATASSA_MULTIPLIER')) anomalyMatassaCount++;

          normalizedRows.push({
            ...r,
            title: r.title ?? r.name ?? r.originalName ?? r.sku,
            name: r.name ?? r.title ?? r.originalName ?? r.sku,
            priceActions: r.priceActions ?? r.listActions ?? {},
            status,
            primaryAction: status,
            statusLabel: STATUS_LABELS[status] || r.statusLabel || status,
            anomalies: rowAnomalies,
          });
        }
      } else {
        for (const p of products) {
          const skuUpper = p.sku.trim().toUpperCase();
          const stripped = p.sku.replace(/^[A-Z0-9]+\.\s*/i, '').trim().toUpperCase();
          const ep = elmarkMap.get(skuUpper) || elmarkMap.get(stripped) || null;
          const prodPackDivisor = getProductPackDivisor(p);
          const normalizedProdB2b =
            p.priceB2b && p.priceB2b > 0
              ? roundTo(Number(p.priceB2b) / prodPackDivisor, 5)
              : null;
          const normalizedProdArc =
            p.price && p.price > 0 ? roundTo(Number(p.price) / prodPackDivisor, 5) : null;

          let effectiveCost = 0;
          let costSource = 'ESTIMATED_ARC';
          if (ep?.purchasePrice && ep.purchasePrice > 0) {
            effectiveCost = Number(ep.purchasePrice);
            costSource = 'ELMARK_FEED';
          } else if (ep?.lastSyncedPurchasePrice && ep.lastSyncedPurchasePrice > 0) {
            effectiveCost = Number(ep.lastSyncedPurchasePrice);
            costSource = 'ELMARK_LAST_SYNCED';
          } else if (ep?.lastSyncedPrice && ep.lastSyncedPrice > 0) {
            effectiveCost = roundTo(Number(ep.lastSyncedPrice) / 3.5, 4);
            costSource = 'VAELK_DERIVED';
          } else if (normalizedProdB2b != null && normalizedProdB2b > 0) {
            effectiveCost = roundTo(normalizedProdB2b / 3.0, 4);
            costSource = 'B2B_DERIVED';
          } else if (normalizedProdArc != null && normalizedProdArc > 0) {
            effectiveCost = roundTo(normalizedProdArc / 3.66, 4);
            costSource = 'ARC_DERIVED';
          }

          if (effectiveCost <= 0) continue;

          const existingB2b = normalizedProdB2b;
          const existingArc = normalizedProdArc;
          const existingLve =
            existingArc != null ? roundTo(existingArc / 1.22, existingArc < 1 ? 4 : 2) : null;

          const sim = evaluateProductPricingSimulation({
            sku: p.sku,
            effectiveUnitCost: effectiveCost,
            existingPrices: {
              B2B: existingB2b,
              LVE: existingLve,
              ARC: existingArc,
              VAELK: ep?.lastSyncedPrice && ep.lastSyncedPrice > 0 ? Number(ep.lastSyncedPrice) : null,
            },
            productMeta: {
              groupCode: p.productGroup,
              familyCode: p.family,
              categoryCode: p.category,
              brandCode: p.brand,
              unit: p.unit,
              isFlashPromoLock: p.isFlashPromoLock,
            },
            rules,
            locks,
          });

          const rowAnomalies = [...sim.anomalies];
          if (existingB2b != null && effectiveCost > 0 && existingB2b / effectiveCost > 20) {
            rowAnomalies.push('ANOMALY_MATASSA_MULTIPLIER');
          }
          if (existingB2b == null) {
            rowAnomalies.push('MISSING_ZUCCHETTI_B2B');
          }

          const isUpgrade = sim.status === 'UPDATE' || sim.status === 'INSERT';
          const hasAnomaly =
            rowAnomalies.length > 0 ||
            sim.status === 'QUARANTINE_JUMP' ||
            sim.status === 'BLOCKED_UNDERCOST';

          if (onlyAnomalies && !hasAnomaly) continue;
          if (onlyUpgrades && !isUpgrade) continue;

          if (sim.status === 'SKIP_HIGHER_EXISTING') skipHigherExistingCount++;
          else if (sim.status === 'UPDATE') updateCount++;
          else if (sim.status === 'INSERT') insertCount++;
          else if (sim.status === 'QUARANTINE_JUMP') quarantineCount++;
          else if (sim.status === 'BLOCKED_UNDERCOST') blockedUndercostCount++;
          else if (sim.status === 'LOCKED') lockedCount++;
          if (rowAnomalies.includes('ANOMALY_MATASSA_MULTIPLIER')) anomalyMatassaCount++;

          if (normalizedRows.length < limit) {
            normalizedRows.push({
              sku: p.sku,
              elmarkCode: ep?.elmarkCode ?? null,
              title: p.title || p.originalName || p.sku,
              name: p.title || p.originalName || p.sku,
              brand: p.brand,
              groupCode: p.productGroup,
              familyCode: p.family,
              categoryCode: p.category,
              unit: p.unit,
              unitMultiplier: p.unitMultiplier ?? 1,
              effectiveCost: roundTo(effectiveCost, 4),
              costSource,
              ruleApplied: sim.ruleApplied,
              existingPrices: sim.existingPrices,
              calculatedPrices: sim.calculatedPrices,
              finalPrices: sim.finalPrices,
              priceActions: sim.priceActions,
              status: sim.status,
              primaryAction: sim.status,
              statusLabel: sim.statusLabel,
              anomalies: rowAnomalies,
              isLocked: sim.isLocked,
              shouldWriteErp: sim.shouldWriteErp,
            });
          }
        }
      }

      const totalEvaluated =
        skipHigherExistingCount +
        updateCount +
        insertCount +
        quarantineCount +
        blockedUndercostCount +
        lockedCount;

      return reply.status(200).send({
        summary: pkgSummary
          ? {
              ...pkgSummary,
              totalEvaluated: Number(pkgSummary.totalEvaluated ?? totalEvaluated),
              totalReturned: normalizedRows.slice(0, limit).length,
              skipHigherExistingCount: Number(
                pkgSummary.skipHigherExistingCount ?? skipHigherExistingCount
              ),
              updateCount: Number(pkgSummary.updateCount ?? updateCount),
              insertCount: Number(pkgSummary.insertCount ?? insertCount),
              quarantineCount: Number(pkgSummary.quarantineCount ?? quarantineCount),
              blockedUndercostCount: Number(
                pkgSummary.blockedUndercostCount ?? blockedUndercostCount
              ),
              lockedCount: Number(pkgSummary.lockedCount ?? lockedCount),
              anomalyMatassaCount: Number(pkgSummary.anomalyMatassaCount ?? anomalyMatassaCount),
              dryRun: isDryRunMode(),
              dryRunMode: isDryRunMode(),
            }
          : {
              totalEvaluated: Math.max(totalEvaluated, normalizedRows.length),
              totalReturned: normalizedRows.slice(0, limit).length,
              skipHigherExistingCount,
              updateCount,
              insertCount,
              quarantineCount,
              blockedUndercostCount,
              lockedCount,
              anomalyMatassaCount,
              dryRun: isDryRunMode(),
              dryRunMode: isDryRunMode(),
            },
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
        rows: normalizedRows.slice(0, limit),
      });
    } catch (error: any) {
      log.error('Errore POST /elmark/simulate', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore simulazione listini Elmark' });
    }
  });

  // --------------------------------------------------------------------------
  // 6. POST /api/admin/zucchetti-listini/elmark/apply
  // --------------------------------------------------------------------------
  fastify.post('/api/admin/zucchetti-listini/elmark/apply', async (request, reply) => {
    try {
      const body = (request.body || {}) as {
        skus?: string[];
        items?: ZucchettiSyncPricesBatchItem[];
        approveQuarantine?: boolean;
        targetSandbox?: boolean;
        syncArcodric?: boolean;
        targetLists?: string[];
      };

      let batchItems: ZucchettiSyncPricesBatchItem[] = [];
      if (Array.isArray(body.items) && body.items.length > 0) {
        batchItems = body.items.filter((i) => i && String(i.sku || '').trim().length > 0);
      } else if (Array.isArray(body.skus) && body.skus.length > 0) {
        const uniqueSkus = Array.from(
          new Set(body.skus.map((s) => String(s || '').trim()).filter(Boolean))
        );
        batchItems = uniqueSkus.map((sku) => ({
          sku,
          targetLists: body.targetLists,
          syncArcodric: parseBooleanParam(body.syncArcodric, false),
        }));
      }

      if (batchItems.length === 0) {
        return reply.status(400).send({ error: 'Seleziona almeno uno SKU da accodare' });
      }

      const payload: ZucchettiSyncPricesBatchPayload = {
        action: ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH,
        items: batchItems,
        approveQuarantine: parseBooleanParam(body.approveQuarantine, false),
        targetSandbox: parseBooleanParam(body.targetSandbox, false),
        triggeredBy: getCallerUsername(request),
        sourceLabel: 'ELMARK_SIMULATOR',
      };

      const job = await zucchettiListiniQueue.add(
        ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH,
        payload
      );

      log.info(
        `📦 [Zucchetti Listini] Accodato SYNC_PRICES_BATCH (${batchItems.length} SKU) da ${payload.triggeredBy}`,
        { jobId: job.id, dryRunMode: isDryRunMode(), module: LOG_MODULE }
      );

      return reply.status(200).send({
        success: true,
        jobId: String(job.id),
        queuedCount: batchItems.length,
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
        message: isDryRunMode()
          ? `Batch di ${batchItems.length} SKU accodato in modalità DRY-RUN (ENABLE_LISTINI_ERP_WRITES=false, ENABLE_GLOBAL_WRITES=${Boolean(env.ENABLE_GLOBAL_WRITES)}).`
          : `Batch di ${batchItems.length} SKU accodato per invio a Zucchetti.`,
      });
    } catch (error: any) {
      log.error('Errore POST /elmark/apply', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore accodamento batch prezzi' });
    }
  });

  // --------------------------------------------------------------------------
  // 7. GET /api/admin/zucchetti-listini/documents & /:id
  // --------------------------------------------------------------------------
  fastify.get('/api/admin/zucchetti-listini/documents', async (request, reply) => {
    try {
      const query = (request.query || {}) as {
        status?: string;
        search?: string;
        limit?: string | number;
      };
      const limit = Math.min(200, Math.max(1, Math.round(parseNumberParam(query.limit, 50))));
      const where: any = {};
      if (query.status && query.status !== 'ALL') {
        where.status = String(query.status).trim().toUpperCase();
      }
      if (query.search && String(query.search).trim()) {
        const s = String(query.search).trim();
        where.OR = [
          { supplierName: { contains: s, mode: 'insensitive' } },
          { supplierVat: { contains: s, mode: 'insensitive' } },
          { docNumber: { contains: s, mode: 'insensitive' } },
          { rawFileName: { contains: s, mode: 'insensitive' } },
        ];
      }

      const rawDocs = await prisma.inboundSupplierDocument.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          rows: {
            select: {
              id: true,
              zucchettiSku: true,
              rowStatus: true,
              priceActionsJson: true,
            },
          },
        },
      });

      const documents = rawDocs.map((d) => {
        const rows = d.rows || [];
        const matchedCount = rows.filter((r) => Boolean(r.zucchettiSku)).length;
        const unmatchedCount = rows.length - matchedCount;
        const quarantineCount = rows.filter((r) =>
          ['QUARANTINE', 'BLOCKED_UNDERCOST'].includes(r.rowStatus)
        ).length;
        const upgradeCount = rows.filter((r) => r.rowStatus === 'READY_UPGRADE').length;
        const skipHigherCount = rows.filter((r) => r.rowStatus === 'SKIP_HIGHER_EXISTING').length;
        const { rows: _omitRows, ...rest } = d;
        return {
          ...rest,
          _count: { rows: rows.length },
          rowsCount: rows.length,
          matchedCount,
          unmatchedCount,
          quarantineCount,
          upgradeCount,
          skipHigherCount,
          antiDoubleLoadDetected:
            d.docType === 'INVOICE_DEFERRED' ||
            (Array.isArray(d.matchedDdtDocIds) && d.matchedDdtDocIds.length > 0),
        };
      });

      return reply.status(200).send({ documents });
    } catch (error: any) {
      log.error('Errore GET /documents', { error: error?.message || String(error), module: LOG_MODULE });
      return reply.status(500).send({ error: error?.message || 'Errore caricamento lista documenti' });
    }
  });

  fastify.get('/api/admin/zucchetti-listini/documents/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const doc = await prisma.inboundSupplierDocument.findUnique({
        where: { id },
        include: {
          rows: { orderBy: { lineNumber: 'asc' } },
        },
      });

      if (!doc) {
        return reply.status(404).send({ error: 'Documento fornitore non trovato' });
      }

      const formatted = await formatDocumentDetailResponse(doc);
      return reply.status(200).send(formatted);
    } catch (error: any) {
      log.error('Errore GET /documents/:id', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore lettura dettaglio documento' });
    }
  });

  // --------------------------------------------------------------------------
  // 8. POST /api/admin/zucchetti-listini/documents/upload (JSON Base64 + Multipart)
  // --------------------------------------------------------------------------
  fastify.post('/api/admin/zucchetti-listini/documents/upload', async (request, reply) => {
    try {
      await ensureOfficialRegistrySeeded();

      let fileName = 'documento-fornitore';
      let mimeType = 'application/octet-stream';
      let fileBuffer: Buffer | null = null;
      let explicitAccountingMode: string | undefined;
      let explicitFreightCost: number | undefined;
      let allocateFreightProRata = false;
      let costBasisMode = 'LAST_COST';
      let preserveHistoricalMargin = false;

      if (typeof (request as any).isMultipart === 'function' && (request as any).isMultipart()) {
        const parts = (request as any).parts();
        for await (const part of parts) {
          if (part.type === 'file') {
            fileName = part.filename || fileName;
            mimeType = part.mimetype || mimeType;
            fileBuffer = await part.toBuffer();
          } else if (part.type === 'field') {
            const val = part.value;
            if (part.fieldname === 'accountingMode' && val) explicitAccountingMode = String(val);
            else if (part.fieldname === 'freightCost' && val !== undefined && val !== '')
              explicitFreightCost = parseNumberParam(val, 0);
            else if (part.fieldname === 'allocateFreightProRata')
              allocateFreightProRata = parseBooleanParam(val, false);
            else if (part.fieldname === 'costBasisMode' && val) costBasisMode = String(val);
            else if (part.fieldname === 'preserveHistoricalMargin')
              preserveHistoricalMargin = parseBooleanParam(val, false);
            else if (part.fieldname === 'fileName' && val) fileName = String(val);
          }
        }
      } else {
        const body = (request.body || {}) as Record<string, any>;
        fileName = String(body.fileName || fileName).trim();
        mimeType = String(body.mimeType || mimeType).trim();
        const rawB64 = body.contentBase64 || body.bufferBase64 || '';
        if (rawB64) {
          fileBuffer = Buffer.from(stripBase64Prefix(rawB64), 'base64');
        }
        if (body.accountingMode) explicitAccountingMode = String(body.accountingMode).trim();
        if (body.freightCost !== undefined && body.freightCost !== null && body.freightCost !== '') {
          explicitFreightCost = parseNumberParam(body.freightCost, 0);
        }
        allocateFreightProRata = parseBooleanParam(body.allocateFreightProRata, false);
        if (body.costBasisMode && VALID_COST_BASIS_MODES.has(String(body.costBasisMode))) {
          costBasisMode = String(body.costBasisMode);
        }
        preserveHistoricalMargin = parseBooleanParam(body.preserveHistoricalMargin, false);
      }

      if (!fileBuffer || fileBuffer.length === 0) {
        return reply
          .status(400)
          .send({ error: 'Nessun file ricevuto (invia contentBase64 in JSON oppure multipart/form-data)' });
      }

      const lowerName = fileName.toLowerCase();
      const lowerMime = mimeType.toLowerCase();
      const isXmlOrP7m =
        lowerName.endsWith('.xml') ||
        lowerName.endsWith('.p7m') ||
        lowerMime.includes('xml') ||
        lowerMime.includes('pkcs7') ||
        fileBuffer.subarray(0, 512).toString('utf8').includes('FatturaElettronica');

      const aiPkg = await getAiPkg();
      let parsedDoc: any;
      let sourceType: string;

      if (isXmlOrP7m) {
        const parseSdiFn =
          (aiPkg as any).parseSdiInvoice ||
          (aiPkg as any).parseSdiInvoiceXml ||
          (aiPkg as any).parseFatturaPaXml;
        if (typeof parseSdiFn !== 'function') {
          throw new Error('Modulo sdiInvoiceParser non disponibile in @archelia/ai');
        }
        parsedDoc = parseSdiFn({ content: fileBuffer, fileName });
        sourceType = lowerName.endsWith('.p7m') ? 'SDI_P7M' : 'SDI_XML';
      } else {
        const parseVisionFn = (aiPkg as any).parseSupplierDocumentWithVision;
        if (typeof parseVisionFn !== 'function') {
          throw new Error('Modulo parseSupplierDocumentWithVision non disponibile in @archelia/ai');
        }
        const effectiveMime =
          lowerMime && lowerMime !== 'application/octet-stream'
            ? mimeType
            : lowerName.endsWith('.pdf')
              ? 'application/pdf'
              : lowerName.endsWith('.png')
                ? 'image/png'
                : 'image/jpeg';

        parsedDoc = await parseVisionFn({
          bufferBase64: fileBuffer.toString('base64'),
          mimeType: effectiveMime,
          fileName,
        });
        sourceType = effectiveMime.includes('pdf') ? 'PDF_VISION' : 'PHOTO_VISION';
      }

      const normalizedVat = localNormalizeVat(parsedDoc.supplierVat) || 'UNKNOWN_VAT';
      const supplierName = String(parsedDoc.supplierName || 'Fornitore').trim();
      const docType = String(parsedDoc.docType || 'INVOICE_IMMEDIATE').trim();
      const docNumber = String(parsedDoc.docNumber || 'S/N').trim();
      const parsedDate = parsedDoc.docDate ? new Date(parsedDoc.docDate) : new Date();
      const safeDocDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

      // Controllo Anti-Doppio Carico DDT già presenti su DB per questo fornitore
      const existingSupplierDdtDocs = await prisma.inboundSupplierDocument.findMany({
        where: {
          OR: [
            { supplierVat: normalizedVat },
            { supplierName: { equals: supplierName, mode: 'insensitive' } },
          ],
          docType: 'DDT',
          accountingMode: { in: ['STOCK_AND_PRICES', 'ONLY_STOCK_PR'] },
          status: { notIn: ['CANCELLED', 'FAILED', 'ERROR'] },
        },
        select: { id: true, docNumber: true },
      });

      const existingLoadedDdtNumbers = existingSupplierDdtDocs.map((d) => d.docNumber);

      const recommendFn = (aiPkg as any).recommendAccountingMode;
      const recommendation =
        typeof recommendFn === 'function'
          ? recommendFn(parsedDoc, existingLoadedDdtNumbers)
          : {
              accountingMode:
                docType === 'INVOICE_DEFERRED'
                  ? 'ONLY_PRICES'
                  : Number(parsedDoc.totalNetAmount || 0) === 0
                    ? 'ONLY_STOCK_PR'
                    : 'STOCK_AND_PRICES',
              matchedDdtNumbers: [],
              antiDoubleLoadDetected: docType === 'INVOICE_DEFERRED',
              reason:
                docType === 'INVOICE_DEFERRED'
                  ? 'Fattura Differita (TD24) rilevata: consigliata Modalità Solo Prezzi'
                  : 'Modalità standard',
            };

      const matchedNormSet = new Set(
        (recommendation.matchedDdtNumbers || []).map((n: string) => localNormalizeDdt(n))
      );
      const matchedDdtDocIds = existingSupplierDdtDocs
        .filter((d) => matchedNormSet.has(localNormalizeDdt(d.docNumber)))
        .map((d) => d.id);

      // Se il parser rileva Anti-Doppio Carico (ONLY_PRICES su TD24 / DDT già caricato) o DDT non prezzato (ONLY_STOCK_PR)
      // e la UI ha inviato il valore iniziale di default ('STOCK_AND_PRICES'), prevale la raccomandazione intelligente!
      const chosenAccountingMode =
        explicitAccountingMode &&
        VALID_ACCOUNTING_MODES.has(explicitAccountingMode) &&
        !(
          explicitAccountingMode === 'STOCK_AND_PRICES' &&
          recommendation.accountingMode !== 'STOCK_AND_PRICES'
        )
          ? explicitAccountingMode
          : recommendation.accountingMode;

      const detectedFreight = roundTo(Number(parsedDoc.detectedFreightCost || 0), 2);
      const freightCost =
        explicitFreightCost !== undefined && explicitFreightCost > 0
          ? explicitFreightCost
          : detectedFreight > 0
            ? detectedFreight
            : explicitFreightCost ?? 0;

      // Filtra le sole righe merceologiche (le righe spese trasporto sono già sommate in freightCost)
      const rawAllRows: any[] = Array.isArray(parsedDoc.rows) ? parsedDoc.rows : [];
      const merchandiseRows = rawAllRows.filter((r) => !r.isFreightOrAccessoryLine);
      const effectiveRowsToImport = merchandiseRows.length > 0 ? merchandiseRows : rawAllRows;

      // Carica SupplierProductMap storici per questa P.IVA + candidati catalogo mirati
      const supplierMaps = await prisma.supplierProductMap.findMany({
        where: { supplierVat: normalizedVat },
      });

      const rawSupplierSkus = Array.from(
        new Set(
          effectiveRowsToImport
            .map((r) => String(r.supplierSku || '').trim())
            .filter((s) => s.length >= 2)
        )
      );
      const strippedSupplierSkus = rawSupplierSkus
        .map((s) => s.replace(/^[A-Z0-9]+\.\s*/i, '').trim())
        .filter((s) => s.length >= 2);
      const mappedZucchettiSkus = supplierMaps.map((m) => m.zucchettiSku);

      // Estrae anche keyword tecniche dalle descrizioni per alimentare il Livello 3 Fuzzy Token
      const descKeywordTokens = Array.from(
        new Set(
          effectiveRowsToImport
            .flatMap((r) => String(r.description || '').split(/[^A-Za-z0-9.]+/))
            .map((t) => t.trim())
            .filter((t) => t.length >= 4 && !/^(CONF|PEZZI|SCATOLA|CONFEZIONE|BIANCO|NERO)$/i.test(t))
        )
      ).slice(0, 20);

      const [exactCatalogProducts, fuzzyCatalogProducts, exactElmarkProducts] = await Promise.all([
        rawSupplierSkus.length > 0 || mappedZucchettiSkus.length > 0
          ? prisma.product.findMany({
              where: {
                OR: [
                  { sku: { in: [...rawSupplierSkus, ...strippedSupplierSkus, ...mappedZucchettiSkus] } },
                  ...rawSupplierSkus.slice(0, 40).map((code) => ({
                    sku: { endsWith: code, mode: 'insensitive' as const },
                  })),
                ],
              },
              select: {
                sku: true,
                title: true,
                originalName: true,
                brand: true,
                unit: true,
                unitMultiplier: true,
              },
              take: 600,
            })
          : Promise.resolve([]),
        descKeywordTokens.length > 0
          ? prisma.product.findMany({
              where: {
                OR: descKeywordTokens.map((tok) => ({
                  OR: [
                    { title: { contains: tok, mode: 'insensitive' as const } },
                    { originalName: { contains: tok, mode: 'insensitive' as const } },
                  ],
                })),
              },
              select: {
                sku: true,
                title: true,
                originalName: true,
                brand: true,
                unit: true,
                unitMultiplier: true,
              },
              take: 300,
            })
          : Promise.resolve([]),
        rawSupplierSkus.length > 0
          ? prisma.elmarkProcessedProduct.findMany({
              where: {
                OR: [
                  { elmarkCode: { in: [...rawSupplierSkus, ...strippedSupplierSkus] } },
                  { sku: { in: [...rawSupplierSkus, ...strippedSupplierSkus] } },
                ],
              },
              select: {
                sku: true,
                elmarkCode: true,
                title: true,
                originalName: true,
                brand: true,
                unit: true,
                unitMultiplier: true,
              },
              take: 400,
            })
          : Promise.resolve([]),
      ]);

      const candidateMap = new Map<string, any>();
      for (const p of [...exactCatalogProducts, ...fuzzyCatalogProducts]) {
        candidateMap.set(p.sku.toUpperCase(), {
          sku: p.sku,
          elmarkCode: null,
          barcode: null,
          name: p.title || p.originalName || p.sku,
          brand: p.brand,
          um1: p.unit,
          armoltip: p.unitMultiplier ?? 1,
        });
      }
      for (const ep of exactElmarkProducts) {
        const existing = candidateMap.get(ep.sku.toUpperCase());
        candidateMap.set(ep.sku.toUpperCase(), {
          sku: ep.sku,
          elmarkCode: ep.elmarkCode,
          barcode: null,
          name: existing?.name || ep.title || ep.originalName || ep.sku,
          brand: existing?.brand || ep.brand,
          um1: existing?.um1 || ep.unit,
          armoltip: existing?.armoltip || ep.unitMultiplier || 1,
        });
      }

      const catalogCandidates = Array.from(candidateMap.values());
      const mapBySupplierSku = new Map(
        supplierMaps.map((m) => [m.supplierSku.trim().toUpperCase(), m])
      );

      let reconciledRows: any[] = [];
      const reconcileFn = (aiPkg as any).reconcileSupplierRowsToCatalog;
      if (typeof reconcileFn === 'function') {
        try {
          const recRes = await reconcileFn(effectiveRowsToImport, {
            supplierMaps: supplierMaps.map((m) => ({
              supplierSku: m.supplierSku,
              zucchettiSku: m.zucchettiSku,
              packMultiplier: m.packMultiplier,
            })),
            catalogCandidates,
          });
          if (Array.isArray(recRes)) {
            reconciledRows = recRes;
          }
        } catch (recErr) {
          log.warn('Fallback su riconciliazione deterministica interna in /documents/upload', {
            error: recErr instanceof Error ? recErr.message : String(recErr),
            module: LOG_MODULE,
          });
        }
      }

      const createdDoc = await prisma.inboundSupplierDocument.create({
        data: {
          sourceType,
          docType,
          accountingMode: chosenAccountingMode,
          supplierVat: normalizedVat,
          supplierName,
          docNumber,
          docDate: safeDocDate,
          referencedDdtNumbers: Array.isArray(parsedDoc.referencedDdtNumbers)
            ? parsedDoc.referencedDdtNumbers.map((s: any) => String(s))
            : [],
          matchedDdtDocIds,
          freightCost,
          allocateFreightProRata,
          costBasisMode,
          preserveHistoricalMargin,
          status: 'DRAFT',
          rawFileName: fileName,
          totalNetAmount: roundTo(Number(parsedDoc.totalNetAmount || 0), 2),
          createdBy: getCallerUsername(request),
          rows: {
            create: effectiveRowsToImport.map((rawRow, idx) => {
              const rec = reconciledRows[idx] || {};
              const supSku = String(rawRow.supplierSku || `LINE-${idx + 1}`).trim();
              const savedMap = mapBySupplierSku.get(supSku.toUpperCase());

              let matchedZucchettiSku: string | null =
                rec.zucchettiSku ?? savedMap?.zucchettiSku ?? null;
              let confidence = Number(
                rec.matchConfidence ?? rec.confidence ?? (savedMap ? 1.0 : 0)
              );
              let packMult = Number(rec.packMultiplier ?? savedMap?.packMultiplier ?? 1.0);
              if (!Number.isFinite(packMult) || packMult <= 0) packMult = 1.0;

              if (!matchedZucchettiSku && supSku) {
                const exactCandidate = catalogCandidates.find(
                  (c) =>
                    c.sku.toUpperCase() === supSku.toUpperCase() ||
                    (c.elmarkCode && c.elmarkCode.toUpperCase() === supSku.toUpperCase())
                );
                if (exactCandidate) {
                  matchedZucchettiSku = exactCandidate.sku;
                  confidence = 0.95;
                }
              }

              const qtyRaw = Math.max(0, Number(rawRow.quantityRaw ?? 1));
              const unitPriceGross = Math.max(0, Number(rawRow.unitPriceGross ?? 0));
              const netUnitCost = Math.max(0, Number(rawRow.netUnitCost ?? unitPriceGross));

              return {
                lineNumber: Number(rawRow.lineNumber || idx + 1),
                supplierSku: supSku,
                description: String(rawRow.description || '').trim() || supSku,
                zucchettiSku: matchedZucchettiSku,
                matchConfidence: confidence,
                quantityRaw: qtyRaw,
                unitRaw: rawRow.unitRaw ? String(rawRow.unitRaw).trim() : null,
                packMultiplier: packMult,
                quantityNormalized: roundTo(qtyRaw * packMult, 4),
                unitPriceGross: roundTo(unitPriceGross, 5),
                discountsJson: Array.isArray(rawRow.discounts) ? rawRow.discounts : [],
                netUnitCost: roundTo(netUnitCost, 5),
                allocatedFreightUnit: 0,
                effectiveUnitCost: roundTo(netUnitCost / packMult, 5),
                referencedDdtNumber: rawRow.referencedDdtNumber
                  ? String(rawRow.referencedDdtNumber)
                  : null,
                calculatedPricesJson: Array.isArray(rec.suggestions) && rec.suggestions.length > 0
                  ? ({ _suggestions: rec.suggestions } as any)
                  : undefined,
                rowStatus: matchedZucchettiSku ? 'MATCHED' : 'UNMATCHED',
              };
            }),
          },
        },
      });

      const fullSimulated = await recalculateAndPersistDocumentRows(createdDoc.id);

      log.info(
        `📄 [Zucchetti Listini] Documento caricato (${sourceType}): ${supplierName} #${docNumber} -> mode=${chosenAccountingMode}`,
        { documentId: createdDoc.id, module: LOG_MODULE }
      );

      return reply.status(200).send({
        success: true,
        ...fullSimulated,
        recommendedAccountingMode: recommendation.accountingMode,
        antiDoubleLoadReason: recommendation.reason,
      });
    } catch (error: any) {
      log.error('Errore POST /documents/upload', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply
        .status(400)
        .send({ error: error?.message || 'Errore elaborazione documento fornitore' });
    }
  });

  // --------------------------------------------------------------------------
  // 9. PUT /api/admin/zucchetti-listini/documents/:id/rows/:rowId
  // --------------------------------------------------------------------------
  fastify.put('/api/admin/zucchetti-listini/documents/:id/rows/:rowId', async (request, reply) => {
    try {
      const { id, rowId } = request.params as { id: string; rowId: string };
      const body = (request.body || {}) as {
        zucchettiSku?: string | null;
        packMultiplier?: number;
        manualOverridePricesJson?: Record<string, number> | null;
        forceManualDowngrade?: boolean;
        notes?: string | null;
      };

      const [doc, targetRow] = await Promise.all([
        prisma.inboundSupplierDocument.findUnique({ where: { id } }),
        prisma.inboundSupplierDocumentRow.findFirst({ where: { id: rowId, documentId: id } }),
      ]);

      if (!doc || !targetRow) {
        return reply.status(404).send({ error: 'Riga o documento non trovato' });
      }

      const nextZucchettiSku =
        body.zucchettiSku !== undefined
          ? body.zucchettiSku
            ? String(body.zucchettiSku).trim()
            : null
          : targetRow.zucchettiSku;

      const nextPackMultiplier =
        body.packMultiplier !== undefined
          ? Math.max(0.0001, parseNumberParam(body.packMultiplier, targetRow.packMultiplier))
          : targetRow.packMultiplier;

      let matchedProductUnit: string | null = null;
      if (nextZucchettiSku) {
        const prod = await prisma.product.findFirst({
          where: { sku: { equals: nextZucchettiSku, mode: 'insensitive' } },
          select: { sku: true, unit: true },
        });
        if (prod) {
          matchedProductUnit = prod.unit;
        }
      }

      await prisma.inboundSupplierDocumentRow.update({
        where: { id: rowId },
        data: {
          zucchettiSku: nextZucchettiSku,
          matchConfidence: nextZucchettiSku ? 1.0 : 0,
          packMultiplier: nextPackMultiplier,
          manualOverridePricesJson:
            body.manualOverridePricesJson !== undefined
              ? (body.manualOverridePricesJson as any)
              : (targetRow.manualOverridePricesJson as any),
          forceManualDowngrade:
            body.forceManualDowngrade !== undefined
              ? parseBooleanParam(body.forceManualDowngrade, false)
              : targetRow.forceManualDowngrade,
          notes:
            body.notes !== undefined
              ? body.notes
                ? String(body.notes).trim()
                : null
              : targetRow.notes,
        },
      });

      // Memoria storica permanente: upsert immediato in SupplierProductMap!
      let supplierMapSaved = false;
      if (nextZucchettiSku && targetRow.supplierSku && doc.supplierVat) {
        await prisma.supplierProductMap.upsert({
          where: {
            supplierVat_supplierSku: {
              supplierVat: doc.supplierVat,
              supplierSku: targetRow.supplierSku,
            },
          },
          create: {
            supplierVat: doc.supplierVat,
            supplierName: doc.supplierName,
            supplierSku: targetRow.supplierSku,
            zucchettiSku: nextZucchettiSku,
            packMultiplier: nextPackMultiplier,
            supplierUnit: targetRow.unitRaw,
            zucchettiUnit: matchedProductUnit,
            lastNetUnitCost: roundTo(targetRow.netUnitCost / nextPackMultiplier, 5),
          },
          update: {
            supplierName: doc.supplierName,
            zucchettiSku: nextZucchettiSku,
            packMultiplier: nextPackMultiplier,
            supplierUnit: targetRow.unitRaw,
            zucchettiUnit: matchedProductUnit ?? undefined,
            lastNetUnitCost: roundTo(targetRow.netUnitCost / nextPackMultiplier, 5),
          },
        });
        supplierMapSaved = true;

        // Propaga automaticamente la stessa mappatura ad eventuali righe gemelle non ancora abbinate nello stesso documento
        await prisma.inboundSupplierDocumentRow.updateMany({
          where: {
            documentId: id,
            id: { not: rowId },
            supplierSku: targetRow.supplierSku,
            zucchettiSku: null,
          },
          data: {
            zucchettiSku: nextZucchettiSku,
            matchConfidence: 1.0,
            packMultiplier: nextPackMultiplier,
          },
        });
      }

      const recalculated = await recalculateAndPersistDocumentRows(id);
      const updatedRow = recalculated?.document.rows.find((r: any) => r.id === rowId) || null;

      return reply.status(200).send({
        success: true,
        row: updatedRow,
        supplierMapSaved,
        ...recalculated,
      });
    } catch (error: any) {
      log.error('Errore PUT /documents/:id/rows/:rowId', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore aggiornamento riga documento' });
    }
  });

  // --------------------------------------------------------------------------
  // 10. PUT /api/admin/zucchetti-listini/documents/:id/settings
  // --------------------------------------------------------------------------
  fastify.put('/api/admin/zucchetti-listini/documents/:id/settings', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body || {}) as {
        accountingMode?: string;
        freightCost?: number;
        allocateFreightProRata?: boolean;
        costBasisMode?: string;
        preserveHistoricalMargin?: boolean;
      };

      const existing = await prisma.inboundSupplierDocument.findUnique({ where: { id } });
      if (!existing) {
        return reply.status(404).send({ error: 'Documento fornitore non trovato' });
      }

      const nextAccountingMode =
        body.accountingMode && VALID_ACCOUNTING_MODES.has(String(body.accountingMode))
          ? String(body.accountingMode)
          : existing.accountingMode;

      const nextCostBasisMode =
        body.costBasisMode && VALID_COST_BASIS_MODES.has(String(body.costBasisMode))
          ? String(body.costBasisMode)
          : existing.costBasisMode;

      await prisma.inboundSupplierDocument.update({
        where: { id },
        data: {
          accountingMode: nextAccountingMode,
          freightCost:
            body.freightCost !== undefined
              ? Math.max(0, parseNumberParam(body.freightCost, existing.freightCost))
              : existing.freightCost,
          allocateFreightProRata:
            body.allocateFreightProRata !== undefined
              ? parseBooleanParam(body.allocateFreightProRata, existing.allocateFreightProRata)
              : existing.allocateFreightProRata,
          costBasisMode: nextCostBasisMode,
          preserveHistoricalMargin:
            body.preserveHistoricalMargin !== undefined
              ? parseBooleanParam(body.preserveHistoricalMargin, existing.preserveHistoricalMargin)
              : existing.preserveHistoricalMargin,
        },
      });

      const recalculated = await recalculateAndPersistDocumentRows(id);
      return reply.status(200).send({
        success: true,
        ...recalculated,
      });
    } catch (error: any) {
      log.error('Errore PUT /documents/:id/settings', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply
        .status(500)
        .send({ error: error?.message || 'Errore aggiornamento impostazioni documento' });
    }
  });

  // --------------------------------------------------------------------------
  // 11. POST /api/admin/zucchetti-listini/documents/:id/confirm
  // --------------------------------------------------------------------------
  fastify.post('/api/admin/zucchetti-listini/documents/:id/confirm', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body || {}) as {
        approveQuarantine?: boolean;
        targetSandbox?: boolean;
      };

      const doc = await prisma.inboundSupplierDocument.findUnique({
        where: { id },
        include: { rows: true },
      });

      if (!doc) {
        return reply.status(404).send({ error: 'Documento fornitore non trovato' });
      }

      const matchedRows = doc.rows.filter((r) => Boolean(r.zucchettiSku));
      if (matchedRows.length === 0) {
        return reply
          .status(400)
          .send({ error: 'Abbina almeno una riga a uno SKU Zucchetti prima di confermare' });
      }

      const updatedDoc = await prisma.inboundSupplierDocument.update({
        where: { id },
        data: { status: 'QUEUED' },
      });

      const payload: ZucchettiApplyInboundDocPayload = {
        action: ZUCCHETTI_LISTINI_JOBS.APPLY_INBOUND_DOC,
        documentId: id,
        approveQuarantine: parseBooleanParam(body.approveQuarantine, false),
        targetSandbox: parseBooleanParam(body.targetSandbox, false),
        triggeredBy: getCallerUsername(request),
      };

      const job = await zucchettiListiniQueue.add(
        ZUCCHETTI_LISTINI_JOBS.APPLY_INBOUND_DOC,
        payload
      );

      log.info(
        `🚀 [Zucchetti Listini] Documento ${doc.supplierName} #${doc.docNumber} confermato -> APPLY_INBOUND_DOC (${doc.accountingMode})`,
        { documentId: id, jobId: job.id, dryRunMode: isDryRunMode(), module: LOG_MODULE }
      );

      return reply.status(200).send({
        success: true,
        jobId: String(job.id),
        status: 'QUEUED',
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
        document: updatedDoc,
      });
    } catch (error: any) {
      log.error('Errore POST /documents/:id/confirm', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore conferma invio documento' });
    }
  });

  // --------------------------------------------------------------------------
  // 12. GET & POST /api/admin/zucchetti-listini/catalog (Esplora & Modifica Listini)
  // --------------------------------------------------------------------------
  fastify.get('/api/admin/zucchetti-listini/catalog', async (request, reply) => {
    try {
      await ensureOfficialRegistrySeeded();

      const query = (request.query || {}) as {
        q?: string;
        search?: string;
        groupCode?: string;
        familyCode?: string;
        categoryCode?: string;
        brand?: string;
        onlyHigherMarkup?: string | boolean;
        onlyLocked?: string | boolean;
        limit?: string | number;
        offset?: string | number;
      };

      const q = String(query.q ?? query.search ?? '').trim();
      const groupCode = normalizeCode(query.groupCode);
      const familyCode = normalizeCode(query.familyCode);
      const categoryCode = normalizeCode(query.categoryCode);
      const brand = normalizeCode(query.brand);
      const onlyHigherMarkup = parseBooleanParam(query.onlyHigherMarkup, false);
      const onlyLocked = parseBooleanParam(query.onlyLocked, false);
      const limit = Math.min(250, Math.max(1, Math.round(parseNumberParam(query.limit, 50))));
      const offset = Math.max(0, Math.round(parseNumberParam(query.offset, 0)));

      const [rules, locks, groups, families, categories, brands] = await Promise.all([
        prisma.zucchettiPriceListRule.findMany({ where: { isActive: true } }),
        prisma.zucchettiSkuPriceLock.findMany({ where: { isActive: true } }),
        prisma.productCategory.findMany({ orderBy: { code: 'asc' } }),
        prisma.family.findMany({ orderBy: { code: 'asc' } }),
        prisma.homogeneousCategory.findMany({ orderBy: { code: 'asc' } }),
        prisma.brand.findMany({ orderBy: { code: 'asc' } }),
      ]);

      const andConditions: any[] = [];
      if (q) {
        andConditions.push({
          OR: [
            { sku: { contains: q, mode: 'insensitive' } },
            { title: { contains: q, mode: 'insensitive' } },
            { originalName: { contains: q, mode: 'insensitive' } },
          ],
        });
      }
      if (groupCode) andConditions.push({ productGroup: groupCode });
      if (familyCode) andConditions.push({ family: familyCode });
      if (categoryCode) andConditions.push({ category: categoryCode });
      if (brand) andConditions.push({ brand });

      if (onlyLocked) {
        const lockedSkus = locks.map((l) => l.sku);
        andConditions.push({ sku: { in: lockedSkus.length > 0 ? lockedSkus : ['__NONE__'] } });
      }

      if (onlyHigherMarkup) {
        const higherRules = rules.filter((r) => Number(r.kB2b) > 3.0001);
        const higherOr: any[] = [];
        for (const hr of higherRules) {
          if (hr.scopeType === 'EXACT_PATH' && hr.groupCode && hr.familyCode && hr.categoryCode) {
            higherOr.push({
              productGroup: hr.groupCode,
              family: hr.familyCode,
              category: hr.categoryCode,
            });
          } else if (hr.scopeType === 'CATEGORY_CODE' && hr.categoryCode) {
            higherOr.push({ category: hr.categoryCode });
          } else if (hr.scopeType === 'GROUP_FAMILY' && hr.groupCode && hr.familyCode) {
            higherOr.push({ productGroup: hr.groupCode, family: hr.familyCode });
          } else if (hr.scopeType === 'GROUP' && hr.groupCode) {
            higherOr.push({ productGroup: hr.groupCode });
          }
        }
        andConditions.push({ OR: higherOr.length > 0 ? higherOr : [{ sku: '__NONE__' }] });
      }

      const where = andConditions.length > 0 ? { AND: andConditions } : {};

      const [products, total] = await Promise.all([
        prisma.product.findMany({
          where,
          select: {
            id: true,
            sku: true,
            title: true,
            originalName: true,
            brand: true,
            productGroup: true,
            family: true,
            category: true,
            unit: true,
            unit2: true,
            unitMultiplier: true,
            price: true,
            priceB2b: true,
            stock: true,
            stockEk: true,
            isFlashPromoLock: true,
          },
          orderBy: { sku: 'asc' },
          skip: offset,
          take: limit,
        }),
        prisma.product.count({ where }),
      ]);

      const skus = products.map((p) => p.sku);
      const strippedCodes = skus.map((s) => s.replace(/^[A-Z0-9]+\.\s*/i, '').trim()).filter(Boolean);

      const elmarkList =
        skus.length > 0
          ? await prisma.elmarkProcessedProduct.findMany({
              where: {
                OR: [
                  { sku: { in: skus } },
                  { elmarkCode: { in: [...skus, ...strippedCodes] } },
                ],
              },
              select: {
                sku: true,
                elmarkCode: true,
                purchasePrice: true,
                lastSyncedPurchasePrice: true,
                lastSyncedPrice: true,
              },
            })
          : [];

      const elmarkMap = new Map<string, any>();
      for (const ep of elmarkList) {
        if (ep.sku) elmarkMap.set(ep.sku.trim().toUpperCase(), ep);
        if (ep.elmarkCode) elmarkMap.set(ep.elmarkCode.trim().toUpperCase(), ep);
      }

      const items = products.map((p) => {
        const ep =
          elmarkMap.get(p.sku.trim().toUpperCase()) ||
          elmarkMap.get(p.sku.replace(/^[A-Z0-9]+\.\s*/i, '').trim().toUpperCase()) ||
          null;

        const prodPackDivisor = getProductPackDivisor(p);
        const existingB2b =
          p.priceB2b > 0 ? roundTo(Number(p.priceB2b) / prodPackDivisor, 5) : null;
        const existingArc =
          p.price > 0 ? roundTo(Number(p.price) / prodPackDivisor, 5) : null;
        const existingLve =
          existingArc != null ? roundTo(existingArc / 1.22, existingArc < 1 ? 4 : 2) : null;
        const existingVaelk =
          ep?.lastSyncedPrice && ep.lastSyncedPrice > 0 ? Number(ep.lastSyncedPrice) : null;

        const effectiveCost =
          ep?.purchasePrice && ep.purchasePrice > 0
            ? Number(ep.purchasePrice)
            : ep?.lastSyncedPurchasePrice && ep.lastSyncedPurchasePrice > 0
              ? Number(ep.lastSyncedPurchasePrice)
              : existingB2b != null && existingB2b > 0
                ? roundTo(existingB2b / 3.0, 4)
                : existingArc != null && existingArc > 0
                  ? roundTo(existingArc / 3.66, 4)
                  : 0;

        const sim = evaluateProductPricingSimulation({
          sku: p.sku,
          effectiveUnitCost: effectiveCost,
          existingPrices: {
            B2B: existingB2b,
            LVE: existingLve,
            ARC: existingArc,
            VAELK: existingVaelk,
          },
          productMeta: {
            groupCode: p.productGroup,
            familyCode: p.family,
            categoryCode: p.category,
            brandCode: p.brand,
            unit: p.unit,
            isFlashPromoLock: p.isFlashPromoLock,
          },
          rules,
          locks,
        });

        return {
          id: p.id,
          sku: p.sku,
          elmarkCode: ep?.elmarkCode ?? null,
          title: p.title || p.originalName || p.sku,
          name: p.title || p.originalName || p.sku,
          originalName: p.originalName,
          brand: p.brand,
          groupCode: p.productGroup,
          familyCode: p.family,
          categoryCode: p.category,
          unit: p.unit,
          um1: p.unit,
          unit2: p.unit2,
          unitMultiplier: p.unitMultiplier ?? 1,
          armoltip: p.unitMultiplier ?? 1,
          stockPr: p.stock,
          stockEk: p.stockEk,
          isFlashPromoLock: p.isFlashPromoLock,
          effectiveCost: roundTo(effectiveCost, 4),
          purchaseCost: roundTo(effectiveCost, 4),
          priceB2b: existingB2b,
          priceLve: existingLve,
          priceArc: existingArc,
          priceVaelk: existingVaelk,
          prices: {
            B2B: existingB2b,
            LVE: existingLve,
            ARC: existingArc,
            VAELK: existingVaelk,
          },
          existingPrices: sim.existingPrices,
          calculatedPrices: sim.calculatedPrices,
          finalPrices: sim.finalPrices,
          priceActions: sim.priceActions,
          ruleApplied: sim.ruleApplied,
          status: sim.status,
          statusLabel: sim.statusLabel,
          isLocked: sim.isLocked,
          lockedLists: sim.lock?.lockedLists ?? [],
          lockReason: sim.lock?.reason ?? null,
          lock: sim.lock,
        };
      });

      return reply.status(200).send({
        items,
        total,
        limit,
        offset,
        facets: {
          groups,
          families,
          categories,
          brands,
        },
      });
    } catch (error: any) {
      log.error('Errore GET /catalog', { error: error?.message || String(error), module: LOG_MODULE });
      return reply.status(500).send({ error: error?.message || 'Errore ricerca catalogo listini' });
    }
  });

  fastify.post('/api/admin/zucchetti-listini/catalog/apply', async (request, reply) => {
    try {
      const body = (request.body || {}) as {
        items?: ZucchettiSyncPricesBatchItem[];
        skus?: string[];
        sku?: string;
        filter?: {
          groupCode?: string;
          familyCode?: string;
          categoryCode?: string;
          brand?: string;
        };
        netCost?: number;
        targetLists?: string[];
        manualPrices?: Record<string, number>;
        tiers?: Array<{ minQty: number; price: number; listCode: string }>;
        validFrom?: string;
        validTo?: string;
        forceManualDowngrade?: boolean;
        syncArcodric?: boolean;
        approveQuarantine?: boolean;
        targetSandbox?: boolean;
        writeMode?: 'UPDATE' | 'HISTORICIZE';
      };

      const normalizedTiers = Array.isArray(body.tiers)
        ? body.tiers
            .map((t) => ({
              minQty: Math.max(0, parseNumberParam(t.minQty, 0)),
              price: parseNumberParam(t.price, 0),
              listCode: String(t.listCode || 'B2B').trim(),
            }))
            .filter((t) => t.price > 0)
            .sort((a, b) => a.minQty - b.minQty)
        : undefined;

      let batchItems: ZucchettiSyncPricesBatchItem[] = [];

      if (Array.isArray(body.items) && body.items.length > 0) {
        batchItems = body.items
          .filter((item) => item && String(item.sku || '').trim().length > 0)
          .map((item) => ({
            sku: String(item.sku).trim(),
            netCost: item.netCost,
            targetLists: item.targetLists ?? body.targetLists,
            tiers: item.tiers ?? normalizedTiers,
            validFrom: item.validFrom ?? body.validFrom,
            validTo: item.validTo ?? body.validTo,
            forceManualDowngrade:
              item.forceManualDowngrade ?? parseBooleanParam(body.forceManualDowngrade, false),
            manualPrices: item.manualPrices ?? body.manualPrices,
            syncArcodric: item.syncArcodric ?? parseBooleanParam(body.syncArcodric, false),
            arcodric: item.arcodric,
          }));
      } else {
        let targetSkus: string[] = [];
        if (Array.isArray(body.skus) && body.skus.length > 0) {
          targetSkus = body.skus.map((s) => String(s || '').trim()).filter(Boolean);
        } else if (body.sku && String(body.sku).trim()) {
          targetSkus = [String(body.sku).trim()];
        } else if (body.filter) {
          const fWhere: any = {};
          if (body.filter.groupCode) fWhere.productGroup = normalizeCode(body.filter.groupCode);
          if (body.filter.familyCode) fWhere.family = normalizeCode(body.filter.familyCode);
          if (body.filter.categoryCode) fWhere.category = normalizeCode(body.filter.categoryCode);
          if (body.filter.brand) fWhere.brand = normalizeCode(body.filter.brand);
          if (Object.keys(fWhere).length > 0) {
            const matched = await prisma.product.findMany({
              where: fWhere,
              select: { sku: true },
              take: 2000,
            });
            targetSkus = matched.map((m) => m.sku);
          }
        }

        const uniqueSkus = Array.from(new Set(targetSkus));
        batchItems = uniqueSkus.map((sku) => ({
          sku,
          netCost: body.netCost !== undefined ? parseNumberParam(body.netCost, undefined as any) : undefined,
          targetLists:
            Array.isArray(body.targetLists) && body.targetLists.length > 0
              ? body.targetLists
              : undefined,
          tiers: normalizedTiers,
          validFrom: body.validFrom ? String(body.validFrom).trim() : undefined,
          validTo: body.validTo ? String(body.validTo).trim() : undefined,
          forceManualDowngrade: parseBooleanParam(body.forceManualDowngrade, false),
          manualPrices: body.manualPrices,
          syncArcodric: parseBooleanParam(body.syncArcodric, false),
        }));
      }

      if (batchItems.length === 0) {
        return reply
          .status(400)
          .send({ error: 'Specifica almeno uno SKU o un filtro valido per applicare i listini' });
      }

      const payload: ZucchettiSyncPricesBatchPayload = {
        action: ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH,
        items: batchItems,
        approveQuarantine: parseBooleanParam(body.approveQuarantine, false),
        targetSandbox: parseBooleanParam(body.targetSandbox, false),
        writeMode: body.writeMode,
        triggeredBy: getCallerUsername(request),
        sourceLabel: normalizedTiers?.length
          ? 'CATALOG_QUANTITY_TIERS'
          : body.validFrom || body.validTo
            ? 'CATALOG_TIMED_PROMO'
            : 'CATALOG_EDITOR',
      };

      const job = await zucchettiListiniQueue.add(
        ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH,
        payload
      );

      log.info(
        `🏷️ [Zucchetti Listini] Catalog Apply (${batchItems.length} SKU, source=${payload.sourceLabel}) accodato da ${payload.triggeredBy}`,
        { jobId: job.id, dryRunMode: isDryRunMode(), module: LOG_MODULE }
      );

      return reply.status(200).send({
        success: true,
        jobId: String(job.id),
        queuedCount: batchItems.length,
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
      });
    } catch (error: any) {
      log.error('Errore POST /catalog/apply', {
        error: error?.message || String(error),
        module: LOG_MODULE,
      });
      return reply.status(500).send({ error: error?.message || 'Errore applicazione modifiche catalogo' });
    }
  });

  // --------------------------------------------------------------------------
  // 13. GET /api/admin/zucchetti-listini/history (Storico, Audit, XML & Coda)
  // --------------------------------------------------------------------------
  fastify.get('/api/admin/zucchetti-listini/history', async (_request, reply) => {
    try {
      const [documents, rawPriceHistory, productChanges, workerLogs] = await Promise.all([
        prisma.inboundSupplierDocument.findMany({
          orderBy: { updatedAt: 'desc' },
          take: 50,
          include: {
            _count: { select: { rows: true } },
          },
        }),
        prisma.priceHistory.findMany({
          orderBy: { changedAt: 'desc' },
          take: 100,
        }),
        prisma.productChange.findMany({
          where: {
            OR: [
              { source: { in: ['PRICE_SYNC', 'MANUAL', 'ZUCCHETTI_LISTINI', 'INBOUND_DOC'] } },
              { source: { contains: 'SYNC_PRICES', mode: 'insensitive' } },
              { source: { contains: 'ELMARK', mode: 'insensitive' } },
              { source: { contains: 'INBOUND_DOC', mode: 'insensitive' } },
              { source: { contains: 'CATALOG', mode: 'insensitive' } },
              { field: { startsWith: 'listino:', mode: 'insensitive' } },
              { field: { equals: 'stock:PR' } },
              { field: { contains: 'price', mode: 'insensitive' } },
            ],
          },
          orderBy: { changedAt: 'desc' },
          take: 100,
        }),
        prisma.logEntry.findMany({
          where: { category: { in: ['worker-zucchetti-listini', LOG_MODULE] } },
          orderBy: { createdAt: 'desc' },
          take: 60,
        }),
      ]);

      // Arricchimento PriceHistory con SKU e titolo prodotto
      const histIdsOrSkus = Array.from(new Set(rawPriceHistory.map((h) => h.productId)));
      const relatedProducts =
        histIdsOrSkus.length > 0
          ? await prisma.product.findMany({
              where: {
                OR: [{ id: { in: histIdsOrSkus } }, { sku: { in: histIdsOrSkus } }],
              },
              select: { id: true, sku: true, title: true, originalName: true, brand: true },
            })
          : [];

      const prodLookup = new Map<string, any>();
      for (const p of relatedProducts) {
        prodLookup.set(p.id, p);
        prodLookup.set(p.sku, p);
      }

      const changeByProductId = new Map<string, any>();
      for (const ch of productChanges) {
        if (!changeByProductId.has(ch.productId)) {
          changeByProductId.set(ch.productId, ch);
        }
      }

      const priceHistory = rawPriceHistory.map((h) => {
        const p = prodLookup.get(h.productId);
        const relChange = changeByProductId.get(h.productId);
        const rawField = String(relChange?.field || '').trim();
        const lowerField = rawField.toLowerCase();
        let inferredList = 'B2B';
        if (lowerField.startsWith('listino:')) {
          const listSuffix = rawField.slice('listino:'.length).trim();
          const upperSuffix = listSuffix.toUpperCase();
          if (upperSuffix === 'LVE') inferredList = 'LVE';
          else if (upperSuffix === 'ARC') inferredList = 'ARC';
          else if (upperSuffix === 'VAELK') inferredList = 'VAELK';
          else if (upperSuffix === 'SRAP') inferredList = 'SRAP';
          else if (upperSuffix === 'ISI') inferredList = 'isi';
          else if (upperSuffix === 'NOUS') inferredList = 'nous';
          else if (upperSuffix === 'LISPR') inferredList = 'LISPR';
          else if (upperSuffix === 'B2B') inferredList = 'B2B';
          else if (listSuffix) inferredList = listSuffix;
        } else if (lowerField.includes('b2b')) {
          inferredList = 'B2B';
        } else if (lowerField === 'price') {
          inferredList = 'ARC';
        }
        const deltaPct =
          h.oldPrice > 0 ? roundTo(((h.newPrice - h.oldPrice) / h.oldPrice) * 100, 2) : null;
        return {
          ...h,
          sku: p?.sku || h.productId,
          title: p?.title || p?.originalName || null,
          brand: p?.brand || null,
          listCode: inferredList,
          source: relChange?.source || 'ZUCCHETTI_LISTINI',
          deltaPct,
        };
      });

      // Estrazione anteprime XML (sia dai documenti caricati sia dai batch loggati dal worker)
      const xmlLogs: Array<{
        id: string;
        source: string;
        label: string;
        erpSerialNumber: string | null;
        dryRun: boolean;
        xmlPayload: string;
        createdAt: Date;
      }> = [];

      for (const d of documents) {
        if (d.erpXmlLog) {
          xmlLogs.push({
            id: `doc-${d.id}`,
            source: 'INBOUND_DOCUMENT',
            label: `${d.supplierName} — Doc #${d.docNumber} (${d.accountingMode})`,
            erpSerialNumber: d.erpSerialNumber,
            dryRun: d.status === 'APPLIED_DRY_RUN' || isDryRunMode(),
            xmlPayload: d.erpXmlLog,
            createdAt: d.updatedAt,
          });
        }
      }

      for (const entry of workerLogs) {
        const dataObj = (entry.data as Record<string, any> | null) || null;
        const xmlPrezzi = typeof dataObj?.xmlPrezzi === 'string' ? dataObj.xmlPrezzi.trim() : '';
        const xmlArticoli =
          typeof dataObj?.xmlArticoli === 'string' && dataObj.xmlArticoli.trim()
            ? dataObj.xmlArticoli.trim()
            : typeof dataObj?.xmlArticoliSample === 'string'
              ? dataObj.xmlArticoliSample.trim()
              : '';
        const combinedWorkerXml = [xmlPrezzi, xmlArticoli].filter(Boolean).join('\n\n');
        const directXml =
          dataObj?.xmlPayload || dataObj?.erpXml || dataObj?.erpXmlLog || dataObj?.xml;
        const xmlStr =
          combinedWorkerXml ||
          (typeof directXml === 'string' ? directXml.trim() : '');

        if (xmlStr.length > 0) {
          xmlLogs.push({
            id: `log-${entry.id}`,
            source:
              dataObj?.boName ||
              (xmlPrezzi && xmlArticoli
                ? 'ADHOC_PREZZI + ADHOC_ARTICOLI'
                : xmlPrezzi
                  ? 'ADHOC_PREZZI'
                  : xmlArticoli
                    ? 'ADHOC_ARTICOLI'
                    : 'BATCH_SYNC'),
            label: entry.message,
            erpSerialNumber: dataObj?.erpSerialNumber || dataObj?.mmserial || null,
            dryRun: Boolean(dataObj?.dryRun ?? isDryRunMode()),
            xmlPayload: xmlStr,
            createdAt: entry.createdAt,
          });
        }
      }

      // Stato coda BullMQ con fallback sicuro
      let queueStatus: any = {
        counts: { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 },
        recentJobs: [],
        available: false,
      };

      try {
        const [counts, jobs] = await Promise.race([
          Promise.all([
            zucchettiListiniQueue.getJobCounts(
              'waiting',
              'active',
              'completed',
              'failed',
              'delayed'
            ),
            zucchettiListiniQueue.getJobs(['active', 'waiting', 'completed', 'failed'], 0, 20),
          ]),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Redis queue inspect timeout')), 2500)
          ),
        ]);

        const recentJobs = await Promise.all(
          jobs.map(async (j) => ({
            id: String(j.id),
            name: j.name,
            state: await j.getState().catch(() => 'unknown'),
            timestamp: j.timestamp,
            finishedOn: j.finishedOn || null,
            failedReason: j.failedReason || null,
            data: j.data,
            returnvalue: j.returnvalue || null,
          }))
        );

        queueStatus = {
          counts,
          recentJobs,
          available: true,
        };
      } catch (qErr) {
        log.warn('Impossibile ispezionare stato live zucchettiListiniQueue in /history', {
          error: qErr instanceof Error ? qErr.message : String(qErr),
          module: LOG_MODULE,
        });
      }

      return reply.status(200).send({
        documents: documents.map((d) => ({
          ...d,
          rowsCount: d._count?.rows ?? 0,
        })),
        priceHistory,
        productChanges,
        xmlLogs,
        workerLogs,
        queueStatus,
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
        supportedPriceLists: ZUCCHETTI_PRICE_LISTS,
      });
    } catch (error: any) {
      log.error('Errore GET /history', { error: error?.message || String(error), module: LOG_MODULE });
      return reply.status(500).send({ error: error?.message || 'Errore caricamento storico e coda ERP' });
    }
  });

  // ==========================================================================
  // 14. AUTOPILOT PREZZI ELMARK (ON/OFF + FREQUENZA + AVVIO IMMEDIATO)
  // ==========================================================================
  const ELMARK_AUTOPILOT_JOB_ID = 'elmark-auto-listini';
  const ELMARK_AUTOPILOT_COMMAND = 'AUTO_SYNC_ELMARK_PRICES';

  function buildElmarkCron(intervalValue: number, intervalUnit: string, startTime?: string | null): string {
    let hour = '3';
    let minute = '0';
    if (startTime && /^\d{1,2}:\d{2}$/.test(startTime.trim())) {
      const [h, m] = startTime.trim().split(':');
      hour = String(Math.min(23, Math.max(0, parseInt(h, 10) || 0)));
      minute = String(Math.min(59, Math.max(0, parseInt(m, 10) || 0)));
    }
    const val = Math.max(1, Math.round(intervalValue || 1));
    if (intervalUnit === 'hours') {
      return `${minute} */${val} * * *`;
    }
    return `${minute} ${hour} */${val} * *`;
  }

  fastify.get('/api/admin/zucchetti-listini/elmark/autopilot', { preHandler: [authenticate] }, async (_request, reply) => {
    try {
      const [cfg, lastLog] = await Promise.all([
        prisma.schedulerConfig.findUnique({ where: { jobId: ELMARK_AUTOPILOT_JOB_ID } }),
        prisma.logEntry
          .findFirst({
            where: {
              category: 'worker-zucchetti-listini',
              OR: [
                { message: { contains: 'Autopilot Elmark', mode: 'insensitive' } },
                { message: { contains: 'SYNC_PRICES_BATCH', mode: 'insensitive' } },
                { message: { contains: 'ELMARK', mode: 'insensitive' } },
              ],
            },
            orderBy: { createdAt: 'desc' },
          })
          .catch(() => null),
      ]);

      let nextRun: number | null = null;
      let cronExpression: string | null = null;
      try {
        const repeatables = await Promise.race([
          zucchettiListiniQueue.getRepeatableJobs(),
          new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 1500)),
        ]);
        const match = repeatables.find((r) => r.name === ELMARK_AUTOPILOT_COMMAND);
        if (match) {
          nextRun = match.next ?? null;
          cronExpression = match.pattern ?? null;
        }
      } catch {
        // ignore redis timeout
      }

      return reply.status(200).send({
        enabled: cfg?.enabled ?? false,
        intervalValue: cfg?.intervalValue ?? 1,
        intervalUnit: (cfg?.intervalUnit as 'hours' | 'days') || 'days',
        startTime: cfg?.startTime || '03:00',
        nextRun,
        cronExpression,
        lastRunAt: lastLog?.createdAt || cfg?.updatedAt || null,
        lastRunMessage: lastLog?.message || null,
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
      });
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message || 'Errore lettura stato Autopilot Elmark' });
    }
  });

  fastify.put('/api/admin/zucchetti-listini/elmark/autopilot', { preHandler: [authenticate] }, async (request, reply) => {
    try {
      const body = (request.body as Record<string, any>) || {};
      const enabled = parseBooleanParam(body.enabled, false);
      const intervalUnit = body.intervalUnit === 'hours' ? 'hours' : 'days';
      const intervalValue = Math.max(1, Math.min(30, Math.round(parseNumberParam(body.intervalValue, 1))));
      const startTime =
        typeof body.startTime === 'string' && /^\d{1,2}:\d{2}$/.test(body.startTime.trim())
          ? body.startTime.trim()
          : '03:00';

      const saved = await prisma.schedulerConfig.upsert({
        where: { jobId: ELMARK_AUTOPILOT_JOB_ID },
        update: { enabled, intervalValue, intervalUnit, startTime },
        create: { jobId: ELMARK_AUTOPILOT_JOB_ID, enabled, intervalValue, intervalUnit, startTime },
      });

      let cronExpression: string | null = null;
      try {
        const repeatables = await zucchettiListiniQueue.getRepeatableJobs();
        for (const rj of repeatables) {
          if (rj.name === ELMARK_AUTOPILOT_COMMAND) {
            await zucchettiListiniQueue.removeRepeatableByKey(rj.key);
          }
        }
        if (enabled) {
          cronExpression = buildElmarkCron(intervalValue, intervalUnit, startTime);
          await zucchettiListiniQueue.add(
            ELMARK_AUTOPILOT_COMMAND,
            {
              action: ELMARK_AUTOPILOT_COMMAND,
              triggeredBy: getCallerUsername(request),
              source: 'elmark-autopilot',
            },
            {
              repeat: { pattern: cronExpression },
              jobId: `${ELMARK_AUTOPILOT_COMMAND}_${ELMARK_AUTOPILOT_JOB_ID}`,
            }
          );
        }
      } catch (qErr: any) {
        log.warn(`Avviso scheduling Redis Autopilot Elmark: ${qErr?.message}`, { module: LOG_MODULE });
      }

      log.info(
        `[Autopilot Prezzi Elmark] ${enabled ? 'ATTIVATO' : 'DISATTIVATO'} da ${getCallerUsername(request)} (${intervalValue} ${intervalUnit} @ ${startTime})`,
        { module: LOG_MODULE }
      );

      return reply.status(200).send({
        success: true,
        enabled: saved.enabled,
        intervalValue: saved.intervalValue,
        intervalUnit: saved.intervalUnit,
        startTime: saved.startTime || '03:00',
        cronExpression,
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
      });
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message || 'Errore salvataggio Autopilot Elmark' });
    }
  });

  fastify.post('/api/admin/zucchetti-listini/elmark/run-now', { preHandler: [authenticate] }, async (request, reply) => {
    try {
      const caller = getCallerUsername(request);
      const job = await zucchettiListiniQueue.add('AUTO_SYNC_ELMARK_PRICES', {
        action: 'AUTO_SYNC_ELMARK_PRICES',
        triggeredBy: caller,
        sourceLabel: 'ELMARK_MANUAL_TRIGGER',
      });

      return reply.status(200).send({
        success: true,
        jobId: String(job.id),
        dryRun: isDryRunMode(),
        dryRunMode: isDryRunMode(),
        message: isDryRunMode()
          ? 'Aggiornamento prezzi Elmark messo in coda (Modalità Dry-Run protetta: nessuna modifica inviata a Zucchetti).'
          : 'Aggiornamento prezzi Elmark avviato in coda verso Zucchetti.',
      });
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message || 'Errore avvio aggiornamento Elmark' });
    }
  });
}

// ============================================================================
// Helper Rilevamento Categorie Zucchetti Non Mappate (cadono su GLOBAL_DEFAULT)
// ============================================================================

function computeUnmappedCategories(
  productCombos: Array<{
    productGroup: string | null;
    family: string | null;
    category: string | null;
    _count: { _all: number };
  }>,
  activeRules: any[]
): Array<{
  groupCode: string | null;
  familyCode: string | null;
  categoryCode: string | null;
  skuCount: number;
}> {
  const pkgDetect = (zucchettiPkg as any).detectUnmappedZucchettiCategories;
  if (typeof pkgDetect === 'function') {
    try {
      const normalizedInput = productCombos.map((c) => ({
        productGroup: c.productGroup,
        family: c.family,
        category: c.category,
        groupCode: c.productGroup,
        familyCode: c.family,
        categoryCode: c.category,
        skuCount: c._count._all,
      }));
      const res = pkgDetect(normalizedInput, activeRules);
      if (Array.isArray(res)) {
        return res.map((r: any) => ({
          groupCode: normalizeCode(r.groupCode ?? r.productGroup),
          familyCode: normalizeCode(r.familyCode ?? r.family),
          categoryCode: normalizeCode(r.categoryCode ?? r.category),
          skuCount: Number(r.skuCount ?? r.count ?? 1),
        }));
      }
    } catch {
      // fallback locale sotto
    }
  }

  const unmapped: Array<{
    groupCode: string | null;
    familyCode: string | null;
    categoryCode: string | null;
    skuCount: number;
  }> = [];

  for (const combo of productCombos) {
    const g = normalizeCode(combo.productGroup);
    const f = normalizeCode(combo.family);
    const c = normalizeCode(combo.category);
    if (!g && !f && !c) continue;

    const hasSpecificRule = activeRules.some((r) => {
      if (r.scopeType === 'EXACT_PATH') {
        return (
          normalizeCode(r.groupCode) === g &&
          normalizeCode(r.familyCode) === f &&
          normalizeCode(r.categoryCode) === c
        );
      }
      if (r.scopeType === 'CATEGORY_CODE') {
        return Boolean(c && normalizeCode(r.categoryCode) === c);
      }
      if (r.scopeType === 'GROUP_FAMILY') {
        return Boolean(g && f && normalizeCode(r.groupCode) === g && normalizeCode(r.familyCode) === f);
      }
      if (r.scopeType === 'GROUP') {
        return Boolean(g && normalizeCode(r.groupCode) === g);
      }
      return false;
    });

    if (!hasSpecificRule) {
      unmapped.push({
        groupCode: g,
        familyCode: f,
        categoryCode: c,
        skuCount: combo._count._all,
      });
    }
  }

  return unmapped.sort((a, b) => b.skuCount - a.skuCount);
}
