import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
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
    const q = (searchParams.get('q') || '').trim();
    const cookieMode = cookies().get('b2b_store_mode')?.value as 'ZUCCHETTI' | 'ELMARK' | undefined;
    const paramMode = searchParams.get('storeMode') as 'ZUCCHETTI' | 'ELMARK' | null;
    const storeMode: 'ZUCCHETTI' | 'ELMARK' = paramMode || cookieMode || 'ZUCCHETTI';

    if (!q) {
      return NextResponse.json({
        hits: [],
        found: 0,
        facets: { categories: [], brands: [] },
        storeMode
      });
    }

    const [searchRes, session] = await Promise.all([
      searchProducts(q, {
        catalogSource: storeMode === 'ELMARK' ? 'elmark' : 'zucchetti',
        b2bMode: true,
        limit: 8,
        facetBy: 'category,brand,family',
        maxFacetValues: 6,
      }),
      verifySession(),
    ]);

    const rawHits = (searchRes?.hits || [])
      .filter((h: any) => !isB2bDisabledSku(h?.document?.sku) && !isB2bDisabledSku(h?.document?.id))
      .slice(0, 8);
    const totalFound = searchRes?.found || 0;
    const searchFacetSets: any[][] = searchRes?._tierFacetSets || [searchRes?.facet_counts || []];

    const isAuthenticated = !!session;
    const discountCtx = isAuthenticated
      ? await getEffectiveClientDiscountContext()
      : null;

    const hits = rawHits.map((hit: any) => {
      const doc = { ...hit.document };
      if (isAuthenticated && discountCtx) {
        const evaluated = evaluateTypesenseProductWithContext(doc, storeMode, discountCtx);
        doc.originalPriceB2b = evaluated.originalPriceB2b;
        doc.price_b2b = evaluated.netPrice;
        doc.discountPct = Math.round(evaluated.discountPct);
        doc.discountLabel = evaluated.discountLabel;
        doc.discountExpiresAt = evaluated.appliedRuleExpiresAt;
        doc.discountExpiresFormatted = evaluated.appliedRuleExpiresFormatted;
      }
      return doc;
    });

    const mergeFacetField = (fieldName: string) => {
      const countsMap = new Map<string, number>();
      for (const facetSet of searchFacetSets) {
        const facet = (facetSet || []).find((f: any) => f.field_name === fieldName);
        for (const item of facet?.counts || []) {
          if (item?.value && String(item.value).trim().length > 1) {
            const val = String(item.value);
            countsMap.set(val, (countsMap.get(val) || 0) + Number(item.count || 0));
          }
        }
      }
      return Array.from(countsMap.entries())
        .map(([value, count]) => ({ value, count }))
        .slice(0, 4);
    };

    const categories = mergeFacetField('category');
    const fallbackCategories = categories.length > 0 ? categories : mergeFacetField('family');
    const brands = mergeFacetField('brand');

    return NextResponse.json({
      hits,
      found: totalFound || hits.length,
      facets: {
        categories: fallbackCategories,
        brands: storeMode === 'ELMARK' ? [] : brands
      },
      isAuthenticated,
      storeMode
    });
  } catch (error) {
    console.error('Predictive search API error:', error);
    return NextResponse.json({
      hits: [],
      found: 0,
      facets: { categories: [], brands: [] }
    });
  }
}
