import type { Job } from 'bullmq';
import {
  isDatabaseSafeToWrite,
  withZucchettiSoapservLock,
  type ZucchettiApplyInboundDocPayload,
  type ZucchettiInboundAccountingMode,
} from '@archelia/core';
import { prisma, Prisma, seedOfficialMarkupRegistry } from '@archelia/database';
import {
  zucchettiBoClientV36,
  buildAdhocDocumentiLogisticaXml,
  buildAdhocPrezziBatchXml,
  generateLogisticsSerial,
  evaluateArticlePricing,
  computeNetInvoiceUnitCost,
  ZUCCHETTI_SALES_PRICE_LISTS,
  type AdhocLogisticaRowInput,
  type AdhocPrezziOperationInput,
  type CostBasisMode,
  type ZucchettiSalesPriceListCode,
} from '@archelia/zucchetti';
import { readErpAndCatalogStateForSkus } from '../services/erpStateReader.js';
import {
  propagateSkuBatchDownstream,
  type SkuCascadeMutation,
  type CascadePropagationResult,
} from '../services/cascadePropagator.js';
import { workerLog, persistWorkerAuditLog } from '../services/workerLogger.js';

export interface ApplyInboundDocResult {
  documentId: string;
  docNumber: string;
  accountingModeExecuted: ZucchettiInboundAccountingMode;
  antiDoubleLoadEnforced: boolean;
  status: 'APPLIED' | 'APPLIED_DRY_RUN';
  dryRun: boolean;
  erpSerialNumber: string | null;
  stockRowsLoadedCount: number;
  priceOperationsCount: number;
  skippedHigherExistingCount: number;
  quarantinedCount: number;
  supplierMapsUpdatedCount: number;
  cascade?: CascadePropagationResult;
}

function normalizeDdtRef(raw: string): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/^0+/, '')
    .replace(/[^A-Z0-9]/g, '');
}

function parseDiscountsArray(raw: Prisma.JsonValue | null): number[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    const out: number[] = [];
    for (const entry of raw) {
      if (typeof entry === 'number' && Number.isFinite(entry)) {
        out.push(entry);
      } else if (entry && typeof entry === 'object' && 'pct' in entry) {
        const pct = Number((entry as { pct?: unknown }).pct);
        if (Number.isFinite(pct)) out.push(pct);
      } else if (entry && typeof entry === 'object' && 'percent' in entry) {
        const pct = Number((entry as { percent?: unknown }).percent);
        if (Number.isFinite(pct)) out.push(pct);
      }
    }
    return out;
  }
  return [];
}

function parseManualOverrides(
  raw: Prisma.JsonValue | null
): Record<string, number> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const num = Number(v);
    if (Number.isFinite(num) && num > 0) {
      out[k] = num;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Processor BullMQ per `ZUCCHETTI_LISTINI_JOBS.APPLY_INBOUND_DOC`:
 * Esegue rigorosamente le **3 Modalità Contabili Anti-Doppio Carico** (Sezione 4):
 * 1) `STOCK_AND_PRICES`: `ADHOC_DOCUMENTI_LOGISTICA` (`CAR` su `PR`) + `ADHOC_PREZZI` (SOLO al rialzo!)
 * 2) `ONLY_STOCK_PR`: solo `ADHOC_DOCUMENTI_LOGISTICA` (`CAR` su `PR`), ZERO variazioni prezzi
 * 3) `ONLY_PRICES` (Fattura Differita di DDT già caricato): ZERO movimenti magazzino `PR`,
 *    solo `ADHOC_PREZZI` (SOLO al rialzo!) e aggiornamento permanente `SupplierProductMap.lastNetUnitCost`.
 */
