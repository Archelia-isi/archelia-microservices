import { searchProducts } from '@archelia/typesense/dist/search.js';
import { verifySession } from '@/lib/session';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import CatalogClient from '../../components/CatalogClient';
import PredictiveSearchBar from '@/components/PredictiveSearchBar';
import { getMyFavoriteSkuLookup } from '@/app/actions/favorites';
import { cookies } from 'next/headers';

export default async function CatalogPage({ searchParams }: { searchParams: { q?: string; l1?: string; l2?: string; l3?: string } }) {
  const cookieStore = cookies();
  const storeMode = (cookieStore.get('b2b_store_mode')?.value as 'ZUCCHETTI' | 'ELMARK') || 'ZUCCHETTI';
  const catalogSource = storeMode === 'ELMARK' ? 'elmark' : 'zucchetti';
  const query = searchParams.q || '*';

  const { getEffectiveClientDiscountContext, evaluateTypesenseProductWithContext } = await import('@/lib/discount');

  // Esegui sessione, ricerca Typesense, contesto sconti e preferiti in parallelo
  const [session, results, discountCtx, favoriteLookup] = await Promise.all([
    verifySession(),
    searchProducts(query, {
      catalogSource,
      b2bMode: true,
      limit: 250,
      l1: searchParams.l1,
      l2: searchParams.l2,
      l3: searchParams.l3,
    }),
    getEffectiveClientDiscountContext(),
    getMyFavoriteSkuLookup().catch(() => ({
      success: false,
      skuToListIds: {} as Record<string, string[]>,
      lists: [],
    })),
  ]);

  if (session?.user?.mustChangePassword && !session.isPromoProspect) {
    redirect('/setup-password');
  }

  const isAuthenticated = !!session;
  const hits = results?.hits || [];

  const products = hits.map((h: any) => {
    const product = { ...h.document };
    
    if (isAuthenticated) {
      const evaluated = evaluateTypesenseProductWithContext(product, storeMode, discountCtx);
      product.originalPriceB2b = evaluated.originalPriceB2b;
      product.price_b2b = evaluated.netPrice;
      product.discountPct = evaluated.discountPct;
      product.discountLabel = evaluated.discountLabel;
      product.discountExpiresAt = evaluated.appliedRuleExpiresAt;
      product.discountExpiresFormatted = evaluated.appliedRuleExpiresFormatted;
    }
    
    return product;
  });

  return (
    <div className="w-full">
      <div className="mb-8 bg-white p-6 rounded-lg shadow-sm border border-gray-200 flex flex-col md:flex-row justify-between items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            {storeMode === 'ELMARK' ? 'Catalogo Prodotti Elmark' : 'Catalogo Prodotti'}
          </h1>
          {isAuthenticated ? (
            <p className="text-sm text-gray-500 mt-1">
              Ciao, <span className="font-semibold text-gray-700">{session.user.firstName || session.user.email}</span>. Usa i filtri per trovare ciò che cerchi.
            </p>
          ) : (
            <p className="text-sm text-gray-500 mt-1">
              Catalogo pubblico. <Link prefetch={true} href="/login" className="text-brand-main hover:underline font-bold">Accedi</Link> per visualizzare i prezzi B2B e acquistare.
            </p>
          )}
        </div>
        
        <PredictiveSearchBar storeMode={storeMode} variant="catalog" initialQuery={query} />
      </div>

      <CatalogClient
        initialProducts={products}
        query={query}
        isAuthenticated={isAuthenticated}
        storeMode={storeMode}
        favoriteSkuToListIds={isAuthenticated ? favoriteLookup.skuToListIds : {}}
        favoriteLists={isAuthenticated ? favoriteLookup.lists.map((l) => ({ id: l.id, name: l.name })) : []}
      />
    </div>
  );
}
