'use client';

import { useState, useMemo } from 'react';
import Link from 'next/link';
import type { EnrichedFavoriteItem, EnrichedFavoriteList } from '@/lib/favorites';
import {
  addFavoriteListToCart,
  createFavoriteList,
  deleteFavoriteList,
  getMyFavoriteLists,
  removeFavoriteItem,
  renameFavoriteList,
  updateFavoriteItem,
} from '@/app/actions/favorites';

interface FavoritesClientProps {
  initialLists: EnrichedFavoriteList[];
  loadError?: string;
}

export default function FavoritesClient({ initialLists, loadError }: FavoritesClientProps) {
  const [lists, setLists] = useState<EnrichedFavoriteList[]>(initialLists);
  const [activeListId, setActiveListId] = useState<string>(initialLists[0]?.id ?? '');
  const [selectedSkusByList, setSelectedSkusByList] = useState<Record<string, string[]>>(() => {
    const initial: Record<string, string[]> = {};
    for (const list of initialLists) {
      initial[list.id] = list.items
        .filter((item) => item.isAvailable && item.stock > 0)
        .map((item) => item.sku);
    }
    return initial;
  });

  // Create list state
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newListName, setNewListName] = useState('');
  const [newListDesc, setNewListDesc] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  // Rename list state
  const [isEditingList, setIsEditingList] = useState(false);
  const [editListName, setEditListName] = useState('');
  const [editListDesc, setEditListDesc] = useState('');
  const [isRenaming, setIsRenaming] = useState(false);

  // Action states
  const [isDeletingList, setIsDeletingList] = useState(false);
  const [pendingItemIds, setPendingItemIds] = useState<Record<string, boolean>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [qtyDrafts, setQtyDrafts] = useState<Record<string, number>>({});
  const [isAddingToCart, setIsAddingToCart] = useState(false);

  // Banner feedback
  const [banner, setBanner] = useState<{
    type: 'success' | 'warning' | 'error';
    title: string;
    details?: string[];
  } | null>(loadError ? { type: 'error', title: loadError } : null);

  const activeList = useMemo(
    () => lists.find((l) => l.id === activeListId) || lists[0] || null,
    [lists, activeListId]
  );

  const selectedSkus = useMemo(() => {
    if (!activeList) return [];
    return selectedSkusByList[activeList.id] || [];
  }, [activeList, selectedSkusByList]);

  const selectedTotalNet = useMemo(() => {
    if (!activeList) return 0;
    const selectedSet = new Set(selectedSkus);
    return activeList.items.reduce((sum, item) => {
      if (!selectedSet.has(item.sku)) return sum;
      const qty = qtyDrafts[item.id] ?? item.defaultQuantity;
      return sum + item.netPrice * qty;
    }, 0);
  }, [activeList, selectedSkus, qtyDrafts]);

  const refreshListsFromServer = async (preferredListId?: string) => {
    const res = await getMyFavoriteLists();
    if (res.success) {
      setLists(res.lists);
      if (preferredListId && res.lists.some((l) => l.id === preferredListId)) {
        setActiveListId(preferredListId);
      } else if (!res.lists.some((l) => l.id === activeListId)) {
        setActiveListId(res.lists[0]?.id ?? '');
      }
      setSelectedSkusByList((prev) => {
        const next: Record<string, string[]> = { ...prev };
        for (const list of res.lists) {
          if (!next[list.id]) {
            next[list.id] = list.items
              .filter((i) => i.isAvailable && i.stock > 0)
              .map((i) => i.sku);
          } else {
            const validSkus = new Set(list.items.map((i) => i.sku));
            next[list.id] = next[list.id].filter((s) => validSkus.has(s));
          }
        }
        return next;
      });
    }
  };

  const handleCreateList = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newListName.trim();
    if (!trimmed) return;

    setIsCreating(true);
    setBanner(null);
    try {
      const res = await createFavoriteList(trimmed, newListDesc.trim() || null);
      if (!res.success || !res.list) {
        setBanner({ type: 'error', title: res.error || 'Impossibile creare la lista' });
        return;
      }
      setNewListName('');
      setNewListDesc('');
      setShowCreateForm(false);
      await refreshListsFromServer(res.list.id);
      setBanner({ type: 'success', title: `Lista "${res.list.name}" creata con successo.` });
    } catch {
      setBanner({ type: 'error', title: 'Errore di connessione durante la creazione della lista.' });
    } finally {
      setIsCreating(false);
    }
  };

  const startEditingActiveList = () => {
    if (!activeList) return;
    setEditListName(activeList.name);
    setEditListDesc(activeList.description || '');
    setIsEditingList(true);
  };

  const handleRenameList = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeList) return;
    const trimmed = editListName.trim();
    if (!trimmed) return;

    setIsRenaming(true);
    setBanner(null);
    try {
      const res = await renameFavoriteList(activeList.id, trimmed, editListDesc.trim() || null);
      if (!res.success || !res.list) {
        setBanner({ type: 'error', title: res.error || 'Impossibile aggiornare la lista' });
        return;
      }
      setLists((prev) =>
        prev.map((l) =>
          l.id === activeList.id
            ? { ...l, name: res.list!.name, description: res.list!.description }
            : l
        )
      );
      setIsEditingList(false);
      setBanner({ type: 'success', title: 'Lista aggiornata.' });
    } catch {
      setBanner({ type: 'error', title: 'Errore durante la modifica della lista.' });
    } finally {
      setIsRenaming(false);
    }
  };

  const handleDeleteList = async () => {
    if (!activeList) return;
    if (!window.confirm(`Eliminare la lista "${activeList.name}" e tutti i suoi articoli?`)) {
      return;
    }

    setIsDeletingList(true);
    setBanner(null);
    try {
      const res = await deleteFavoriteList(activeList.id);
      if (!res.success) {
        setBanner({ type: 'error', title: res.error || 'Impossibile eliminare la lista' });
        return;
      }
      const deletedName = activeList.name;
      await refreshListsFromServer();
      setBanner({ type: 'success', title: `Lista "${deletedName}" eliminata.` });
    } catch {
      setBanner({ type: 'error', title: 'Errore durante l’eliminazione della lista.' });
    } finally {
      setIsDeletingList(false);
    }
  };

  const toggleSelectSku = (sku: string) => {
    if (!activeList) return;
    setSelectedSkusByList((prev) => {
      const current = prev[activeList.id] || [];
      const exists = current.includes(sku);
      return {
        ...prev,
        [activeList.id]: exists ? current.filter((s) => s !== sku) : [...current, sku],
      };
    });
  };

  const toggleSelectAll = () => {
    if (!activeList) return;
    const allSkus = activeList.items.map((i) => i.sku);
    const allSelected = allSkus.length > 0 && selectedSkus.length === allSkus.length;
    setSelectedSkusByList((prev) => ({
      ...prev,
      [activeList.id]: allSelected ? [] : allSkus,
    }));
  };

  const handleQuantityUpdate = async (item: EnrichedFavoriteItem, nextQty: number) => {
    const safeQty = Math.max(1, Math.min(9999, Math.floor(nextQty || 1)));
    setQtyDrafts((prev) => ({ ...prev, [item.id]: safeQty }));
    setPendingItemIds((prev) => ({ ...prev, [item.id]: true }));

    try {
      const res = await updateFavoriteItem(item.id, { defaultQuantity: safeQty });
      if (!res.success) {
        setBanner({ type: 'error', title: res.error || 'Errore aggiornamento quantità' });
        setQtyDrafts((prev) => ({ ...prev, [item.id]: item.defaultQuantity }));
        return;
      }
      setLists((prev) =>
        prev.map((l) => {
          if (l.id !== item.listId) return l;
          const updatedItems = l.items.map((it) =>
            it.id === item.id ? { ...it, defaultQuantity: safeQty } : it
          );
          const totalEstimatedNet = updatedItems.reduce(
            (sum, it) => sum + it.netPrice * it.defaultQuantity,
            0
          );
          return { ...l, items: updatedItems, totalEstimatedNet };
        })
      );
    } catch {
      setBanner({ type: 'error', title: 'Errore di connessione' });
    } finally {
      setPendingItemIds((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  const handleNoteSave = async (item: EnrichedFavoriteItem) => {
    const draft = noteDrafts[item.id];
    if (draft === undefined) return;
    const normalizedDraft = draft.trim() || null;
    if (normalizedDraft === (item.note || null)) return;

    setPendingItemIds((prev) => ({ ...prev, [item.id]: true }));
    try {
      const res = await updateFavoriteItem(item.id, { note: normalizedDraft });
      if (!res.success) {
        setBanner({ type: 'error', title: res.error || 'Errore salvataggio nota' });
        return;
      }
      setLists((prev) =>
        prev.map((l) => {
          if (l.id !== item.listId) return l;
          return {
            ...l,
            items: l.items.map((it) =>
              it.id === item.id ? { ...it, note: normalizedDraft } : it
            ),
          };
        })
      );
    } catch {
      setBanner({ type: 'error', title: 'Errore salvataggio nota' });
    } finally {
      setPendingItemIds((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  const handleRemoveItem = async (item: EnrichedFavoriteItem) => {
    setPendingItemIds((prev) => ({ ...prev, [item.id]: true }));
    setBanner(null);
    try {
      const res = await removeFavoriteItem(item.id);
      if (!res.success) {
        setBanner({ type: 'error', title: res.error || 'Impossibile rimuovere articolo' });
        return;
      }
      setLists((prev) =>
        prev.map((l) => {
          if (l.id !== item.listId) return l;
          const remaining = l.items.filter((it) => it.id !== item.id);
          const totalEstimatedNet = remaining.reduce(
            (sum, it) => sum + it.netPrice * it.defaultQuantity,
            0
          );
          return {
            ...l,
            items: remaining,
            itemCount: remaining.length,
            totalEstimatedNet,
          };
        })
      );
      setSelectedSkusByList((prev) => ({
        ...prev,
        [item.listId]: (prev[item.listId] || []).filter((s) => s !== item.sku),
      }));
    } catch {
      setBanner({ type: 'error', title: 'Errore durante la rimozione dell’articolo.' });
    } finally {
      setPendingItemIds((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  const handleAddSelectedToCart = async () => {
    if (!activeList || selectedSkus.length === 0) return;
    setIsAddingToCart(true);
    setBanner(null);

    try {
      const res = await addFavoriteListToCart(activeList.id, selectedSkus);
      if (typeof res.cartItemCount === 'number') {
        window.dispatchEvent(
          new CustomEvent('cartUpdated', { detail: { count: res.cartItemCount } })
        );
      }

      if (!res.success) {
        setBanner({
          type: 'error',
          title: res.error || 'Impossibile aggiungere gli articoli al carrello',
          details: res.skipped.map((s) => `${s.sku}: ${s.reason}`),
        });
        return;
      }

      if (res.skipped.length > 0) {
        setBanner({
          type: res.addedCount > 0 ? 'warning' : 'error',
          title:
            res.addedCount > 0
              ? `Aggiunti ${res.addedCount} articoli al carrello. ${res.skipped.length} esclusi:`
              : 'Nessun articolo aggiunto al carrello:',
          details: res.skipped.map((s) => `${s.sku}: ${s.reason}`),
        });
      } else {
        setBanner({
          type: 'success',
          title: `${res.addedCount} ${res.addedCount === 1 ? 'articolo aggiunto' : 'articoli aggiunti'} al carrello con le quantità impostate.`,
        });
      }
    } catch {
      setBanner({ type: 'error', title: 'Errore di connessione durante l’aggiunta al carrello.' });
    } finally {
      setIsAddingToCart(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Liste Preferiti</h1>
          <p className="text-sm text-gray-500 mt-1">
            Organizza i tuoi articoli ricorrenti, imposta quantità predefinite e riordina con un clic.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreateForm((prev) => !prev)}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-black text-white text-sm font-bold rounded-lg hover:bg-gray-800 transition-colors shrink-0"
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
          </svg>
          Nuova Lista
        </button>
      </div>

      {/* Create list form */}
      {showCreateForm && (
        <form
          onSubmit={handleCreateList}
          className="bg-white rounded-xl border border-gray-200 shadow-sm p-4 sm:p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-gray-900">Crea nuova lista preferiti</h2>
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="text-xs text-gray-500 hover:text-gray-800"
            >
              Annulla
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Nome lista *
              </label>
              <input
                type="text"
                required
                maxLength={80}
                value={newListName}
                onChange={(e) => setNewListName(e.target.value)}
                placeholder="Es. Materiale Cantiere Roma"
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-main focus:border-brand-main"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Descrizione (opzionale)
              </label>
              <input
                type="text"
                maxLength={300}
                value={newListDesc}
                onChange={(e) => setNewListDesc(e.target.value)}
                placeholder="Es. Riordino settimanale quadri e cavi"
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-main focus:border-brand-main"
              />
            </div>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={isCreating || !newListName.trim()}
              className="px-4 py-2 bg-brand-main text-black text-sm font-bold rounded-lg hover:bg-brand-hover disabled:opacity-50 transition-colors"
            >
              {isCreating ? 'Creazione...' : 'Crea Lista'}
            </button>
          </div>
        </form>
      )}

      {/* Feedback Banner */}
      {banner && (
        <div
          className={`rounded-xl border p-4 text-sm ${
            banner.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : banner.type === 'warning'
              ? 'bg-amber-50 border-amber-200 text-amber-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-semibold">{banner.title}</p>
              {banner.details && banner.details.length > 0 && (
                <ul className="mt-1.5 list-disc list-inside text-xs space-y-0.5 opacity-90">
                  {banner.details.map((d, idx) => (
                    <li key={idx}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="text-xs font-bold opacity-60 hover:opacity-100"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Empty state if no lists */}
      {lists.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-10 text-center">
          <svg
            className="w-14 h-14 text-gray-300 mx-auto mb-3"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"
            />
          </svg>
          <h3 className="text-lg font-semibold text-gray-900">Nessuna lista preferiti</h3>
          <p className="text-sm text-gray-500 mt-1 max-w-md mx-auto">
            Crea una lista qui oppure clicca sul cuoricino su qualsiasi articolo nel catalogo per iniziare a salvare i tuoi prodotti ricorrenti.
          </p>
          <Link
            href="/catalog"
            className="inline-flex items-center justify-center mt-5 px-4 py-2 bg-brand-main text-black text-sm font-bold rounded-lg hover:bg-brand-hover transition-colors"
          >
            Vai al Catalogo
          </Link>
        </div>
      ) : (
        <>
          {/* List Selector Tabs */}
          <div className="flex flex-wrap gap-2">
            {lists.map((list) => {
              const isActive = activeList?.id === list.id;
              return (
                <button
                  key={list.id}
                  type="button"
                  onClick={() => {
                    setActiveListId(list.id);
                    setIsEditingList(false);
                  }}
                  className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold border transition-all ${
                    isActive
                      ? 'bg-black text-white border-black shadow-sm'
                      : 'bg-white text-gray-700 border-gray-200 hover:border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <span>{list.name}</span>
                  <span
                    className={`px-1.5 py-0.5 text-[11px] rounded-full font-bold ${
                      isActive ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-600'
                    }`}
                  >
                    {list.itemCount}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Active List Card */}
          {activeList && (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
              {/* List Header */}
              <div className="p-4 sm:p-5 border-b border-gray-200 bg-gray-50/70">
                {isEditingList ? (
                  <form onSubmit={handleRenameList} className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <input
                        type="text"
                        required
                        maxLength={80}
                        value={editListName}
                        onChange={(e) => setEditListName(e.target.value)}
                        className="px-3 py-1.5 text-sm border border-gray-300 rounded-lg bg-white"
                        placeholder="Nome lista"
                      />
                      <input
                        type="text"
                        maxLength={300}
                        value={editListDesc}
                        onChange={(e) => setEditListDesc(e.target.value)}
                        className="px-3 py-1.5 text-sm border border-gray-300 rounded-lg bg-white"
                        placeholder="Descrizione (opzionale)"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="submit"
                        disabled={isRenaming || !editListName.trim()}
                        className="px-3 py-1.5 bg-black text-white text-xs font-bold rounded-md hover:bg-gray-800 disabled:opacity-50"
                      >
                        {isRenaming ? 'Salvataggio...' : 'Salva modifiche'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsEditingList(false)}
                        className="px-3 py-1.5 bg-white border border-gray-300 text-gray-700 text-xs font-medium rounded-md hover:bg-gray-50"
                      >
                        Annulla
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-lg font-bold text-gray-900">{activeList.name}</h2>
                        {activeList.isDefault && (
                          <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-amber-100 text-amber-900 rounded">
                            Predefinita
                          </span>
                        )}
                      </div>
                      {activeList.description && (
                        <p className="text-xs text-gray-500 mt-1">{activeList.description}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        onClick={startEditingActiveList}
                        className="px-3 py-1.5 text-xs font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
                      >
                        Rinomina
                      </button>
                      {!activeList.isDefault && (
                        <button
                          type="button"
                          disabled={isDeletingList}
                          onClick={handleDeleteList}
                          className="px-3 py-1.5 text-xs font-semibold text-red-600 bg-white border border-red-200 rounded-lg hover:bg-red-50 disabled:opacity-50 transition-colors"
                        >
                          {isDeletingList ? 'Eliminazione...' : 'Elimina lista'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* List Items */}
              {activeList.items.length === 0 ? (
                <div className="p-8 text-center">
                  <p className="text-sm text-gray-500">Questa lista non contiene ancora articoli.</p>
                  <Link
                    href="/catalog"
                    className="inline-flex items-center justify-center mt-4 px-4 py-2 bg-brand-main text-black text-xs font-bold rounded-lg hover:bg-brand-hover transition-colors"
                  >
                    Sfoglia il Catalogo
                  </Link>
                </div>
              ) : (
                <>
                  {/* Bulk selection bar */}
                  <div className="px-4 sm:px-5 py-3 border-b border-gray-100 bg-white flex flex-wrap items-center justify-between gap-3">
                    <label className="inline-flex items-center gap-2 text-xs font-semibold text-gray-700 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={
                          activeList.items.length > 0 &&
                          selectedSkus.length === activeList.items.length
                        }
                        onChange={toggleSelectAll}
                        className="w-4 h-4 rounded border-gray-300 text-black focus:ring-brand-main"
                      />
                      <span>
                        Seleziona tutti ({selectedSkus.length}/{activeList.items.length})
                      </span>
                    </label>

                    <div className="flex items-center gap-3">
                      <div className="text-xs text-gray-600">
                        Totale selezionati:{' '}
                        <span className="font-bold text-gray-900 text-sm">
                          € {selectedTotalNet.toFixed(2)}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={isAddingToCart || selectedSkus.length === 0}
                        onClick={handleAddSelectedToCart}
                        className="px-4 py-2 bg-brand-main text-black text-xs sm:text-sm font-bold rounded-lg hover:bg-brand-hover disabled:opacity-40 transition-colors"
                      >
                        {isAddingToCart ? 'Aggiunta...' : 'Aggiungi al Carrello'}
                      </button>
                    </div>
                  </div>

                  {/* Items list */}
                  <div className="divide-y divide-gray-100">
                    {activeList.items.map((item) => {
                      const isSelected = selectedSkus.includes(item.sku);
                      const isBusy = Boolean(pendingItemIds[item.id]);
                      const qty = qtyDrafts[item.id] ?? item.defaultQuantity;
                      const noteVal =
                        noteDrafts[item.id] !== undefined ? noteDrafts[item.id] : item.note || '';

                      return (
                        <div
                          key={item.id}
                          className={`p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center gap-4 transition-colors ${
                            isSelected ? 'bg-amber-50/20' : 'bg-white'
                          }`}
                        >
                          {/* Checkbox + Image + Info */}
                          <div className="flex items-start gap-3 flex-1 min-w-0">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelectSku(item.sku)}
                              className="mt-1.5 w-4 h-4 rounded border-gray-300 text-black focus:ring-brand-main shrink-0"
                            />

                            <Link
                              href={`/product/${encodeURIComponent(item.sku)}`}
                              className="w-16 h-16 rounded-lg border border-gray-200 bg-white flex items-center justify-center overflow-hidden shrink-0 p-1"
                            >
                              {item.imageUrl ? (
                                <img
                                  src={item.imageUrl}
                                  alt={item.title}
                                  className="w-full h-full object-contain"
                                />
                              ) : (
                                <svg
                                  className="w-7 h-7 text-gray-300"
                                  fill="none"
                                  viewBox="0 0 24 24"
                                  stroke="currentColor"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={1.5}
                                    d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
                                  />
                                </svg>
                              )}
                            </Link>

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-[11px] font-mono font-bold text-gray-500">
                                  {item.sku}
                                </span>
                                {item.brand && (
                                  <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">
                                    {item.brand}
                                  </span>
                                )}
                                {!item.isAvailable ? (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-800">
                                    Non disponibile
                                  </span>
                                ) : item.stock > 0 ? (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                                    Disponibile: {item.stock} pz
                                  </span>
                                ) : (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                                    Esaurito (0 pz)
                                  </span>
                                )}
                              </div>

                              <Link
                                href={`/product/${encodeURIComponent(item.sku)}`}
                                className="block text-sm font-semibold text-gray-900 hover:text-brand-main transition-colors mt-1 line-clamp-2"
                              >
                                {item.title}
                              </Link>

                              {/* Note editor */}
                              <div className="mt-2 flex items-center gap-2 max-w-md">
                                <input
                                  type="text"
                                  value={noteVal}
                                  maxLength={300}
                                  disabled={isBusy}
                                  onChange={(e) =>
                                    setNoteDrafts((prev) => ({
                                      ...prev,
                                      [item.id]: e.target.value,
                                    }))
                                  }
                                  onBlur={() => handleNoteSave(item)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.currentTarget.blur();
                                    }
                                  }}
                                  placeholder="Aggiungi una nota (es. reparto, riferimento)..."
                                  className="w-full px-2.5 py-1 text-xs border border-gray-200 rounded-md bg-gray-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-brand-main focus:border-brand-main"
                                />
                              </div>
                            </div>
                          </div>

                          {/* Price + Qty + Remove */}
                          <div className="flex flex-wrap sm:flex-nowrap items-center justify-between lg:justify-end gap-4 pl-7 lg:pl-0 shrink-0">
                            {/* Price */}
                            <div className="text-left sm:text-right min-w-[100px]">
                              <div className="text-sm font-bold text-gray-900">
                                € {item.netPrice.toFixed(2)}
                              </div>
                              {item.discountPercent > 0 && item.originalPrice > item.netPrice && (
                                <div className="flex items-center sm:justify-end gap-1 text-[11px]">
                                  <span className="line-through text-gray-400">
                                    € {item.originalPrice.toFixed(2)}
                                  </span>
                                  <span className="font-bold text-emerald-700">
                                    -{item.discountPercent}%
                                  </span>
                                </div>
                              )}
                              <div className="text-[11px] text-gray-500 mt-0.5">
                                Subtotale: € {(item.netPrice * qty).toFixed(2)}
                              </div>
                            </div>

                            {/* Quantity */}
                            <div className="flex items-center border border-gray-300 rounded-lg bg-white overflow-hidden">
                              <button
                                type="button"
                                disabled={isBusy || qty <= 1}
                                onClick={() => handleQuantityUpdate(item, qty - 1)}
                                className="px-2.5 py-1.5 text-sm font-bold text-gray-600 hover:bg-gray-100 disabled:opacity-40"
                                aria-label="Diminuisci quantità"
                              >
                                -
                              </button>
                              <input
                                type="number"
                                min={1}
                                max={9999}
                                disabled={isBusy}
                                value={qty}
                                onChange={(e) => {
                                  const val = parseInt(e.target.value, 10);
                                  if (!isNaN(val) && val > 0) {
                                    setQtyDrafts((prev) => ({ ...prev, [item.id]: val }));
                                  }
                                }}
                                onBlur={() => {
                                  if (qty !== item.defaultQuantity) {
                                    handleQuantityUpdate(item, qty);
                                  }
                                }}
                                className="w-14 text-center text-xs font-bold text-gray-900 py-1.5 focus:outline-none"
                              />
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleQuantityUpdate(item, qty + 1)}
                                className="px-2.5 py-1.5 text-sm font-bold text-gray-600 hover:bg-gray-100 disabled:opacity-40"
                                aria-label="Aumenta quantità"
                              >
                                +
                              </button>
                            </div>

                            {/* Remove */}
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleRemoveItem(item)}
                              title="Rimuovi dalla lista"
                              aria-label="Rimuovi dalla lista"
                              className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-40"
                            >
                              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Footer CTA */}
                  <div className="p-4 sm:p-5 border-t border-gray-200 bg-gray-50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="text-xs text-gray-600">
                      Totale stimato lista ({activeList.items.length} articoli):{' '}
                      <span className="font-bold text-gray-900">
                        € {activeList.totalEstimatedNet.toFixed(2)}
                      </span>{' '}
                      (IVA esclusa)
                    </div>
                    <button
                      type="button"
                      disabled={isAddingToCart || selectedSkus.length === 0}
                      onClick={handleAddSelectedToCart}
                      className="px-5 py-2.5 bg-brand-main text-black text-sm font-bold rounded-lg hover:bg-brand-hover disabled:opacity-40 transition-colors"
                    >
                      {isAddingToCart
                        ? 'Aggiunta al carrello...'
                        : `Aggiungi al Carrello (${selectedSkus.length})`}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
