export function summarizeTypesenseBatchImportResults(results: any[]) {
  let successCount = 0;
  let skippedNotFoundCount = 0;
  const realErrors: Array<{ code?: unknown; error?: unknown; document?: unknown }> = [];
  for (const r of results) {
    if (r?.success) {
      successCount++;
      continue;
    }
    const errText = String(r?.error || '');
    if (r?.code === 404 || errText.includes('Could not find a document')) {
      skippedNotFoundCount++;
    } else {
      realErrors.push({ code: r?.code, error: r?.error, document: r?.document });
    }
  }
  return {
    successCount,
    skippedNotFoundCount,
    realErrorCount: realErrors.length,
    realErrorsSample: realErrors.slice(0, 3),
  };
}
