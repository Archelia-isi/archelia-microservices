import fs from 'node:fs';
import path from 'node:path';

export interface TypesenseMasterDirective {
  sku: string;
  statoOperativoFinale?: string;
  nUnitaVarianteShopify?: number;
  prefissoTitoloShopify?: string;
  nuovoPrezzoVarianteEur?: number;
}

let cachedMap: Map<string, TypesenseMasterDirective> | null = null;

function resolveMasterJsonPath(): string | undefined {
  const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const candidates = [
    path.resolve(baseDir, '../../../apps/worker-shopify-push/data/master_catalog_10888.json'),
    path.resolve(baseDir, '../../../../apps/worker-shopify-push/data/master_catalog_10888.json'),
    path.resolve(process.cwd(), 'apps/worker-shopify-push/data/master_catalog_10888.json'),
    path.resolve(process.cwd(), '../worker-shopify-push/data/master_catalog_10888.json'),
    path.resolve(process.cwd(), '../../apps/worker-shopify-push/data/master_catalog_10888.json'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/**
 * Carica in cache le direttive Master (10.888 SKU) per riallineare i campi Retail su Typesense
 * senza alterare i campi B2B (`original_name`, `price_b2b`, `stock_main`, `stock_ek`).
 */
export function loadTypesenseMasterDirectives(): Map<string, TypesenseMasterDirective> {
  if (cachedMap) return cachedMap;
  const envPath = process.env.MASTER_CATALOG_JSON_PATH;
  const target = envPath ? path.resolve(envPath) : resolveMasterJsonPath();
  const map = new Map<string, TypesenseMasterDirective>();
  if (target && fs.existsSync(target)) {
    const raw = JSON.parse(fs.readFileSync(target, 'utf8')) as TypesenseMasterDirective[];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item?.sku) {
          map.set(item.sku.trim().toUpperCase(), item);
        }
      }
    }
  }
  cachedMap = map;
  return map;
}

function applyMasterPrefix(baseTitle: string, prefix?: string): string {
  const cleanTitle = String(baseTitle || '').trim();
  const cleanPrefix = String(prefix || '').trim();
  if (!cleanPrefix) return cleanTitle;
  const normalizedPrefix = cleanPrefix.endsWith('—') ? `${cleanPrefix} ` : cleanPrefix;
  if (cleanTitle.toLowerCase().startsWith(normalizedPrefix.trim().toLowerCase())) {
    return cleanTitle;
  }
  return `${normalizedPrefix}${cleanTitle}`.trim();
}

export function resolveRetailMasterFields(params: {
  sku: string;
  baseTitle: string;
  basePrice: number;
  stockMain: number;
  stockEk: number;
  defaultPublishedOnWeb: boolean;
}) {
  const key = String(params.sku || '').trim().toUpperCase();
  const directive = key ? loadTypesenseMasterDirectives().get(key) : undefined;
  const totalRaw = Math.max(0, Math.floor((params.stockMain || 0) + (params.stockEk || 0)));

  if (!directive) {
    return {
      title: params.baseTitle,
      price: params.basePrice,
      stock: totalRaw,
      publishedOnWeb: params.defaultPublishedOnWeb,
    };
  }

  const nUnits = Math.max(1, Number(directive.nUnitaVarianteShopify) || 1);
  const masterPrice = Number(directive.nuovoPrezzoVarianteEur || 0);
  const excludedDraft = directive.statoOperativoFinale === 'DRAFT_ESCLUSO_SERIE_CIVILE_NO_IT';

  return {
    title: applyMasterPrefix(params.baseTitle, directive.prefissoTitoloShopify),
    price: masterPrice > 0 ? masterPrice : params.basePrice,
    stock: nUnits > 1 ? Math.floor(totalRaw / nUnits) : totalRaw,
    publishedOnWeb: excludedDraft ? false : params.defaultPublishedOnWeb,
  };
}
