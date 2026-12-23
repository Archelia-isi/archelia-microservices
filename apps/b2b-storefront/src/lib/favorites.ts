import { cookies } from 'next/headers';
import { prisma } from '@archelia/b2b-database';
import { getProductById, isB2bDisabledSku } from '@archelia/typesense/dist/search.js';
import { verifySession } from '@/lib/session';
import {
  evaluateTypesenseProductWithContext,
  getEffectiveClientDiscountContext,
  getEffectiveElmarkDiscounts,
} from '@/lib/discount';
import { getAvailableStock } from '@/lib/stock';

export interface FavoriteOwner {
  userId: string | null;
  promoProspectId: string | null;
  ownerId: string;
  isImpersonating: boolean;
  role: 'USER' | 'AGENT' | 'ADMIN';
  isPromoProspect: boolean;
}

export interface EnrichedFavoriteItem {
  id: string;
  listId: string;
  sku: string;
  defaultQuantity: number;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  isAvailable: boolean;
  title: string;
  brand: string;
  imageUrl: string | null;
  catalogSource: 'zucchetti' | 'elmark';
  discgroup: string | null;
  family: string | null;
  category: string | null;
  productGroup: string | null;
  stock: number;
  stockMain: number;
  stockEk: number;
  originalPrice: number;
  netPrice: number;
  discountPercent: number;
  discountString: string;
}

export interface EnrichedFavoriteList {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  itemCount: number;
  totalEstimatedNet: number;
  createdAt: string;
  updatedAt: string;
  items: EnrichedFavoriteItem[];
}

export interface FavoriteListSummary {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  itemCount: number;
}

/**
 * Risolve il proprietario effettivo delle liste preferiti dalla sessione corrente:
 * - B2BUser attivo
 * - B2BPromoProspect (incluso eventuale passaggio a convertedToUserId)
 * - Agente in impersonificazione di un cliente o prospect tramite cookie `impersonatedClientCode`
 */
export async function resolveFavoriteOwner(): Promise<FavoriteOwner | null> {
  const session = await verifySession();
  if (!session) return null;

  if (session.user.role === 'AGENT') {
    const impersonatedCode = cookies().get('impersonatedClientCode')?.value?.trim();
    if (impersonatedCode) {
      const client = await prisma.b2BUser.findUnique({
        where: { zucchettiCode: impersonatedCode },
        select: { id: true },
      });
      if (client) {
        return {
          userId: client.id,
          promoProspectId: null,
          ownerId: client.id,
          isImpersonating: true,
          role: 'AGENT',
          isPromoProspect: false,
        };
      }

      const promo = await prisma.b2BPromoProspect.findFirst({
        where: {
          OR: [
            { id: impersonatedCode },
            { username: { equals: impersonatedCode, mode: 'insensitive' } },
          ],
        },
        select: { id: true, convertedToUserId: true },
      });
      if (promo) {
        if (promo.convertedToUserId) {
          return {
            userId: promo.convertedToUserId,
            promoProspectId: null,
            ownerId: promo.convertedToUserId,
            isImpersonating: true,
            role: 'AGENT',
            isPromoProspect: false,
          };
        }
        return {
          userId: null,
          promoProspectId: promo.id,
          ownerId: promo.id,
          isImpersonating: true,
          role: 'AGENT',
          isPromoProspect: true,
        };
      }
    }
  }

  if (session.isPromoProspect) {
    return {
      userId: null,
      promoProspectId: session.userId,
      ownerId: session.userId,
      isImpersonating: false,
      role: session.user.role,
      isPromoProspect: true,
    };
  }

  return {
    userId: session.userId,
    promoProspectId: null,
    ownerId: session.userId,
    isImpersonating: false,
    role: session.user.role,
    isPromoProspect: false,
  };
}

export function buildFavoriteOwnerWhere(owner: FavoriteOwner) {
  return owner.userId
    ? { userId: owner.userId }
    : { promoProspectId: owner.promoProspectId! };
}

export function isListOwnedBy(
  list: { userId: string | null; promoProspectId: string | null },
  owner: FavoriteOwner
): boolean {
  if (owner.userId) return list.userId === owner.userId;
  if (owner.promoProspectId) return list.promoProspectId === owner.promoProspectId;
  return false;
}

/**
 * Restituisce la lista preferiti predefinita per l'utente, creandola se non esiste.
 */