export async function processApplyInboundDocJob(
  job: Job<ZucchettiApplyInboundDocPayload>
): Promise<ApplyInboundDocResult> {
  const { documentId, approveQuarantine, targetSandbox, applyToDevDb, triggeredBy } = job.data;

  if (!documentId || !documentId.trim()) {
    throw new Error('[APPLY_INBOUND_DOC] documentId mancante nel payload job');
  }

  if (!isDatabaseSafeToWrite()) {
    throw new Error(
      '[APPLY_INBOUND_DOC] Blocco sicurezza DB: scrittura consentita solo su v2-development o con ENABLE_GLOBAL_WRITES=true'
    );
  }

  const doc = await prisma.inboundSupplierDocument.findUnique({
    where: { id: documentId },
    include: {
      rows: {
        orderBy: { lineNumber: 'asc' },
      },
    },
  });

  if (!doc) {
    throw new Error(`[APPLY_INBOUND_DOC] Documento fornitore non trovato: "${documentId}"`);
  }

  await prisma.inboundSupplierDocument.update({
    where: { id: doc.id },
    data: { status: 'PROCESSING' },
  });

  try {
    // 1. Verifica automatica Anti-Doppio Carico su DDT già caricati per lo stesso fornitore
    let effectiveMode: ZucchettiInboundAccountingMode =
      doc.accountingMode === 'ONLY_STOCK_PR' ||
      doc.accountingMode === 'ONLY_PRICES' ||
      doc.accountingMode === 'STOCK_AND_PRICES'
        ? doc.accountingMode
        : 'STOCK_AND_PRICES';

    let antiDoubleLoadEnforced = false;
    const matchedDdtDocIds = new Set<string>(doc.matchedDdtDocIds || []);

    if (effectiveMode === 'STOCK_AND_PRICES' && doc.referencedDdtNumbers.length > 0) {
      const refNormSet = new Set(
        doc.referencedDdtNumbers.map(normalizeDdtRef).filter(Boolean)
      );

      if (refNormSet.size > 0) {
        const previousLoadedDdts = await prisma.inboundSupplierDocument.findMany({
          where: {
            id: { not: doc.id },
            supplierVat: doc.supplierVat,
            accountingMode: { in: ['STOCK_AND_PRICES', 'ONLY_STOCK_PR'] },
            status: { in: ['APPLIED', 'APPLIED_LIVE', 'APPLIED_DRY_RUN'] },
          },
          select: { id: true, docNumber: true },
        });

        const collidingDdts = previousLoadedDdts.filter((prev) =>
          refNormSet.has(normalizeDdtRef(prev.docNumber))
        );

        if (collidingDdts.length > 0) {
          effectiveMode = 'ONLY_PRICES';
          antiDoubleLoadEnforced = true;
          for (const c of collidingDdts) {
            matchedDdtDocIds.add(c.id);
          }
          workerLog.warn(
            `[ANTI-DOPPIO CARICO] Documento ${doc.docNumber} (${doc.supplierName}): rilevati ${collidingDdts.length} DDT già caricati su PR -> commutato automaticamente in ONLY_PRICES`,
            {
              documentId: doc.id,
              collidingDdtNumbers: collidingDdts.map((c) => c.docNumber),
              persistToDb: true,
            }
          );
        }
      }
    }

    const shouldLoadStockPr =
      effectiveMode === 'STOCK_AND_PRICES' || effectiveMode === 'ONLY_STOCK_PR';
    const shouldEvaluateAndWritePrices =
      effectiveMode === 'STOCK_AND_PRICES' || effectiveMode === 'ONLY_PRICES';

    // 2. Filtra le sole righe abbinate a uno SKU Zucchetti valido
    const matchedRows = doc.rows.filter(
      (r) => r.zucchettiSku && r.zucchettiSku.trim().length > 0 && r.rowStatus !== 'IGNORED'
    );

    if (matchedRows.length === 0) {
      throw new Error(
        `[APPLY_INBOUND_DOC] Nessuna riga articolo abbinata a uno SKU Zucchetti nel documento "${doc.docNumber}"`
      );
    }

    // 3. Carica regole di ricarico, lock e stato ERP/DB per tutti gli SKU coinvolti
    let rules = await prisma.zucchettiPriceListRule.findMany({
      where: { isActive: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
    if (rules.length === 0) {
      await seedOfficialMarkupRegistry(prisma);
      rules = await prisma.zucchettiPriceListRule.findMany({
        where: { isActive: true },
        orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      });
    }

    const locks = await prisma.zucchettiSkuPriceLock.findMany({
      where: { isActive: true },
    });

    const skusInDoc = matchedRows
      .map((r) => String(r.zucchettiSku || '').trim())
      .filter(Boolean);

    const erpBatch = await readErpAndCatalogStateForSkus(skusInDoc, {
      useSandboxTest: targetSandbox,
    });

    const totalMerchandiseNet = matchedRows.reduce((acc, r) => {
      const qtyRaw = r.quantityRaw > 0 ? r.quantityRaw : 1;
      const lineNet = (r.netUnitCost > 0 ? r.netUnitCost : 0) * qtyRaw;
      return acc + lineNet;
    }, 0);

    const costBasisMode: CostBasisMode =
      doc.costBasisMode === 'WEIGHTED_AVG' ? 'WEIGHTED_AVG' : 'LAST_COST';

    const logisticaRows: AdhocLogisticaRowInput[] = [];
    const adhocPrezziOps: AdhocPrezziOperationInput[] = [];
    const cascadeBySku = new Map<string, SkuCascadeMutation>();

    let skippedHigherExistingCount = 0;
    let quarantinedCount = 0;
    let supplierMapsUpdatedCount = 0;

    // 4. Elaborazione riga per riga (calcolo costo netto, memoria storica SupplierProductMap, logistica e listini)
    for (const row of matchedRows) {
      const rawSku = String(row.zucchettiSku || '').trim();
      const erpState = erpBatch.bySku.get(rawSku);
      const canonicalSku = erpState?.sku || rawSku;
      const packMultiplier = row.packMultiplier > 0 ? row.packMultiplier : 1;

      const discounts = parseDiscountsArray(row.discountsJson);
      const computedCost = computeNetInvoiceUnitCost({
        unitPriceGross: row.unitPriceGross,
        discounts: discounts.length > 0 ? discounts : undefined,
        quantityRaw: row.quantityRaw > 0 ? row.quantityRaw : 1,
        packMultiplier,
        armoltip: erpState?.armoltip ?? 1,
        allocatedFreightPerRawUnit:
          row.allocatedFreightUnit > 0 ? row.allocatedFreightUnit * packMultiplier : undefined,
        allocateFreightProRata: doc.allocateFreightProRata,
        totalFreightCost: doc.freightCost,
        totalMerchandiseNet,
        costBasisMode,
        currentStockPr: erpState?.stockPr ?? 0,
        previousUnitCost: erpState?.bestKnownNetCost ?? null,
      });

      const quantityNormalized =
        row.quantityNormalized > 0
          ? row.quantityNormalized
          : computedCost.quantityNormalized;

      // Se la riga aveva già un effectiveUnitCost calcolato (> 0) e unitPriceGross era 0 (es. riga netta diretta), preserviamolo
      const effectiveUnitCost =
        computedCost.effectiveUnitCost > 0
          ? computedCost.effectiveUnitCost
          : row.effectiveUnitCost > 0
            ? row.effectiveUnitCost
            : row.netUnitCost > 0
              ? Number((row.netUnitCost / packMultiplier).toFixed(5))
              : 0;

      const lastNetInvoiceCost =
        computedCost.lastInvoiceUnitCost > 0
          ? computedCost.lastInvoiceUnitCost
          : effectiveUnitCost;

      // 4A. Memoria Storica Permanente `SupplierProductMap` (incluso `lastNetUnitCost` in ONLY_PRICES e STOCK_AND_PRICES!)
      if (doc.supplierVat && row.supplierSku && row.supplierSku.trim()) {
        const cleanSupplierSku = row.supplierSku.trim();
        await prisma.supplierProductMap.upsert({
          where: {
            supplierVat_supplierSku: {
              supplierVat: doc.supplierVat.trim(),
              supplierSku: cleanSupplierSku,
            },
          },
          update: {
            supplierName: doc.supplierName,
            zucchettiSku: canonicalSku,
            packMultiplier,
            supplierUnit: row.unitRaw || undefined,
            zucchettiUnit: erpState?.um1 || 'PZ',
            ...(lastNetInvoiceCost > 0 ? { lastNetUnitCost: lastNetInvoiceCost } : {}),
          },
          create: {
            supplierVat: doc.supplierVat.trim(),
            supplierName: doc.supplierName,
            supplierSku: cleanSupplierSku,
            zucchettiSku: canonicalSku,
            packMultiplier,
            supplierUnit: row.unitRaw || null,
            zucchettiUnit: erpState?.um1 || 'PZ',
            lastNetUnitCost: lastNetInvoiceCost > 0 ? lastNetInvoiceCost : null,
          },
        });
        supplierMapsUpdatedCount++;
      }

      // 4B. Riga Carico Magazzino Fiscale PR (`ADHOC_DOCUMENTI_LOGISTICA` causale `CAR`)
      // ESCLUSIVAMENTE per modalità `STOCK_AND_PRICES` (1) e `ONLY_STOCK_PR` (2) — MAI per `ONLY_PRICES` (3)!
      if (shouldLoadStockPr && quantityNormalized > 0) {
        const unitCostForMovement =
          lastNetInvoiceCost > 0
            ? lastNetInvoiceCost
            : erpState?.bestKnownNetCost && erpState.bestKnownNetCost > 0
              ? erpState.bestKnownNetCost
              : 0.01;

        logisticaRows.push({
          sku: canonicalSku,
          quantity: quantityNormalized,
          unitNetPrice: unitCostForMovement,
          unit: erpState?.um1 || 'PZ',
          warehouse: 'PR',
          locationCode: 'PR',
          includeLocationBlock: true,
          referencedDdtNumber: row.referencedDdtNumber || undefined,
        });

        const existingMutation = cascadeBySku.get(canonicalSku) ?? {
          sku: canonicalSku,
          sourceLabel: `INBOUND_DOC:${doc.docNumber}`,
          triggeredBy,
          previousListPrices: { ...(erpState?.activePriceValues ?? {}) },
          updatedListPrices: {},
          addedStockPr: 0,
        };
        existingMutation.addedStockPr = (existingMutation.addedStockPr || 0) + quantityNormalized;
        if (lastNetInvoiceCost > 0) {
          existingMutation.netPurchaseCost = lastNetInvoiceCost;
        }
        cascadeBySku.set(canonicalSku, existingMutation);
      }

      // 4C. Valutazione Listini di Vendita (`ADHOC_PREZZI`)
      // ESCLUSIVAMENTE per modalità `STOCK_AND_PRICES` (1) e `ONLY_PRICES` (3) — MAI per `ONLY_STOCK_PR` (2)!
      if (shouldEvaluateAndWritePrices && effectiveUnitCost > 0) {
        const manualOverrides = parseManualOverrides(row.manualOverridePricesJson);
        const evaluation = evaluateArticlePricing({
          article: {
            sku: canonicalSku,
            groupCode: erpState?.groupCode || null,
            familyCode: erpState?.familyCode || null,
            categoryCode: erpState?.categoryCode || null,
            brandCode: erpState?.brandCode || null,
            arcodric: erpState?.arcodric || null,
          },
          netCost: effectiveUnitCost,
          previousUnitCost: erpState?.bestKnownNetCost ?? null,
          existingPrices: erpState?.activePriceValues ?? {},
          rules,
          locks,
          unit: erpState?.um1 || 'PZ',
          preserveHistoricalMargin: doc.preserveHistoricalMargin,
          manualOverridePrices: manualOverrides,
          forceManualDowngrade: row.forceManualDowngrade,
          approveQuarantine: Boolean(approveQuarantine),
          isFlashPromoLock: Boolean(erpState?.isFlashPromoLock),
          includeBuiltInFallbackRules: true,
        });

        for (const listCode of ZUCCHETTI_SALES_PRICE_LISTS) {
          const single = evaluation.evaluations[listCode as ZucchettiSalesPriceListCode];
          if (!single) continue;

          if (single.action === 'SKIP_HIGHER_EXISTING') {
            skippedHigherExistingCount++;
            continue;
          }
          if (single.action === 'QUARANTINE_JUMP') {
            quarantinedCount++;
            continue;
          }
          if (!single.shouldWriteErp) {
            continue;
          }

          // Doppia verifica Regola Tassativa Sezione 2.3 ("Solo al Rialzo"):
          // Nessun ribasso può MAI partire se `!row.forceManualDowngrade`!
          if (
            !row.forceManualDowngrade &&
            single.existingPrice !== null &&
            single.existingPrice >= single.finalPrice
          ) {
            skippedHigherExistingCount++;
            continue;
          }

          const activeMeta = erpState?.activePricesMeta?.[listCode];
          if (activeMeta && activeMeta.cprownum > 0) {
            adhocPrezziOps.push({
              operation: 'REPLACE',
              sku: canonicalSku,
              listCode,
              price: single.finalPrice,
              activeCprownum: activeMeta.cprownum,
              maxCprownum: Math.max(erpState?.maxCprownum ?? 0, activeMeta.cprownum),
              replaceMode: 'MODE_A',
              existingValidFrom: activeMeta.lidatatt,
              existingPrice: activeMeta.price,
            });
          } else {
            adhocPrezziOps.push({
              operation: 'INSERT',
              sku: canonicalSku,
              listCode,
              price: single.finalPrice,
              maxCprownum: erpState?.maxCprownum ?? 0,
            });
          }

          const existingMutation = cascadeBySku.get(canonicalSku) ?? {
            sku: canonicalSku,
            sourceLabel: `INBOUND_DOC:${doc.docNumber}`,
            triggeredBy,
            previousListPrices: { ...(erpState?.activePriceValues ?? {}) },
            updatedListPrices: {},
            addedStockPr: 0,
          };
          existingMutation.updatedListPrices = {
            ...(existingMutation.updatedListPrices || {}),
            [listCode]: single.finalPrice,
          };
          existingMutation.netPurchaseCost = effectiveUnitCost;
          cascadeBySku.set(canonicalSku, existingMutation);
        }

        const nextRowStatus = evaluation.hasBlockedUndercost
          ? 'BLOCKED_UNDERCOST'
          : evaluation.hasQuarantine && !approveQuarantine
            ? 'QUARANTINE'
            : evaluation.hasAnyErpWrite
              ? 'APPLIED'
              : 'SKIPPED_HIGHER_EXISTING';

        await prisma.inboundSupplierDocumentRow.update({
          where: { id: row.id },
          data: {
            quantityNormalized,
            effectiveUnitCost,
            existingPricesJson: evaluation.existingPrices as unknown as Prisma.InputJsonValue,
            calculatedPricesJson: evaluation.calculatedPrices as unknown as Prisma.InputJsonValue,
            priceActionsJson: evaluation.priceActions as unknown as Prisma.InputJsonValue,
            rowStatus: nextRowStatus,
          },
        });
      } else if (shouldLoadStockPr) {
        await prisma.inboundSupplierDocumentRow.update({
          where: { id: row.id },
          data: {
            quantityNormalized,
            rowStatus: 'STOCK_LOADED',
          },
        });
      }
    }

    // 5. Generazione XML V3.6 (`ADHOC_DOCUMENTI_LOGISTICA` e/o `ADHOC_PREZZI`)
    const logisticaBuild =
      shouldLoadStockPr && logisticaRows.length > 0
        ? buildAdhocDocumentiLogisticaXml({
            serial: doc.erpSerialNumber || generateLogisticsSerial('CAR', doc.id),
            causale: 'CAR',
            registrationDate: new Date(),
            documentDate: doc.docDate,
            documentNumber: doc.docNumber,
            ddtReferences: doc.referencedDdtNumbers,
            supplierName: doc.supplierName,
            rows: logisticaRows,
          })
        : null;

    const prezziBuild =
      shouldEvaluateAndWritePrices && adhocPrezziOps.length > 0
        ? buildAdhocPrezziBatchXml(adhocPrezziOps, { defaultReplaceMode: 'MODE_A' })
        : null;

    // 6. Esecuzione ERP sotto lock distribuito Redis `withZucchettiSoapservLock`
    const erpOutcome = await withZucchettiSoapservLock(async () => {
      let isDryRun = process.env.ENABLE_GLOBAL_WRITES !== 'true';
      const xmlSections: string[] = [];

      try {
        if (logisticaBuild) {
          const resLog = await zucchettiBoClientV36.postAdhocDocumentiLogistica(
            logisticaBuild.xmlPayload,
            { useSandboxTest: targetSandbox }
          );
          isDryRun = resLog.dryRun;
          xmlSections.push(
            `<!-- [ADHOC_DOCUMENTI_LOGISTICA] MMSERIAL_K="${logisticaBuild.serial}" causale="CAR" magazzino="PR" righe=${logisticaBuild.rowsCount} mode=${resLog.dryRun ? 'DRY-RUN' : 'LIVE'} -->\n${logisticaBuild.xmlPayload}`
          );
          if (!resLog.ok) {
            throw new Error(
              `Errore Zucchetti ADHOC_DOCUMENTI_LOGISTICA: ${resLog.errorMessage || 'risposta non OK'}`
            );
          }
        } else if (effectiveMode === 'ONLY_PRICES') {
          xmlSections.push(
            `<!-- [ANTI-DOPPIO CARICO: ONLY_PRICES] Nessun movimento ADHOC_DOCUMENTI_LOGISTICA generato su PR (Fattura Differita / DDT già caricato) -->`
          );
        }

        if (prezziBuild) {
          const resPrezzi = await zucchettiBoClientV36.postAdhocPrezzi(
            prezziBuild.xmlPayload,
            { useSandboxTest: targetSandbox }
          );
          isDryRun = resPrezzi.dryRun;
          xmlSections.push(
            `<!-- [ADHOC_PREZZI] operazioni=${prezziBuild.operationsCount} skippedHigherExisting=${skippedHigherExistingCount} mode=${resPrezzi.dryRun ? 'DRY-RUN' : 'LIVE'} -->\n${prezziBuild.xmlPayload}`
          );
          if (!resPrezzi.ok) {
            throw new Error(
              `Errore Zucchetti ADHOC_PREZZI: ${resPrezzi.errorMessage || 'risposta non OK'}`
            );
          }
        } else if (shouldEvaluateAndWritePrices) {
          xmlSections.push(
            `<!-- [ADHOC_PREZZI] 0 scritture inviate: ${skippedHigherExistingCount} listini esistenti già più alti o uguali (Regola Solo al Rialzo Sez. 2.3) -->`
          );
        } else {
          xmlSections.push(
            `<!-- [ONLY_STOCK_PR] Aggiornamento listini disattivato per scelta contabile (DDT solo giacenza PR) -->`
          );
        }

        return {
          dryRun: isDryRun,
          combinedXmlLog: xmlSections.join('\n\n'),
        };
      } finally {
        if (process.env.ENABLE_GLOBAL_WRITES === 'true') {
          await zucchettiBoClientV36.releaseToken({ useSandboxTest: targetSandbox });
        }
      }
    });

    const finalDocStatus: 'APPLIED' | 'APPLIED_DRY_RUN' = erpOutcome.dryRun
      ? 'APPLIED_DRY_RUN'
      : 'APPLIED';

    const finalErpSerial = logisticaBuild?.serial ?? doc.erpSerialNumber ?? null;

    await prisma.inboundSupplierDocument.update({
      where: { id: doc.id },
      data: {
        accountingMode: effectiveMode,
        matchedDdtDocIds: Array.from(matchedDdtDocIds),
        erpSerialNumber: finalErpSerial,
        erpXmlLog: erpOutcome.combinedXmlLog,
        status: finalDocStatus,
      },
    });

    await persistWorkerAuditLog(
      'info',
      `[${finalDocStatus}] Documento "${doc.docNumber}" (${doc.supplierName}) elaborato in modalità ${effectiveMode}: carico PR=${logisticaBuild?.rowsCount ?? 0} righe, prezzi aggiornati=${prezziBuild?.operationsCount ?? 0}, già più alti protetti=${skippedHigherExistingCount}`,
      {
        jobId: job.id,
        documentId: doc.id,
        docNumber: doc.docNumber,
        supplierName: doc.supplierName,
        accountingMode: effectiveMode,
        antiDoubleLoadEnforced,
        status: finalDocStatus,
        dryRun: erpOutcome.dryRun,
        erpSerialNumber: finalErpSerial,
        stockRowsLoadedCount: logisticaBuild?.rowsCount ?? 0,
        priceOperationsCount: prezziBuild?.operationsCount ?? 0,
        skippedHigherExistingCount,
        quarantinedCount,
        supplierMapsUpdatedCount,
        erpXmlLog: erpOutcome.combinedXmlLog,
      }
    );

    // 7. Propagazione a cascata (DB Neon v2-development + Typesense + Shopify Queue)
    const cascadeMutations = Array.from(cascadeBySku.values()).filter(
      (m) =>
        (m.addedStockPr && m.addedStockPr > 0) ||
        (m.updatedListPrices && Object.keys(m.updatedListPrices).length > 0)
    );

    const cascade = await propagateSkuBatchDownstream(cascadeMutations, {
      erpDryRun: erpOutcome.dryRun,
      applyToDevDb,
    });

    return {
      documentId: doc.id,
      docNumber: doc.docNumber,
      accountingModeExecuted: effectiveMode,
      antiDoubleLoadEnforced,
      status: finalDocStatus,
      dryRun: erpOutcome.dryRun,
      erpSerialNumber: finalErpSerial,
      stockRowsLoadedCount: logisticaBuild?.rowsCount ?? 0,
      priceOperationsCount: prezziBuild?.operationsCount ?? 0,
      skippedHigherExistingCount,
      quarantinedCount,
      supplierMapsUpdatedCount,
      cascade,
    };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await prisma.inboundSupplierDocument
      .update({
        where: { id: doc.id },
        data: {
          status: 'ERROR',
          erpXmlLog: `${doc.erpXmlLog ? `${doc.erpXmlLog}\n\n` : ''}<!-- ERRORE WORKER: ${errMsg.replace(/--/g, '-')} -->`,
        },
      })
      .catch(() => {});

    await persistWorkerAuditLog(
      'error',
      `Errore elaborazione documento "${doc.docNumber}" (${doc.id}): ${errMsg}`,
      {
        jobId: job.id,
        documentId: doc.id,
        docNumber: doc.docNumber,
        error: errMsg,
      }
    );

    throw err;
  }
}
