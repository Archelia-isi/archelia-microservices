import type { Job } from 'bullmq';
import {
  isDatabaseSafeToWrite,
  withZucchettiSoapservLock,
  type ZucchettiSyncPricesBatchPayload,
} from '@archelia/core';
import { prisma, seedOfficialMarkupRegistry } from '@archelia/database';
import {
  zucchettiBoClientV36,
  buildAdhocPrezziBatchXml,
  buildAdhocArticoliArcodricBatchXml,
  evaluateArticlePricing,
  ZUCCHETTI_OPEN_END_DATE,
  ZUCCHETTI_SALES_PRICE_LISTS,
  type AdhocPrezziOperationInput,
  type AdhocPrezziTierInput,
  type AdhocPrezziReplaceMode,
  type ZucchettiSalesPriceListCode,
} from '@archelia/zucchetti';
import { readErpAndCatalogStateForSkus } from '../services/erpStateReader.js';
import {
  propagateSkuBatchDownstream,
  type SkuCascadeMutation,
  type CascadePropagationResult,
} from '../services/cascadePropagator.js';
import { workerLog, persistWorkerAuditLog } from '../services/workerLogger.js';

export interface SyncPricesBatchSkuSummary {
  sku: string;
  netCost: number;
  ruleAppliedName: string;
  ruleClassCode: string;
  listsUpdated: string[];
  listsInserted: string[];
  listsSkippedHigherExisting: string[];
  listsQuarantined: string[];
  listsBlockedUndercost: string[];
  listsLocked: string[];
  listsNoiseSkipped: string[];
  warnings: string[];
}

export interface SyncPricesBatchJobResult {
  status: 'APPLIED_LIVE' | 'APPLIED_DRY_RUN' | 'NO_CHANGES';
  dryRun: boolean;
  vqrReachable: boolean;
  evaluatedSkusCount: number;
  writtenOperationsCount: number;
  arcodricUpdatedCount: number;
  skippedHigherExistingCount: number;
  quarantinedCount: number;
  blockedUndercostCount: number;
  lockedCount: number;
  noiseSkippedCount: number;
  prezziXml?: string;
  articoliXml?: string;
  cascade?: CascadePropagationResult;
  itemsSummary: SyncPricesBatchSkuSummary[];
}

function isTemporaryPromoWindow(validFrom?: string, validTo?: string): boolean {
  if (!validTo) return false;
  const cleanTo = validTo.trim();
  return Boolean(cleanTo && cleanTo !== ZUCCHETTI_OPEN_END_DATE);
}

/**
 * Processor BullMQ per `ZUCCHETTI_LISTINI_JOBS.SYNC_PRICES_BATCH`:
 * 1) Carica regole `ZucchettiPriceListRule` + `ZucchettiSkuPriceLock` (con auto-seed se vuoto)
 * 2) Legge stato attivo Zucchetti (`vqrArtSalReader` con fallback sicuro su DB `v2-development` se VPN offline)
 * 3) Valuta ogni listino con `evaluateArticlePricing` applicando rigorosamente la **Regola Solo al Rialzo**
 *    (`existing >= calculated && !forceManualDowngrade` -> `SKIP_HIGHER_EXISTING`, ZERO scritture ERP)
 *    e i **5 Guardrail Salvavita**
 * 4) Acquisisce il mutex distribuito Redis `withZucchettiSoapservLock` ed esegue `ADHOC_PREZZI`
 *    (+ `ADHOC_ARTICOLI` `ARCODRIC` se richiesto) tramite `zucchettiBoClientV36` (Dry-Run se `ENABLE_GLOBAL_WRITES !== 'true'`)
 * 5) Propaga a cascata su DB Neon (`v2-development`), `PriceHistory`, `ProductChange`, Typesense e `shopifyProductsQueue`.
 */
