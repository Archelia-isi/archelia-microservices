import type { Job } from 'bullmq';
import {
  isDatabaseSafeToWrite,
  type ZucchettiSimulateElmarkDiffPayload,
} from '@archelia/core';
import { prisma, seedOfficialMarkupRegistry } from '@archelia/database';
import {
  simulateCatalogPricingBatch,
  type CatalogPricingSimulationSummary,
  type CatalogSimulatedSkuRow,
  type VqrAggregatedArticle,
} from '@archelia/zucchetti';
import { readErpAndCatalogStateForSkus } from '../services/erpStateReader.js';
import { workerLog, persistWorkerAuditLog } from '../services/workerLogger.js';

export interface SimulateElmarkDiffJobResult {
  vqrReachable: boolean;
  summary: CatalogPricingSimulationSummary;
  totalEvaluated: number;
  totalReturned: number;
  skipHigherExistingCount: number;
  updateCount: number;
  insertCount: number;
  quarantineCount: number;
  blockedUndercostCount: number;
  lockedCount: number;
  anomalyMatassaCount: number;
  missingZucchettiB2bCount: number;
  rows: CatalogSimulatedSkuRow[];
}

/**
 * Processor BullMQ per `ZUCCHETTI_LISTINI_JOBS.SIMULATE_ELMARK_DIFF`:
 * Esegue in background la simulazione differenze catalogo/Elmark usando `simulateCatalogPricingBatch` (`@archelia/zucchetti`),
 * incrociando `Product` + `ElmarkProcessedProduct` (indicizzato sia su `sku` sia su `elmarkCode`) + `vqrArtSalReader`
 * con le regole `ZucchettiPriceListRule` e i `ZucchettiSkuPriceLock`, applicando rigorosamente la **Regola Solo al Rialzo**
 * (`SKIP_HIGHER_EXISTING` -> `"✅ Listino esistente già più alto — Non toccato"`).
 */
export async function processSimulateElmarkDiffJob(
  job: Job<ZucchettiSimulateElmarkDiffPayload>
): Promise<SimulateElmarkDiffJobResult> {
  const payload = job.data || {};
  const maxLimit = Math.min(Math.max(payload.limit ?? 500, 1), 5000);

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

  const elmarkWhere: Record<string, unknown> = {};
  if (payload.groupCode) elmarkWhere.productGroup = payload.groupCode.trim();
  if (payload.familyCode) elmarkWhere.family = payload.familyCode.trim();
  if (payload.categoryCode) elmarkWhere.category = payload.categoryCode.trim();
  if (payload.search && payload.search.trim()) {
    const q = payload.search.trim();
    elmarkWhere.OR = [
      { sku: { contains: q, mode: 'insensitive' } },
      { elmarkCode: { contains: q, mode: 'insensitive' } },
      { title: { contains: q, mode: 'insensitive' } },
      { originalName: { contains: q, mode: 'insensitive' } },
    ];
  }

  const elmarkProducts = await prisma.elmarkProcessedProduct.findMany({
    where: elmarkWhere,
    take: Math.max(maxLimit * 2, 1000),
    orderBy: { updatedAt: 'desc' },
  });

  const candidateSkus = Array.from(
    new Set(
      elmarkProducts
        .flatMap((ep) => [ep.sku, ep.elmarkCode])
        .map((s) => String(s || '').trim())
        .filter(Boolean)
    )
  );

  const [dbProducts, erpBatch] = await Promise.all([
    candidateSkus.length > 0
      ? prisma.product.findMany({
          where: { sku: { in: candidateSkus } },
        })
      : Promise.resolve([]),
    readErpAndCatalogStateForSkus(candidateSkus),
  ]);

  const vqrArticles: VqrAggregatedArticle[] = [];
  const seenVqrSkus = new Set<string>();
  for (const state of erpBatch.bySku.values()) {
    if (state.vqrArticle && !seenVqrSkus.has(state.vqrArticle.sku)) {
      seenVqrSkus.add(state.vqrArticle.sku);
      vqrArticles.push(state.vqrArticle);
    }
  }

  const simulation = simulateCatalogPricingBatch({
    products: dbProducts,
    elmarkProducts,
    vqrArticles: vqrArticles.length > 0 ? vqrArticles : undefined,
    rules,
    locks,
    groupCode: payload.groupCode,
    familyCode: payload.familyCode,
    categoryCode: payload.categoryCode,
    brand: payload.brand,
    search: payload.search,
    onlyElmark: true,
    onlyAnomalies: payload.onlyAnomalies,
    onlyUpgrades: payload.onlyUpgrades,
    limit: maxLimit,
    includeBuiltInFallbackRules: true,
  });

  const { summary, rows } = simulation;

  await persistWorkerAuditLog(
    'info',
    `SIMULATE_ELMARK_DIFF completato su ${summary.totalEvaluated} SKU: ${summary.updateCount} rialzi, ${summary.insertCount} nuovi, ${summary.skipHigherExistingCount} già più alti non toccati, ${summary.quarantineCount} in quarantena`,
    {
      jobId: job.id,
      triggeredBy: payload.triggeredBy || 'system',
      summary,
    }
  );

  workerLog.info(
    `SIMULATE_ELMARK_DIFF terminato: valutati=${summary.totalEvaluated}, rialzi=${summary.updateCount}, già più alti=${summary.skipHigherExistingCount}`
  );

  return {
    vqrReachable: erpBatch.vqrReachable,
    summary,
    totalEvaluated: summary.totalEvaluated,
    totalReturned: summary.totalReturned,
    skipHigherExistingCount: summary.skipHigherExistingCount,
    updateCount: summary.updateCount,
    insertCount: summary.insertCount,
    quarantineCount: summary.quarantineCount,
    blockedUndercostCount: summary.blockedUndercostCount,
    lockedCount: summary.lockedCount,
    anomalyMatassaCount: summary.anomalyMatassaCount,
    missingZucchettiB2bCount: summary.missingZucchettiB2bCount,
    rows,
  };
}
