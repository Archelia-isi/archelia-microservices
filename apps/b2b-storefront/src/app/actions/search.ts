'use server';

import { isB2bDisabledSku } from '@archelia/typesense/dist/client.js';
import { searchProducts } from '@archelia/typesense/dist/search.js';
import { cookies } from 'next/headers';

export async function searchBySkuPrefix(q: string, storeMode?: string) {
  try {
    if (!q || q.trim().length === 0) return [];

    const effectiveMode = storeMode || (cookies().get('b2b_store_mode')?.value as 'ZUCCHETTI' | 'ELMARK') || 'ZUCCHETTI';
    const searchResults = await searchProducts(q.trim(), {
      catalogSource: effectiveMode === 'ELMARK' ? 'elmark' : 'zucchetti',
      b2bMode: true,
      limit: 8,
      queryByOverride: 'sku,sku_prefixes,natural_sku,title,original_name',
      weightsOverride: '300,250,200,40,30',
      numTyposOverride: '0,0,0,1,1',
      prefixOverride: 'true,true,true,true,true',
    });

    return (searchResults?.hits || [])
      .map((hit: any) => hit.document)
      .filter((doc: any) => !isB2bDisabledSku(doc?.sku) && !isB2bDisabledSku(doc?.id))
      .slice(0, 8);
  } catch (error) {
    console.error('Quick Add search error:', error);
    return [];
  }
}
