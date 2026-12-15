'use client';

import { useState, useEffect, useRef } from 'react';
import { createFavoriteList, toggleFavoriteSku } from '@/app/actions/favorites';

export interface FavoriteButtonListOption {
  id: string;
  name: string;
}

export interface FavoriteButtonProps {
  sku: string;
  initialListIds?: string[];
  lists?: FavoriteButtonListOption[];
  defaultQuantity?: number;
  compact?: boolean;
  isLoggedIn?: boolean;
  className?: string;
}

export default function FavoriteButton({
  sku,
  initialListIds = [],
  lists: initialLists = [],
  defaultQuantity = 1,
  compact = false,
  isLoggedIn,
  className = '',
}: FavoriteButtonProps) {
  const [selectedListIds, setSelectedListIds] = useState<string[]>(initialListIds);
  const [availableLists, setAvailableLists] = useState<FavoriteButtonListOption[]>(initialLists);
  const [isOpen, setIsOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [newListName, setNewListName] = useState('');
  const [isCreatingList, setIsCreatingList] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setSelectedListIds(initialListIds);
  }, [initialListIds]);

  useEffect(() => {
    setAvailableLists(initialLists);
  }, [initialLists]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const showFeedback = (msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      setFeedback(null);
    }, 2600);
  };

  const isFavorite = selectedListIds.length > 0;

  const handleToggleSingle = async (targetListId?: string) => {
    setIsPending(true);
    try {
      const res = await toggleFavoriteSku(sku, targetListId, defaultQuantity);
      if (!res.success) {
        showFeedback(res.error || 'Accedi per salvare nei preferiti');
        return;
      }

      const resolvedListId = res.listId || targetListId;
      if (resolvedListId) {
        if (res.action === 'added') {
          setSelectedListIds(prev => (prev.includes(resolvedListId) ? prev : [...prev, resolvedListId]));
          if (!availableLists.some(l => l.id === resolvedListId)) {
            setAvailableLists(prev => [...prev, { id: resolvedListId, name: 'I miei preferiti' }]);
          }
          showFeedback('Aggiunto ai preferiti');
        } else {
          setSelectedListIds(prev => prev.filter(id => id !== resolvedListId));
          showFeedback('Rimosso dai preferiti');
        }
      }
    } catch {
      showFeedback('Errore di connessione');
    } finally {
      setIsPending(false);
    }
  };

  const handleMainClick = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    if (isLoggedIn === false) {
      showFeedback('Accedi per salvare nei preferiti');
      return;
    }

    if (availableLists.length <= 1) {
      await handleToggleSingle(availableLists[0]?.id);
      return;
    }

    setIsOpen(prev => !prev);
  };

  const handleCreateAndAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const trimmed = newListName.trim();
    if (!trimmed) return;

    setIsCreatingList(true);
    try {
      const createRes = await createFavoriteList(trimmed);
      if (!createRes.success || !createRes.list) {
        showFeedback(createRes.error || 'Errore creazione lista');
        return;
      }

      const newList = { id: createRes.list.id, name: createRes.list.name };
      setAvailableLists(prev => [...prev, newList]);
      setNewListName('');

      const toggleRes = await toggleFavoriteSku(sku, newList.id, defaultQuantity);
      if (toggleRes.success && toggleRes.action === 'added') {
        setSelectedListIds(prev => (prev.includes(newList.id) ? prev : [...prev, newList.id]));
        showFeedback(`Salvato in "${newList.name}"`);
      }
    } catch {
      showFeedback('Errore creazione lista');
    } finally {
      setIsCreatingList(false);
    }
  };

  return (
    <div
      ref={containerRef}
      className={`relative inline-flex items-center ${className}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button
        type="button"
        onClick={handleMainClick}
        disabled={isPending}
        title={isFavorite ? 'Gestisci nei preferiti' : 'Aggiungi ai preferiti'}
        aria-label={isFavorite ? 'Rimuovi o gestisci nei preferiti' : 'Aggiungi ai preferiti'}
        aria-expanded={availableLists.length > 1 ? isOpen : undefined}
        className={`inline-flex items-center justify-center gap-1.5 rounded-lg border transition-all select-none ${
          compact ? 'w-8 h-8 p-1.5' : 'px-3 py-2 text-sm font-medium'
        } ${
          isFavorite
            ? 'bg-rose-50 border-rose-200 text-rose-600 hover:bg-rose-100'
            : 'bg-white/95 border-gray-200 text-gray-500 hover:text-rose-600 hover:border-rose-200 hover:bg-rose-50/50'
        } ${isPending ? 'opacity-60 cursor-wait' : 'cursor-pointer'}`}
      >
        <svg
          className={`${compact ? 'w-4 h-4' : 'w-4 h-4'} transition-transform ${
            isFavorite ? 'scale-105' : ''
          }`}
          viewBox="0 0 24 24"
          fill={isFavorite ? 'currentColor' : 'none'}
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"
          />
        </svg>
        {!compact && (
          <span>{isFavorite ? 'Nei preferiti' : 'Salva'}</span>
        )}
      </button>

      {feedback && (
        <div className="absolute bottom-full right-0 mb-1.5 z-40 whitespace-nowrap rounded-md bg-gray-900 text-white text-[11px] font-medium px-2.5 py-1 shadow-lg pointer-events-none">
          {feedback}
        </div>
      )}

      {isOpen && availableLists.length > 1 && (
        <div
          className="absolute right-0 top-full mt-1.5 z-50 w-64 rounded-xl bg-white border border-gray-200 shadow-xl p-3 text-left"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-gray-100">
            <span className="text-xs font-bold text-gray-900 uppercase tracking-wide">
              Salva in lista
            </span>
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="text-gray-400 hover:text-gray-700 p-0.5"
              aria-label="Chiudi"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div className="max-h-44 overflow-y-auto space-y-1">
            {availableLists.map((list) => {
              const checked = selectedListIds.includes(list.id);
              return (
                <button
                  key={list.id}
                  type="button"
                  disabled={isPending}
                  onClick={() => handleToggleSingle(list.id)}
                  className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs transition-colors text-left ${
                    checked
                      ? 'bg-rose-50 text-rose-900 font-semibold'
                      : 'text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  <span className="truncate">{list.name}</span>
                  <span
                    className={`w-4 h-4 rounded flex items-center justify-center shrink-0 border ${
                      checked
                        ? 'bg-rose-600 border-rose-600 text-white'
                        : 'border-gray-300 bg-white'
                    }`}
                  >
                    {checked && (
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          <form onSubmit={handleCreateAndAdd} className="mt-2.5 pt-2 border-t border-gray-100 flex gap-1.5">
            <input
              type="text"
              value={newListName}
              onChange={(e) => setNewListName(e.target.value)}
              placeholder="Nuova lista..."
              maxLength={80}
              className="flex-1 min-w-0 px-2 py-1 text-xs border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-brand-main focus:border-brand-main"
            />
            <button
              type="submit"
              disabled={isCreatingList || !newListName.trim()}
              className="px-2.5 py-1 text-xs font-bold bg-black text-white rounded-md hover:bg-gray-800 disabled:opacity-40 transition-colors shrink-0"
            >
              {isCreatingList ? '...' : '+'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
