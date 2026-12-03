import type { Job } from 'bullmq';
import {
  isDatabaseSafeToWrite,
  withZucchettiSoapservLock,
  type ZucchettiSyncRegistryArcodricPayload,
} from '@archelia/core';
import { prisma, seedOfficialMarkupRegistry } from '@archelia/database';
import {
  zucchettiBoClientV36,
  buildAdhocArticoliArcodricBatchXml,
  resolveMarkupRule,
} from '@archelia/zucchetti';
import { readErpAndCatalogStateForSkus } from '../services/erpStateReader.js';
import { workerLog, persistWorkerAuditLog } from '../services/workerLogger.js';

export interface SyncRegistryArcodricJobResult {
  status: 'APPLIED_LIVE' | 'APPLIED_DRY_RUN' | 'NO_CHANGES';
  dryRun: boolean;
  vqrReachable: boolean;
  evaluatedSkusCount: number;
  updatedArcodricCount: number;
  skippedAlreadyAlignedCount: number;
  skippedLockedCount: number;
  batchesSentCount: number;
  xmlSamples: string[];
}

const ARCODRIC_BATCH_CHUNK_SIZE = 200;

/**
 * Processor BullMQ per `ZUCCHETTI_LISTINI_JOBS.SYNC_REGISTRY_ARCODRIC`:
 * Allinea il campo `ARCODRIC` (*Classe di Ricarico* in testata articolo Zucchetti, es. `'250'`, `'220'`, `'300'`, `'200'`)
 * tramite `ADHOC_ARTICOLI` in base alle regole attive nel Registro dei Ricarichi di Archelia OS (`ZucchettiPriceListRule`).
 */
