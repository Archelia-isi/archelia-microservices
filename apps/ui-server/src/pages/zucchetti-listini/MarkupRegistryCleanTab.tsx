import { useState, useMemo } from 'react';
import {
  Flame,
  Layers,
  Lock,
  Unlock,
  Plus,
  Edit2,
  Trash2,
  RotateCcw,
} from 'lucide-react';
import toast from 'react-hot-toast';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Select from '../../components/ui/Select';
import TextInput from '../../components/ui/TextInput';
import Modal from '../../components/ui/Modal';
import SegmentedControl from '../../components/ui/SegmentedControl';
import DataTable, { type DataTableColumn } from '../../components/ui/DataTable';
import { MultiplierPill } from '../../components/ui/PriceComparisonCell';
import { AppSection, FieldBlock } from '../../components/ui/AppShell';
import { zucchettiListiniApi } from './api';
import type {
  RegistryResponse,
  ZucchettiPriceListRuleItem,
  RuleScopeType,
  ZucchettiSkuPriceLockItem,
} from './types';

interface MarkupRegistryCleanTabProps {
  canWrite: boolean;
  registry: RegistryResponse | null;
  onRefreshAll: () => Promise<void>;
}

const EMPTY_FORM = {
  id: '' as string,
  name: '',
  scopeType: 'CATEGORY_CODE' as RuleScopeType,
  groupCode: '',
  familyCode: '',
  categoryCode: '',
  kB2b: '3.50',
  kLve: '3.50',
  kSrap: '1.75',
  zucchettiClassCode: '250',
  notes: '',
};

