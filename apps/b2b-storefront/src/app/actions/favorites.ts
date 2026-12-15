'use server';

import { cookies } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { prisma } from '@archelia/b2b-database';
import { getProductById, isB2bDisabledSku } from '@archelia/typesense/dist/search.js';
import { generateItemId, getCart, saveCartToRedis } from '@/lib/cart';
import { getAvailableStock } from '@/lib/stock';
import {
  buildFavoriteOwnerWhere,
  EnrichedFavoriteList,
  ensureDefaultFavoriteList,
  FavoriteListSummary,
  isListOwnedBy,
  loadEnrichedFavoriteListsForOwner,
  resolveFavoriteOwner,
} from '@/lib/favorites';

function revalidateFavoritePaths() {
  revalidatePath('/account/favorites');
  revalidatePath('/');
}

export async function getMyFavoriteLists(): Promise<{
  success: boolean;
  lists: EnrichedFavoriteList[];
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, lists: [], error: 'Non autorizzato' };
    }

    const lists = await loadEnrichedFavoriteListsForOwner(owner);
    return { success: true, lists };
  } catch (error: any) {
    console.error('getMyFavoriteLists error:', error);
    return { success: false, lists: [], error: error?.message || 'Errore caricamento preferiti' };
  }
}

export async function getMyFavoriteSkuLookup(): Promise<{
  success: boolean;
  skuToListIds: Record<string, string[]>;
  lists: FavoriteListSummary[];
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, skuToListIds: {}, lists: [], error: 'Non autorizzato' };
    }

    const rawLists = await prisma.b2BFavoriteList.findMany({
      where: buildFavoriteOwnerWhere(owner),
      select: {
        id: true,
        name: true,
        description: true,
        isDefault: true,
        items: {
          select: { sku: true },
        },
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });

    const skuToListIds: Record<string, string[]> = {};
    const lists: FavoriteListSummary[] = rawLists.map(list => {
      for (const item of list.items) {
        if (!skuToListIds[item.sku]) {
          skuToListIds[item.sku] = [];
        }
        skuToListIds[item.sku].push(list.id);
      }
      return {
        id: list.id,
        name: list.name,
        description: list.description,
        isDefault: list.isDefault,
        itemCount: list.items.length,
      };
    });

    return { success: true, skuToListIds, lists };
  } catch (error: any) {
    console.error('getMyFavoriteSkuLookup error:', error);
    return {
      success: false,
      skuToListIds: {},
      lists: [],
      error: error?.message || 'Errore lettura preferiti',
    };
  }
}

export async function createFavoriteList(
  name: string,
  description?: string | null
): Promise<{
  success: boolean;
  list?: FavoriteListSummary;
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, error: 'Non autorizzato' };
    }

    const trimmedName = String(name || '').trim();
    if (!trimmedName) {
      return { success: false, error: 'Il nome della lista è obbligatorio' };
    }
    if (trimmedName.length > 80) {
      return { success: false, error: 'Il nome della lista non può superare 80 caratteri' };
    }

    const trimmedDesc =
      description !== undefined && description !== null
        ? String(description).trim().slice(0, 300) || null
        : null;

    const existingCount = await prisma.b2BFavoriteList.count({
      where: buildFavoriteOwnerWhere(owner),
    });

    const created = await prisma.b2BFavoriteList.create({
      data: {
        name: trimmedName,
        description: trimmedDesc,
        isDefault: existingCount === 0,
        userId: owner.userId,
        promoProspectId: owner.promoProspectId,
      },
    });

    revalidateFavoritePaths();
    return {
      success: true,
      list: {
        id: created.id,
        name: created.name,
        description: created.description,
        isDefault: created.isDefault,
        itemCount: 0,
      },
    };
  } catch (error: any) {
    console.error('createFavoriteList error:', error);
    return { success: false, error: error?.message || 'Errore creazione lista' };
  }
}

