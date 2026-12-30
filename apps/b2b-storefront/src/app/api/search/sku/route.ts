import { NextResponse } from 'next/server';
import { isB2bDisabledSku } from '@archelia/typesense/dist/client.js';
import { searchProducts } from '@archelia/typesense/dist/search.js';
import { verifySession } from '@/lib/session';
import {
  getEffectiveClientDiscountContext,
  evaluateTypesenseProductWithContext,
} from '@/lib/discount';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const q = searchParams.get('q') || '';
    const storeMode = (searchParams.get('storeMode') as 'ZUCCHETTI' | 'ELMARK') || 'ZUCCHETTI';

    if (!q || q.trim().length === 0) {
      return NextResponse.json({ hits: [] });
    }

    const [searchResults, session, discountCtx] = await Promise.all([
      searchProducts(q.trim(), {
        catalogSource: storeMode === 'ELMARK' ? 'elmark' : 'zucchetti',
        b2bMode: true,
        limit: 8,
        queryByOverride: 'sku,sku_prefixes,natural_sku,title,original_name',
        weightsOverride: '300,250,200,40,30',
        numTyposOverride: '0,0,0,1,1',
        prefixOverride: 'true,true,true,true,true',
      }),
      verifySession(),
      getEffectiveClientDiscountContext(),
    ]);

    const rawHits = (searchResults?.hits?.map((hit: any) => hit.document) || []).filter(
      (doc: any) => !isB2bDisabledSku(doc?.sku) && !isB2bDisabledSku(doc?.id)
    );
    const hits = session
      ? rawHits.map((doc: any) => {
          const evaluated = evaluateTypesenseProductWithContext(doc, storeMode, discountCtx);
          return {
            ...doc,
            originalPriceB2b: evaluated.originalPriceB2b,
            evaluatedPriceB2b: evaluated.netPrice,
            discountPct: evaluated.discountPct,
            discountLabel: evaluated.discountLabel,
            discountExpiresAt: evaluated.appliedRuleExpiresAt,
            discountExpiresFormatted: evaluated.appliedRuleExpiresFormatted,
          };
        })
      : rawHits;

    return NextResponse.json({ hits });
  } catch (error) {
    console.error('Quick Add search API error:', error);
    return NextResponse.json({ hits: [] });
  }
}
