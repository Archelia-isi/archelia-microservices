import fs from 'node:fs';
import path from 'node:path';

export type MasterOperationalStatus =
  | 'ACTIVE_SINGOLO_MIX_REPARTO'
  | 'ACTIVE_PACK_CONFEZIONI'
  | 'ACTIVE_SINGOLO_NATIVO'
  | 'ACTIVE_BOX_CONSUMO'
  | 'ACTIVE_FASCIO_BARRE'
  | 'ACTIVE_MATASSA_METRI'
  | 'ACTIVE_LAMPADINA_KIT_BASE_PIU_SINGOLA'
  | 'ACTIVE_BOX_FARETTI_PANNELLI'
  | 'ACTIVE_BOBINA_STRIP_LED'
  | 'ACTIVE_SINGOLO_MAPAM'
  | 'DRAFT_ESCLUSO_SERIE_CIVILE_NO_IT';

export interface MasterCatalogDirective {
  sku: string;
  statoOperativoFinale: MasterOperationalStatus | string;
  fasciaCatalogoFinale?: string;
  nUnitaVarianteShopify: number;
  minQtyKitBaseMetafield: number;
  prefissoTitoloShopify: string;
  nuovoPrezzoVarianteEur: number;
  stockVendibileShopify: number;
  multipackGoogleMerchant: number | null;
  pesoTassabileVarianteKg: number;
  colloLungoOver120cm: boolean;
}

let cachedDefaultMap: Map<string, MasterCatalogDirective> | null = null;