export async function ensureDefaultFavoriteList(owner: FavoriteOwner) {
  const whereOwner = buildFavoriteOwnerWhere(owner);

  let defaultList = await prisma.b2BFavoriteList.findFirst({
    where: { ...whereOwner, isDefault: true },
    orderBy: { createdAt: 'asc' },
  });

  if (defaultList) return defaultList;

  const firstList = await prisma.b2BFavoriteList.findFirst({
    where: whereOwner,
    orderBy: { createdAt: 'asc' },
  });

  if (firstList) {
    return prisma.b2BFavoriteList.update({
      where: { id: firstList.id },
      data: { isDefault: true },
    });
  }

  return prisma.b2BFavoriteList.create({
    data: {
      name: 'Preferiti',
      description: 'Lista preferiti predefinita',
      isDefault: true,
      userId: owner.userId,
      promoProspectId: owner.promoProspectId,
    },
  });
}

/**
 * Carica tutte le liste preferiti del proprietario effettivo arricchendo ogni SKU
 * con i dati catalogo Typesense, giacenza live e prezzo netto cliente/impersonificato.
 */
export async function loadEnrichedFavoriteListsForOwner(
  owner: FavoriteOwner
): Promise<EnrichedFavoriteList[]> {
  const whereOwner = buildFavoriteOwnerWhere(owner);

  const lists = await prisma.b2BFavoriteList.findMany({
    where: whereOwner,
    include: {
      items: {
        orderBy: [{ createdAt: 'desc' }],
      },
    },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });

  if (lists.length === 0) {
    return [];
  }

  const uniqueSkus = Array.from(
    new Set(lists.flatMap(list => list.items.map(item => item.sku)))
  );

  const [discountCtx, elmarkDiscounts, productEntries] = await Promise.all([
    getEffectiveClientDiscountContext(),
    getEffectiveElmarkDiscounts(),
    Promise.all(
      uniqueSkus.map(async sku => {
        try {
          const doc = await getProductById(sku);
          return [sku, doc] as const;
        } catch {
          return [sku, null] as const;
        }
      })
    ),
  ]);

  // Assicura che gli sconti Elmark effettivi siano sempre allineati tramite getEffectiveElmarkDiscounts()
  const effectiveCtx = {
    ...discountCtx,
    elmarkDiscounts:
      elmarkDiscounts && Object.keys(elmarkDiscounts).length > 0
        ? elmarkDiscounts
        : discountCtx.elmarkDiscounts,
  };

  const productMap = new Map<string, any>(productEntries);

  return lists.map(list => {
    let totalEstimatedNet = 0;

    const enrichedItems: EnrichedFavoriteItem[] = list.items.map(item => {
      const doc = productMap.get(item.sku) || null;
      const disabled = isB2bDisabledSku(item.sku);
      const isElmark =
        Boolean(doc) &&
        (doc.catalog_source === 'elmark' ||
          String(doc.brand || '').toUpperCase() === 'ELMARK');
      const itemStoreMode: 'ZUCCHETTI' | 'ELMARK' = isElmark ? 'ELMARK' : 'ZUCCHETTI';

      let originalPrice = 0;
      let netPrice = 0;
      let discountPercent = 0;
      let discountString = '';
      let stock = 0;
      let stockMain = 0;
      let stockEk = 0;

      if (doc && !disabled) {
        stock = getAvailableStock(doc, itemStoreMode);
        stockMain = Math.max(0, Math.floor(Number(doc.stock_main ?? 0)));
        stockEk = Math.max(0, Math.floor(Number(doc.stock_ek ?? 0)));

        const evaluated = evaluateTypesenseProductWithContext(
          doc,
          itemStoreMode,
          effectiveCtx
        );
        originalPrice = Number(evaluated.originalPriceB2b || evaluated.listPrice || 0);
        netPrice = Number(evaluated.netPrice || 0);
        discountPercent = Number(evaluated.discountPct || 0);
        discountString = evaluated.discountLabel || '';

        totalEstimatedNet += netPrice * item.defaultQuantity;
      }

      return {
        id: item.id,
        listId: item.listId,
        sku: item.sku,
        defaultQuantity: item.defaultQuantity,
        note: item.note,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        isAvailable: Boolean(doc) && !disabled,
        title: doc?.title || doc?.original_name || item.sku,
        brand: doc?.brand || '',
        imageUrl: doc?.image_url || doc?.image || (Array.isArray(doc?.images) ? doc.images[0] : null) || null,
        catalogSource: isElmark ? 'elmark' : 'zucchetti',
        discgroup: doc?.discgroup || null,
        family: doc?.family || null,
        category: doc?.category || null,
        productGroup: doc?.product_group || null,
        stock,
        stockMain,
        stockEk,
        originalPrice,
        netPrice,
        discountPercent,
        discountString,
      };
    });

    return {
      id: list.id,
      name: list.name,
      description: list.description,
      isDefault: list.isDefault,
      itemCount: enrichedItems.length,
      totalEstimatedNet: Math.round(totalEstimatedNet * 100) / 100,
      createdAt: list.createdAt.toISOString(),
      updatedAt: list.updatedAt.toISOString(),
      items: enrichedItems,
    };
  });
}
