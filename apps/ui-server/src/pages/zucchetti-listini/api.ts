import type {
  OverviewResponse,
  RegistryResponse,
  ZucchettiPriceListRuleItem,
  SimulateElmarkResponse,
  InboundSupplierDocumentItem,
  CatalogListItem,
  PriceTierInput,
  HistoryResponse,
  AccountingMode,
  CostBasisMode,
} from './types';

export const API_URL =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD
    ? 'https://api-gateway-production-2ec6.up.railway.app'
    : 'http://localhost:3000');

const BASE_PATH = `${API_URL}/api/admin/zucchetti-listini`;

function getHeaders(): Record<string, string> {
  const token = localStorage.getItem('token') || '';
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...getHeaders(),
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || data?.message || `Errore HTTP ${res.status}`);
  }
  return data as T;
}

export const zucchettiListiniApi = {
  getOverview: () => requestJson<OverviewResponse>(`${BASE_PATH}/overview`),

  getRegistry: () => requestJson<RegistryResponse>(`${BASE_PATH}/registry`),

  createRule: (payload: Partial<ZucchettiPriceListRuleItem>) =>
    requestJson<{ success: boolean; rule: ZucchettiPriceListRuleItem }>(
      `${BASE_PATH}/registry`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  updateRule: (id: string, payload: Partial<ZucchettiPriceListRuleItem>) =>
    requestJson<{ success: boolean; rule: ZucchettiPriceListRuleItem }>(
      `${BASE_PATH}/registry/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  deleteRule: (id: string) =>
    requestJson<{ success: boolean }>(`${BASE_PATH}/registry/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  reseedRegistry: () =>
    requestJson<{
      success: boolean;
      seededCount?: number;
      rules?: ZucchettiPriceListRuleItem[];
    }>(`${BASE_PATH}/registry/reseed`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  syncRegistryArcodric: (payload?: { ruleIds?: string[]; targetSandbox?: boolean }) =>
    requestJson<{ success: boolean; jobId: string; dryRunMode: boolean }>(
      `${BASE_PATH}/registry/sync-arcodric`,
      {
        method: 'POST',
        body: JSON.stringify(payload || {}),
      }
    ),

  upsertLock: (payload: { sku: string; lockedLists?: string[]; reason?: string }) =>
    requestJson<{ success: boolean; lock: any }>(`${BASE_PATH}/locks`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  removeLock: (sku: string) =>
    requestJson<{ success: boolean; sku: string }>(
      `${BASE_PATH}/locks/${encodeURIComponent(sku)}`,
      {
        method: 'DELETE',
      }
    ),

  simulateElmark: (payload: {
    groupCode?: string;
    familyCode?: string;
    categoryCode?: string;
    brand?: string;
    search?: string;
    onlyAnomalies?: boolean;
    onlyUpgrades?: boolean;
    limit?: number;
  }) =>
    requestJson<SimulateElmarkResponse>(`${BASE_PATH}/elmark/simulate`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  applyElmarkBatch: (payload: {
    skus: string[];
    approveQuarantine?: boolean;
    targetSandbox?: boolean;
    syncArcodric?: boolean;
  }) =>
    requestJson<{
      success: boolean;
      jobId: string;
      queuedCount: number;
      dryRunMode: boolean;
    }>(`${BASE_PATH}/elmark/apply`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listDocuments: () =>
    requestJson<{ documents: InboundSupplierDocumentItem[] }>(`${BASE_PATH}/documents`),

  getDocument: (id: string) =>
    requestJson<{ document: InboundSupplierDocumentItem; summary?: any }>(
      `${BASE_PATH}/documents/${encodeURIComponent(id)}`
    ),

  uploadDocument: (payload: {
    fileName: string;
    mimeType: string;
    contentBase64: string;
    accountingMode?: AccountingMode;
    freightCost?: number;
    allocateFreightProRata?: boolean;
    costBasisMode?: CostBasisMode;
    preserveHistoricalMargin?: boolean;
  }) =>
    requestJson<{
      success: boolean;
      document: InboundSupplierDocumentItem;
      summary?: any;
      antiDoubleLoadDetected?: boolean;
      recommendedAccountingMode?: AccountingMode;
    }>(`${BASE_PATH}/documents/upload`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateDocumentRow: (
    docId: string,
    rowId: string,
    payload: {
      zucchettiSku?: string | null;
      packMultiplier?: number;
      manualOverridePricesJson?: Record<string, number> | null;
      forceManualDowngrade?: boolean;
      notes?: string;
    }
  ) =>
    requestJson<{
      success: boolean;
      row: any;
      supplierMapSaved?: boolean;
      document: InboundSupplierDocumentItem;
      summary?: any;
    }>(
      `${BASE_PATH}/documents/${encodeURIComponent(docId)}/rows/${encodeURIComponent(rowId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  updateDocumentSettings: (
    docId: string,
    payload: {
      accountingMode?: AccountingMode;
      freightCost?: number;
      allocateFreightProRata?: boolean;
      costBasisMode?: CostBasisMode;
      preserveHistoricalMargin?: boolean;
    }
  ) =>
    requestJson<{
      success: boolean;
      document: InboundSupplierDocumentItem;
      summary?: any;
    }>(`${BASE_PATH}/documents/${encodeURIComponent(docId)}/settings`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  confirmDocument: (
    docId: string,
    payload: { approveQuarantine?: boolean; targetSandbox?: boolean }
  ) =>
    requestJson<{
      success: boolean;
      jobId: string;
      status: string;
      dryRunMode: boolean;
      document: InboundSupplierDocumentItem;
    }>(`${BASE_PATH}/documents/${encodeURIComponent(docId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  searchCatalog: (params: {
    q?: string;
    groupCode?: string;
    familyCode?: string;
    categoryCode?: string;
    brand?: string;
    onlyHigherMarkup?: boolean;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.groupCode && params.groupCode !== 'ALL') qs.set('groupCode', params.groupCode);
    if (params.familyCode && params.familyCode !== 'ALL')
      qs.set('familyCode', params.familyCode);
    if (params.categoryCode && params.categoryCode !== 'ALL')
      qs.set('categoryCode', params.categoryCode);
    if (params.brand && params.brand !== 'ALL') qs.set('brand', params.brand);
    if (params.onlyHigherMarkup) qs.set('onlyHigherMarkup', 'true');
    qs.set('limit', String(params.limit ?? 50));
    qs.set('offset', String(params.offset ?? 0));

    return requestJson<{
      items: CatalogListItem[];
      total: number;
      limit: number;
      offset: number;
      facets?: {
        groups?: Array<string | { code: string; name?: string; label?: string }>;
        families?: Array<string | { code: string; name?: string; label?: string }>;
        categories?: Array<string | { code: string; name?: string; label?: string }>;
        brands?: Array<string | { code: string; name?: string; label?: string }>;
      };
    }>(`${BASE_PATH}/catalog?${qs.toString()}`);
  },

  applyCatalogChanges: (payload: {
    items?: Array<{
      sku: string;
      netCost?: number;
      targetLists?: string[];
      tiers?: PriceTierInput[];
      validFrom?: string;
      validTo?: string;
      forceManualDowngrade?: boolean;
      manualPrices?: Record<string, number>;
      syncArcodric?: boolean;
    }>;
    skus?: string[];
    sku?: string;
    manualPrices?: Record<string, number>;
    netCost?: number;
    targetLists?: string[];
    tiers?: PriceTierInput[];
    validFrom?: string;
    validTo?: string;
    forceManualDowngrade?: boolean;
    syncArcodric?: boolean;
    approveQuarantine?: boolean;
    targetSandbox?: boolean;
  }) =>
    requestJson<{
      success: boolean;
      jobId: string;
      queuedCount: number;
      dryRunMode: boolean;
    }>(`${BASE_PATH}/catalog/apply`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getHistory: () => requestJson<HistoryResponse>(`${BASE_PATH}/history`),

  getElmarkAutopilot: () =>
    requestJson<{
      enabled: boolean;
      intervalValue: number;
      intervalUnit: 'hours' | 'days';
      startTime: string;
      nextRun: number | null;
      cronExpression: string | null;
      lastRunAt: string | null;
      lastRunMessage: string | null;
      dryRunMode: boolean;
    }>(`${BASE_PATH}/elmark/autopilot`),

  saveElmarkAutopilot: (payload: {
    enabled: boolean;
    intervalValue: number;
    intervalUnit: 'hours' | 'days';
    startTime: string;
  }) =>
    requestJson<{
      success: boolean;
      enabled: boolean;
      intervalValue: number;
      intervalUnit: 'hours' | 'days';
      startTime: string;
      cronExpression: string | null;
      dryRunMode: boolean;
    }>(`${BASE_PATH}/elmark/autopilot`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  runElmarkNow: () =>
    requestJson<{
      success: boolean;
      jobId: string;
      dryRunMode: boolean;
      message: string;
    }>(`${BASE_PATH}/elmark/run-now`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
};

export function extractActionString(
  raw: string | { action?: string } | null | undefined
): string | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'string') return raw;
  return raw.action;
}
