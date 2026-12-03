export type RuleScopeType =
  | 'EXACT_PATH'
  | 'CATEGORY_CODE'
  | 'GROUP_FAMILY'
  | 'GROUP'
  | 'GLOBAL_DEFAULT';

export interface ZucchettiPriceListRuleItem {
  id: string;
  name: string;
  scopeType: RuleScopeType;
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  brandCode?: string | null;
  supplierCode?: string | null;
  zucchettiClassCode?: string | null;
  kB2b: number;
  kLve: number;
  kArc?: number | null;
  kSrap: number;
  kVaelk: number;
  kIsi: number;
  kNous: number;
  kLispr: number;
  minNetMarginB2b: number;
  priority: number;
  isActive: boolean;
  notes?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ZucchettiSkuPriceLockItem {
  id: string;
  sku: string;
  lockedLists: string[];
  reason?: string | null;
  lockedBy?: string | null;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UnmappedCategoryItem {
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  skuCount?: number;
  count?: number;
  sampleSku?: string | null;
  sampleTitle?: string | null;
}

export interface TaxonomyFacetItem {
  code: string;
  name?: string;
  label?: string;
  count?: number;
}

export interface OverviewResponse {
  totalRules: number;
  activeRulesCount?: number;
  higherMarkupRulesCount: number;
  lockedSkusCount: number;
  supplierMapsCount: number;
  pendingDocsCount: number;
  quarantineRowsCount: number;
  unmappedCategoriesCount?: number;
  dryRunMode: boolean;
  approvedHigherCategoriesSummary?: Array<{
    code?: string;
    label?: string;
    kB2b?: number;
    kLve?: number;
    skuCount?: number;
  }>;
}

export interface RegistryResponse {
  rules: ZucchettiPriceListRuleItem[];
  locks: ZucchettiSkuPriceLockItem[];
  unmappedCategories: UnmappedCategoryItem[];
  taxonomy?: {
    groups?: Array<string | TaxonomyFacetItem>;
    families?: Array<string | TaxonomyFacetItem>;
    categories?: Array<string | TaxonomyFacetItem>;
    brands?: Array<string | TaxonomyFacetItem>;
  };
}

export interface SimulatedCatalogRow {
  sku: string;
  elmarkCode?: string | null;
  title?: string;
  name?: string;
  brand?: string | null;
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  effectiveCost: number;
  ruleApplied?: {
    id?: string;
    name: string;
    scopeType: string;
    kB2b: number;
    kLve: number;
    kArc?: number;
    kSrap?: number;
    zucchettiClassCode?: string | null;
  };
  existingPrices?: Record<string, number | null | undefined>;
  calculatedPrices?: Record<string, number | null | undefined>;
  finalPrices?: Record<string, number | null | undefined>;
  priceActions?: Record<string, string | { action: string; reason?: string }>;
  status?: string;
  statusLabel?: string;
  anomalies?: string[];
  isLocked?: boolean;
}

export interface SimulateElmarkResponse {
  summary: {
    totalEvaluated: number;
    totalReturned: number;
    skipHigherExistingCount: number;
    updateCount: number;
    insertCount: number;
    quarantineCount: number;
    blockedUndercostCount: number;
    lockedCount: number;
    anomalyMatassaCount?: number;
  };
  rows: SimulatedCatalogRow[];
}

export type AccountingMode = 'STOCK_AND_PRICES' | 'ONLY_STOCK_PR' | 'ONLY_PRICES';
export type CostBasisMode = 'LAST_COST' | 'WEIGHTED_AVG';

export interface InboundDocumentRowItem {
  id: string;
  documentId: string;
  lineNumber: number;
  supplierSku: string;
  description: string;
  zucchettiSku?: string | null;
  matchConfidence: number;
  quantityRaw: number;
  unitRaw?: string | null;
  packMultiplier: number;
  quantityNormalized: number;
  unitPriceGross: number;
  discountsJson?: number[] | Array<{ pct?: number; percent?: number; type?: string }> | null;
  netUnitCost: number;
  allocatedFreightUnit: number;
  effectiveUnitCost: number;
  referencedDdtNumber?: string | null;
  existingPricesJson?: Record<string, number | null> | null;
  calculatedPricesJson?: Record<string, number | null> | null;
  priceActionsJson?: Record<string, any> | null;
  manualOverridePricesJson?: Record<string, number> | null;
  forceManualDowngrade: boolean;
  rowStatus: string;
  notes?: string | null;
}

export interface InboundSupplierDocumentItem {
  id: string;
  sourceType: string;
  docType: string;
  accountingMode: AccountingMode;
  supplierVat: string;
  supplierName: string;
  docNumber: string;
  docDate: string;
  referencedDdtNumbers: string[];
  matchedDdtDocIds: string[];
  freightCost: number;
  allocateFreightProRata: boolean;
  costBasisMode: CostBasisMode;
  preserveHistoricalMargin: boolean;
  status: string;
  erpSerialNumber?: string | null;
  erpXmlLog?: string | null;
  rawFileName?: string | null;
  totalNetAmount: number;
  createdBy?: string | null;
  createdAt: string;
  updatedAt: string;
  rows?: InboundDocumentRowItem[];
  _count?: { rows: number };
}

export interface CatalogListItem {
  id?: string;
  sku: string;
  elmarkCode?: string | null;
  title?: string;
  name?: string;
  originalName?: string | null;
  brand?: string | null;
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  unit?: string | null;
  unit2?: string | null;
  unitMultiplier?: number | null;
  um1?: string | null;
  armoltip?: number | null;
  arcodric?: string | null;
  stockPr?: number | null;
  stockEk?: number | null;
  effectiveCost?: number | null;
  purchaseCost?: number | null;
  prices?: Record<string, number | null>;
  priceB2b?: number | null;
  priceLve?: number | null;
  priceArc?: number | null;
  priceVaelk?: number | null;
  existingPrices?: Record<string, number | null>;
  calculatedPrices?: Record<string, number | null>;
  finalPrices?: Record<string, number | null>;
  priceActions?: Record<string, string | { action: string }>;
  ruleApplied?: {
    name: string;
    scopeType: string;
    kB2b: number;
    kLve: number;
    zucchettiClassCode?: string | null;
  };
  isLocked?: boolean;
  lockedLists?: string[];
  lockReason?: string | null;
}

export interface PriceTierInput {
  minQty: number;
  price: number;
  listCode: string;
}

export interface HistoryResponse {
  documents: InboundSupplierDocumentItem[];
  priceHistory: Array<{
    id: string;
    sku?: string;
    productId?: string;
    title?: string | null;
    productTitle?: string | null;
    brand?: string | null;
    listCode?: string;
    oldPrice?: number | null;
    newPrice?: number | null;
    deltaPct?: number | null;
    price?: number | null;
    previousPrice?: number | null;
    source?: string | null;
    reason?: string | null;
    changedBy?: string | null;
    changedAt?: string;
    createdAt?: string;
    product?: {
      sku?: string;
      title?: string;
    };
  }>;
  xmlLogs?: Array<{
    id: string;
    source?: string;
    label?: string;
    docNumber?: string;
    supplierName?: string;
    status?: string;
    dryRun?: boolean;
    erpSerialNumber?: string | null;
    xmlPayload?: string;
    xml?: string;
    createdAt: string;
  }>;
  queueStatus?: {
    counts?: {
      waiting?: number;
      active?: number;
      completed?: number;
      failed?: number;
      delayed?: number;
    };
    recentJobs?: Array<{
      id: string;
      name: string;
      state: string;
      timestamp?: number;
      finishedOn?: number | null;
      failedReason?: string | null;
    }>;
    available?: boolean;
    waiting?: number;
    active?: number;
    completed?: number;
    failed?: number;
    delayed?: number;
  };
  dryRunMode: boolean;
}
