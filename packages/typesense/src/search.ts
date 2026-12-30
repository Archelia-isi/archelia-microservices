import { typesenseClient, PRODUCTS_COLLECTION_NAME, GUIDES_COLLECTION_NAME } from './client.js';
import { B2B_DISABLED_SKUS_FILTER, isB2bDisabledSku } from './b2bExclusions.js';

export * from './b2bExclusions.js';

const B2B_QUERY_BY =
  'sku,natural_sku,sku_prefixes,title,original_name,brand,family,product_group,category,semantic_tags,technical_desc';
const B2B_QUERY_BY_WEIGHTS = '300,280,220,300,240,120,80,80,80,15,10';
const B2B_NUM_TYPOS = '0,0,0,1,1,1,1,1,1,0,0';
const B2B_PREFIX = 'true,true,true,true,true,true,true,true,true,false,false';

function isExactSkuMatch(doc: any, qUpper: string): boolean {
  if (!qUpper || qUpper === '*') return false;
  const sku = String(doc?.sku || '').trim().toUpperCase();
  const nat = String(doc?.natural_sku || '').trim().toUpperCase();
  if (!sku && !nat) return false;
  if (sku === qUpper || nat === qUpper) return true;
  const dotIdx = sku.indexOf('.');
  if (dotIdx >= 0 && sku.slice(dotIdx + 1) === qUpper) return true;
  return false;
}

function mergePrioritizedHits(q: string, tiers: any[][], limit: number): any[] {
  const qUpper = String(q || '').trim().toUpperCase();
  const seen = new Set<string>();
  const exactHits: any[] = [];
  const otherHits: any[] = [];

  for (const tierHits of tiers) {
    for (const h of tierHits || []) {
      const id = String(h?.document?.id || h?.document?.sku || '');
      if (!id || seen.has(id)) continue;
      if (isB2bDisabledSku(h?.document?.sku) || isB2bDisabledSku(id)) continue;
      seen.add(id);
      if (isExactSkuMatch(h?.document, qUpper)) {
        exactHits.push(h);
      } else {
        otherHits.push(h);
      }
    }
  }

  return [...exactHits, ...otherHits].slice(0, limit);
}