export async function renameFavoriteList(
  listId: string,
  name: string,
  description?: string | null
): Promise<{
  success: boolean;
  list?: { id: string; name: string; description: string | null; isDefault: boolean };
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, error: 'Non autorizzato' };
    }

    const trimmedName = String(name || '').trim();
    if (!trimmedName) {
      return { success: false, error: 'Il nome della lista è obbligatorio' };
    }
    if (trimmedName.length > 80) {
      return { success: false, error: 'Il nome della lista non può superare 80 caratteri' };
    }

    const existing = await prisma.b2BFavoriteList.findUnique({
      where: { id: listId },
      select: { id: true, userId: true, promoProspectId: true },
    });

    if (!existing || !isListOwnedBy(existing, owner)) {
      return { success: false, error: 'Lista non trovata' };
    }

    const updateData: { name: string; description?: string | null } = {
      name: trimmedName,
    };
    if (description !== undefined) {
      updateData.description = description ? String(description).trim().slice(0, 300) || null : null;
    }

    const updated = await prisma.b2BFavoriteList.update({
      where: { id: listId },
      data: updateData,
      select: { id: true, name: true, description: true, isDefault: true },
    });

    revalidateFavoritePaths();
    return { success: true, list: updated };
  } catch (error: any) {
    console.error('renameFavoriteList error:', error);
    return { success: false, error: error?.message || 'Errore aggiornamento lista' };
  }
}

export async function deleteFavoriteList(listId: string): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, error: 'Non autorizzato' };
    }

    const existing = await prisma.b2BFavoriteList.findUnique({
      where: { id: listId },
      select: { id: true, userId: true, promoProspectId: true, isDefault: true },
    });

    if (!existing || !isListOwnedBy(existing, owner)) {
      return { success: false, error: 'Lista non trovata' };
    }

    await prisma.b2BFavoriteList.delete({
      where: { id: listId },
    });

    if (existing.isDefault) {
      const nextList = await prisma.b2BFavoriteList.findFirst({
        where: buildFavoriteOwnerWhere(owner),
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (nextList) {
        await prisma.b2BFavoriteList.update({
          where: { id: nextList.id },
          data: { isDefault: true },
        });
      }
    }

    revalidateFavoritePaths();
    return { success: true };
  } catch (error: any) {
    console.error('deleteFavoriteList error:', error);
    return { success: false, error: error?.message || 'Errore eliminazione lista' };
  }
}

export async function toggleFavoriteSku(
  sku: string,
  listId?: string,
  defaultQuantity?: number
): Promise<{
  success: boolean;
  action?: 'added' | 'removed';
  isFavorite?: boolean;
  listId?: string;
  itemId?: string;
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, error: 'Non autorizzato' };
    }

    const normalizedSku = String(sku || '').trim();
    if (!normalizedSku) {
      return { success: false, error: 'SKU non valido' };
    }
    if (isB2bDisabledSku(normalizedSku)) {
      return { success: false, error: 'Articolo non disponibile a catalogo B2B' };
    }

    let targetListId = listId;
    if (targetListId) {
      const targetList = await prisma.b2BFavoriteList.findUnique({
        where: { id: targetListId },
        select: { id: true, userId: true, promoProspectId: true },
      });
      if (!targetList || !isListOwnedBy(targetList, owner)) {
        return { success: false, error: 'Lista preferiti non trovata' };
      }
    } else {
      const defaultList = await ensureDefaultFavoriteList(owner);
      targetListId = defaultList.id;
    }

    const existingItem = await prisma.b2BFavoriteItem.findUnique({
      where: {
        listId_sku: {
          listId: targetListId,
          sku: normalizedSku,
        },
      },
      select: { id: true },
    });

    if (existingItem) {
      await prisma.b2BFavoriteItem.delete({
        where: { id: existingItem.id },
      });
      revalidateFavoritePaths();
      return {
        success: true,
        action: 'removed',
        isFavorite: false,
        listId: targetListId,
      };
    }

    const qty = Math.max(1, Math.floor(Number(defaultQuantity) || 1));
    const createdItem = await prisma.b2BFavoriteItem.create({
      data: {
        listId: targetListId,
        sku: normalizedSku,
        defaultQuantity: qty,
      },
      select: { id: true },
    });

    revalidateFavoritePaths();
    return {
      success: true,
      action: 'added',
      isFavorite: true,
      listId: targetListId,
      itemId: createdItem.id,
    };
  } catch (error: any) {
    console.error('toggleFavoriteSku error:', error);
    return { success: false, error: error?.message || 'Errore aggiornamento preferito' };
  }
}

