import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  getProductById,
  searchProducts,
  B2B_DISABLED_SKUS_FILTER,
  isB2bDisabledSku,
} from '@archelia/typesense/dist/search.js';
import ProductCarousel from '../../../components/ProductCarousel';
import AddToCartBox from '../../../components/AddToCartBox';
import FastShippingBanner from '../../../components/FastShippingBanner';
import ReturnToElmarkBanner from '../../../components/ReturnToElmarkBanner';
import StoreModeEnforcer from '../../../components/StoreModeEnforcer';
import ProductGallery from '../../../components/ProductGallery';
import PdfCatalogLinkHandler from '../../../components/PdfCatalogLinkHandler';
import FavoriteButton from '../../../components/FavoriteButton';
import { getMyFavoriteSkuLookup } from '@/app/actions/favorites';
import { Pool } from 'pg';

import { verifySession } from '@/lib/session';
import { cookies } from 'next/headers';

export const dynamic = 'force-dynamic';

// Lazy pool creation to avoid build-time errors
let pool: Pool | null = null;
function getPool() {
  if (!pool && process.env.DATABASE_URL) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

export default async function ProductPage({ params, searchParams }: { params: { id: string }, searchParams: { [key: string]: string | string[] | undefined } }) {
  const session = await verifySession();
  const isAuthenticated = !!session;
  

  if (isB2bDisabledSku(params.id)) {
    notFound();
  }

  const productRaw = await getProductById(params.id);

  if (!productRaw || isB2bDisabledSku((productRaw as any).sku) || isB2bDisabledSku((productRaw as any).id)) {
    notFound();
  }
  
  const product: any = productRaw;

  // Apply B2B pricing for the main product
  const {
    getEffectiveDiscount,
    getExtraAgentDiscount,
    getEffectiveElmarkDiscounts,
    getEffectiveClientDiscountContext,
    evaluateTypesenseProductWithContext,
    fetchRuleTargetedProductsForCarousel,
  } = await import('@/lib/discount');
  const [genericDiscount, extraDiscount, elmarkDiscounts, discountCtx, favoriteLookup] = await Promise.all([
    getEffectiveDiscount(),
    getExtraAgentDiscount(),
    getEffectiveElmarkDiscounts(),
    getEffectiveClientDiscountContext(),
    isAuthenticated
      ? getMyFavoriteSkuLookup().catch(() => ({
          success: false,
          skuToListIds: {} as Record<string, string[]>,
          lists: [],
        }))
      : Promise.resolve({
          success: false,
          skuToListIds: {} as Record<string, string[]>,
          lists: [],
        }),
  ]);

    const cookieStore = cookies();
  const storeMode = (cookieStore.get('b2b_store_mode')?.value as 'ZUCCHETTI' | 'ELMARK') || 'ZUCCHETTI';
  const expectedMode = product.catalog_source === 'elmark' ? 'ELMARK' : 'ZUCCHETTI';
  
  // Find Zucchetti counterpart for 2GG shipping banner
  let zucchettiProductForBanner: any = null;
  if (storeMode === 'ELMARK' && product.sku) {
    try {
      const cleanSku = String(product.sku).trim();
      const baseCode = cleanSku.includes('.') ? cleanSku.split('.').slice(1).join('.') : cleanSku;
      // Search for the elmark code in Typesense including B2B/unpublished products
      const results = await searchProducts(baseCode, { b2bMode: true, includeUnpublished: true });
      // Zucchetti SKUs are often prefixed like 'XX.1234'. We check if the sku ends with '.' + baseCode and has stock_main > 0
      const documents = results.hits?.map((h: any) => h.document) || [];
      zucchettiProductForBanner = documents.find((p: any) => 
        p.catalog_source !== 'elmark' && 
        (p.sku === cleanSku || p.sku === baseCode || p.sku.endsWith('.' + baseCode) || p.sku.endsWith('.' + cleanSku)) &&
        (p.stock_main > 0 || (!('stock_main' in p) && p.stock > 0))
      );

      if (!zucchettiProductForBanner) {
        const currentPool = getPool();
        if (currentPool) {
          const zRes = await currentPool.query(
            'SELECT id, sku, stock AS stock_main FROM products WHERE (sku = $1 OR sku = $2 OR sku LIKE $3 OR sku LIKE $4) AND stock > 0 ORDER BY stock DESC LIMIT 1',
            [cleanSku, baseCode, `%.${baseCode}`, `%.${cleanSku}`]
          );
          if (zRes.rows.length > 0) {
            zucchettiProductForBanner = zRes.rows[0];
          }
        }
      }
    } catch (e) {
      console.error("Failed to fetch zucchetti counterpart:", e);
    }
  }
  
  const applyPricing = (p: any) => {
    const evaluated = evaluateTypesenseProductWithContext(p, storeMode, discountCtx);
    p.originalPriceB2b = evaluated.originalPriceB2b;
    p.price_b2b = evaluated.netPrice;
    p.discountPct = evaluated.discountPct;
    p.discountLabel = evaluated.discountLabel;
    p.discountExpiresAt = evaluated.appliedRuleExpiresAt;
    p.discountExpiresFormatted = evaluated.appliedRuleExpiresFormatted;
  };

  if (isAuthenticated) {
    applyPricing(product);
  }

  // Fetch full image list from main database
  let dbProduct = null;
  try {
    const currentPool = getPool();
    if (currentPool) {
      const result = await currentPool.query('SELECT "imageUrls" FROM products WHERE sku = $1', [product.sku]);
      if (result.rows.length > 0) {
        dbProduct = result.rows[0];
      }
    }
  } catch (e) {
    console.error('Failed to fetch product from DB:', e);
  }

  let images: string[] = [];
  if (dbProduct?.imageUrls && Array.isArray(dbProduct.imageUrls) && dbProduct.imageUrls.length > 0) {
    images = dbProduct.imageUrls as string[];
  } else if (product.image_url) {
    images = [product.image_url];
  }

  // Fetch related products and (for Izzo Distribuzione) other catalog products with main warehouse stock filter
  const searchQuery = product.category || product.family || product.brand || '*';
  let relatedProducts: any[] = [];
  let otherCatalogProducts: any[] = [];

  if (storeMode === 'ELMARK') {
    const relatedProductsRes = await searchProducts(searchQuery, { b2bMode: true, catalogSource: 'elmark' });
    relatedProducts = (relatedProductsRes?.hits || [])
      .map((h: any) => ({ ...h.document }))
      .filter((p: any) => p.id !== product.id)
      .slice(0, 8)
      .map((p: any) => {
        if (isAuthenticated) { applyPricing(p); }
        return p;
      });
  } else {
    const relatedFilterBy = `catalog_source:=zucchetti && stock_main:>0 && ${B2B_DISABLED_SKUS_FILTER}`;
    const relatedSortOptions = [
      'stock_main:desc,natural_sku:asc',
      'stock_main:asc,natural_sku:desc',
      'natural_sku:asc',
      'natural_sku:desc',
      'price:asc,stock_main:desc',
      'price:desc,stock_main:desc',
    ];
    const randomRelatedSort = relatedSortOptions[Math.floor(Math.random() * relatedSortOptions.length)];
    const otherSortChoices = relatedSortOptions.filter((s) => s !== randomRelatedSort);
    const randomCatalogSort = otherSortChoices[Math.floor(Math.random() * otherSortChoices.length)] || randomRelatedSort;

    const isValidCarouselProduct = (p: any) => {
      if (!p || p.id === product.id || p.sku === product.sku) return false;
      if (isB2bDisabledSku(p.sku) || isB2bDisabledSku(p.id)) return false;
      const mainStock = Number('stock_main' in p ? p.stock_main : p.stock ?? 0);
      return p.catalog_source !== 'elmark' && mainStock > 0;
    };

    let rawRelated: any[] = [];
    let rawCatalogOthers: any[] = [];
    let targetedCarouselDocs: any[] = [];
    try {
      const { typesenseClient, PRODUCTS_COLLECTION_NAME } = await import('@archelia/typesense/dist/client.js');
      const [relatedProductsRes, catalogProductsRes, ruleDocs] = await Promise.all([
        typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().search({
          q: searchQuery,
          query_by: 'sku_prefixes,sku,title,original_name,semantic_tags,brand,family,product_group,category,technical_desc,description',
          filter_by: relatedFilterBy,
          sort_by: searchQuery === '*' ? randomRelatedSort : `_text_match:desc,${randomRelatedSort}`,
          per_page: 100,
        }),
        typesenseClient.collections(PRODUCTS_COLLECTION_NAME).documents().search({
          q: '*',
          query_by: 'sku_prefixes,sku,title,original_name,semantic_tags,brand,family,product_group,category,technical_desc,description',
          filter_by: relatedFilterBy,
          sort_by: randomCatalogSort,
          per_page: 250,
        }),
        isAuthenticated
          ? fetchRuleTargetedProductsForCarousel(discountCtx, storeMode, 12)
          : Promise.resolve([]),
      ]);

      rawRelated = (relatedProductsRes?.hits || [])
        .map((h: any) => ({ ...h.document }))
        .filter(isValidCarouselProduct);

      rawCatalogOthers = (catalogProductsRes?.hits || [])
        .map((h: any) => ({ ...h.document }))
        .filter(isValidCarouselProduct);

      targetedCarouselDocs = (ruleDocs || []).filter(isValidCarouselProduct);
    } catch (e) {
      console.error('Failed to fetch related/catalog products:', e);
    }

    for (let i = rawRelated.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rawRelated[i], rawRelated[j]] = [rawRelated[j], rawRelated[i]];
    }

    relatedProducts = rawRelated
      .slice(0, 12)
      .map((p: any) => {
        if (isAuthenticated) { applyPricing(p); }
        return p;
      });

    const usedRelatedSkus = new Set(relatedProducts.map((p: any) => p.sku || p.id));
    const filteredTargeted = targetedCarouselDocs.filter(
      (p: any) => !usedRelatedSkus.has(p.sku || p.id)
    );
    const usedTargetedSkus = new Set(filteredTargeted.map((p: any) => p.sku || p.id));
    const filteredCatalogOthers = rawCatalogOthers.filter(
      (p: any) => !usedRelatedSkus.has(p.sku || p.id) && !usedTargetedSkus.has(p.sku || p.id)
    );

    for (let i = filteredCatalogOthers.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [filteredCatalogOthers[i], filteredCatalogOthers[j]] = [filteredCatalogOthers[j], filteredCatalogOthers[i]];
    }

    otherCatalogProducts = [...filteredTargeted, ...filteredCatalogOthers]
      .slice(0, 12)
      .map((p: any) => {
        if (isAuthenticated) { applyPricing(p); }
        return p;
      });
  }

  // Parse technical description string into an array of key-value pairs
  // E.g. "Tipo: Strip LED; Potenza: 11 W/m;" -> [{key: "Tipo", value: "Strip LED"}, ...]
  const techSpecs = (product.technical_desc || '')
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0 && s.includes(':'))
    .map((s: string) => {
      const [key, ...rest] = s.split(':');
      return { key: key.trim(), value: rest.join(':').trim() };
    });

  const isFromPdfCatalog = searchParams.from_pdf === '1';
  const productSku = String(product.sku || product.natural_sku || product.id || '').trim();
  const favoriteListOptions = (favoriteLookup.lists || []).map((l) => ({ id: l.id, name: l.name }));
  const initialFavoriteListIds = productSku ? (favoriteLookup.skuToListIds[productSku] || []) : [];

  return (
    <div className="w-full max-w-7xl mx-auto px-4 py-8 md:py-12">
      {isFromPdfCatalog && (
        <>
          <script
            dangerouslySetInnerHTML={{
              __html: `(function(){try{var u=window.location.pathname;if(window.history.length<=1){window.history.replaceState(null,'',u);return;}var w=window.open(u,'_blank');if(w){window.__pdfSplitDone=true;window.history.back();}}catch(e){}})();`,
            }}
          />
          <PdfCatalogLinkHandler />
        </>
      )}
      {/* BREADCRUMB */}
      <nav className="text-xs text-gray-500 mb-8 flex items-center gap-2 font-medium">
        <Link prefetch={true} href="/" className="hover:text-brand-main transition-colors">Home</Link>
        <span>/</span>
        <Link prefetch={true} href="/catalog" className="hover:text-brand-main transition-colors">Catalogo Prodotti</Link>
        <span>/</span>
        <span className="text-gray-900 font-bold truncate max-w-[200px] md:max-w-md">{product.original_name || product.title}</span>
      </nav>

      <div className="flex flex-col lg:flex-row gap-12">
        {/* IMAGE GALLERY */}
        <div className="w-full lg:w-1/2 flex flex-col gap-4">
          <ProductGallery images={images} alt={product.original_name || product.title || 'Prodotto'} inStock={product.stock > 0} />
        </div>

        {/* PRODUCT INFO & BUY BOX */}
        <div className="w-full lg:w-1/2 flex flex-col">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-gray-500 bg-gray-100 px-2 py-1 rounded">{product.brand || product.vendor || 'IZZO'}</span>
            <span className="text-xs font-mono text-gray-400">SKU: {product.sku || product.natural_sku || 'N/D'}</span>
          </div>

          <h1 className="text-2xl md:text-3xl font-bold text-gray-900 leading-tight mb-2">
            {product.original_name || product.title}
          </h1>
          <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
            <div className="text-base font-bold text-gray-900 font-mono">
              {product.sku || product.natural_sku}
            </div>
            {productSku && (
              <FavoriteButton
                sku={productSku}
                initialListIds={initialFavoriteListIds}
                lists={favoriteListOptions}
                isLoggedIn={isAuthenticated}
              />
            )}
          </div>

          {/* BUY BOX (Client Component per gestire quantità) */}
          <StoreModeEnforcer expectedMode={expectedMode} currentMode={storeMode} />
          <AddToCartBox product={product} isLoggedIn={isAuthenticated} storeMode={storeMode} />
          {storeMode === 'ZUCCHETTI' && searchParams.fromElmark === 'true' && typeof searchParams.elmarkId === 'string' && (
            <ReturnToElmarkBanner elmarkProductId={searchParams.elmarkId} />
          )}
          {storeMode === 'ELMARK' && zucchettiProductForBanner && zucchettiProductForBanner.stock_main > 0 && (
            <FastShippingBanner 
              zucchettiProductId={zucchettiProductForBanner.id} 
              stock={zucchettiProductForBanner.stock_main} 
              elmarkProductId={product.id}
            />
          )}

          {/* Removed tech specs from here */}
        </div>
      </div>

      {/* TECHNICAL SPECS (Full Width, Compact Grid) */}
      <div className="mt-16 w-full">
        <h3 className="text-xl font-bold text-gray-900 mb-6 border-b-2 border-gray-100 pb-3 flex items-center gap-2">
          <svg className="w-6 h-6 text-brand-main" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
          Dettagli Tecnici
        </h3>
        
        {techSpecs.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {techSpecs.map((spec: { key: string, value: string }, index: number) => (
              <div key={index} className="bg-white border border-gray-200 rounded-lg p-4 flex flex-col justify-center hover:border-brand-main transition-colors shadow-sm">
                <span className="text-xs text-gray-500 font-bold uppercase tracking-wide mb-1">{spec.key}</span>
                <span className="text-sm font-medium text-gray-900">{spec.value}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="bg-gray-50 rounded-lg p-8 text-center border border-gray-200 text-gray-500">
            Scheda tecnica non disponibile per questo articolo.
          </div>
        )}
      </div>

      {/* RELATED PRODUCTS CAROUSEL */}
      <div className={storeMode !== 'ELMARK' ? 'mt-20 mb-8' : 'mt-20 mb-12'}>
        <ProductCarousel title="Potrebbe interessarti anche" products={relatedProducts} viewAllLink="/catalog" isLoggedIn={isAuthenticated} storeMode={storeMode} />
      </div>

      {/* OTHER CATALOG PRODUCTS CAROUSEL (Izzo Distribuzione only) */}
      {storeMode !== 'ELMARK' && otherCatalogProducts.length > 0 && (
        <div className="mb-12">
          <ProductCarousel title="Altri prodotti del catalogo" products={otherCatalogProducts} viewAllLink="/catalog" isLoggedIn={isAuthenticated} storeMode={storeMode} />
        </div>
      )}
    </div>
  );
}
