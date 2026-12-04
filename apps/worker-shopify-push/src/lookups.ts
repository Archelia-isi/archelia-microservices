import { log } from '@archelia/core';
import { prisma } from '@archelia/database';

/**
 * Lookup tables caricate dal DB (codice Zucchetti -> nome leggibile)
 */
export interface Lookups {
  brands: Map<string, string>;       // code -> name (es. EK -> ELMARK)
  families: Map<string, string>;     // code -> name (families)
  categories: Map<string, string>;   // code -> name (homogeneous_categories)
  groups: Map<string, string>;       // code -> name (product_categories, es. EU -> ELETTROUTENSILI)
}

export interface LoadLookupsOptions {
  forceRefresh?: boolean;
  prismaClient?: typeof prisma;
}

let cachedLookups: Lookups | null = null;
let lastLookupRefresh = 0;
const LOOKUP_REFRESH_INTERVAL = 10 * 60 * 1000; // 10 min

function buildCaseResilientMap(rows: Array<{ code: string; name: string }>): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (!row?.code) continue;
    const rawCode = String(row.code);
    const trimmedUpper = rawCode.trim().toUpperCase();
    const cleanName = String(row.name ?? '').trim();
    if (!cleanName) continue;
    map.set(rawCode, cleanName);
    if (trimmedUpper !== rawCode && !map.has(trimmedUpper)) {
      map.set(trimmedUpper, cleanName);
    }
  }
  return map;
}

export function resolveLookupName(map: Map<string, string>, code?: string | null): string | null {
  if (!code) return null;
  const trimmed = code.trim();
  if (!trimmed) return null;
  return map.get(code) ?? map.get(trimmed) ?? map.get(trimmed.toUpperCase()) ?? trimmed;
}

/**
 * Carica le tabelle lookup dal DB (cache in memoria per 10 minuti).
 */
export async function loadLookups(options?: LoadLookupsOptions): Promise<Lookups> {
  const customClient = options?.prismaClient;
  const forceRefresh = options?.forceRefresh === true;
  const now = Date.now();

  if (!customClient && !forceRefresh && cachedLookups && (now - lastLookupRefresh) < LOOKUP_REFRESH_INTERVAL) {
    return cachedLookups;
  }

  const db = customClient ?? prisma;

  const [brands, families, categories, productCategories] = await Promise.all([
    db.brand.findMany(),
    db.family.findMany(),
    db.homogeneousCategory.findMany(),
    db.productCategory.findMany(),
  ]);

  const built: Lookups = {
    brands: buildCaseResilientMap(brands),
    families: buildCaseResilientMap(families),
    categories: buildCaseResilientMap(categories),
    groups: buildCaseResilientMap(productCategories),
  };

  if (!customClient) {
    cachedLookups = built;
    lastLookupRefresh = now;
  }

  log.info(
    `📋 Lookup caricate: ${brands.length} brand, ${productCategories.length} gruppi, ${families.length} famiglie, ${categories.length} categorie`,
    { module: 'worker-shopify-push' }
  );

  return built;
}

/**
 * Normalizza una chiave da technicalDesc per metafield key Shopify.
 * Es: "Portata d'aria" -> "portata_d_aria"
 */
export function normalizeKey(key: string): string {
  const normalized = key
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // rimuovi accenti
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .substring(0, 30);

  return normalized.length === 1 ? `${normalized}_` : normalized;
}

/**
 * Parsa la descrizione tecnica (formato: "Chiave: Valore; Chiave2: Valore2; ...")
 * in un oggetto { normalizedKey: value }
 */