export async function updateFavoriteItem(
  itemId: string,
  data: { defaultQuantity?: number; note?: string | null }
): Promise<{
  success: boolean;
  item?: { id: string; sku: string; defaultQuantity: number; note: string | null };
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, error: 'Non autorizzato' };
    }

    const existing = await prisma.b2BFavoriteItem.findUnique({
      where: { id: itemId },
      include: {
        list: {
          select: { userId: true, promoProspectId: true },
        },
      },
    });

    if (!existing || !isListOwnedBy(existing.list, owner)) {
      return { success: false, error: 'Articolo non trovato' };
    }

    const updatePayload: { defaultQuantity?: number; note?: string | null } = {};
    if (data.defaultQuantity !== undefined) {
      updatePayload.defaultQuantity = Math.max(1, Math.floor(Number(data.defaultQuantity) || 1));
    }
    if (data.note !== undefined) {
      updatePayload.note = data.note ? String(data.note).trim().slice(0, 300) || null : null;
    }

    const updated = await prisma.b2BFavoriteItem.update({
      where: { id: itemId },
      data: updatePayload,
      select: { id: true, sku: true, defaultQuantity: true, note: true },
    });

    revalidateFavoritePaths();
    return { success: true, item: updated };
  } catch (error: any) {
    console.error('updateFavoriteItem error:', error);
    return { success: false, error: error?.message || 'Errore aggiornamento articolo' };
  }
}

export async function removeFavoriteItem(itemId: string): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return { success: false, error: 'Non autorizzato' };
    }

    const existing = await prisma.b2BFavoriteItem.findUnique({
      where: { id: itemId },
      include: {
        list: {
          select: { userId: true, promoProspectId: true },
        },
      },
    });

    if (!existing || !isListOwnedBy(existing.list, owner)) {
      return { success: false, error: 'Articolo non trovato' };
    }

    await prisma.b2BFavoriteItem.delete({
      where: { id: itemId },
    });

    revalidateFavoritePaths();
    return { success: true };
  } catch (error: any) {
    console.error('removeFavoriteItem error:', error);
    return { success: false, error: error?.message || 'Errore rimozione articolo' };
  }
}

