import { useState, useEffect, useMemo } from 'react';
import {
  Search,
  Lock,
  Unlock,
  Sliders,
  Plus,
  Trash2,
  Calendar,
  Layers,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import toast from 'react-hot-toast';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Select from '../../components/ui/Select';
import Switch from '../../components/ui/Switch';
import TextInput from '../../components/ui/TextInput';
import Modal from '../../components/ui/Modal';
import DataTable, { type DataTableColumn } from '../../components/ui/DataTable';
import PriceComparisonCell, {
  MultiplierPill,
  RuleScopeBadge,
  formatEuroPrice,
} from '../../components/ui/PriceComparisonCell';
import { AppSection, FieldBlock } from '../../components/ui/AppShell';
import { zucchettiListiniApi, extractActionString } from './api';
import type { CatalogListItem, PriceTierInput } from './types';

interface CatalogExplorerTabProps {
  canWrite: boolean;
  onRefreshAll: () => Promise<void>;
}

const PAGE_SIZE = 40;

export default function CatalogExplorerTab({
  canWrite,
  onRefreshAll,
}: CatalogExplorerTabProps) {
  const [query, setQuery] = useState<string>('');
  const [groupCode, setGroupCode] = useState<string>('ALL');
  const [categoryCode, setCategoryCode] = useState<string>('ALL');
  const [brand, setBrand] = useState<string>('ALL');
  const [onlyHigherMarkup, setOnlyHigherMarkup] = useState<boolean>(false);
  const [offset, setOffset] = useState<number>(0);

  const [loading, setLoading] = useState<boolean>(false);
  const [items, setItems] = useState<CatalogListItem[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [facets, setFacets] = useState<{
    groups?: Array<string | { code: string; name?: string; label?: string }>;
    categories?: Array<string | { code: string; name?: string; label?: string }>;
    brands?: Array<string | { code: string; name?: string; label?: string }>;
  }>({});

  const [selectedSkus, setSelectedSkus] = useState<Set<string>>(new Set());
  const [applyingBatch, setApplyingBatch] = useState<boolean>(false);

  // Scaglioni Quantità (LIQUANTI_K) + Promo a Tempo (LIDATATT-LIDATDIS) Modal
  const [editingItem, setEditingItem] = useState<CatalogListItem | null>(null);
  const [manualB2b, setManualB2b] = useState<string>('');
  const [manualLve, setManualLve] = useState<string>('');
  const [manualArc, setManualArc] = useState<string>('');
  const [validFrom, setValidFrom] = useState<string>('');
  const [validTo, setValidTo] = useState<string>('');
  const [tiers, setTiers] = useState<PriceTierInput[]>([]);
  const [forceManualDowngrade, setForceManualDowngrade] = useState<boolean>(false);
  const [syncArcodric, setSyncArcodric] = useState<boolean>(true);
  const [targetSandbox, setTargetSandbox] = useState<boolean>(true);
  const [savingItem, setSavingItem] = useState<boolean>(false);

  const loadCatalog = async (nextOffset = offset, nextOnlyHigher = onlyHigherMarkup) => {
    setLoading(true);
    try {
      const res = await zucchettiListiniApi.searchCatalog({
        q: query.trim() || undefined,
        groupCode,
        categoryCode,
        brand,
        onlyHigherMarkup: nextOnlyHigher,
        limit: PAGE_SIZE,
        offset: nextOffset,
      });
      setItems(res.items || []);
      setTotal(res.total || 0);
      if (res.facets) setFacets(res.facets);
    } catch (err: any) {
      toast.error(err.message || 'Errore caricamento catalogo listini');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCatalog(0, onlyHigherMarkup);
  }, [groupCode, categoryCode, brand, onlyHigherMarkup]);

  const groupOptions = useMemo(() => {
    const opts = [{ value: 'ALL', label: 'Tutti i Gruppi' }];
    (facets.groups || []).forEach((g) => {
      const code = typeof g === 'string' ? g : g.code;
      const desc = typeof g === 'string' ? undefined : g.name || g.label;
      const label = desc && desc !== code ? `${code} — ${desc}` : code;
      if (code) opts.push({ value: code, label });
    });
    return opts;
  }, [facets.groups]);

  const categoryOptions = useMemo(() => {
    const opts = [{ value: 'ALL', label: 'Tutte le Categorie' }];
    (facets.categories || []).forEach((c) => {
      const code = typeof c === 'string' ? c : c.code;
      const desc = typeof c === 'string' ? undefined : c.name || c.label;
      const label = desc && desc !== code ? `${code} — ${desc}` : code;
      if (code) opts.push({ value: code, label });
    });
    return opts;
  }, [facets.categories]);

  const brandOptions = useMemo(() => {
    const opts = [{ value: 'ALL', label: 'Tutte le Marche' }];
    (facets.brands || []).forEach((b) => {
      const code = typeof b === 'string' ? b : b.code;
      const desc = typeof b === 'string' ? undefined : b.name || b.label;
      const label = desc && desc !== code ? `${code} — ${desc}` : code;
      if (code) opts.push({ value: code, label });
    });
    return opts;
  }, [facets.brands]);

  const handleToggleLockOneClick = async (item: CatalogListItem) => {
    if (!canWrite) return;
    try {
      if (item.isLocked) {
        await zucchettiListiniApi.removeLock(item.sku);
        toast.success(`Price Lock sbloccato per ${item.sku}`);
      } else {
        await zucchettiListiniApi.upsertLock({
          sku: item.sku,
          lockedLists: ['B2B', 'LVE', 'ARC'],
          reason: 'Blocco rapido 1-click da Esplora Listini',
        });
        toast.success(`Price Lock attivato per ${item.sku}`);
      }
      await loadCatalog(offset, onlyHigherMarkup);
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore aggiornamento Price Lock');
    }
  };

  const openItemEditor = (item: CatalogListItem) => {
    setEditingItem(item);
    const curB2b =
      item.prices?.B2B ?? item.priceB2b ?? item.existingPrices?.B2B ?? item.calculatedPrices?.B2B;
    const curLve =
      item.prices?.LVE ?? item.priceLve ?? item.existingPrices?.LVE ?? item.calculatedPrices?.LVE;
    const curArc =
      item.prices?.ARC ?? item.priceArc ?? item.existingPrices?.ARC ?? item.calculatedPrices?.ARC;
    setManualB2b(curB2b != null ? String(curB2b) : '');
    setManualLve(curLve != null ? String(curLve) : '');
    setManualArc(curArc != null ? String(curArc) : '');
    const todayIso = new Date().toISOString().slice(0, 10);
    setValidFrom(todayIso);
    setValidTo('');
    setTiers(
      curB2b != null
        ? [
            { minQty: 50, price: Number((Number(curB2b) * 0.95).toFixed(2)), listCode: 'B2B' },
            { minQty: 100, price: Number((Number(curB2b) * 0.9).toFixed(2)), listCode: 'B2B' },
          ]
        : []
    );
    setForceManualDowngrade(false);
  };

  const handleSaveItemPricing = async () => {
    if (!editingItem) return;
    setSavingItem(true);
    try {
      const manualPrices: Record<string, number> = {};
      if (manualB2b.trim() && !Number.isNaN(Number(manualB2b))) {
        manualPrices.B2B = Number(manualB2b);
      }
      if (manualLve.trim() && !Number.isNaN(Number(manualLve))) {
        manualPrices.LVE = Number(manualLve);
      }
      if (manualArc.trim() && !Number.isNaN(Number(manualArc))) {
        manualPrices.ARC = Number(manualArc);
      }

      const validTiers = tiers.filter((t) => t.minQty > 0 && t.price > 0);

      const res = await zucchettiListiniApi.applyCatalogChanges({
        sku: editingItem.sku,
        items: [
          {
            sku: editingItem.sku,
            manualPrices: Object.keys(manualPrices).length > 0 ? manualPrices : undefined,
            tiers: validTiers.length > 0 ? validTiers : undefined,
            validFrom: validFrom || undefined,
            validTo: validTo || undefined,
            forceManualDowngrade,
            syncArcodric,
          },
        ],
        manualPrices: Object.keys(manualPrices).length > 0 ? manualPrices : undefined,
        tiers: validTiers.length > 0 ? validTiers : undefined,
        validFrom: validFrom || undefined,
        validTo: validTo || undefined,
        forceManualDowngrade,
        syncArcodric,
        targetSandbox,
      });

      toast.success(
        `Listini / Scaglioni ADHOC_PREZZI accodati per ${editingItem.sku} (${
          res.dryRunMode ? 'Dry-Run' : 'LIVE'
        })`
      );
      setEditingItem(null);
      await loadCatalog(offset, onlyHigherMarkup);
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore salvataggio listini / scaglioni');
    } finally {
      setSavingItem(false);
    }
  };

  const handleBatchRealignSelected = async () => {
    const skus = Array.from(selectedSkus);
    if (skus.length === 0) return;
    setApplyingBatch(true);
    try {
      const res = await zucchettiListiniApi.applyCatalogChanges({
        skus,
        syncArcodric: true,
        targetSandbox,
      });
      toast.success(
        `Accodato riallineamento regole per ${res.queuedCount ?? skus.length} SKU (${
          res.dryRunMode ? 'Dry-Run' : 'LIVE'
        })`
      );
      setSelectedSkus(new Set());
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore invio batch catalogo');
    } finally {
      setApplyingBatch(false);
    }
  };

  const columns: DataTableColumn<CatalogListItem>[] = [
    {
      key: 'sku',
      header: 'SKU / Prodotto',
      render: (item) => {
        const tax = [item.groupCode, item.familyCode, item.categoryCode]
          .filter(Boolean)
          .join(' > ');
        return (
          <div className="ui-stack-sm">
            <div className="ui-row-wrap">
              <span className="ui-mono ui-text-strong-sm">{item.sku}</span>
              {tax && (
                <Badge variant="primary" size="sm" className="ui-mono">
                  {tax}
                </Badge>
              )}
              {item.brand && (
                <Badge variant="neutral" size="sm">
                  {item.brand}
                </Badge>
              )}
            </div>
            <span className="ui-text-muted-xs">{item.title || item.name || '—'}</span>
          </div>
        );
      },
    },
    {
      key: 'cost',
      header: 'Costo / Giacenza PR',
      align: 'right',
      render: (item) => (
        <div className="ui-stack-sm" style={{ alignItems: 'flex-end' }}>
          <span className="ui-mono ui-text-strong-sm">
            {formatEuroPrice(item.effectiveCost ?? item.purchaseCost)}
          </span>
          <span className="ui-text-muted-xs ui-mono">
            PR: {item.stockPr ?? 0} {item.unit || item.um1 || 'PZ'}
            {(item.unitMultiplier ?? item.armoltip ?? 1) > 1
              ? ` (×${item.unitMultiplier ?? item.armoltip})`
              : ''}
          </span>
        </div>
      ),
    },
    {
      key: 'rule',
      header: 'Regola Ricarico',
      render: (item) => (
        <div className="ui-stack-sm">
          <div className="ui-row-wrap">
            {item.ruleApplied?.scopeType && (
              <RuleScopeBadge scopeType={item.ruleApplied.scopeType} />
            )}
            <MultiplierPill k={item.ruleApplied?.kB2b} />
          </div>
          <span className="ui-text-muted-xs">{item.ruleApplied?.name || 'Standard'}</span>
        </div>
      ),
    },
    {
      key: 'b2b',
      header: 'Listino B2B',
      align: 'right',
      render: (item) => (
        <PriceComparisonCell
          existingPrice={item.prices?.B2B ?? item.priceB2b ?? item.existingPrices?.B2B}
          calculatedPrice={item.calculatedPrices?.B2B}
          finalPrice={item.finalPrices?.B2B}
          action={
            item.isLocked
              ? 'LOCKED'
              : extractActionString(item.priceActions?.B2B)
          }
          showBadge
          compactBadge
        />
      ),
    },
    {
      key: 'lveArc',
      header: 'LVE / ARC Retail',
      align: 'right',
      render: (item) => (
        <div className="ui-stack-sm" style={{ alignItems: 'flex-end' }}>
          <span className="ui-mono ui-text-strong-sm">
            LVE: {formatEuroPrice(item.prices?.LVE ?? item.priceLve ?? item.existingPrices?.LVE)}
          </span>
          <span className="ui-mono ui-text-muted-xs">
            ARC: {formatEuroPrice(item.prices?.ARC ?? item.priceArc ?? item.existingPrices?.ARC)}
          </span>
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Scaglioni / Promo / Lock',
      align: 'right',
      stickyRight: true,
      render: (item) => (
        <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
          <Button
            variant={item.isLocked ? 'danger' : 'secondary'}
            size="sm"
            icon={item.isLocked ? <Lock size={13} /> : <Unlock size={13} />}
            disabled={!canWrite}
            onClick={() => handleToggleLockOneClick(item)}
          >
            {item.isLocked ? 'Bloccato' : 'Lock'}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<Sliders size={13} />}
            disabled={!canWrite}
            onClick={() => openItemEditor(item)}
          >
            Scaglioni & Promo
          </Button>
        </div>
      ),
    },
  ];

  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="ui-stack-lg">
      <AppSection
        title="Esplora & Modifica Listini Catalogo Zucchetti"
        subtitle="Ricerca immediata su anagrafica, filtro categorie a rincaro maggiorato (×3,50 / ×3,20), gestione Scaglioni Quantità (LIQUANTI_K), Promo a Tempo (LIDATATT–LIDATDIS) e Price Lock in 1 click."
        icon={<Layers size={18} />}
        badge={
          <Badge variant="primary" size="sm">
            {total.toLocaleString('it-IT')} Articoli
          </Badge>
        }
        actions={
          selectedSkus.size > 0 ? (
            <Button
              variant="success"
              size="sm"
              icon={<CheckCircle2 size={14} />}
              disabled={!canWrite || applyingBatch}
              onClick={handleBatchRealignSelected}
            >
              {applyingBatch
                ? 'Accodamento...'
                : `Riallinea Selezionati (${selectedSkus.size})`}
            </Button>
          ) : undefined
        }
      >
        <div className="ui-stack-md">
          <div className="ui-filter-toolbar">
            <div className="ui-filter-toolbar-group">
              <FieldBlock label="Ricerca SKU / Nome / Codice Elmark" grow>
                <TextInput
                  placeholder="Cerca SKU, canalina, plafoniera, interruttore..."
                  leftIcon={<Search size={15} />}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setOffset(0);
                      loadCatalog(0, onlyHigherMarkup);
                    }
                  }}
                  fullWidth
                />
              </FieldBlock>
              <FieldBlock label="Gruppo">
                <Select
                  options={groupOptions}
                  value={groupCode}
                  onChange={(e) => {
                    setOffset(0);
                    setGroupCode(e.target.value);
                  }}
                />
              </FieldBlock>
              <FieldBlock label="Categoria">
                <Select
                  options={categoryOptions}
                  value={categoryCode}
                  onChange={(e) => {
                    setOffset(0);
                    setCategoryCode(e.target.value);
                  }}
                />
              </FieldBlock>
              <FieldBlock label="Marca">
                <Select
                  options={brandOptions}
                  value={brand}
                  onChange={(e) => {
                    setOffset(0);
                    setBrand(e.target.value);
                  }}
                />
              </FieldBlock>
            </div>

            <div className="ui-row-wrap">
              <Switch
                checked={onlyHigherMarkup}
                onChange={(checked) => {
                  setOffset(0);
                  setOnlyHigherMarkup(checked);
                }}
                label="🔥 Solo Categorie Rincaro (×3,50 / ×3,20)"
              />
              <Button
                variant="primary"
                size="sm"
                icon={<Search size={14} />}
                onClick={() => {
                  setOffset(0);
                  loadCatalog(0, onlyHigherMarkup);
                }}
              >
                Filtra
              </Button>
            </div>
          </div>

          <DataTable
            columns={columns}
            data={items}
            rowKey={(item) => item.sku}
            loading={loading}
            selectable
            selectedKeys={selectedSkus}
            isRowSelectable={(item) => !item.isLocked}
            onToggleRow={(key, _row, checked) => {
              setSelectedSkus((prev) => {
                const next = new Set(prev);
                if (checked) next.add(key);
                else next.delete(key);
                return next;
              });
            }}
            onToggleAll={(checked, rows) => {
              setSelectedSkus(checked ? new Set(rows.map((r) => r.sku)) : new Set());
            }}
            maxHeight={520}
            footer={
              <>
                <span>
                  Pagina {currentPage} di {totalPages} ({total.toLocaleString('it-IT')} articoli)
                </span>
                <div className="ui-row-wrap">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<ChevronLeft size={14} />}
                    disabled={offset === 0 || loading}
                    onClick={() => {
                      const next = Math.max(0, offset - PAGE_SIZE);
                      setOffset(next);
                      loadCatalog(next, onlyHigherMarkup);
                    }}
                  >
                    Precedente
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    rightIcon={<ChevronRight size={14} />}
                    disabled={offset + PAGE_SIZE >= total || loading}
                    onClick={() => {
                      const next = offset + PAGE_SIZE;
                      setOffset(next);
                      loadCatalog(next, onlyHigherMarkup);
                    }}
                  >
                    Successiva
                  </Button>
                </div>
              </>
            }
          />
        </div>
      </AppSection>

      {/* Modal Scaglioni Quantità (LIQUANTI_K) & Promo a Tempo (LIDATATT - LIDATDIS) */}
      <Modal
        isOpen={Boolean(editingItem)}
        onClose={() => setEditingItem(null)}
        title={`Gestione Listini, Scaglioni Quantità & Promo — ${editingItem?.sku || ''}`}
        size="lg"
        footer={
          <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setEditingItem(null)}>
              Annulla
            </Button>
            <Button
              variant="primary"
              disabled={savingItem}
              onClick={handleSaveItemPricing}
            >
              {savingItem ? 'Invio a coda ERP...' : 'Invia Aggiornamento ADHOC_PREZZI'}
            </Button>
          </div>
        }
      >
        <div className="ui-stack-md">
          <div className="ui-form-grid-3">
            <FieldBlock label="Prezzo Base Listino B2B (€)">
              <TextInput
                type="number"
                step="0.01"
                value={manualB2b}
                onChange={(e) => setManualB2b(e.target.value)}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Prezzo Base Listino LVE (€)">
              <TextInput
                type="number"
                step="0.01"
                value={manualLve}
                onChange={(e) => setManualLve(e.target.value)}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Prezzo Base ARC IVA incl. (€)">
              <TextInput
                type="number"
                step="0.01"
                value={manualArc}
                onChange={(e) => setManualArc(e.target.value)}
                fullWidth
              />
            </FieldBlock>
          </div>

          <div className="ui-form-grid-2">
            <FieldBlock label="Data Inizio Validità (LIDATATT)">
              <TextInput
                type="date"
                leftIcon={<Calendar size={14} />}
                value={validFrom}
                onChange={(e) => setValidFrom(e.target.value)}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Data Fine Promo a Tempo (LIDATDIS — vuoto = 2900-12-31)">
              <TextInput
                type="date"
                leftIcon={<Calendar size={14} />}
                value={validTo}
                onChange={(e) => setValidTo(e.target.value)}
                fullWidth
              />
            </FieldBlock>
          </div>

          <AppSection
            variant="solid"
            padding="sm"
            title="Scaglioni Quantità Zucchetti V3.6 (LIQUANTI_K)"
            subtitle="Genera blocchi multipli <ADHOC_PREZZI_00001> con soglie quantità crescenti (es. 50 pz, 100 pz)."
            actions={
              <Button
                variant="secondary"
                size="sm"
                icon={<Plus size={13} />}
                onClick={() =>
                  setTiers((prev) => [
                    ...prev,
                    {
                      minQty: (prev[prev.length - 1]?.minQty || 10) * 2,
                      price: Number(manualB2b) || 1,
                      listCode: 'B2B',
                    },
                  ])
                }
              >
                Aggiungi Scaglione
              </Button>
            }
          >
            <div className="ui-stack-sm">
              {tiers.length === 0 ? (
                <span className="ui-text-muted-xs">
                  Nessuno scaglione attivo (verrà inviato solo lo scaglione base LIQUANTI_K = 0.00).
                </span>
              ) : (
                tiers.map((tier, idx) => (
                  <div key={idx} className="ui-form-grid-4" style={{ alignItems: 'end' }}>
                    <FieldBlock label="Listino">
                      <Select
                        value={tier.listCode}
                        onChange={(e) =>
                          setTiers((prev) =>
                            prev.map((t, i) =>
                              i === idx ? { ...t, listCode: e.target.value } : t
                            )
                          )
                        }
                        options={[
                          { value: 'B2B', label: 'B2B' },
                          { value: 'LVE', label: 'LVE' },
                          { value: 'ARC', label: 'ARC' },
                        ]}
                      />
                    </FieldBlock>
                    <FieldBlock label="Da Quantità (LIQUANTI_K)">
                      <TextInput
                        type="number"
                        min={1}
                        value={String(tier.minQty)}
                        onChange={(e) =>
                          setTiers((prev) =>
                            prev.map((t, i) =>
                              i === idx ? { ...t, minQty: Number(e.target.value) } : t
                            )
                          )
                        }
                        fullWidth
                      />
                    </FieldBlock>
                    <FieldBlock label="Prezzo Unitario Scaglione (€)">
                      <TextInput
                        type="number"
                        step="0.0001"
                        value={String(tier.price)}
                        onChange={(e) =>
                          setTiers((prev) =>
                            prev.map((t, i) =>
                              i === idx ? { ...t, price: Number(e.target.value) } : t
                            )
                          )
                        }
                        fullWidth
                      />
                    </FieldBlock>
                    <div>
                      <Button
                        variant="danger"
                        size="sm"
                        icon={<Trash2 size={13} />}
                        onClick={() =>
                          setTiers((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        Rimuovi
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </AppSection>

          <div className="ui-row-wrap">
            <Switch
              checked={forceManualDowngrade}
              onChange={setForceManualDowngrade}
              label="Consenti ribasso manuale sotto il listino attuale"
            />
            <Switch
              checked={syncArcodric}
              onChange={setSyncArcodric}
              label="Allinea ARCODRIC"
            />
            <Switch
              checked={targetSandbox}
              onChange={setTargetSandbox}
              label="Invia su Sandbox ahrweb_test"
            />
          </div>
        </div>
      </Modal>
    </div>
  );
}