export default function MarkupRegistryCleanTab({
  canWrite,
  registry,
  onRefreshAll,
}: MarkupRegistryCleanTabProps) {
  const [sectionView, setSectionView] = useState<string>('HIGHER');
  const [search, setSearch] = useState<string>('');
  const [reseeding, setReseeding] = useState<boolean>(false);

  // Modal Regola Semplificata
  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [form, setForm] = useState(EMPTY_FORM);

  // Blocco singolo SKU
  const [lockSku, setLockSku] = useState<string>('');
  const [lockReason, setLockReason] = useState<string>('');
  const [savingLock, setSavingLock] = useState<boolean>(false);

  const rules = registry?.rules || [];
  const locks = registry?.locks || [];

  const higherRules = useMemo(() => rules.filter((r) => r.kB2b > 3.0), [rules]);
  const standardRules = useMemo(() => rules.filter((r) => r.kB2b <= 3.0), [rules]);

  const visibleRules = useMemo(() => {
    const base = sectionView === 'HIGHER' ? higherRules : standardRules;
    if (!search.trim()) return base;
    const q = search.toLowerCase();
    return base.filter((r) =>
      `${r.name} ${r.groupCode || ''} ${r.familyCode || ''} ${r.categoryCode || ''}`
        .toLowerCase()
        .includes(q)
    );
  }, [sectionView, higherRules, standardRules, search]);

  const formatTargetLabel = (r: ZucchettiPriceListRuleItem) => {
    if (r.scopeType === 'GLOBAL_DEFAULT') return 'Regola Base Generale';
    if (r.scopeType === 'CATEGORY_CODE') return `Categoria ${r.categoryCode}`;
    return [r.groupCode, r.familyCode, r.categoryCode].filter(Boolean).join(' > ');
  };

  const openCreateHigher = () => {
    setForm({ ...EMPTY_FORM });
    setModalOpen(true);
  };

  const openEdit = (r: ZucchettiPriceListRuleItem) => {
    setForm({
      id: r.id,
      name: r.name,
      scopeType: r.scopeType,
      groupCode: r.groupCode || '',
      familyCode: r.familyCode || '',
      categoryCode: r.categoryCode || '',
      kB2b: String(r.kB2b ?? 3.0),
      kLve: String(r.kLve ?? 3.0),
      kSrap: String(r.kSrap ?? 1.5),
      zucchettiClassCode: r.zucchettiClassCode || '200',
      notes: r.notes || '',
    });
    setModalOpen(true);
  };

  const handleSave = async () => {
    if (!form.name.trim()) {
      toast.error('Inserisci il nome della categoria o regola');
      return;
    }
    setSaving(true);
    try {
      const kLveNum = Number(form.kLve) || 3.0;
      const payload: Partial<ZucchettiPriceListRuleItem> = {
        name: form.name.trim(),
        scopeType: form.scopeType,
        groupCode: form.groupCode.trim().toUpperCase() || null,
        familyCode: form.familyCode.trim().toUpperCase() || null,
        categoryCode: form.categoryCode.trim().toUpperCase() || null,
        kB2b: Number(form.kB2b) || 3.0,
        kLve: kLveNum,
        kArc: Number((kLveNum * 1.22).toFixed(2)),
        kSrap: Number(form.kSrap) || 1.5,
        zucchettiClassCode: form.zucchettiClassCode.trim() || null,
        isActive: true,
        notes: form.notes.trim() || null,
      };
      if (form.id) {
        await zucchettiListiniApi.updateRule(form.id, payload);
        toast.success('Ricarico aggiornato');
      } else {
        await zucchettiListiniApi.createRule(payload);
        toast.success('Nuova regola di ricarico aggiunta');
      }
      setModalOpen(false);
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore salvataggio regola');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (r: ZucchettiPriceListRuleItem) => {
    if (!window.confirm(`Vuoi rimuovere la regola "${r.name}"?`)) return;
    try {
      await zucchettiListiniApi.deleteRule(r.id);
      toast.success('Regola rimossa');
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore eliminazione regola');
    }
  };

  const handleReseed = async () => {
    if (!window.confirm('Ripristinare le regole ufficiali approvate?')) return;
    setReseeding(true);
    try {
      await zucchettiListiniApi.reseedRegistry();
      toast.success('Registro ricarichi ufficiale ripristinato');
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore ripristino');
    } finally {
      setReseeding(false);
    }
  };

  const handleAddLock = async () => {
    if (!lockSku.trim()) {
      toast.error('Inserisci il codice articolo da bloccare');
      return;
    }
    setSavingLock(true);
    try {
      await zucchettiListiniApi.upsertLock({
        sku: lockSku.trim().toUpperCase(),
        lockedLists: ['B2B', 'LVE', 'ARC'],
        reason: lockReason.trim() || 'Blocco manuale prezzo',
      });
      setLockSku('');
      setLockReason('');
      toast.success('Articolo bloccato: il suo prezzo non verrà toccato in automatico');
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore blocco articolo');
    } finally {
      setSavingLock(false);
    }
  };

  const handleRemoveLock = async (sku: string) => {
    try {
      await zucchettiListiniApi.removeLock(sku);
      toast.success(`Sbloccato ${sku}`);
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore sblocco');
    }
  };

  const ruleColumns: DataTableColumn<ZucchettiPriceListRuleItem>[] = [
    {
      key: 'name',
      header: 'Categoria / Reparto',
      render: (r) => (
        <div className="ui-stack-sm">
          <div className="ui-row-wrap">
            <span className="ui-text-strong-sm">{r.name}</span>
            <Badge variant="primary" size="sm" className="ui-mono">
              {formatTargetLabel(r)}
            </Badge>
          </div>
          {r.notes && <span className="ui-text-muted-xs">{r.notes}</span>}
        </div>
      ),
    },
    {
      key: 'kB2b',
      header: 'Ricarico B2B',
      align: 'center',
      render: (r) => <MultiplierPill k={r.kB2b} />,
    },
    {
      key: 'kLve',
      header: 'E-Commerce Imponibile (LVE)',
      align: 'center',
      render: (r) => <MultiplierPill k={r.kLve} />,
    },
    {
      key: 'kArc',
      header: 'E-Commerce IVA Incl. (ARC)',
      align: 'center',
      render: (r) => (
        <MultiplierPill
          k={r.kArc ?? Number((r.kLve * 1.22).toFixed(2))}
          showPercent={false}
        />
      ),
    },
    {
      key: 'actions',
      header: 'Azioni',
      align: 'right',
      render: (r) => (
        <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
          <Button
            variant="modern"
            size="sm"
            icon={<Edit2 size={13} />}
            disabled={!canWrite}
            onClick={() => openEdit(r)}
          >
            Modifica
          </Button>
          {r.scopeType !== 'GLOBAL_DEFAULT' && (
            <Button
              variant="danger"
              size="sm"
              icon={<Trash2 size={13} />}
              disabled={!canWrite}
              onClick={() => handleDelete(r)}
            />
          )}
        </div>
      ),
    },
  ];

  const lockColumns: DataTableColumn<ZucchettiSkuPriceLockItem>[] = [
    {
      key: 'sku',
      header: 'Codice Articolo Bloccato',
      render: (l) => <span className="ui-mono ui-text-strong-sm">{l.sku}</span>,
    },
    {
      key: 'reason',
      header: 'Motivo del Blocco',
      render: (l) => <span className="ui-text-muted-xs">{l.reason || 'Prezzo bloccato manualmente'}</span>,
    },
    {
      key: 'unlock',
      header: 'Azioni',
      align: 'right',
      render: (l) => (
        <Button
          variant="modern"
          size="sm"
          icon={<Unlock size={13} />}
          disabled={!canWrite}
          onClick={() => handleRemoveLock(l.sku)}
        >
          Sblocca Prezzo
        </Button>
      ),
    },
  ];

  return (
    <div className="ui-stack-lg">
      <AppSection
        title="Registro dei Ricarichi Aziendali"
        subtitle="Qui decidi i moltiplicatori di vendita applicati alle categorie col rincaro (es. Canaline ×3,50) e ai reparti standard (×3,00)."
        icon={<Layers size={18} />}
        actions={
          <>
            <Button
              variant="modern"
              size="sm"
              icon={<RotateCcw size={14} />}
              disabled={!canWrite || reseeding}
              onClick={handleReseed}
            >
              Ripristina Valori Ufficiali
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Plus size={14} />}
              disabled={!canWrite}
              onClick={openCreateHigher}
            >
              Aggiungi Categoria al Rincaro
            </Button>
          </>
        }
      >
        <div className="ui-stack-md">
          <div className="ui-filter-toolbar">
            <SegmentedControl
              value={sectionView}
              onChange={setSectionView}
              options={[
                {
                  value: 'HIGHER',
                  label: `Categorie col Rincaro (${higherRules.length})`,
                  icon: <Flame size={14} />,
                },
                {
                  value: 'STANDARD',
                  label: `Ricarichi Base per Reparto (${standardRules.length})`,
                  icon: <Layers size={14} />,
                },
                {
                  value: 'LOCKS',
                  label: `Articoli a Prezzo Bloccato (${locks.length})`,
                  icon: <Lock size={14} />,
                },
              ]}
            />

            {sectionView !== 'LOCKS' && (
              <TextInput
                placeholder="Cerca categoria (es. CA, Canaline, Tubi LED)..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            )}
          </div>

          {sectionView !== 'LOCKS' ? (
            <DataTable
              columns={ruleColumns}
              data={visibleRules}
              rowKey={(r) => r.id}
              maxHeight="540px"
              emptyTitle="Nessuna regola trovata"
              emptySubtitle="Prova a cercare un altro nome o codice categoria."
            />
          ) : (
            <div className="ui-stack-md">
              <div className="ui-filter-toolbar">
                <div className="ui-filter-toolbar-group">
                  <FieldBlock label="Codice SKU Zucchetti da bloccare">
                    <TextInput
                      placeholder="Es. E100.5623016"
                      value={lockSku}
                      onChange={(e) => setLockSku(e.target.value)}
                    />
                  </FieldBlock>
                  <FieldBlock label="Nota opzionale" grow>
                    <TextInput
                      placeholder="Es. Prezzo promo concordato a mano"
                      value={lockReason}
                      onChange={(e) => setLockReason(e.target.value)}
                    />
                  </FieldBlock>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Lock size={14} />}
                  disabled={!canWrite || savingLock}
                  onClick={handleAddLock}
                >
                  Blocca Prezzo Articolo
                </Button>
              </div>

              <DataTable
                columns={lockColumns}
                data={locks}
                rowKey={(l) => l.sku}
                emptyTitle="Nessun articolo bloccato"
                emptySubtitle="Gli articoli bloccati qui non cambieranno mai prezzo né con Elmark né con le fatture."
              />
            </div>
          )}
        </div>
      </AppSection>

      {/* MODAL SEMPLICE CREA/MODIFICA REGOLA */}
      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={form.id ? 'Modifica Ricarico Categoria' : 'Aggiungi Categoria al Rincaro'}
      >
        <div className="ui-stack-md">
          <FieldBlock label="Nome descrittivo (in italiano)">
            <TextInput
              placeholder="Es. Canaline Passacavi"
              value={form.name}
              onChange={(e) => setForm((s) => ({ ...s, name: e.target.value }))}
            />
          </FieldBlock>

          <FieldBlock label="Come individuare gli articoli su Zucchetti?">
            <Select
              value={form.scopeType}
              onChange={(e) =>
                setForm((s) => ({ ...s, scopeType: e.target.value as RuleScopeType }))
              }
              options={[
                {
                  value: 'CATEGORY_CODE',
                  label: 'Per Codice Categoria Omogenea (es. CA, COR, PL — vale in tutti i gruppi)',
                },
                {
                  value: 'EXACT_PATH',
                  label: 'Per Percorso Esatto Gruppo > Famiglia > Categoria (es. IL > ILI > PLA)',
                },
                { value: 'GROUP_FAMILY', label: 'Per Gruppo + Famiglia (es. EL > MGT)' },
                { value: 'GROUP', label: 'Per intero Gruppo (es. IL, EL, UT)' },
              ]}
            />
          </FieldBlock>

          <div className="ui-form-grid-3">
            {form.scopeType !== 'CATEGORY_CODE' && (
              <FieldBlock label="Codice Gruppo">
                <TextInput
                  placeholder="Es. IL o EL"
                  value={form.groupCode}
                  onChange={(e) => setForm((s) => ({ ...s, groupCode: e.target.value }))}
                />
              </FieldBlock>
            )}
            {(form.scopeType === 'EXACT_PATH' || form.scopeType === 'GROUP_FAMILY') && (
              <FieldBlock label="Codice Famiglia">
                <TextInput
                  placeholder="Es. ILI o CT"
                  value={form.familyCode}
                  onChange={(e) => setForm((s) => ({ ...s, familyCode: e.target.value }))}
                />
              </FieldBlock>
            )}
            {(form.scopeType === 'CATEGORY_CODE' || form.scopeType === 'EXACT_PATH') && (
              <FieldBlock label="Codice Categoria">
                <TextInput
                  placeholder="Es. CA, CTAC, PL"
                  value={form.categoryCode}
                  onChange={(e) => setForm((s) => ({ ...s, categoryCode: e.target.value }))}
                />
              </FieldBlock>
            )}
          </div>

          <div className="ui-form-grid-3">
            <FieldBlock label="Moltiplicatore B2B (es. 3.50)">
              <TextInput
                type="number"
                step="0.05"
                value={form.kB2b}
                onChange={(e) => setForm((s) => ({ ...s, kB2b: e.target.value }))}
              />
            </FieldBlock>
            <FieldBlock label="Moltiplicatore E-Commerce LVE">
              <TextInput
                type="number"
                step="0.05"
                value={form.kLve}
                onChange={(e) => setForm((s) => ({ ...s, kLve: e.target.value }))}
              />
            </FieldBlock>
            <FieldBlock label="Moltiplicatore SellRapido (SRAP)">
              <TextInput
                type="number"
                step="0.05"
                value={form.kSrap}
                onChange={(e) => setForm((s) => ({ ...s, kSrap: e.target.value }))}
              />
            </FieldBlock>
          </div>

          <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
            <Button variant="modern" onClick={() => setModalOpen(false)}>
              Annulla
            </Button>
            <Button variant="primary" disabled={saving} onClick={handleSave}>
              {saving ? 'Salvataggio...' : 'Salva Ricarico'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