export function parseTechnicalDesc(
  desc: string | null | undefined
): { data: Record<string, string>; originalKeys: Record<string, string> } {
  const data: Record<string, string> = {};
  const originalKeys: Record<string, string> = {};

  if (!desc) return { data, originalKeys };

  const parts = desc.split(';');

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const colonIndex = trimmed.indexOf(':');
    if (colonIndex === -1) continue;

    const key = trimmed.substring(0, colonIndex).trim();
    const value = trimmed.substring(colonIndex + 1).trim();

    if (key && value && key.length < 50) {
      const normalized = normalizeKey(key);
      if (normalized) {
        data[normalized] = value;
        originalKeys[normalized] = key;
      }
    }
  }

  return { data, originalKeys };
}

/**
 * Interfaccia prodotto dal DB per la generazione tag
 */
export interface ProductForTags {
  brand?: string | null;
  productGroup?: string | null;
  family?: string | null;
  category?: string | null;
  keywords?: string | null;
  semanticTags?: unknown;
}

/**
 * Genera i tag Shopify per un prodotto (parità 1:1 con V1).
 * Combina: brand, gruppo, famiglia, categoria, dati tecnici, keywords e semanticTags.
 */
export function generateTags(
  product: ProductForTags,
  lookups: Lookups,
  techData: Record<string, string>,
): string[] {
  const tags = new Set<string>();

  // 1. Brand (codice + nome tradotto)
  if (product.brand) {
    const code = product.brand.trim();
    if (code) {
      tags.add(code);
      const brandName = lookups.brands.get(product.brand) ?? lookups.brands.get(code.toUpperCase());
      if (brandName) tags.add(brandName);
    }
  }

  // 2. Gruppo prodotto (codice + nome tradotto es. EU + ELETTROUTENSILI)
  if (product.productGroup) {
    const code = product.productGroup.trim();
    if (code) {
      tags.add(code);
      const groupName = lookups.groups.get(product.productGroup) ?? lookups.groups.get(code.toUpperCase());
      if (groupName) tags.add(groupName);
    }
  }

  // 3. Famiglia (codice + nome tradotto)
  if (product.family) {
    const code = product.family.trim();
    if (code) {
      tags.add(code);
      const familyName = lookups.families.get(product.family) ?? lookups.families.get(code.toUpperCase());
      if (familyName) tags.add(familyName);
    }
  }

  // 4. Categoria omogenea (codice + nome tradotto)
  if (product.category) {
    const code = product.category.trim();
    if (code) {
      tags.add(code);
      const catName = lookups.categories.get(product.category) ?? lookups.categories.get(code.toUpperCase());
      if (catName) tags.add(catName);
    }
  }

  // 5. Da technicalDesc: chiavi principali
  if (techData.tipo) tags.add(techData.tipo);
  if (techData.materiale) tags.add(techData.materiale);
  if (techData.colore) tags.add(techData.colore);
  if (techData.installazione) tags.add(techData.installazione);
  if (techData.serie) tags.add(techData.serie);

  // 6. Keywords dal DB
  if (product.keywords) {
    product.keywords
      .split(',')
      .map(k => k.trim())
      .filter(k => k.length > 1 && k.length < 40)
      .forEach(k => tags.add(k));
  }

  // 7. Tag Semantici (AI Proxy Engine — array o JSON string)
  let parsedSemanticTags: unknown[] = [];
  if (Array.isArray(product.semanticTags)) {
    parsedSemanticTags = product.semanticTags;
  } else if (typeof product.semanticTags === 'string' && product.semanticTags.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(product.semanticTags);
      if (Array.isArray(parsed)) parsedSemanticTags = parsed;
    } catch {
      // ignora JSON malformato
    }
  }

  for (const rawTag of parsedSemanticTags) {
    if (typeof rawTag !== 'string') continue;
    const cleanKeyword = rawTag.trim().replace(/^['"]|['"]$/g, '');
    if (cleanKeyword.length > 1 && cleanKeyword.length < 50) {
      tags.add(cleanKeyword);
    }
  }

  const result = Array.from(tags).filter(Boolean);
  // Shopify hard limit è 250 tag per prodotto; cap a 245 per sicurezza (come V1).
  return result.length > 245 ? result.slice(0, 245) : result;
}