function resolveDefaultMasterJsonPath(): string | undefined {
  const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const candidates = [
    path.resolve(baseDir, '../../data/master_catalog_10888.json'),
    path.resolve(baseDir, '../../../data/master_catalog_10888.json'),
    path.resolve(process.cwd(), 'apps/worker-shopify-push/data/master_catalog_10888.json'),
    path.resolve(process.cwd(), 'data/master_catalog_10888.json'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/**
 * Carica le direttive validate dal Master Catalogo (CSV 10.888 SKU)
 * da `MASTER_CATALOG_JSON_PATH` o automaticamente da `data/master_catalog_10888.json` (con cache).
 */
export function loadMasterCatalogDirectives(
  filePath: string | undefined = process.env.MASTER_CATALOG_JSON_PATH
): Map<string, MasterCatalogDirective> {
  if (!filePath && cachedDefaultMap) return cachedDefaultMap;
  const target = filePath ? path.resolve(filePath) : resolveDefaultMasterJsonPath();
  const map = new Map<string, MasterCatalogDirective>();
  if (!target || !fs.existsSync(target)) return map;
  const raw = JSON.parse(fs.readFileSync(target, 'utf8')) as MasterCatalogDirective[];
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    if (item && item.sku) {
      map.set(item.sku.trim().toUpperCase(), item);
    }
  }
  if (!filePath) cachedDefaultMap = map;
  return map;
}

export function buildMasterTags(directive?: MasterCatalogDirective | null): string[] {
  if (!directive) return [];
  const tags: string[] = [];
  if (directive.fasciaCatalogoFinale) {
    tags.push(`master_fascia:${directive.fasciaCatalogoFinale}`);
  }
  if (directive.colloLungoOver120cm) {
    tags.push('collo_lungo_over120cm');
  }
  return tags;
}

/**
 * Esclude automaticamente le placche/frutti Serie Civile ELMARK non-IT
 * marcate `DRAFT_ESCLUSO_SERIE_CIVILE_NO_IT` (resta attiva solo MAPAM).
 */
export function isExcludedNonItCivilSeries(directive?: MasterCatalogDirective | null): boolean {
  return directive?.statoOperativoFinale === 'DRAFT_ESCLUSO_SERIE_CIVILE_NO_IT';
}

/**
 * Antepone il prefisso commerciale approvato (`Bobina 5 Metri — `, `Matassa 20 Metri — `,
 * `Box N pz — `, ecc.) senza duplicarlo se già presente nel titolo.
 */
export function applyMasterTitlePrefix(baseTitle: string, prefix?: string | null): string {
  const cleanTitle = String(baseTitle || '').trim();
  const cleanPrefix = String(prefix || '').trim();
  if (!cleanPrefix) return cleanTitle;
  const normalizedPrefix = cleanPrefix.endsWith('—') ? `${cleanPrefix} ` : cleanPrefix;
  if (cleanTitle.toLowerCase().startsWith(normalizedPrefix.trim().toLowerCase())) {
    return cleanTitle;
  }
  return `${normalizedPrefix}${cleanTitle}`.trim();
}

/**
 * Calcola il peso tassabile reale/volumetrico (in kg) per `inventoryItem.measurement.weight`:
 * - Se presente nella direttiva Master validata (`pesoTassabileVarianteKg > 0`), usa quello.
 * - Altrimenti applica la formula GLS con fattore imballo `× 1,25`:
 *   - `ARC` (Benevento, 1:300 su tutte le fasce): `vol_cm3 * 1.25 / 3333`
 *   - `VAELK` (Trieste, 1:300 fino a 16.665 cm3 / 5kg, 1:200 oltre): `vol_kg` con soglia `5.1 kg` oltre `16.665 cm3`.
 */
export function calculateTaxableWeightKg(
  product: {
    grossWeight?: number | null;
    length?: number | null;
    width?: number | null;
    height?: number | null;
    priceList?: string | null;
  },
  directive?: MasterCatalogDirective | null
): number {
  if (directive && Number(directive.pesoTassabileVarianteKg) > 0) {
    return Math.round(Number(directive.pesoTassabileVarianteKg) * 1000) / 1000;
  }

  const grossKg = Math.max(0, Number(product.grossWeight || 0));
  const len = Math.max(0, Number(product.length || 0));
  const wid = Math.max(0, Number(product.width || 0));
  const hei = Math.max(0, Number(product.height || 0));

  let volKg = 0;
  if (len > 0 && wid > 0 && hei > 0) {
    const volImballoCm3 = len * wid * hei * 1.25;
    const isVaelk = String(product.priceList || '').trim().toUpperCase() === 'VAELK';
    if (isVaelk) {
      volKg =
        volImballoCm3 <= 16665
          ? volImballoCm3 / 3333.0
          : Math.max(5.1, volImballoCm3 / 5000.0);
    } else {
      volKg = volImballoCm3 / 3333.0;
    }
  }

  const best = Math.max(grossKg, volKg);
  return best > 0 ? Math.round(best * 1000) / 1000 : 0;
}

export function buildShopifyWeightMeasurement(weightKg: number):
  | { weight: { value: number; unit: 'KILOGRAMS' } }
  | undefined {
  if (!Number.isFinite(weightKg) || weightKg <= 0) return undefined;
  return {
    weight: {
      value: Math.round(weightKg * 1000) / 1000,
      unit: 'KILOGRAMS',
    },
  };
}

let cachedBlockedCritical: Set<string> | null = null;

/**
 * Carica gli SKU di gravità CRITICA (titoli/specifiche IA errati su nomi troncati)
 * da mantenere forzatamente in DRAFT su Shopify finché non rigenerati dal nome completo fornitore.
 */
export function loadBlockedCriticalSkus(): Set<string> {
  if (cachedBlockedCritical) return cachedBlockedCritical;
  const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const candidates = [
    path.resolve(baseDir, '../../data/blocked_critical_skus.json'),
    path.resolve(baseDir, '../../../data/blocked_critical_skus.json'),
    path.resolve(process.cwd(), 'apps/worker-shopify-push/data/blocked_critical_skus.json'),
    path.resolve(process.cwd(), 'data/blocked_critical_skus.json'),
  ];
  const target = candidates.find((p) => fs.existsSync(p));
  const set = new Set<string>();
  if (target) {
    try {
      const arr = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (Array.isArray(arr)) {
        for (const s of arr) {
          if (typeof s === 'string' && s.trim()) set.add(s.trim().toUpperCase());
        }
      }
    } catch {
      // ignora JSON malformato
    }
  }
  cachedBlockedCritical = set;
  return set;
}