export async function processSyncRegistryArcodricJob(
  job: Job<ZucchettiSyncRegistryArcodricPayload>
): Promise<SyncRegistryArcodricJobResult> {
  const payload = job.data || {};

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

  // Se `ruleIds` è specificato, filtriamo gli SKU appartenenti agli ambiti di quelle regole
  const targetRules =
    payload.ruleIds && payload.ruleIds.length > 0
      ? rules.filter((r) => payload.ruleIds!.includes(r.id))
      : rules;

  let candidateSkus: string[] = [];

  if (payload.skus && payload.skus.length > 0) {
    candidateSkus = Array.from(
      new Set(payload.skus.map((s) => String(s || '').trim()).filter(Boolean))
    );
  } else {
    // Costruisce filtro catalogo mirato se `ruleIds` restringe a specifiche categorie/famiglie/gruppi
    const orFilters: Array<Record<string, unknown>> = [];
    if (payload.ruleIds && payload.ruleIds.length > 0) {
      for (const r of targetRules) {
        const cond: Record<string, unknown> = {};
        if (r.groupCode) cond.productGroup = r.groupCode;
        if (r.familyCode) cond.family = r.familyCode;
        if (r.categoryCode) cond.category = r.categoryCode;
        if (r.brandCode) cond.brand = r.brandCode;
        if (Object.keys(cond).length > 0) {
          orFilters.push(cond);
        }
      }
    }

    const dbProducts = await prisma.product.findMany({
      where: orFilters.length > 0 ? { OR: orFilters } : undefined,
      select: { sku: true },
      take: 20_000,
    });
    candidateSkus = dbProducts.map((p) => p.sku);
  }

  if (candidateSkus.length === 0) {
    return {
      status: 'NO_CHANGES',
      dryRun: process.env.ENABLE_GLOBAL_WRITES !== 'true',
      vqrReachable: true,
      evaluatedSkusCount: 0,
      updatedArcodricCount: 0,
      skippedAlreadyAlignedCount: 0,
      skippedLockedCount: 0,
      batchesSentCount: 0,
      xmlSamples: [],
    };
  }

  const erpBatch = await readErpAndCatalogStateForSkus(candidateSkus, {
    useSandboxTest: payload.targetSandbox,
  });

  const updatesToSend: Array<{ sku: string; arcodric: string }> = [];
  const seenCanonicalSkus = new Set<string>();
  let skippedAlreadyAlignedCount = 0;
  let skippedLockedCount = 0;

  for (const rawSku of candidateSkus) {
    const state = erpBatch.bySku.get(rawSku);
    if (!state) continue;
    const canonicalUpper = state.sku.trim().toUpperCase();
    if (seenCanonicalSkus.has(canonicalUpper)) continue;
    seenCanonicalSkus.add(canonicalUpper);

    const resolved = resolveMarkupRule(
      {
        sku: state.sku,
        groupCode: state.groupCode || null,
        familyCode: state.familyCode || null,
        categoryCode: state.categoryCode || null,
        brandCode: state.brandCode || null,
        arcodric: state.arcodric || null,
      },
      rules,
      locks,
      { includeBuiltInFallbackRules: true }
    );

    if (resolved.isSkuLocked) {
      skippedLockedCount++;
      continue;
    }

    const targetClassCode = String(resolved.zucchettiClassCode || '').trim();
    if (!targetClassCode || targetClassCode.length > 5) {
      continue;
    }

    const currentClassCode = String(state.arcodric || '').trim();
    if (currentClassCode === targetClassCode) {
      skippedAlreadyAlignedCount++;
      continue;
    }

    updatesToSend.push({
      sku: state.sku,
      arcodric: targetClassCode,
    });
  }

  if (updatesToSend.length === 0) {
    await persistWorkerAuditLog(
      'info',
      `SYNC_REGISTRY_ARCODRIC: 0 aggiornamenti necessari su ${candidateSkus.length} SKU valutati (${skippedAlreadyAlignedCount} già allineati)`,
      {
        jobId: job.id,
        evaluatedSkusCount: candidateSkus.length,
        skippedAlreadyAlignedCount,
        skippedLockedCount,
      }
    );

    return {
      status: 'NO_CHANGES',
      dryRun: process.env.ENABLE_GLOBAL_WRITES !== 'true',
      vqrReachable: erpBatch.vqrReachable,
      evaluatedSkusCount: candidateSkus.length,
      updatedArcodricCount: 0,
      skippedAlreadyAlignedCount,
      skippedLockedCount,
      batchesSentCount: 0,
      xmlSamples: [],
    };
  }

  // Invio chunkizzato sotto lock distribuito Redis `withZucchettiSoapservLock`
  const xmlSamples: string[] = [];
  let batchesSentCount = 0;

  const execResult = await withZucchettiSoapservLock(async () => {
    let isDryRun = process.env.ENABLE_GLOBAL_WRITES !== 'true';

    try {
      for (let i = 0; i < updatesToSend.length; i += ARCODRIC_BATCH_CHUNK_SIZE) {
        const chunk = updatesToSend.slice(i, i + ARCODRIC_BATCH_CHUNK_SIZE);
        const xmlPayload = buildAdhocArticoliArcodricBatchXml(chunk);
        if (xmlSamples.length < 3) {
          xmlSamples.push(xmlPayload);
        }

        const res = await zucchettiBoClientV36.postAdhocArticoli(xmlPayload, {
          useSandboxTest: payload.targetSandbox,
        });
        isDryRun = res.dryRun;
        batchesSentCount++;

        if (!res.ok) {
          throw new Error(
            `Errore Zucchetti ADHOC_ARTICOLI su batch ${batchesSentCount}: ${res.errorMessage || 'risposta non OK'}`
          );
        }
      }

      return { dryRun: isDryRun };
    } finally {
      if (process.env.ENABLE_GLOBAL_WRITES === 'true') {
        await zucchettiBoClientV36.releaseToken({ useSandboxTest: payload.targetSandbox });
      }
    }
  });

  await persistWorkerAuditLog(
    'info',
    `${execResult.dryRun ? '[APPLIED_DRY_RUN]' : '[APPLIED_LIVE]'} SYNC_REGISTRY_ARCODRIC completato: ${updatesToSend.length} SKU aggiornati in ${batchesSentCount} batch ADHOC_ARTICOLI`,
    {
      jobId: job.id,
      status: execResult.dryRun ? 'APPLIED_DRY_RUN' : 'APPLIED_LIVE',
      dryRun: execResult.dryRun,
      triggeredBy: payload.triggeredBy || 'system',
      evaluatedSkusCount: candidateSkus.length,
      updatedArcodricCount: updatesToSend.length,
      skippedAlreadyAlignedCount,
      skippedLockedCount,
      batchesSentCount,
      xmlArticoliSample: xmlSamples[0],
    }
  );

  workerLog.info(
    `SYNC_REGISTRY_ARCODRIC completato [${execResult.dryRun ? 'APPLIED_DRY_RUN' : 'APPLIED_LIVE'}]: ${updatesToSend.length} SKU aggiornati`,
    {
      jobId: job.id,
      updatedArcodricCount: updatesToSend.length,
    }
  );

  return {
    status: execResult.dryRun ? 'APPLIED_DRY_RUN' : 'APPLIED_LIVE',
    dryRun: execResult.dryRun,
    vqrReachable: erpBatch.vqrReachable,
    evaluatedSkusCount: candidateSkus.length,
    updatedArcodricCount: updatesToSend.length,
    skippedAlreadyAlignedCount,
    skippedLockedCount,
    batchesSentCount,
    xmlSamples,
  };
}
