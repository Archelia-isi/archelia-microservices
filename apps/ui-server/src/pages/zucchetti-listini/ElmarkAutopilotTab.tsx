import { useState, useEffect, useMemo } from 'react';
import {
  Zap,
  Play,
  Search,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  ArrowUpCircle,
  Clock,
} from 'lucide-react';
import toast from 'react-hot-toast';
import StatCard from '../../components/ui/StatCard';
import Switch from '../../components/ui/Switch';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Select from '../../components/ui/Select';
import TextInput from '../../components/ui/TextInput';
import SegmentedControl from '../../components/ui/SegmentedControl';
import AlertBanner from '../../components/ui/AlertBanner';
import DataTable, { type DataTableColumn } from '../../components/ui/DataTable';
import PriceComparisonCell, {
  PriceActionBadge,
  MultiplierPill,
  formatEuroPrice,
} from '../../components/ui/PriceComparisonCell';
import { AppSection, KpiGrid, FieldBlock } from '../../components/ui/AppShell';
import { zucchettiListiniApi, extractActionString } from './api';
import type { SimulateElmarkResponse, SimulatedCatalogRow } from './types';

interface ElmarkAutopilotTabProps {
  canWrite: boolean;
  onJumpToRegistry: () => void;
}

export default function ElmarkAutopilotTab({
  canWrite,
  onJumpToRegistry,
}: ElmarkAutopilotTabProps) {
  const [autopilotEnabled, setAutopilotEnabled] = useState<boolean>(false);
  const [schedulePreset, setSchedulePreset] = useState<string>('NIGHT_03');
  const [lastRunAt, setLastRunAt] = useState<string | null>(null);
  const [savingAutopilot, setSavingAutopilot] = useState<boolean>(false);
  const [runningNow, setRunningNow] = useState<boolean>(false);

  // Simulazione semplice differenze Elmark
  const [simLoading, setSimLoading] = useState<boolean>(false);
  const [simResult, setSimResult] = useState<SimulateElmarkResponse | null>(null);
  const [viewFilter, setViewFilter] = useState<string>('UPGRADES');
  const [searchText, setSearchText] = useState<string>('');
  const [selectedSkus, setSelectedSkus] = useState<Set<string>>(new Set());
  const [applyingSelected, setApplyingSelected] = useState<boolean>(false);

  useEffect(() => {
    zucchettiListiniApi
      .getElmarkAutopilot()
      .then((res) => {
        setAutopilotEnabled(Boolean(res.enabled));
        setLastRunAt(res.lastRunAt || null);
        if (res.intervalUnit === 'hours' && res.intervalValue <= 6) {
          setSchedulePreset('EVERY_6H');
        } else if (res.intervalUnit === 'hours') {
          setSchedulePreset('EVERY_12H');
        } else {
          setSchedulePreset('NIGHT_03');
        }
      })
      .catch(() => {
        // silenzioso al primo avvio
      });
  }, []);

  const presetToPayload = (preset: string, enabled: boolean) => {
    if (preset === 'EVERY_6H') {
      return { enabled, intervalValue: 6, intervalUnit: 'hours' as const, startTime: '00:00' };
    }
    if (preset === 'EVERY_12H') {
      return { enabled, intervalValue: 12, intervalUnit: 'hours' as const, startTime: '02:00' };
    }
    return { enabled, intervalValue: 1, intervalUnit: 'days' as const, startTime: '03:00' };
  };

  const handleToggleAutopilot = async (nextEnabled: boolean) => {
    setSavingAutopilot(true);
    const prev = autopilotEnabled;
    setAutopilotEnabled(nextEnabled);
    try {
      await zucchettiListiniApi.saveElmarkAutopilot(presetToPayload(schedulePreset, nextEnabled));
      toast.success(
        nextEnabled
          ? 'Aggiornamento automatico prezzi Elmark ATTIVATO'
          : 'Aggiornamento automatico prezzi Elmark DISATTIVATO'
      );
    } catch (err: any) {
      setAutopilotEnabled(prev);
      toast.error(err.message || 'Errore salvataggio impostazione automatica');
    } finally {
      setSavingAutopilot(false);
    }
  };

  const handleChangePreset = async (nextPreset: string) => {
    setSchedulePreset(nextPreset);
    if (!autopilotEnabled) return;
    setSavingAutopilot(true);
    try {
      await zucchettiListiniApi.saveElmarkAutopilot(presetToPayload(nextPreset, autopilotEnabled));
      toast.success('Frequenza aggiornamento automatico salvata');
    } catch (err: any) {
      toast.error(err.message || 'Errore salvataggio frequenza');
    } finally {
      setSavingAutopilot(false);
    }
  };

  const handleRunSimulation = async () => {
    setSimLoading(true);
    try {
      const res = await zucchettiListiniApi.simulateElmark({ limit: 300 });
      setSimResult(res);
      const autoCheck = new Set<string>();
      (res.rows || []).forEach((r) => {
        const act = extractActionString(r.priceActions?.B2B) || r.status;
        if (!r.isLocked && (act === 'UPDATE' || act === 'INSERT')) {
          autoCheck.add(r.sku);
        }
      });
      setSelectedSkus(autoCheck);
      toast.success(
        `Controllati ${res.summary?.totalEvaluated ?? res.rows.length} articoli Elmark`
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore controllo differenze Elmark');
    } finally {
      setSimLoading(false);
    }
  };

  const handleRunNow = async () => {
    setRunningNow(true);
    try {
      const res = await zucchettiListiniApi.runElmarkNow();
      toast.success(res.message || 'Aggiornamento prezzi Elmark avviato');
    } catch (err: any) {
      toast.error(err.message || 'Errore avvio aggiornamento immediato');
    } finally {
      setRunningNow(false);
    }
  };

  const handleApplySelected = async () => {
    if (selectedSkus.size === 0) {
      toast.error('Seleziona almeno un articolo dalla tabella');
      return;
    }
    setApplyingSelected(true);
    try {
      const res = await zucchettiListiniApi.applyElmarkBatch({
        skus: Array.from(selectedSkus),
        approveQuarantine: viewFilter === 'QUARANTINE',
        syncArcodric: true,
      });
      toast.success(
        `Inviati ${res.queuedCount} articoli in coda (${res.dryRunMode ? 'Dry-Run protetto' : 'Live Zucchetti'})`
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore invio aggiornamento');
    } finally {
      setApplyingSelected(false);
    }
  };

  const filteredRows = useMemo(() => {
    const all = simResult?.rows || [];
    return all.filter((r) => {
      const act = r.isLocked
        ? 'LOCKED'
        : extractActionString(r.priceActions?.B2B) || r.status || 'SKIP_HIGHER_EXISTING';
      if (viewFilter === 'UPGRADES' && act !== 'UPDATE' && act !== 'INSERT') return false;
      if (viewFilter === 'SKIP_HIGHER' && act !== 'SKIP_HIGHER_EXISTING') return false;
      if (viewFilter === 'QUARANTINE' && act !== 'QUARANTINE_JUMP') return false;

      if (searchText.trim()) {
        const q = searchText.toLowerCase();
        const hay = `${r.sku} ${r.elmarkCode || ''} ${r.title || ''} ${r.categoryCode || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [simResult?.rows, viewFilter, searchText]);

  const columns: DataTableColumn<SimulatedCatalogRow>[] = [
    {
      key: 'sku',
      header: 'Articolo Elmark',
      render: (row) => (
        <div className="ui-stack-sm">
          <div className="ui-row-wrap">
            <span className="ui-mono ui-text-strong-sm">{row.sku}</span>
            {row.categoryCode && (
              <Badge variant="neutral" size="sm" className="ui-mono">
                Cat. {row.categoryCode}
              </Badge>
            )}
          </div>
          <span className="ui-text-muted-xs">{row.title || row.name || '—'}</span>
        </div>
      ),
    },
    {
      key: 'cost',
      header: 'Costo Acquisto Netto',
      align: 'right',
      render: (row) => (
        <span className="ui-mono ui-text-strong-sm">{formatEuroPrice(row.effectiveCost)}</span>
      ),
    },
    {
      key: 'k',
      header: 'Ricarico Applicato',
      align: 'center',
      render: (row) => <MultiplierPill k={row.ruleApplied?.kB2b ?? 3.0} />,
    },
    {
      key: 'b2b',
      header: 'Prezzo B2B (Attuale → Nuovo)',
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
      key: 'action',
      header: 'Cosa fa il sistema',
      render: (row) => {
        const action = row.isLocked
          ? 'LOCKED'
          : extractActionString(row.priceActions?.B2B) || row.status || 'SKIP_HIGHER_EXISTING';
        return <PriceActionBadge action={action} compact={false} />;
      },
    },
  ];

  const upgradesCount =
    (simResult?.summary?.updateCount ?? 0) + (simResult?.summary?.insertCount ?? 0);
  const protectedCount = simResult?.summary?.skipHigherExistingCount ?? 0;
  const quarantineCount = simResult?.summary?.quarantineCount ?? 0;

  return (
    <div className="ui-stack-lg">
      {/* PANNELLO PRINCIPALE SEMPLICE: ON/OFF AUTOMATICO ELMARK */}
      <AppSection
        title="Aggiornamento Automatico Prezzi Elmark"
        subtitle="Attiva o disattiva l'allineamento automatico dei listini Zucchetti quando cambiano i costi d'acquisto Elmark."
        icon={<Zap size={18} />}
        badge={
          <Badge variant={autopilotEnabled ? 'success' : 'neutral'} size="sm">
            {autopilotEnabled ? 'AUTOMATICO ATTIVO' : 'DISATTIVATO (MANUALE)'}
          </Badge>
        }
        actions={
          <Switch
            checked={autopilotEnabled}
            disabled={!canWrite || savingAutopilot}
            onChange={handleToggleAutopilot}
            label={autopilotEnabled ? 'Attivo' : 'Spento'}
          />
        }
      >
        <div className="ui-stack-md">
          <div className="ui-filter-toolbar">
            <div className="ui-filter-toolbar-group">
              <FieldBlock label="Quando deve girare l'aggiornamento automatico?">
                <Select
                  value={schedulePreset}
                  disabled={!canWrite || savingAutopilot}
                  onChange={(e) => handleChangePreset(e.target.value)}
                  options={[
                    { value: 'NIGHT_03', label: 'Ogni notte alle 03:00 (Consigliato)' },
                    { value: 'EVERY_12H', label: 'Ogni 12 ore (02:00 e 14:00)' },
                    { value: 'EVERY_6H', label: 'Ogni 6 ore' },
                  ]}
                />
              </FieldBlock>

              {lastRunAt && (
                <div className="ui-row-wrap" style={{ paddingBottom: 8 }}>
                  <Clock size={14} />
                  <span className="ui-text-muted-xs">
                    Ultimo controllo: {new Date(lastRunAt).toLocaleString('it-IT')}
                  </span>
                </div>
              )}
            </div>

            <div className="ui-row-wrap">
              <Button
                variant="modern"
                size="sm"
                icon={<Search size={14} />}
                disabled={simLoading}
                onClick={handleRunSimulation}
              >
                {simLoading ? 'Controllo in corso...' : 'Controlla Differenze Prezzi'}
              </Button>

              <Button
                variant="primary"
                size="sm"
                icon={<Play size={14} />}
                disabled={!canWrite || runningNow}
                onClick={handleRunNow}
              >
                {runningNow ? 'Avvio...' : 'Aggiorna Prezzi Elmark Ora'}
              </Button>
            </div>
          </div>

          {/* 3 Regole chiare scritte in italiano semplice */}
          <AlertBanner
            variant="info"
            icon={<ShieldCheck size={20} />}
            title="Regole di sicurezza sempre attive sull'aggiornamento Elmark"
            description="1) Applica i ricarichi del tuo Registro (×3,50 sulle Canaline/Corrugati/Raccordi RK/Tubi LED/Guaine, ×3,20 su Stagne/Pannelli LED, ×3,00 sul resto) · 2) Se il prezzo già presente su Zucchetti è più alto NON viene mai abbassato · 3) Se un prezzo salta di oltre +20% si ferma in Quarantena in attesa di conferma."
            actions={
              <Button variant="modern" size="sm" onClick={onJumpToRegistry}>
                Vedi / Modifica Ricarichi
              </Button>
            }
          />
        </div>
      </AppSection>

      {/* RISULTATO SIMULAZIONE CHIARO E PULITO */}
      {simResult && (
        <>
          <KpiGrid>
            <StatCard
              title="Articoli da Alzare"
              value={upgradesCount}
              icon={<ArrowUpCircle size={20} />}
            />
            <StatCard
              title="Già Più Alti (Non Toccati)"
              value={protectedCount}
              icon={<CheckCircle2 size={20} />}
            />
            <StatCard
              title="In Quarantena (> +20%)"
              value={quarantineCount}
              icon={<AlertTriangle size={20} />}
            />
          </KpiGrid>

          <AppSection
            title="Dettaglio Confronto Prezzi Elmark"
            subtitle="Controlla quali articoli verranno alzati e quali resteranno invariati perché hanno già un listino più alto."
            actions={
              <Button
                variant="primary"
                size="sm"
                icon={<Play size={14} />}
                disabled={!canWrite || applyingSelected || selectedSkus.size === 0}
                onClick={handleApplySelected}
              >
                {applyingSelected
                  ? 'Invio...'
                  : `Conferma Aggiornamento (${selectedSkus.size})`}
              </Button>
            }
          >
            <div className="ui-stack-md">
              <div className="ui-filter-toolbar">
                <SegmentedControl
                  value={viewFilter}
                  onChange={setViewFilter}
                  options={[
                    { value: 'UPGRADES', label: `Da Alzare (${upgradesCount})` },
                    { value: 'SKIP_HIGHER', label: `Già Più Alti — Non Toccati (${protectedCount})` },
                    { value: 'QUARANTINE', label: `Quarantena +20% (${quarantineCount})` },
                    { value: 'ALL', label: 'Tutti' },
                  ]}
                />

                <TextInput
                  placeholder="Cerca codice o articolo..."
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                />
              </div>

              <DataTable
                columns={columns}
                data={filteredRows}
                rowKey={(r) => r.sku}
                selectable
                selectedKeys={selectedSkus}
                onToggleRow={(key, _row, checked) => {
                  setSelectedSkus((prev) => {
                    const next = new Set(prev);
                    if (checked) next.add(key);
                    else next.delete(key);
                    return next;
                  });
                }}
                onToggleAll={(checked, rows) => {
                  setSelectedSkus((prev) => {
                    const next = new Set(prev);
                    rows.forEach((r) => {
                      if (checked) next.add(r.sku);
                      else next.delete(r.sku);
                    });
                    return next;
                  });
                }}
                maxHeight="480px"
                emptyTitle="Nessun articolo in questo filtro"
                emptySubtitle="Cambia filtro sopra (es. 'Già Più Alti' o 'Tutti') per vedere le altre righe."
              />
            </div>
          </AppSection>
        </>
      )}
    </div>
  );
}