export async function processSyncPricesBatchJob(
  job: Job<ZucchettiSyncPricesBatchPayload>
): Promise<SyncPricesBatchJobResult> {
  const payload = job.data;
  const rawItems = Array.isArray(payload?.items) ? payload.items : [];

  if (rawItems.length === 0) {
    return {
      status: 'NO_CHANGES',
      dryRun: process.env.ENABLE_GLOBAL_WRITES !== 'true',
      vqrReachable: true,
      evaluatedSkusCount: 0,
      writtenOperationsCount: 0,
      arcodricUpdatedCount: 0,
      skippedHigherExistingCount: 0,
      quarantinedCount: 0,
      blockedUndercostCount: 0,
      lockedCount: 0,
      noiseSkippedCount: 0,
      itemsSummary: [],
    };
  }

  // 1. Carica Registro dei Ricarichi e Price Lock da DB v2-development
  let rules = await prisma.zucchettiPriceListRule.findMany({
    where: { isActive: true },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
  });

  if (rules.length === 0 && isDatabaseSafeToWrite()) {
    await seedOfficialMarkupRegistry(prisma);
    rules = await prisma.zucchettiPriceListRule.findMany({
      where: { isActive: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
  }

  const locks = await prisma.zucchettiSkuPriceLock.findMany({
    where: { isActive: true },
  });

  // 2. Lettura stato attivo Zucchetti VQR + catalogo DB
  const requestedSkus = rawItems.map((it) => String(it.sku || '').trim()).filter(Boolean);
  const erpStateBatch = await readErpAndCatalogStateForSkus(requestedSkus, {
    useSandboxTest: payload.targetSandbox,
  });

  const replaceMode: AdhocPrezziReplaceMode =
    payload.writeMode === 'HISTORICIZE' ? 'MODE_B' : 'MODE_A';

  const adhocPrezziOps: AdhocPrezziOperationInput[] = [];
  const arcodricUpdates: Array<{ sku: string; arcodric: string }> = [];
  const seenArcodricSkus = new Set<string>();
  const seenBatchCanonicalSkus = new Set<string>();
  const cascadeMutations: SkuCascadeMutation[] = [];
  const itemsSummary: SyncPricesBatchSkuSummary[] = [];

  let skippedHigherExistingCount = 0;
  let quarantinedCount = 0;
  let blockedUndercostCount = 0;
  let lockedCount = 0;
  let noiseSkippedCount = 0;

  // 3. Valutazione matematica e preparazione operazioni XML per ogni articolo
  for (const item of rawItems) {
    const cleanInputSku = String(item.sku || '').trim();
    if (!cleanInputSku) continue;

    const erpState = erpStateBatch.bySku.get(cleanInputSku);
    const canonicalSku = erpState?.sku || cleanInputSku;
    const canonicalKey = `${canonicalSku.toUpperCase()}|${item.validFrom || ''}|${item.validTo || ''}`;
    if (seenBatchCanonicalSkus.has(canonicalKey)) continue;
    seenBatchCanonicalSkus.add(canonicalKey);

    const effectiveNetCost =
      typeof item.netCost === 'number' && Number.isFinite(item.netCost) && item.netCost > 0
        ? item.netCost
        : erpState?.bestKnownNetCost ?? 0;

    const evaluation = evaluateArticlePricing({
      article: {
        sku: canonicalSku,
        groupCode: erpState?.groupCode || null,
        familyCode: erpState?.familyCode || null,
        categoryCode: erpState?.categoryCode || null,
        brandCode: erpState?.brandCode || null,
        arcodric: erpState?.arcodric || null,
      },
      netCost: effectiveNetCost,
      existingPrices: erpState?.activePriceValues ?? {},
      rules,
      locks,
      targetLists: item.targetLists,
      unit: erpState?.um1 || 'PZ',
      manualOverridePrices: item.manualPrices ?? null,
      forceManualDowngrade: Boolean(item.forceManualDowngrade),
      approveQuarantine: Boolean(payload.approveQuarantine),
      isFlashPromoLock: Boolean(erpState?.isFlashPromoLock),
      includeBuiltInFallbackRules: true,
    });

    const skuSummary: SyncPricesBatchSkuSummary = {
      sku: canonicalSku,
      netCost: effectiveNetCost,
      ruleAppliedName: evaluation.ruleApplied.name,
      ruleClassCode: evaluation.ruleApplied.zucchettiClassCode,
      listsUpdated: [],
      listsInserted: [],
      listsSkippedHigherExisting: [],
      listsQuarantined: [],
      listsBlockedUndercost: [],
      listsLocked: [],
      listsNoiseSkipped: [],
      warnings: [...evaluation.warnings],
    };

    const updatedListPricesForCascade: Partial<Record<string, number>> = {};
    const previousListPricesForCascade: Partial<Record<string, number>> = {
      ...(erpState?.activePriceValues ?? {}),
    };

    const targetFilterSet =
      item.targetLists && item.targetLists.length > 0
        ? new Set(item.targetLists.map((l) => l.trim()))
        : null;

    const isTempPromo = isTemporaryPromoWindow(item.validFrom, item.validTo);

    for (const listCode of ZUCCHETTI_SALES_PRICE_LISTS) {
      if (targetFilterSet && !targetFilterSet.has(listCode)) {
        continue;
      }

      const listEval = evaluation.evaluations[listCode as ZucchettiSalesPriceListCode];
      if (!listEval) continue;

      switch (listEval.action) {
        case 'SKIP_HIGHER_EXISTING':
          skuSummary.listsSkippedHigherExisting.push(listCode);
          skippedHigherExistingCount++;
          break;
        case 'QUARANTINE_JUMP':
          skuSummary.listsQuarantined.push(listCode);
          quarantinedCount++;
          break;
        case 'BLOCKED_UNDERCOST':
          skuSummary.listsBlockedUndercost.push(listCode);
          blockedUndercostCount++;
          break;
        case 'LOCKED':
          skuSummary.listsLocked.push(listCode);
          lockedCount++;
          break;
        case 'NOISE_SKIP':
          skuSummary.listsNoiseSkipped.push(listCode);
          noiseSkippedCount++;
          break;
        default:
          break;
      }

      // Scaglioni custom dedicati a questo listino (es. da Tab 3 "Esplora & Modifica Listini")
      const customTiersForList: AdhocPrezziTierInput[] = (item.tiers || [])
        .filter((t) => t.listCode === listCode && t.price > 0 && t.minQty >= 0)
        .map((t) => ({
          minQty: t.minQty,
          price: t.price,
        }));

      const hasExplicitMultiQtyTiers = customTiersForList.some((t) => (t.minQty ?? 0) > 0);

      // Se l'operatore ha inviato scaglioni quantità (es. >= 50 pz, >= 100 pz) o una promo temporanea con date chiuse,
      // consentiamo la scrittura solo se il listino NON è bloccato (né Price Lock né Flash Promo Lock né Sottocosto)
      const allowSpecialTiersOrWindow =
        (hasExplicitMultiQtyTiers || isTempPromo) &&
        listEval.action !== 'LOCKED' &&
        listEval.action !== 'BLOCKED_UNDERCOST' &&
        (listEval.action !== 'QUARANTINE_JUMP' || payload.approveQuarantine === true);

      if (!listEval.shouldWriteErp && !allowSpecialTiersOrWindow) {
        continue;
      }

      // Doppia Guardia di Difesa in Profondità sulla Regola Tassativa Sezione 2.3 ("Solo al Rialzo"):
      // Se non è una promo temporanea a scadenza e non ci sono scaglioni quantità > 0,
      // e existingPrice >= finalPrice senza forceManualDowngrade -> VIETATO scrivere!
      if (
        !isTempPromo &&
        !hasExplicitMultiQtyTiers &&
        !item.forceManualDowngrade &&
        listEval.existingPrice !== null &&
        listEval.existingPrice >= listEval.finalPrice
      ) {
        if (!skuSummary.listsSkippedHigherExisting.includes(listCode)) {
          skuSummary.listsSkippedHigherExisting.push(listCode);
          skippedHigherExistingCount++;
        }
        continue;
      }

      const basePriceToWrite =
        listEval.finalPrice > 0
          ? listEval.finalPrice
          : listEval.existingPrice && listEval.existingPrice > 0
            ? listEval.existingPrice
            : listEval.calculatedPrice;

      if (!Number.isFinite(basePriceToWrite) || basePriceToWrite <= 0) {
        continue;
      }

      const activeMeta = erpState?.activePricesMeta?.[listCode];
      const shouldUseInsert =
        isTempPromo || !activeMeta || !activeMeta.cprownum || activeMeta.cprownum <= 0;

      if (shouldUseInsert) {
        adhocPrezziOps.push({
          operation: 'INSERT',
          sku: canonicalSku,
          listCode,
          price: basePriceToWrite,
          tiers: customTiersForList.length > 0 ? customTiersForList : undefined,
          maxCprownum: erpState?.maxCprownum ?? 0,
          validFrom: item.validFrom,
          validTo: item.validTo,
        });
        skuSummary.listsInserted.push(listCode);
      } else {
        adhocPrezziOps.push({
          operation: 'REPLACE',
          sku: canonicalSku,
          listCode,
          price: basePriceToWrite,
          tiers: customTiersForList.length > 0 ? customTiersForList : undefined,
          activeCprownum: activeMeta.cprownum,
          maxCprownum: Math.max(erpState?.maxCprownum ?? 0, activeMeta.cprownum),
          replaceMode,
          existingValidFrom: activeMeta.lidatatt,
          existingPrice: activeMeta.price,
          existingTiers: activeMeta.tiers?.map((t) => ({
            liquanti: t.liquanti,
            price: t.price,
          })),
          validFrom: item.validFrom,
          validTo: item.validTo,
        });
        skuSummary.listsUpdated.push(listCode);
      }

      if (!isTempPromo) {
        updatedListPricesForCascade[listCode] = basePriceToWrite;
      }
    }

    // Allineamento opzionale ARCODRIC sull'anagrafica Zucchetti (ADHOC_ARTICOLI)
    if ((item.syncArcodric || item.arcodric) && !evaluation.ruleApplied.isSkuLocked) {
      const targetArcodric = String(
        item.arcodric || evaluation.ruleApplied.zucchettiClassCode || ''
      ).trim();
      if (
        targetArcodric &&
        targetArcodric.length <= 5 &&
        targetArcodric !== (erpState?.arcodric || '').trim() &&
        !seenArcodricSkus.has(canonicalSku)
      ) {
        seenArcodricSkus.add(canonicalSku);
        arcodricUpdates.push({ sku: canonicalSku, arcodric: targetArcodric });
      }
    }

    if (Object.keys(updatedListPricesForCascade).length > 0) {
      cascadeMutations.push({
        sku: canonicalSku,
        netPurchaseCost: effectiveNetCost > 0 ? effectiveNetCost : undefined,
        updatedListPrices: updatedListPricesForCascade,
        previousListPrices: previousListPricesForCascade,
        sourceLabel: payload.sourceLabel || 'SYNC_PRICES_BATCH',
        triggeredBy: payload.triggeredBy,
      });
    }

    itemsSummary.push(skuSummary);
  }

  // Se nessuna operazione deve partire (es. tutti SKIP_HIGHER_EXISTING o in quarantena)
  if (adhocPrezziOps.length === 0 && arcodricUpdates.length === 0) {
    const isDryRunEnv = process.env.ENABLE_GLOBAL_WRITES !== 'true';
    await persistWorkerAuditLog(
      'info',
      `Batch prezzi valutato (${rawItems.length} SKU): nessuna scrittura ERP necessaria (${skippedHigherExistingCount} listini già più alti non toccati, ${quarantinedCount} in quarantena)`,
      {
        jobId: job.id,
        evaluatedSkusCount: rawItems.length,
        skippedHigherExistingCount,
        quarantinedCount,
        blockedUndercostCount,
        lockedCount,
      }
    );

    return {
      status: 'NO_CHANGES',
      dryRun: isDryRunEnv,
      vqrReachable: erpStateBatch.vqrReachable,
      evaluatedSkusCount: rawItems.length,
      writtenOperationsCount: 0,
      arcodricUpdatedCount: 0,
      skippedHigherExistingCount,
      quarantinedCount,
      blockedUndercostCount,
      lockedCount,
      noiseSkippedCount,
      itemsSummary,
    };
  }

  // 4. Costruzione XML V3.6 e invio protetto da mutex distribuito Redis `withZucchettiSoapservLock`
  const prezziBuild =
    adhocPrezziOps.length > 0
      ? buildAdhocPrezziBatchXml(adhocPrezziOps, { defaultReplaceMode: replaceMode })
      : null;

  const articoliXml =
    arcodricUpdates.length > 0
      ? buildAdhocArticoliArcodricBatchXml(arcodricUpdates)
      : undefined;

  const erpExecution = await withZucchettiSoapservLock(async () => {
    let dryRunFlag = process.env.ENABLE_GLOBAL_WRITES !== 'true';

    try {
      if (prezziBuild) {
        const resPrezzi = await zucchettiBoClientV36.postAdhocPrezzi(
          prezziBuild.xmlPayload,
          { useSandboxTest: payload.targetSandbox }
        );
        dryRunFlag = resPrezzi.dryRun;
        if (!resPrezzi.ok) {
          throw new Error(
            `Errore Zucchetti ADHOC_PREZZI: ${resPrezzi.errorMessage || 'risposta non OK'}`
          );
        }
      }

      if (articoliXml) {
        const resArticoli = await zucchettiBoClientV36.postAdhocArticoli(articoliXml, {
          useSandboxTest: payload.targetSandbox,
        });
        dryRunFlag = resArticoli.dryRun;
        if (!resArticoli.ok) {
          throw new Error(
            `Errore Zucchetti ADHOC_ARTICOLI (ARCODRIC): ${resArticoli.errorMessage || 'risposta non OK'}`
          );
        }
      }

      return { dryRun: dryRunFlag };
    } finally {
      if (process.env.ENABLE_GLOBAL_WRITES === 'true') {
        await zucchettiBoClientV36.releaseToken({
          useSandboxTest: payload.targetSandbox,
        });
      }
    }
  });

  // Salva l'XML reale generato nel log DB (categoria 'worker-zucchetti-listini') per ispezione in Tab 4 e LogsApp
  await persistWorkerAuditLog(
    'info',
    `${erpExecution.dryRun ? '[APPLIED_DRY_RUN]' : '[APPLIED_LIVE]'} SYNC_PRICES_BATCH completato: ${prezziBuild?.operationsCount ?? 0} righe ADHOC_PREZZI, ${arcodricUpdates.length} ARCODRIC, ${skippedHigherExistingCount} listini già più alti protetti`,
    {
      jobId: job.id,
      status: erpExecution.dryRun ? 'APPLIED_DRY_RUN' : 'APPLIED_LIVE',
      dryRun: erpExecution.dryRun,
      sourceLabel: payload.sourceLabel || 'SYNC_PRICES_BATCH',
      triggeredBy: payload.triggeredBy || 'system',
      writtenOperationsCount: prezziBuild?.operationsCount ?? 0,
      arcodricUpdatedCount: arcodricUpdates.length,
      skippedHigherExistingCount,
      quarantinedCount,
      blockedUndercostCount,
      xmlPrezzi: prezziBuild?.xmlPayload,
      xmlArticoli: articoliXml,
    }
  );

  // 5. Propagazione a cascata (DB Neon v2-development + PriceHistory + ProductChange + Typesense + Shopify Queue)
  const cascade = await propagateSkuBatchDownstream(cascadeMutations, {
    erpDryRun: erpExecution.dryRun,
    applyToDevDb: payload.applyToDevDb,
  });

  workerLog.info(
    `SYNC_PRICES_BATCH terminato [${erpExecution.dryRun ? 'APPLIED_DRY_RUN' : 'APPLIED_LIVE'}]: ${prezziBuild?.operationsCount ?? 0} scritture, ${skippedHigherExistingCount} SKIP_HIGHER_EXISTING`,
    {
      jobId: job.id,
      writtenOperationsCount: prezziBuild?.operationsCount ?? 0,
      skippedHigherExistingCount,
    }
  );

  return {
    status: erpExecution.dryRun ? 'APPLIED_DRY_RUN' : 'APPLIED_LIVE',
    dryRun: erpExecution.dryRun,
    vqrReachable: erpStateBatch.vqrReachable,
    evaluatedSkusCount: rawItems.length,
    writtenOperationsCount: prezziBuild?.operationsCount ?? 0,
    arcodricUpdatedCount: arcodricUpdates.length,
    skippedHigherExistingCount,
    quarantinedCount,
    blockedUndercostCount,
    lockedCount,
    noiseSkippedCount,
    prezziXml: prezziBuild?.xmlPayload,
    articoliXml,
    cascade,
    itemsSummary,
  };
}