export async function searchProducts(q: string, options?: { includeUnpublished?: boolean, b2bMode?: boolean, sortBy?: string, limit?: number, l1?: string, l2?: string, l3?: string, catalogSource?: 'zucchetti' | 'elmark', facetBy?: string, maxFacetValues?: number, queryByOverride?: string, weightsOverride?: string, numTyposOverride?: string, prefixOverride?: string }) {
  try {
    const limit = options?.limit || 50;
    const rawQ = (q || '').trim() || '*';
    const isWildcard = !rawQ || rawQ === '*';

    const makeBaseParams = (dropTokensThreshold: number) => ({
      q: rawQ,
      query_by: options?.queryByOverride || B2B_QUERY_BY,
      query_by_weights: options?.weightsOverride || B2B_QUERY_BY_WEIGHTS,
      num_typos: options?.numTyposOverride || B2B_NUM_TYPOS,
      prefix: options?.prefixOverride || B2B_PREFIX,
      drop_tokens_threshold: isWildcard ? 1 : dropTokensThreshold,
      prioritize_exact_match: true,
      prioritize_token_position: true,
      ...(options?.facetBy ? { facet_by: options.facetBy } : {}),
      ...(options?.maxFacetValues ? { max_facet_values: options.maxFacetValues } : {}),
      per_page: limit,
    });

    const baseFilters: string[] = [B2B_DISABLED_SKUS_FILTER];
    if (!options?.includeUnpublished && !options?.b2bMode) {
      baseFilters.push('publishedOnWeb:true');
    }

    if (options?.l1) baseFilters.push(`product_group:=${options.l1}`);
    if (options?.l2) baseFilters.push(`family:=${options.l2}`);
    if (options?.l3) baseFilters.push(`category:=${options.l3}`);

    const buildFilter = (extra: string) => [...baseFilters, extra].join(' && ');

    if (options?.catalogSource === 'elmark') {
      const sortAvail = options?.sortBy || (isWildcard ? 'stock_ek:desc,natural_sku:asc' : '_text_match:desc,stock_ek:desc,natural_sku:asc');
      const sortOut = options?.sortBy || (isWildcard ? 'natural_sku:asc' : '_text_match:desc,natural_sku:asc');

      const runElmark = async (dropTokens: number) => {
        const bp = makeBaseParams(dropTokens);
        return Promise.all([
          typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().search({
            ...bp,
            filter_by: buildFilter('brand:=ELMARK && stock_ek:>0'),
            sort_by: sortAvail,
          }),
          typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().search({
            ...bp,
            filter_by: buildFilter('brand:=ELMARK && stock_ek:<=0'),
            sort_by: sortOut,
          }),
        ]);
      };

      let [tAvail, tOut] = await runElmark(0);
      let totalFound = (tAvail?.found || 0) + (tOut?.found || 0);
      if (totalFound === 0 && !isWildcard && rawQ.includes(' ')) {
        [tAvail, tOut] = await runElmark(1);
        totalFound = (tAvail?.found || 0) + (tOut?.found || 0);
      }

      return {
        ...(tAvail || tOut),
        found: totalFound,
        hits: mergePrioritizedHits(rawQ, [tAvail?.hits || [], tOut?.hits || []], limit),
        facet_counts: tAvail?.facet_counts || tOut?.facet_counts || [],
        _tierFacetSets: [tAvail?.facet_counts || [], tOut?.facet_counts || []],
      };
    }

    // Default / Zucchetti mode:
    // Priority: Exact SKU match first, then 2GG (stock_main > 0) -> 7GG (stock_ek > 0) -> Out of stock
    const sortTier1 = options?.sortBy || (isWildcard ? 'stock_main:desc,natural_sku:asc' : '_text_match:desc,stock_main:desc,natural_sku:asc');
    const sortTier2 = options?.sortBy || (isWildcard ? 'stock_ek:desc,natural_sku:asc' : '_text_match:desc,stock_ek:desc,natural_sku:asc');
    const sortTier3 = options?.sortBy || (isWildcard ? 'natural_sku:asc' : '_text_match:desc,natural_sku:asc');

    const runZucchetti = async (dropTokens: number) => {
      const bp = makeBaseParams(dropTokens);
      return Promise.all([
        typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().search({
          ...bp,
          filter_by: buildFilter('catalog_source:=zucchetti && stock_main:>0'),
          sort_by: sortTier1,
        }),
        typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().search({
          ...bp,
          filter_by: buildFilter('catalog_source:=zucchetti && stock_main:<=0 && stock_ek:>0'),
          sort_by: sortTier2,
        }),
        typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().search({
          ...bp,
          filter_by: buildFilter('catalog_source:=zucchetti && stock_main:<=0 && stock_ek:<=0'),
          sort_by: sortTier3,
        }),
      ]);
    };

    let [tier1Res, tier2Res, tier3Res] = await runZucchetti(0);
    let totalFound = (tier1Res?.found || 0) + (tier2Res?.found || 0) + (tier3Res?.found || 0);
    if (totalFound === 0 && !isWildcard && rawQ.includes(' ')) {
      [tier1Res, tier2Res, tier3Res] = await runZucchetti(1);
      totalFound = (tier1Res?.found || 0) + (tier2Res?.found || 0) + (tier3Res?.found || 0);
    }

    const combinedHits = mergePrioritizedHits(
      rawQ,
      [tier1Res?.hits || [], tier2Res?.hits || [], tier3Res?.hits || []],
      limit
    );

    return {
      ...(tier1Res || tier2Res || tier3Res),
      found: totalFound,
      hits: combinedHits,
      _tierFacetSets: [
        tier1Res?.facet_counts || [],
        tier2Res?.facet_counts || [],
        tier3Res?.facet_counts || [],
      ],
    };
  } catch (error) {
    console.error('Typesense search error:', error);
    throw error;
  }
}

