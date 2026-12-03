import { useState, useMemo } from 'react';
import {
  ShieldCheck,
  Flame,
  Lock,
  Unlock,
  AlertTriangle,
  Plus,
  RotateCcw,
  Play,
  Edit2,
  Trash2,
  Search,
  Sparkles,
  Layers,
  CheckCircle2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import StatCard from '../../components/ui/StatCard';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Select from '../../components/ui/Select';
import Switch from '../../components/ui/Switch';
import TextInput from '../../components/ui/TextInput';
import Modal from '../../components/ui/Modal';
import DataTable, { type DataTableColumn } from '../../components/ui/DataTable';
import SegmentedControl from '../../components/ui/SegmentedControl';
import AlertBanner from '../../components/ui/AlertBanner';
import PriceComparisonCell, {
  PriceActionBadge,
  MultiplierPill,
  RuleScopeBadge,
  formatEuroPrice,
} from '../../components/ui/PriceComparisonCell';
import { AppSection, KpiGrid, FieldBlock } from '../../components/ui/AppShell';
import { zucchettiListiniApi, extractActionString } from './api';
import type {
  OverviewResponse,
  RegistryResponse,
  ZucchettiPriceListRuleItem,
  RuleScopeType,
  SimulateElmarkResponse,
  SimulatedCatalogRow,
} from './types';

interface RegistryAndSimulatorTabProps {
  canWrite: boolean;
  overview: OverviewResponse | null;
  registry: RegistryResponse | null;
  onRefreshAll: () => Promise<void>;
}

const EMPTY_RULE_FORM: {
  id?: string;
  name: string;
  scopeType: RuleScopeType;
  groupCode: string;
  familyCode: string;
  categoryCode: string;
  brandCode: string;
  supplierCode: string;
  zucchettiClassCode: string;
  kB2b: string;
  kLve: string;
  kArc: string;
  kSrap: string;
  kVaelk: string;
  kIsi: string;
  minNetMarginB2b: string;
  priority: string;
  isActive: boolean;
  notes: string;
} = {
  name: '',
  scopeType: 'CATEGORY_CODE',
  groupCode: '',
  familyCode: '',
  categoryCode: '',
  brandCode: '',
  supplierCode: '',
  zucchettiClassCode: '200',
  kB2b: '3.00',
  kLve: '3.00',
  kArc: '',
  kSrap: '1.50',
  kVaelk: '3.50',
  kIsi: '1.20',
  minNetMarginB2b: '0.10',
  priority: '100',
  isActive: true,
  notes: '',
};

export default function RegistryAndSimulatorTab({
  canWrite,
  overview,
  registry,
  onRefreshAll,
}: RegistryAndSimulatorTabProps) {
  const [scopeFilter, setScopeFilter] = useState<string>('ALL');
  const [ruleSearch, setRuleSearch] = useState<string>('');
  const [reseeding, setReseeding] = useState<boolean>(false);

  // Rule Modal State
  const [ruleModalOpen, setRuleModalOpen] = useState<boolean>(false);
  const [savingRule, setSavingRule] = useState<boolean>(false);
  const [ruleForm, setRuleForm] = useState(EMPTY_RULE_FORM);

  // Price Lock Modal State
  const [lockModalOpen, setLockModalOpen] = useState<boolean>(false);
  const [lockSkuInput, setLockSkuInput] = useState<string>('');
  const [lockReasonInput, setLockReasonInput] = useState<string>('');
  const [lockListsState, setLockListsState] = useState<Record<string, boolean>>({
    B2B: true,
    LVE: true,
    ARC: true,
    VAELK: false,
  });
  const [savingLock, setSavingLock] = useState<boolean>(false);

  // Simulator State
  const [simSearch, setSimSearch] = useState<string>('');
  const [simCategory, setSimCategory] = useState<string>('ALL');
  const [simGroup, setSimGroup] = useState<string>('ALL');
  const [simModeFilter, setSimModeFilter] = useState<string>('ALL');
  const [simLoading, setSimLoading] = useState<boolean>(false);
  const [simResult, setSimResult] = useState<SimulateElmarkResponse | null>(null);
  const [selectedSimSkus, setSelectedSimSkus] = useState<Set<string>>(new Set());
  const [approveQuarantine, setApproveQuarantine] = useState<boolean>(false);
  const [syncArcodric, setSyncArcodric] = useState<boolean>(true);
  const [targetSandbox, setTargetSandbox] = useState<boolean>(true);
  const [applyingSim, setApplyingSim] = useState<boolean>(false);

  const rules = registry?.rules || [];
  const locks = registry?.locks || [];
  const unmappedCategories = registry?.unmappedCategories || [];

  const filteredRules = useMemo(() => {
    return rules.filter((r) => {
      if (scopeFilter === 'HIGHER_B2B' && r.kB2b <= 3.0) return false;
      if (scopeFilter !== 'ALL' && scopeFilter !== 'HIGHER_B2B' && r.scopeType !== scopeFilter) {
        return false;
      }
      if (ruleSearch.trim()) {
        const q = ruleSearch.toLowerCase();
        const hay = [
          r.name,
          r.groupCode,
          r.familyCode,
          r.categoryCode,
          r.brandCode,
          r.zucchettiClassCode,
          r.notes,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rules, scopeFilter, ruleSearch]);

  const categoryOptions = useMemo(() => {
    const raw = registry?.taxonomy?.categories || [];
    const opts = [{ value: 'ALL', label: 'Tutte le Categorie' }];
    raw.forEach((item) => {
      const code = typeof item === 'string' ? item : item.code;
      const desc = typeof item === 'string' ? undefined : item.name || item.label;
      const label = desc && desc !== code ? `${code} — ${desc}` : code;
      if (code) opts.push({ value: code, label });
    });
    return opts;
  }, [registry?.taxonomy?.categories]);

  const groupOptions = useMemo(() => {
    const raw = registry?.taxonomy?.groups || [];
    const opts = [{ value: 'ALL', label: 'Tutti i Gruppi' }];
    raw.forEach((item) => {
      const code = typeof item === 'string' ? item : item.code;
      const desc = typeof item === 'string' ? undefined : item.name || item.label;
      const label = desc && desc !== code ? `${code} — ${desc}` : code;
      if (code) opts.push({ value: code, label });
    });
    return opts;
  }, [registry?.taxonomy?.groups]);

  const openNewRuleModal = (prefill?: Partial<typeof EMPTY_RULE_FORM>) => {
    setRuleForm({ ...EMPTY_RULE_FORM, ...(prefill || {}) });
    setRuleModalOpen(true);
  };

  const openEditRuleModal = (rule: ZucchettiPriceListRuleItem) => {
    setRuleForm({
      id: rule.id,
      name: rule.name,
      scopeType: rule.scopeType,
      groupCode: rule.groupCode || '',
      familyCode: rule.familyCode || '',
      categoryCode: rule.categoryCode || '',
      brandCode: rule.brandCode || '',
      supplierCode: rule.supplierCode || '',
      zucchettiClassCode: rule.zucchettiClassCode || '',
      kB2b: String(rule.kB2b ?? 3.0),
      kLve: String(rule.kLve ?? 3.0),
      kArc: rule.kArc != null ? String(rule.kArc) : '',
      kSrap: String(rule.kSrap ?? 1.5),
      kVaelk: String(rule.kVaelk ?? 3.5),
      kIsi: String(rule.kIsi ?? 1.2),
      minNetMarginB2b: String(rule.minNetMarginB2b ?? 0.1),
      priority: String(rule.priority ?? 100),
      isActive: rule.isActive,
      notes: rule.notes || '',
    });
    setRuleModalOpen(true);
  };

  const handleSaveRule = async () => {
    if (!ruleForm.name.trim()) {
      toast.error('Inserisci un nome descrittivo per la regola');
      return;
    }
    setSavingRule(true);
    try {
      const payload: Partial<ZucchettiPriceListRuleItem> = {
        name: ruleForm.name.trim(),
        scopeType: ruleForm.scopeType,
        groupCode: ruleForm.groupCode.trim() || null,
        familyCode: ruleForm.familyCode.trim() || null,
        categoryCode: ruleForm.categoryCode.trim() || null,
        brandCode: ruleForm.brandCode.trim() || null,
        supplierCode: ruleForm.supplierCode.trim() || null,
        zucchettiClassCode: ruleForm.zucchettiClassCode.trim() || null,
        kB2b: Number(ruleForm.kB2b) || 3.0,
        kLve: Number(ruleForm.kLve) || 3.0,
        kArc: ruleForm.kArc.trim() ? Number(ruleForm.kArc) : null,
        kSrap: Number(ruleForm.kSrap) || 1.5,
        kVaelk: Number(ruleForm.kVaelk) || 3.5,
        kIsi: Number(ruleForm.kIsi) || 1.2,
        minNetMarginB2b: Number(ruleForm.minNetMarginB2b) || 0.1,
        priority: Number(ruleForm.priority) || 100,
        isActive: ruleForm.isActive,
        notes: ruleForm.notes.trim() || null,
      };

      if (ruleForm.id) {
        await zucchettiListiniApi.updateRule(ruleForm.id, payload);
        toast.success('Regola aggiornata nel Registro dei Ricarichi');
      } else {
        await zucchettiListiniApi.createRule(payload);
        toast.success('Nuova regola creata nel Registro dei Ricarichi');
      }
      setRuleModalOpen(false);
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore salvataggio regola');
    } finally {
      setSavingRule(false);
    }
  };

  const handleDeleteRule = async (rule: ZucchettiPriceListRuleItem) => {
    if (!window.confirm(`Eliminare la regola "${rule.name}" dal Registro dei Ricarichi?`)) {
      return;
    }
    try {
      await zucchettiListiniApi.deleteRule(rule.id);
      toast.success('Regola rimossa');
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore eliminazione regola');
    }
  };

  const handleReseedOfficialRules = async () => {
    setReseeding(true);
    try {
      const res = await zucchettiListiniApi.reseedRegistry();
      toast.success(
        `Regole ufficiali Archelia OS ripristinate (${res.seededCount ?? res.rules?.length ?? 'tutte'})`
      );
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore ripristino regole ufficiali');
    } finally {
      setReseeding(false);
    }
  };

  const handleCreatePriceLock = async () => {
    if (!lockSkuInput.trim()) {
      toast.error('Inserisci uno SKU valido da bloccare');
      return;
    }
    const lockedLists = Object.entries(lockListsState)
      .filter(([, checked]) => checked)
      .map(([code]) => code);

    setSavingLock(true);
    try {
      await zucchettiListiniApi.upsertLock({
        sku: lockSkuInput.trim(),
        lockedLists: lockedLists.length > 0 ? lockedLists : ['B2B', 'LVE', 'ARC'],
        reason: lockReasonInput.trim() || 'Blocco manuale prezzo da UI',
      });
      toast.success(`Price Lock attivato per ${lockSkuInput.trim()}`);
      setLockSkuInput('');
      setLockReasonInput('');
      setLockModalOpen(false);
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore attivazione Price Lock');
    } finally {
      setSavingLock(false);
    }
  };

  const handleRemovePriceLock = async (sku: string) => {
    try {
      await zucchettiListiniApi.removeLock(sku);
      toast.success(`Price Lock rimosso da ${sku}`);
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore rimozione Price Lock');
    }
  };

  const handleRunSimulation = async (overrideMode?: string) => {
    const mode = overrideMode ?? simModeFilter;
    setSimLoading(true);
    try {
      const data = await zucchettiListiniApi.simulateElmark({
        search: simSearch.trim() || undefined,
        groupCode: simGroup !== 'ALL' ? simGroup : undefined,
        categoryCode: simCategory !== 'ALL' ? simCategory : undefined,
        onlyUpgrades: mode === 'UPGRADES',
        onlyAnomalies: mode === 'ANOMALIES',
        limit: 120,
      });
      setSimResult(data);
      const autoSelected = new Set<string>();
      (data.rows || []).forEach((row) => {
        const b2bAct = extractActionString(row.priceActions?.B2B) || row.status;
        if ((b2bAct === 'UPDATE' || b2bAct === 'INSERT') && !row.isLocked) {
          autoSelected.add(row.sku);
        }
      });
      setSelectedSimSkus(autoSelected);
    } catch (err: any) {
      toast.error(err.message || 'Errore simulazione catalogo / Elmark');
    } finally {
      setSimLoading(false);
    }
  };

  const handleApplySelectedSimulation = async () => {
    const skus = Array.from(selectedSimSkus);
    if (skus.length === 0) {
      toast.error('Seleziona almeno uno SKU da accodare per aggiornamento listini');
      return;
    }
    setApplyingSim(true);
    try {
      const res = await zucchettiListiniApi.applyElmarkBatch({
        skus,
        approveQuarantine,
        targetSandbox,
        syncArcodric,
      });
      toast.success(
        `Accodati ${res.queuedCount ?? skus.length} SKU su coda ERP (${
          res.dryRunMode ? 'Modalità Dry-Run Sicura' : 'LIVE'
        })`
      );
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore invio batch prezzi');
    } finally {
      setApplyingSim(false);
    }
  };

  const ruleColumns: DataTableColumn<ZucchettiPriceListRuleItem>[] = [
    {
      key: 'scope',
      header: 'Gerarchia & Percorso',
      render: (rule) => {
        const pathParts = [rule.groupCode, rule.familyCode, rule.categoryCode].filter(Boolean);
        return (
          <div className="ui-stack-sm">
            <div className="ui-row-wrap">
              <RuleScopeBadge scopeType={rule.scopeType} />
              {pathParts.length > 0 && (
                <Badge variant="primary" size="sm" className="ui-mono">
                  {pathParts.join(' > ')}
                </Badge>
              )}
              {rule.zucchettiClassCode && (
                <Badge variant="neutral" size="sm" className="ui-mono">
                  Cl. {rule.zucchettiClassCode}
                </Badge>
              )}
            </div>
            <span className="ui-text-strong-sm">{rule.name}</span>
            {rule.notes && <span className="ui-text-muted-xs">{rule.notes}</span>}
          </div>
        );
      },
    },
    {
      key: 'kB2b',
      header: 'Listino B2B',
      align: 'center',
      render: (rule) => <MultiplierPill k={rule.kB2b} />,
    },
    {
      key: 'kLve',
      header: 'Listino LVE',
      align: 'center',
      render: (rule) => <MultiplierPill k={rule.kLve} />,
    },
    {
      key: 'kArc',
      header: 'ARC (IVA incl.)',
      align: 'center',
      render: (rule) => {
        const arc = rule.kArc ?? Number((rule.kLve * 1.22).toFixed(2));
        return <MultiplierPill k={arc} showPercent={false} />;
      },
    },
    {
      key: 'kSrap',
      header: 'SRAP',
      align: 'center',
      render: (rule) => <MultiplierPill k={rule.kSrap} />,
    },
    {
      key: 'priority',
      header: 'Priorità',
      align: 'center',
      render: (rule) => (
        <div className="ui-row-wrap" style={{ justifyContent: 'center' }}>
          <span className="ui-mono ui-text-muted-xs">P{rule.priority}</span>
          <Badge variant={rule.isActive ? 'success' : 'neutral'} size="sm">
            {rule.isActive ? 'Attiva' : 'Spenta'}
          </Badge>
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Azioni',
      align: 'right',
      stickyRight: true,
      render: (rule) => (
        <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
          <Button
            variant="secondary"
            size="sm"
            icon={<Edit2 size={13} />}
            disabled={!canWrite}
            onClick={() => openEditRuleModal(rule)}
          >
            Modifica
          </Button>
          {rule.scopeType !== 'GLOBAL_DEFAULT' && (
            <Button
              variant="danger"
              size="sm"
              icon={<Trash2 size={13} />}
              disabled={!canWrite}
              onClick={() => handleDeleteRule(rule)}
            />
          )}
        </div>
      ),
    },
  ];

  const simRowsFiltered = useMemo(() => {
    const rows = simResult?.rows || [];
    if (simModeFilter === 'SKIP_HIGHER') {
      return rows.filter(
        (r) =>
          (extractActionString(r.priceActions?.B2B) || r.status) === 'SKIP_HIGHER_EXISTING'
      );
    }
    return rows;
  }, [simResult?.rows, simModeFilter]);

  const simColumns: DataTableColumn<SimulatedCatalogRow>[] = [
    {
      key: 'sku',
      header: 'SKU / Articolo',
      render: (row) => {
        const path = [row.groupCode, row.familyCode, row.categoryCode].filter(Boolean).join(' > ');
        return (
          <div className="ui-stack-sm">
            <div className="ui-row-wrap">
              <span className="ui-mono ui-text-strong-sm">{row.sku}</span>
              {row.elmarkCode && row.elmarkCode !== row.sku && (
                <Badge variant="neutral" size="sm" className="ui-mono">
                  ELM: {row.elmarkCode}
                </Badge>
              )}
              {path && (
                <Badge variant="primary" size="sm" className="ui-mono">
                  {path}
                </Badge>
              )}
            </div>
            <span className="ui-text-muted-xs">{row.title || row.name || '—'}</span>
          </div>
        );
      },
    },
    {
      key: 'cost',
      header: 'Costo Netto',
      align: 'right',
      render: (row) => (
        <span className="ui-mono ui-text-strong-sm">{formatEuroPrice(row.effectiveCost)}</span>
      ),
    },
    {
      key: 'rule',
      header: 'Regola Applicata',
      render: (row) => (
        <div className="ui-stack-sm">
          <div className="ui-row-wrap">
            {row.ruleApplied?.scopeType && (
              <RuleScopeBadge scopeType={row.ruleApplied.scopeType} />
            )}
            <MultiplierPill k={row.ruleApplied?.kB2b} />
          </div>
          <span className="ui-text-muted-xs">{row.ruleApplied?.name || 'Default'}</span>
        </div>
      ),
    },
    {
      key: 'b2b',
      header: 'B2B (Attuale → Finale)',
      align: 'right',
      render: (row) => (
        <PriceComparisonCell
          existingPrice={row.existingPrices?.B2B}
          calculatedPrice={row.calculatedPrices?.B2B}
          finalPrice={row.finalPrices?.B2B}
          action={extractActionString(row.priceActions?.B2B) || row.status}
          multiplierK={row.ruleApplied?.kB2b}
        />
      ),
    },
    {
      key: 'lve',
      header: 'LVE (Attuale → Finale)',
      align: 'right',
      render: (row) => (
        <PriceComparisonCell
          existingPrice={row.existingPrices?.LVE}
          calculatedPrice={row.calculatedPrices?.LVE}
          finalPrice={row.finalPrices?.LVE}
          action={extractActionString(row.priceActions?.LVE)}
          multiplierK={row.ruleApplied?.kLve}
        />
      ),
    },
    {
      key: 'status',
      header: 'Valutazione Regola Solo al Rialzo & Guardrail',
      render: (row) => {
        const action =
          row.isLocked
            ? 'LOCKED'
            : extractActionString(row.priceActions?.B2B) || row.status || 'SKIP_HIGHER_EXISTING';
        return (
          <div className="ui-stack-sm">
            <PriceActionBadge action={action} compact={false} />
            {row.anomalies && row.anomalies.length > 0 && (
              <div className="ui-pill-list">
                {row.anomalies.map((an) => (
                  <PriceActionBadge key={an} action={an} compact />
                ))}
              </div>
            )}
          </div>
        );
      },
    },
  ];

  const isDryRun = overview?.dryRunMode !== false;

  return (
    <div className="ui-stack-lg">
      {/* KPI Overview */}
      <KpiGrid>
        <StatCard
          title="Regole Attive nel Registro"
          value={overview?.activeRulesCount ?? overview?.totalRules ?? rules.length}
          icon={<Layers size={20} />}
        />
        <StatCard
          title="Categorie Rincaro (×3,50 / ×3,20)"
          value={
            overview?.higherMarkupRulesCount ??
            rules.filter((r) => r.isActive && r.kB2b > 3.0).length
          }
          icon={<Flame size={20} />}
        />
        <StatCard
          title="SKU con Price Lock"
          value={overview?.lockedSkusCount ?? locks.length}
          icon={<Lock size={20} />}
        />
        <StatCard
          title="Modalità Scrittura ERP"
          value={isDryRun ? 'DRY-RUN ATTIVO' : 'LIVE ERP'}
          icon={<ShieldCheck size={20} />}
        />
        <StatCard
          title="Categorie da Verificare"
          value={overview?.unmappedCategoriesCount ?? unmappedCategories.length}
          icon={<AlertTriangle size={20} />}
        />
      </KpiGrid>

      {/* Unmapped Categories Alert */}
      {unmappedCategories.length > 0 && (
        <AlertBanner
          variant="warning"
          icon={<AlertTriangle size={20} />}
          title={`Rilevate ${unmappedCategories.length} combinazioni categoria Zucchetti coperte solo dal Default Aziendale (× 3,00)`}
          description={
            <div className="ui-pill-list">
              {unmappedCategories.slice(0, 10).map((u, i) => {
                const label = [u.groupCode, u.familyCode, u.categoryCode]
                  .filter(Boolean)
                  .join(' > ');
                const count = u.skuCount ?? u.count ?? 0;
                return (
                  <Button
                    key={`${label}-${i}`}
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      openNewRuleModal({
                        name: `Regola ${label}`,
                        scopeType: u.categoryCode ? 'EXACT_PATH' : 'GROUP_FAMILY',
                        groupCode: u.groupCode || '',
                        familyCode: u.familyCode || '',
                        categoryCode: u.categoryCode || '',
                      })
                    }
                  >
                    + Mappa {label || 'Senza Categoria'} ({count} SKU)
                  </Button>
                );
              })}
            </div>
          }
        />
      )}

      {/* Matrice Interattiva del Registro dei Ricarichi */}
      <AppSection
        title="Registro dei Ricarichi di Archelia OS"
        subtitle="Fonte master aziendale a 5 livelli di priorità: Price Lock SKU → Percorso Esatto → Categoria Omogenea Trasversale → Classe Zucchetti (ARCODRIC) → Gruppo/Famiglia/Default."
        icon={<Layers size={18} />}
        badge={
          <Badge variant="primary" size="sm">
            {filteredRules.length} Regole
          </Badge>
        }
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<Lock size={14} />}
              onClick={() => setLockModalOpen(true)}
            >
              Price Lock SKU ({locks.length})
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<RotateCcw size={14} />}
              disabled={!canWrite || reseeding}
              onClick={handleReseedOfficialRules}
            >
              {reseeding ? 'Ripristino...' : 'Ripristina Regole Ufficiali'}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Plus size={14} />}
              disabled={!canWrite}
              onClick={() => openNewRuleModal()}
            >
              Nuova Regola
            </Button>
          </>
        }
      >
        <div className="ui-stack-md">
          <div className="ui-filter-toolbar">
            <SegmentedControl
              value={scopeFilter}
              onChange={setScopeFilter}
              options={[
                { value: 'ALL', label: `Tutte (${rules.length})` },
                {
                  value: 'HIGHER_B2B',
                  label: '🔥 Rincari B2B (×3,50 / ×3,20)',
                },
                { value: 'EXACT_PATH', label: '🎯 Percorso Esatto' },
                { value: 'CATEGORY_CODE', label: '🧩 Cat. Trasversale' },
                { value: 'GROUP_FAMILY', label: '📂 Gruppo/Famiglia' },
                { value: 'GROUP', label: '🌐 Gruppo' },
              ]}
            />
            <div style={{ minWidth: 260 }}>
              <TextInput
                placeholder="Filtra per codice (CA, CTAC, PLA, PL...)"
                leftIcon={<Search size={15} />}
                value={ruleSearch}
                onChange={(e) => setRuleSearch(e.target.value)}
                fullWidth
              />
            </div>
          </div>

          <DataTable
            columns={ruleColumns}
            data={filteredRules}
            rowKey={(r) => r.id}
            maxHeight={420}
            getRowTone={(r) => (!r.isActive ? 'muted' : r.kB2b >= 3.45 ? 'warning' : 'default')}
            emptyTitle="Nessuna regola trovata per questo filtro"
            emptySubtitle="Usa 'Ripristina Regole Ufficiali' per caricare la matrice approvata."
          />
        </div>
      </AppSection>

      {/* Simulatore Live Differenze Elmark / Catalogo */}
      <AppSection
        title="Simulatore Live Differenze Elmark & Catalogo Zucchetti"
        subtitle="Simula il ricalcolo listini applicando la Regola Tassativa Sezione 2.3: se il Listino Esistente è già più alto o uguale al Prezzo Calcolato non viene mai toccato."
        icon={<Sparkles size={18} />}
        badge={
          simResult ? (
            <Badge variant="success" size="sm">
              {simResult.summary.totalEvaluated.toLocaleString('it-IT')} valutati
            </Badge>
          ) : undefined
        }
        actions={
          <Button
            variant="primary"
            size="sm"
            icon={<Play size={14} />}
            disabled={simLoading}
            onClick={() => handleRunSimulation()}
          >
            {simLoading ? 'Simulazione in corso...' : 'Esegui Simulazione Live'}
          </Button>
        }
      >
        <div className="ui-stack-md">
          <div className="ui-filter-toolbar">
            <div className="ui-filter-toolbar-group">
              <FieldBlock label="Ricerca SKU / Descrizione" grow>
                <TextInput
                  placeholder="Es. 95CAN, canalina, plafoniera..."
                  leftIcon={<Search size={15} />}
                  value={simSearch}
                  onChange={(e) => setSimSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleRunSimulation();
                  }}
                  fullWidth
                />
              </FieldBlock>
              <FieldBlock label="Gruppo Merceologico">
                <Select
                  options={groupOptions}
                  value={simGroup}
                  onChange={(e) => setSimGroup(e.target.value)}
                />
              </FieldBlock>
              <FieldBlock label="Categoria Omogenea">
                <Select
                  options={categoryOptions}
                  value={simCategory}
                  onChange={(e) => setSimCategory(e.target.value)}
                />
              </FieldBlock>
            </div>

            <SegmentedControl
              value={simModeFilter}
              onChange={(val) => {
                setSimModeFilter(val);
                handleRunSimulation(val);
              }}
              options={[
                { value: 'ALL', label: 'Tutti' },
                { value: 'UPGRADES', label: '⬆️ Solo Da Aggiornare' },
                { value: 'SKIP_HIGHER', label: '✅ Già più alti (Protetti)' },
                { value: 'ANOMALIES', label: '⚠️ Quarantena / Anomalie' },
              ]}
            />
          </div>

          {simResult && (
            <div className="ui-row-between">
              <div className="ui-pill-list">
                <Badge variant="success" size="md">
                  ✅ Già più alti protetti: {simResult.summary.skipHigherExistingCount}
                </Badge>
                <Badge variant="primary" size="md">
                  ⬆️ Da aggiornare: {simResult.summary.updateCount}
                </Badge>
                <Badge variant="primary" size="md">
                  🆕 Nuovi inserimenti: {simResult.summary.insertCount}
                </Badge>
                <Badge variant="warning" size="md">
                  ⚠️ Quarantena (+20%): {simResult.summary.quarantineCount}
                </Badge>
                <Badge variant="danger" size="md">
                  🛑 Sottocosto bloccati: {simResult.summary.blockedUndercostCount}
                </Badge>
              </div>

              <div className="ui-row-wrap">
                <Switch
                  checked={syncArcodric}
                  onChange={setSyncArcodric}
                  label="Allinea ARCODRIC"
                />
                <Switch
                  checked={approveQuarantine}
                  onChange={setApproveQuarantine}
                  label="Approva sbalzi >20%"
                />
                <Switch
                  checked={targetSandbox}
                  onChange={setTargetSandbox}
                  label="Sandbox ahrweb_test"
                />
                <Button
                  variant="success"
                  size="sm"
                  icon={<CheckCircle2 size={14} />}
                  disabled={!canWrite || applyingSim || selectedSimSkus.size === 0}
                  onClick={handleApplySelectedSimulation}
                >
                  {applyingSim
                    ? 'Accodamento...'
                    : `Accoda Selezionati (${selectedSimSkus.size})`}
                </Button>
              </div>
            </div>
          )}

          <DataTable
            columns={simColumns}
            data={simRowsFiltered}
            rowKey={(r) => r.sku}
            loading={simLoading}
            loadingText="Confronto live costi acquisto vs listini attivi Zucchetti..."
            selectable
            selectedKeys={selectedSimSkus}
            isRowSelectable={(r) => !r.isLocked}
            onToggleRow={(key, _row, checked) => {
              setSelectedSimSkus((prev) => {
                const next = new Set(prev);
                if (checked) next.add(key);
                else next.delete(key);
                return next;
              });
            }}
            onToggleAll={(checked, rows) => {
              if (!checked) {
                setSelectedSimSkus(new Set());
              } else {
                setSelectedSimSkus(new Set(rows.map((r) => r.sku)));
              }
            }}
            getRowTone={(row) => {
              const act = extractActionString(row.priceActions?.B2B) || row.status;
              if (act === 'BLOCKED_UNDERCOST') return 'danger';
              if (act === 'QUARANTINE_JUMP') return 'warning';
              if (act === 'SKIP_HIGHER_EXISTING') return 'success';
              return 'default';
            }}
            maxHeight={460}
            emptyIcon={<Sparkles size={32} />}
            emptyTitle="Avvia la simulazione per confrontare il catalogo"
            emptySubtitle="Premi 'Esegui Simulazione Live' per verificare costi netti, moltiplicatori K e prezzi protetti dalla Regola Solo al Rialzo."
          />
        </div>
      </AppSection>

      {/* Modal Creazione/Modifica Regola */}
      <Modal
        isOpen={ruleModalOpen}
        onClose={() => setRuleModalOpen(false)}
        title={ruleForm.id ? 'Modifica Regola di Ricarico' : 'Nuova Regola nel Registro Ricarichi'}
        size="lg"
        footer={
          <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setRuleModalOpen(false)}>
              Annulla
            </Button>
            <Button variant="primary" disabled={savingRule} onClick={handleSaveRule}>
              {savingRule ? 'Salvataggio...' : 'Salva Regola'}
            </Button>
          </div>
        }
      >
        <div className="ui-stack-md">
          <div className="ui-form-grid-2">
            <FieldBlock label="Nome Regola">
              <TextInput
                placeholder="Es. Rincaro Canaline CA (Cl. 250)"
                value={ruleForm.name}
                onChange={(e) => setRuleForm({ ...ruleForm, name: e.target.value })}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Ambito Gerarchico (Scope)">
              <Select
                value={ruleForm.scopeType}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, scopeType: e.target.value as RuleScopeType })
                }
                options={[
                  {
                    value: 'EXACT_PATH',
                    label: '🎯 EXACT_PATH (Gruppo + Famiglia + Categoria)',
                  },
                  {
                    value: 'CATEGORY_CODE',
                    label: '🧩 CATEGORY_CODE (Categoria Trasversale)',
                  },
                  { value: 'GROUP_FAMILY', label: '📂 GROUP_FAMILY (Gruppo + Famiglia)' },
                  { value: 'GROUP', label: '🌐 GROUP (Intero Gruppo)' },
                  { value: 'GLOBAL_DEFAULT', label: '⚙️ GLOBAL_DEFAULT (Default Aziendale)' },
                ]}
              />
            </FieldBlock>
          </div>

          <div className="ui-form-grid-4">
            <FieldBlock label="Gruppo (es. IL, EL)">
              <TextInput
                placeholder="Opzionale"
                value={ruleForm.groupCode}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, groupCode: e.target.value.toUpperCase() })
                }
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Famiglia (es. ILI, CT)">
              <TextInput
                placeholder="Opzionale"
                value={ruleForm.familyCode}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, familyCode: e.target.value.toUpperCase() })
                }
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Cat. Omogenea (es. CA, PLA)">
              <TextInput
                placeholder="Es. CA"
                value={ruleForm.categoryCode}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, categoryCode: e.target.value.toUpperCase() })
                }
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Classe Zucchetti (ARCODRIC)">
              <TextInput
                placeholder="Es. 250, 220, 200"
                value={ruleForm.zucchettiClassCode}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, zucchettiClassCode: e.target.value })
                }
                fullWidth
              />
            </FieldBlock>
          </div>

          <div className="ui-form-grid-4">
            <FieldBlock label="Moltiplicatore K B2B">
              <TextInput
                type="number"
                step="0.05"
                value={ruleForm.kB2b}
                onChange={(e) => setRuleForm({ ...ruleForm, kB2b: e.target.value })}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Moltiplicatore K LVE">
              <TextInput
                type="number"
                step="0.05"
                value={ruleForm.kLve}
                onChange={(e) => setRuleForm({ ...ruleForm, kLve: e.target.value })}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Moltiplicatore K SRAP">
              <TextInput
                type="number"
                step="0.05"
                value={ruleForm.kSrap}
                onChange={(e) => setRuleForm({ ...ruleForm, kSrap: e.target.value })}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Margine Min. B2B (0.10 = 10%)">
              <TextInput
                type="number"
                step="0.01"
                value={ruleForm.minNetMarginB2b}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, minNetMarginB2b: e.target.value })
                }
                fullWidth
              />
            </FieldBlock>
          </div>

          <div className="ui-form-grid-3">
            <FieldBlock label="Marca (Filtro opzionale)">
              <TextInput
                placeholder="Tutte le marche"
                value={ruleForm.brandCode}
                onChange={(e) => setRuleForm({ ...ruleForm, brandCode: e.target.value })}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Priorità (più alto vince)">
              <TextInput
                type="number"
                value={ruleForm.priority}
                onChange={(e) => setRuleForm({ ...ruleForm, priority: e.target.value })}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Stato Regola">
              <div style={{ paddingTop: 8 }}>
                <Switch
                  checked={ruleForm.isActive}
                  onChange={(val) => setRuleForm({ ...ruleForm, isActive: val })}
                  label={ruleForm.isActive ? 'Regola Attiva' : 'Regola Disattivata'}
                />
              </div>
            </FieldBlock>
          </div>

          <FieldBlock label="Note Operative">
            <TextInput
              placeholder="Note interne sul criterio di ricarico..."
              value={ruleForm.notes}
              onChange={(e) => setRuleForm({ ...ruleForm, notes: e.target.value })}
              fullWidth
            />
          </FieldBlock>
        </div>
      </Modal>

      {/* Modal Gestione Price Lock SKU */}
      <Modal
        isOpen={lockModalOpen}
        onClose={() => setLockModalOpen(false)}
        title="Gestione Blocco Manuale Prezzi per SKU (Price Lock)"
        size="lg"
      >
        <div className="ui-stack-md">
          <AlertBanner
            variant="info"
            icon={<Lock size={18} />}
            title="Priorità Livello 1 Assoluta"
            description="Gli SKU con Price Lock attivo non vengono mai modificati né dai feed automatici Elmark né dal caricamento di bolle/fatture fornitori."
          />

          {canWrite && (
            <div className="ui-stack-sm">
              <div className="ui-form-grid-2">
                <FieldBlock label="SKU Articolo Zucchetti">
                  <TextInput
                    placeholder="Es. E123.95CAN25..."
                    value={lockSkuInput}
                    onChange={(e) => setLockSkuInput(e.target.value)}
                    fullWidth
                  />
                </FieldBlock>
                <FieldBlock label="Motivazione Blocco">
                  <TextInput
                    placeholder="Es. Articolo civetta / accordo quadro"
                    value={lockReasonInput}
                    onChange={(e) => setLockReasonInput(e.target.value)}
                    fullWidth
                  />
                </FieldBlock>
              </div>
              <div className="ui-row-between">
                <div className="ui-row-wrap">
                  {(['B2B', 'LVE', 'ARC', 'VAELK'] as const).map((code) => (
                    <Switch
                      key={code}
                      checked={Boolean(lockListsState[code])}
                      onChange={(checked) =>
                        setLockListsState((prev) => ({ ...prev, [code]: checked }))
                      }
                      label={`Blocca ${code}`}
                    />
                  ))}
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Lock size={14} />}
                  disabled={savingLock}
                  onClick={handleCreatePriceLock}
                >
                  {savingLock ? 'Blocco...' : 'Aggiungi Price Lock'}
                </Button>
              </div>
            </div>
          )}

          <DataTable
            columns={[
              {
                key: 'sku',
                header: 'SKU Bloccato',
                render: (l) => <span className="ui-mono ui-text-strong-sm">{l.sku}</span>,
              },
              {
                key: 'lists',
                header: 'Listini Protetti',
                render: (l) => (
                  <div className="ui-pill-list">
                    {(l.lockedLists || []).map((lst) => (
                      <Badge key={lst} variant="primary" size="sm">
                        {lst}
                      </Badge>
                    ))}
                  </div>
                ),
              },
              {
                key: 'reason',
                header: 'Motivazione',
                render: (l) => <span className="ui-text-muted-xs">{l.reason || '—'}</span>,
              },
              {
                key: 'actions',
                header: 'Sblocca',
                align: 'right',
                render: (l) => (
                  <Button
                    variant="danger"
                    size="sm"
                    icon={<Unlock size={13} />}
                    disabled={!canWrite}
                    onClick={() => handleRemovePriceLock(l.sku)}
                  >
                    Sblocca
                  </Button>
                ),
              },
            ]}
            data={locks}
            rowKey={(l) => l.id || l.sku}
            maxHeight={300}
            emptyTitle="Nessuno SKU bloccato manualmente"
          />
        </div>
      </Modal>
    </div>
  );
}