export async function addFavoriteListToCart(
  listId: string,
  selectedSkus?: string[]
): Promise<{
  success: boolean;
  addedCount: number;
  addedSkus: string[];
  skipped: Array<{ sku: string; reason: string }>;
  cartItemCount?: number;
  error?: string;
}> {
  try {
    const owner = await resolveFavoriteOwner();
    if (!owner) {
      return {
        success: false,
        addedCount: 0,
        addedSkus: [],
        skipped: [],
        error: 'Non autorizzato',
      };
    }

    const list = await prisma.b2BFavoriteList.findUnique({
      where: { id: listId },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!list || !isListOwnedBy(list, owner)) {
      return {
        success: false,
        addedCount: 0,
        addedSkus: [],
        skipped: [],
        error: 'Lista preferiti non trovata',
      };
    }

    const selectedSet =
      Array.isArray(selectedSkus) && selectedSkus.length > 0
        ? new Set(selectedSkus.map(s => String(s || '').trim()).filter(Boolean))
        : null;

    const targetItems = selectedSet
      ? list.items.filter(item => selectedSet.has(item.sku))
      : list.items;

    if (targetItems.length === 0) {
      return {
        success: false,
        addedCount: 0,
        addedSkus: [],
        skipped: [],
        error: 'Nessun articolo selezionato nella lista',
      };
    }

    const storeMode =
      (cookies().get('b2b_store_mode')?.value as 'ZUCCHETTI' | 'ELMARK') || 'ZUCCHETTI';
    const reviewOrderId = cookies().get('reviewingOrderId')?.value;
    const cartStatus = reviewOrderId ? ('REVIEW' as const) : ('ACTIVE' as const);

    const cart = await getCart(owner.ownerId, cartStatus, reviewOrderId || undefined, storeMode);

    let agentExtraDiscount = 0;
    if (owner.role === 'AGENT' && storeMode === 'ZUCCHETTI') {
      const cookieVal = cookies().get('agentExtraDiscount')?.value;
      if (cookieVal) {
        agentExtraDiscount = parseFloat(cookieVal) || 0;
      }
    }

    const productEntries = await Promise.all(
      targetItems.map(async item => {
        try {
          const doc = await getProductById(item.sku);
          return [item.sku, doc] as const;
        } catch {
          return [item.sku, null] as const;
        }
      })
    );
    const productMap = new Map<string, any>(productEntries);

    const addedSkus: string[] = [];
    const skipped: Array<{ sku: string; reason: string }> = [];

    for (const item of targetItems) {
      if (isB2bDisabledSku(item.sku)) {
        skipped.push({ sku: item.sku, reason: 'Articolo non disponibile a catalogo B2B' });
        continue;
      }

      const product = productMap.get(item.sku);
      if (!product) {
        skipped.push({ sku: item.sku, reason: 'Articolo non trovato a catalogo' });
        continue;
      }

      const itemCatalogMode: 'ZUCCHETTI' | 'ELMARK' =
        product.catalog_source === 'elmark' ||
        String(product.brand || '').toUpperCase() === 'ELMARK'
          ? 'ELMARK'
          : 'ZUCCHETTI';

      if (itemCatalogMode !== storeMode) {
        skipped.push({
          sku: item.sku,
          reason: `Disponibile solo in catalogo ${itemCatalogMode}`,
        });
        continue;
      }

      const maxStock = getAvailableStock(product, storeMode);
      if (maxStock <= 0) {
        skipped.push({ sku: item.sku, reason: 'Articolo esaurito' });
        continue;
      }

      const existingIdx = cart.items.findIndex(ci => ci.sku === item.sku);
      const existingQty = existingIdx >= 0 ? cart.items[existingIdx].quantity : 0;
      const remainingAvailable = maxStock - existingQty;

      if (remainingAvailable <= 0) {
        skipped.push({
          sku: item.sku,
          reason: `Giacenza massima (${maxStock} pz) già nel carrello`,
        });
        continue;
      }

      const qtyToAdd = Math.min(Math.max(1, item.defaultQuantity), remainingAvailable);
      if (qtyToAdd < item.defaultQuantity) {
        skipped.push({
          sku: item.sku,
          reason: `Aggiunti ${qtyToAdd} pz su ${item.defaultQuantity} richiesti (max giacenza ${maxStock} pz)`,
        });
      }

      if (existingIdx >= 0) {
        cart.items[existingIdx].quantity += qtyToAdd;
      } else {
        cart.items.push({
          id: generateItemId(),
          sku: item.sku,
          quantity: qtyToAdd,
          extraDiscount: agentExtraDiscount > 0 ? agentExtraDiscount : null,
          extraDiscountMinQty: agentExtraDiscount > 0 ? qtyToAdd : null,
        });
      }

      addedSkus.push(item.sku);
    }

    if (addedSkus.length > 0) {
      await saveCartToRedis(cart);
      revalidatePath('/cart');
    }

    const cartItemCount = cart.items.reduce((acc, i) => acc + i.quantity, 0);
    return {
      success: addedSkus.length > 0,
      addedCount: addedSkus.length,
      addedSkus,
      skipped,
      cartItemCount,
      error:
        addedSkus.length === 0
          ? skipped[0]?.reason || 'Nessun articolo aggiungibile al carrello'
          : undefined,
    };
  } catch (error: any) {
    console.error('addFavoriteListToCart error:', error);
    return {
      success: false,
      addedCount: 0,
      addedSkus: [],
      skipped: [],
      error: error?.message || 'Errore aggiunta lista al carrello',
    };
  }
}