const productCache = new Map<string, { doc: any; expiresAt: number }>();
const PRODUCT_CACHE_TTL_MS = 15_000;

let pendingBatchKeys = new Set<string>();
let pendingResolvers = new Map<string, Array<(doc: any) => void>>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;

async function searchWithRetry(searchParams: any, maxRetries = 3): Promise<any> {
  let lastErr: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await typesenseClient
        .collections(PRODUCTS_COLLECTION_NAME)
        .documents()
        .search(searchParams);
    } catch (err: any) {
      lastErr = err;
      const status = err?.httpStatus || err?.status;
      if ((status === 429 || status >= 500) && attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function flushProductBatch() {
  const keys = Array.from(pendingBatchKeys);
  const resolversMap = pendingResolvers;
  pendingBatchKeys = new Set<string>();
  pendingResolvers = new Map<string, Array<(doc: any) => void>>();
  batchTimer = null;

  if (keys.length === 0) return;

  const foundMap = new Map<string, any>();
  const chunkSize = 80;

  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    const escapedList = chunk.map(k => `\`${k.replace(/`/g, '')}\``).join(',');
    try {
      const res = await searchWithRetry({
        q: '*',
        filter_by: `sku:=[${escapedList}] || natural_sku:=[${escapedList}]`,
        per_page: Math.min(250, chunk.length * 2 + 10),
      });
      const hits = res?.hits || [];
      for (const h of hits) {
        const doc = h?.document;
        if (!doc) continue;
        if (isB2bDisabledSku(doc.sku) || isB2bDisabledSku(doc.id)) continue;
        if (doc.sku) foundMap.set(String(doc.sku).trim().toUpperCase(), doc);
        if (doc.natural_sku) {
          const ns = String(doc.natural_sku).trim().toUpperCase();
          if (!foundMap.has(ns)) foundMap.set(ns, doc);
        }
        if (doc.id) foundMap.set(String(doc.id).trim().toUpperCase(), doc);
      }
    } catch (error) {
      console.error('Typesense batch getProductById error:', error);
    }
  }

  const now = Date.now();
  for (const rawKey of keys) {
    const upperKey = rawKey.toUpperCase();
    let doc = foundMap.get(upperKey) || null;

    if (!doc && !isB2bDisabledSku(rawKey)) {
      try {
        doc = await typesenseClient
          .collections(PRODUCTS_COLLECTION_NAME)
          .documents(rawKey)
          .retrieve();
        if (doc && (isB2bDisabledSku(doc.sku) || isB2bDisabledSku(doc.id))) {
          doc = null;
        }
      } catch {
        doc = null;
      }
    }

    if (doc) {
      productCache.set(upperKey, { doc, expiresAt: now + PRODUCT_CACHE_TTL_MS });
    }

    const callbacks = resolversMap.get(rawKey) || [];
    for (const cb of callbacks) {
      cb(doc);
    }
  }
}

export async function getProductById(idOrSku: string) {
  const cleanKey = String(idOrSku || '').trim();
  if (!cleanKey || isB2bDisabledSku(cleanKey)) return null;

  const upperKey = cleanKey.toUpperCase();
  const cached = productCache.get(upperKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.doc;
  }

  return new Promise<any>(resolve => {
    pendingBatchKeys.add(cleanKey);
    const list = pendingResolvers.get(cleanKey) || [];
    list.push(resolve);
    pendingResolvers.set(cleanKey, list);

    if (!batchTimer) {
      batchTimer = setTimeout(() => {
        flushProductBatch().catch(err => {
          console.error('Typesense flushProductBatch error:', err);
        });
      }, 5);
    }
  });
}

export async function searchGuides(q: string) {
  try {
    const searchResults = await typesenseClient.collections(GUIDES_COLLECTION_NAME).documents().search({
      q: q,
      query_by: 'title,content,category',
      query_by_weights: '100,50,20',
      per_page: 3
    });
    return searchResults;
  } catch (error) {
    console.error('Typesense guides search error:', error);
    throw error;
  }
}
