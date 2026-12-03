import { useState } from 'react';
import {
  UploadCloud,
  FileText,
  ShieldAlert,
  PackageCheck,
  Tag,
  Search,
  CheckCircle2,
  Sliders,
  Link2,
  Edit3,
} from 'lucide-react';
import toast from 'react-hot-toast';
import Dropzone from '../../components/ui/Dropzone';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Switch from '../../components/ui/Switch';
import TextInput from '../../components/ui/TextInput';
import Modal from '../../components/ui/Modal';
import DataTable, { type DataTableColumn } from '../../components/ui/DataTable';
import SegmentedControl from '../../components/ui/SegmentedControl';
import AlertBanner from '../../components/ui/AlertBanner';
import InlineEditableCell from '../../components/ui/InlineEditableCell';
import PriceComparisonCell, {
  PriceActionBadge,
  formatEuroPrice,
} from '../../components/ui/PriceComparisonCell';
import { AppSection, FieldBlock } from '../../components/ui/AppShell';
import { zucchettiListiniApi, extractActionString } from './api';
import type {
  AccountingMode,
  CostBasisMode,
  InboundSupplierDocumentItem,
  InboundDocumentRowItem,
  CatalogListItem,
} from './types';

interface InboundDocumentsTabProps {
  canWrite: boolean;
  documents: InboundSupplierDocumentItem[];
  onRefreshAll: () => Promise<void>;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Impossibile leggere il file selezionato'));
    reader.readAsDataURL(file);
  });
}

function formatDiscounts(raw: InboundDocumentRowItem['discountsJson']): string {
  if (!raw || !Array.isArray(raw) || raw.length === 0) return '—';
  return raw
    .map((item) => {
      if (typeof item === 'number') return `-${item}%`;
      const val = item?.pct ?? item?.percent ?? 0;
      return val >= 0 ? `-${val}%` : `+${Math.abs(val)}%`;
    })
    .join(' ');
}

export default function InboundDocumentsTab({
  canWrite,
  documents,
  onRefreshAll,
}: InboundDocumentsTabProps) {
  const [uploading, setUploading] = useState<boolean>(false);
  const [activeDoc, setActiveDoc] = useState<InboundSupplierDocumentItem | null>(null);
  const [antiDoubleLoadAlert, setAntiDoubleLoadAlert] = useState<boolean>(false);
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [confirmingDoc, setConfirmingDoc] = useState<boolean>(false);
  const [approveQuarantine, setApproveQuarantine] = useState<boolean>(false);
  const [targetSandbox, setTargetSandbox] = useState<boolean>(true);

  // Default upload settings (also synced with activeDoc)
  const [accountingMode, setAccountingMode] = useState<AccountingMode>('STOCK_AND_PRICES');
  const [costBasisMode, setCostBasisMode] = useState<CostBasisMode>('LAST_COST');
  const [freightCostInput, setFreightCostInput] = useState<string>('0');
  const [allocateFreightProRata, setAllocateFreightProRata] = useState<boolean>(false);
  const [preserveHistoricalMargin, setPreserveHistoricalMargin] = useState<boolean>(false);

  // Assisted SKU Picker Modal
  const [pickerRow, setPickerRow] = useState<InboundDocumentRowItem | null>(null);
  const [pickerQuery, setPickerQuery] = useState<string>('');
  const [pickerMultiplier, setPickerMultiplier] = useState<string>('1');
  const [pickerLoading, setPickerLoading] = useState<boolean>(false);
  const [pickerResults, setPickerResults] = useState<CatalogListItem[]>([]);

  // Row Manual Price Override Modal
  const [overrideRow, setOverrideRow] = useState<InboundDocumentRowItem | null>(null);
  const [overrideB2b, setOverrideB2b] = useState<string>('');
  const [overrideLve, setOverrideLve] = useState<string>('');
  const [overrideArc, setOverrideArc] = useState<string>('');
  const [forceDowngrade, setForceDowngrade] = useState<boolean>(false);
  const [showAdvancedCostOpts, setShowAdvancedCostOpts] = useState<boolean>(false);

  const hydrateDocState = (doc: InboundSupplierDocumentItem, detectedAntiDouble = false) => {
    setActiveDoc(doc);
    setAccountingMode((doc.accountingMode as AccountingMode) || 'STOCK_AND_PRICES');
    setCostBasisMode((doc.costBasisMode as CostBasisMode) || 'LAST_COST');
    setFreightCostInput(String(doc.freightCost ?? 0));
    setAllocateFreightProRata(Boolean(doc.allocateFreightProRata));
    setPreserveHistoricalMargin(Boolean(doc.preserveHistoricalMargin));
    setAntiDoubleLoadAlert(
      detectedAntiDouble ||
        doc.accountingMode === 'ONLY_PRICES' &&
          ((doc.matchedDdtDocIds && doc.matchedDdtDocIds.length > 0) ||
            doc.docType === 'INVOICE_DEFERRED')
    );
  };

  const handleFilesSelected = async (files: FileList) => {
    const file = files[0];
    if (!file) return;
    if (!canWrite) {
      toast.error('Permessi di scrittura richiesti per caricare documenti');
      return;
    }

    setUploading(true);
    try {
      const contentBase64 = await fileToBase64(file);
      const res = await zucchettiListiniApi.uploadDocument({
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        contentBase64,
        accountingMode,
        freightCost: Number(freightCostInput) || 0,
        allocateFreightProRata,
        costBasisMode,
        preserveHistoricalMargin,
      });

      hydrateDocState(res.document, Boolean(res.antiDoubleLoadDetected));
      if (res.antiDoubleLoadDetected || res.recommendedAccountingMode === 'ONLY_PRICES') {
        toast.success(
          'Fattura Differita rilevata: attivata automaticamente modalità Solo Prezzi (Anti-Doppio Carico)!'
        );
      } else {
        toast.success(
          `Documento ${res.document.docNumber} estratto (${res.document.rows?.length || 0} righe)`
        );
      }
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore estrazione documento fornitore');
    } finally {
      setUploading(false);
    }
  };

  const handleOpenExistingDoc = async (docId: string) => {
    try {
      const res = await zucchettiListiniApi.getDocument(docId);
      hydrateDocState(res.document);
    } catch (err: any) {
      toast.error(err.message || 'Errore apertura documento');
    }
  };

  const handleApplyHeaderSettings = async (
    nextOverrides?: Partial<{
      accountingMode: AccountingMode;
      freightCost: number;
      allocateFreightProRata: boolean;
      costBasisMode: CostBasisMode;
      preserveHistoricalMargin: boolean;
    }>
  ) => {
    if (!activeDoc) return;
    setSavingSettings(true);
    try {
      const payload = {
        accountingMode: nextOverrides?.accountingMode ?? accountingMode,
        freightCost: nextOverrides?.freightCost ?? (Number(freightCostInput) || 0),
        allocateFreightProRata:
          nextOverrides?.allocateFreightProRata ?? allocateFreightProRata,
        costBasisMode: nextOverrides?.costBasisMode ?? costBasisMode,
        preserveHistoricalMargin:
          nextOverrides?.preserveHistoricalMargin ?? preserveHistoricalMargin,
      };
      const res = await zucchettiListiniApi.updateDocumentSettings(activeDoc.id, payload);
      hydrateDocState(res.document, antiDoubleLoadAlert);
      toast.success('Impostazioni contabili aggiornate e righe ricalcolate');
    } catch (err: any) {
      toast.error(err.message || 'Errore ricalcolo testata documento');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleUpdateRowInline = async (
    row: InboundDocumentRowItem,
    patch: {
      zucchettiSku?: string | null;
      packMultiplier?: number;
      manualOverridePricesJson?: Record<string, number> | null;
      forceManualDowngrade?: boolean;
    }
  ) => {
    if (!activeDoc) return;
    try {
      const res = await zucchettiListiniApi.updateDocumentRow(activeDoc.id, row.id, patch);
      setActiveDoc(res.document);
      if (res.supplierMapSaved) {
        toast.success('Abbinamento SKU + Moltiplicatore salvato per sempre in SupplierProductMap');
      } else {
        toast.success(`Riga #${row.lineNumber} ricalcolata`);
      }
    } catch (err: any) {
      toast.error(err.message || 'Errore aggiornamento riga');
    }
  };

  const openSkuPicker = async (row: InboundDocumentRowItem) => {
    setPickerRow(row);
    const q = row.zucchettiSku || row.supplierSku || row.description.slice(0, 24);
    setPickerQuery(q);
    setPickerMultiplier(String(row.packMultiplier ?? 1));
    setPickerLoading(true);
    try {
      const res = await zucchettiListiniApi.searchCatalog({ q, limit: 25 });
      setPickerResults(res.items || []);
    } catch {
      setPickerResults([]);
    } finally {
      setPickerLoading(false);
    }
  };

  const runPickerSearch = async () => {
    setPickerLoading(true);
    try {
      const res = await zucchettiListiniApi.searchCatalog({
        q: pickerQuery.trim(),
        limit: 25,
      });
      setPickerResults(res.items || []);
    } catch (err: any) {
      toast.error(err.message || 'Errore ricerca catalogo');
    } finally {
      setPickerLoading(false);
    }
  };

  const openManualOverrideModal = (row: InboundDocumentRowItem) => {
    setOverrideRow(row);
    const manual = row.manualOverridePricesJson || {};
    const calc = row.calculatedPricesJson || {};
    setOverrideB2b(
      manual.B2B != null ? String(manual.B2B) : calc.B2B != null ? String(calc.B2B) : ''
    );
    setOverrideLve(
      manual.LVE != null ? String(manual.LVE) : calc.LVE != null ? String(calc.LVE) : ''
    );
    setOverrideArc(
      manual.ARC != null ? String(manual.ARC) : calc.ARC != null ? String(calc.ARC) : ''
    );
    setForceDowngrade(Boolean(row.forceManualDowngrade));
  };

  const handleSaveManualOverride = async () => {
    if (!overrideRow) return;
    const manual: Record<string, number> = {};
    if (overrideB2b.trim() && !Number.isNaN(Number(overrideB2b))) {
      manual.B2B = Number(overrideB2b);
    }
    if (overrideLve.trim() && !Number.isNaN(Number(overrideLve))) {
      manual.LVE = Number(overrideLve);
    }
    if (overrideArc.trim() && !Number.isNaN(Number(overrideArc))) {
      manual.ARC = Number(overrideArc);
    }
    await handleUpdateRowInline(overrideRow, {
      manualOverridePricesJson: Object.keys(manual).length > 0 ? manual : null,
      forceManualDowngrade: forceDowngrade,
    });
    setOverrideRow(null);
  };

  const handleConfirmDocument = async () => {
    if (!activeDoc) return;
    setConfirmingDoc(true);
    try {
      const res = await zucchettiListiniApi.confirmDocument(activeDoc.id, {
        approveQuarantine,
        targetSandbox,
      });
      setActiveDoc((prev) =>
        prev
          ? {
              ...prev,
              ...res.document,
              rows: res.document.rows ?? prev.rows,
            }
          : res.document
      );
      toast.success(
        `Documento ${activeDoc.docNumber} inviato a coda ERP (${
          res.dryRunMode ? 'DRY-RUN Sicuro' : 'LIVE'
        })`
      );
      await onRefreshAll();
    } catch (err: any) {
      toast.error(err.message || 'Errore conferma documento');
    } finally {
      setConfirmingDoc(false);
    }
  };

  const docRows = activeDoc?.rows || [];
  const unmatchedCount = docRows.filter((r) => !r.zucchettiSku).length;

  const rowColumns: DataTableColumn<InboundDocumentRowItem>[] = [
    {
      key: 'line',
      header: '#',
      width: 44,
      align: 'center',
      render: (r) => <span className="ui-mono ui-text-muted-xs">{r.lineNumber}</span>,
    },
    {
      key: 'supplier',
      header: 'Articolo in Bolla / Fattura',
      render: (r) => (
        <div className="ui-stack-sm">
          <div className="ui-row-wrap">
            <span className="ui-mono ui-text-strong-sm">{r.supplierSku || 'SENZA-COD'}</span>
            {r.referencedDdtNumber && (
              <Badge variant="warning" size="sm">
                DDT #{r.referencedDdtNumber}
              </Badge>
            )}
          </div>
          <span className="ui-text-muted-xs">{r.description}</span>
        </div>
      ),
    },
    {
      key: 'match',
      header: 'SKU Zucchetti & Multiplo Confezione',
      render: (r) => (
        <div className="ui-stack-sm">
          <div className="ui-row-wrap">
            <InlineEditableCell
              value={r.zucchettiSku || ''}
              placeholder="Abbina SKU..."
              width={130}
              disabled={!canWrite}
              onCommit={(val) =>
                handleUpdateRowInline(r, { zucchettiSku: val || null })
              }
            />
            <Button
              variant="modern"
              size="sm"
              icon={<Link2 size={13} />}
              disabled={!canWrite}
              onClick={() => openSkuPicker(r)}
            >
              Cerca
            </Button>
          </div>
          <div className="ui-row-wrap">
            <InlineEditableCell
              type="number"
              step="0.01"
              min={0.0001}
              prefix="×"
              suffix="pz/conf"
              value={r.packMultiplier ?? 1}
              width={64}
              align="right"
              disabled={!canWrite}
              onCommit={(val) => {
                const mult = Number(val);
                if (mult > 0) handleUpdateRowInline(r, { packMultiplier: mult });
              }}
            />
            <Badge
              variant={
                r.matchConfidence >= 0.99
                  ? 'success'
                  : r.zucchettiSku
                    ? 'primary'
                    : 'danger'
              }
              size="sm"
            >
              {r.matchConfidence >= 0.99
                ? 'Memoria 100%'
                : r.zucchettiSku
                  ? `Match ${Math.round((r.matchConfidence || 0.9) * 100)}%`
                  : 'Da abbinare'}
            </Badge>
          </div>
        </div>
      ),
    },
    {
      key: 'qtyCost',
      header: 'Q.tà Norm. & Sconti → Costo Eff.',
      align: 'right',
      render: (r) => (
        <div className="ui-stack-sm" style={{ alignItems: 'flex-end' }}>
          <span className="ui-mono ui-text-strong-sm">
            {formatEuroPrice(r.effectiveUnitCost, 4)} / {r.unitRaw || 'PZ'}
          </span>
          <span className="ui-text-muted-xs ui-mono">
            Q.tà: {r.quantityNormalized} (Lordo {formatEuroPrice(r.unitPriceGross)}{' '}
            {formatDiscounts(r.discountsJson)})
          </span>
          {r.allocatedFreightUnit > 0 && (
            <span className="ui-text-muted-xs">
              + Trasp. {formatEuroPrice(r.allocatedFreightUnit, 4)}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'b2b',
      header: 'Listino B2B',
      align: 'right',
      render: (r) => {
        if (accountingMode === 'ONLY_STOCK_PR') {
          return <Badge variant="neutral">Non toccato (Solo PR)</Badge>;
        }
        const act = extractActionString(r.priceActionsJson?.B2B);
        return (
          <PriceComparisonCell
            existingPrice={r.existingPricesJson?.B2B}
            calculatedPrice={
              r.manualOverridePricesJson?.B2B ?? r.calculatedPricesJson?.B2B
            }
            finalPrice={r.priceActionsJson?.B2B?.finalPrice}
            action={act}
            showBadge
            compactBadge
          />
        );
      },
    },
    {
      key: 'lve',
      header: 'Listino LVE',
      align: 'right',
      render: (r) => {
        if (accountingMode === 'ONLY_STOCK_PR') {
          return <Badge variant="neutral">Non toccato</Badge>;
        }
        const act = extractActionString(r.priceActionsJson?.LVE);
        return (
          <PriceComparisonCell
            existingPrice={r.existingPricesJson?.LVE}
            calculatedPrice={
              r.manualOverridePricesJson?.LVE ?? r.calculatedPricesJson?.LVE
            }
            finalPrice={r.priceActionsJson?.LVE?.finalPrice}
            action={act}
          />
        );
      },
    },
    {
      key: 'arc',
      header: 'Listino ARC',
      align: 'right',
      render: (r) => {
        if (accountingMode === 'ONLY_STOCK_PR') {
          return <Badge variant="neutral">Non toccato</Badge>;
        }
        const act = extractActionString(r.priceActionsJson?.ARC);
        return (
          <PriceComparisonCell
            existingPrice={r.existingPricesJson?.ARC}
            calculatedPrice={
              r.manualOverridePricesJson?.ARC ?? r.calculatedPricesJson?.ARC
            }
            finalPrice={r.priceActionsJson?.ARC?.finalPrice}
            action={act}
          />
        );
      },
    },
    {
      key: 'actions',
      header: 'Forza / Stato',
      align: 'right',
      stickyRight: true,
      render: (r) => {
        const mainAct = extractActionString(r.priceActionsJson?.B2B) || r.rowStatus;
        return (
          <div className="ui-stack-sm" style={{ alignItems: 'flex-end' }}>
            <PriceActionBadge action={mainAct} compact />
            <Button
              variant="modern"
              size="sm"
              icon={<Edit3 size={12} />}
              disabled={!canWrite || accountingMode === 'ONLY_STOCK_PR'}
              onClick={() => openManualOverrideModal(r)}
            >
              Prezzo Manuale
            </Button>
          </div>
        );
      },
    },
  ];

  return (
    <div className="ui-stack-lg">
      {/* Sezione 1: Upload Universale + 3 Modalità Contabili Anti-Doppio Carico */}
      <AppSection
        title="Caricamento Universale Bolla DDT o Fattura Fornitore (SDI XML / P7M / PDF / Foto)"
        subtitle="Estrazione deterministica al 100% su FatturaPA XML/P7M oppure lettura intelligente Gemini Vision per DDT cartacei e PDF fornitori."
        icon={<UploadCloud size={18} />}
        actions={
          documents.length > 0 ? (
            <div className="ui-row-wrap">
              <span className="ui-text-muted-xs">Ultimi caricati:</span>
              {documents.slice(0, 4).map((d) => (
                <Button
                  key={d.id}
                  variant={activeDoc?.id === d.id ? 'primary' : 'secondary'}
                  size="sm"
                  icon={<FileText size={13} />}
                  onClick={() => handleOpenExistingDoc(d.id)}
                >
                  {d.supplierName?.slice(0, 14) || d.supplierVat} #{d.docNumber}
                </Button>
              ))}
            </div>
          ) : undefined
        }
      >
        <div className="ui-stack-md">
          <SegmentedControl
            variant="cards"
            value={accountingMode}
            onChange={(val) => {
              const next = val as AccountingMode;
              setAccountingMode(next);
              if (activeDoc) {
                handleApplyHeaderSettings({ accountingMode: next });
              }
            }}
            options={[
              {
                value: 'STOCK_AND_PRICES',
                label: '1. Giacenza PR + Aggiornamento Prezzi',
                icon: <PackageCheck size={16} />,
                badge: <Badge variant="primary">CAR + Prezzi</Badge>,
                description:
                  'Fattura accompagnatoria o DDT già prezzato: carica i pezzi fisici su magazzino fiscale PR e aggiorna i listini solo al rialzo.',
              },
              {
                value: 'ONLY_STOCK_PR',
                label: '2. Solo Giacenza PR (DDT senza prezzi)',
                icon: <FileText size={16} />,
                badge: <Badge variant="neutral">Solo CAR su PR</Badge>,
                description:
                  'Carica subito la merce fisica entrata su PR e memorizza il numero DDT per bloccare il doppio carico all’arrivo della fattura.',
              },
              {
                value: 'ONLY_PRICES',
                label: '3. Solo Prezzi — Fattura Differita',
                icon: <Tag size={16} />,
                tone: 'warning',
                badge: <Badge variant="warning">Anti-Doppio Carico</Badge>,
                description:
                  'Fattura Differita (TD24) di DDT già caricato: NON ricarica una seconda volta le quantità su PR e aggiorna esclusivamente costi e listini.',
              },
            ]}
          />

          <Dropzone
            icon={<UploadCloud size={34} />}
            title={
              uploading
                ? 'Estrazione righe, sconti in cascata e riconciliazione SKU in corso...'
                : 'Trascina qui XML FatturaPA (.xml / .p7m), PDF o Foto Bolla DDT'
            }
            subtitle="Supporta sconti multipli in cascata, rilevamento automatico <DatiDDT> su TD24 e memoria storica codici fornitore"
            accept=".xml,.p7m,.pdf,image/*"
            onFilesSelected={handleFilesSelected}
          />

          <div className="ui-row-between">
            <span className="ui-text-muted-xs">
              Calcolo predefinito: Ultimo Costo Fattura con regola &quot;Se il listino esistente è più alto non toccare&quot;.
            </span>
            <Button
              variant="modern"
              size="sm"
              icon={<Sliders size={13} />}
              onClick={() => setShowAdvancedCostOpts((v) => !v)}
            >
              {showAdvancedCostOpts ? 'Nascondi Opzioni Avanzate' : 'Opzioni Avanzate Costo & Trasporto'}
            </Button>
          </div>

          {/* Opzioni Costo Base, Trasporto Pro-Quota e Margine Storico (apribili a richiesta) */}
          {showAdvancedCostOpts && (
            <div className="ui-filter-toolbar">
              <div className="ui-filter-toolbar-group">
                <FieldBlock label="Base di Calcolo Costo">
                  <SegmentedControl
                    value={costBasisMode}
                    onChange={(val) => {
                      const next = val as CostBasisMode;
                      setCostBasisMode(next);
                      if (activeDoc) handleApplyHeaderSettings({ costBasisMode: next });
                    }}
                    options={[
                      { value: 'LAST_COST', label: 'Ultimo Costo Fattura (Consigliato)' },
                      { value: 'WEIGHTED_AVG', label: 'Costo Medio Ponderato con PR' },
                    ]}
                  />
                </FieldBlock>

                <FieldBlock label="Spese Trasporto / Imballo (€)">
                  <TextInput
                    type="number"
                    step="0.01"
                    value={freightCostInput}
                    onChange={(e) => setFreightCostInput(e.target.value)}
                    onBlur={() => {
                      if (activeDoc) {
                        handleApplyHeaderSettings({
                          freightCost: Number(freightCostInput) || 0,
                        });
                      }
                    }}
                  />
                </FieldBlock>
              </div>

              <div className="ui-row-wrap">
                <Switch
                  checked={allocateFreightProRata}
                  onChange={(checked) => {
                    setAllocateFreightProRata(checked);
                    if (activeDoc) {
                      handleApplyHeaderSettings({ allocateFreightProRata: checked });
                    }
                  }}
                  label="Ripartisci trasporto pro-quota"
                />
                <Switch
                  checked={preserveHistoricalMargin}
                  onChange={(checked) => {
                    setPreserveHistoricalMargin(checked);
                    if (activeDoc) {
                      handleApplyHeaderSettings({ preserveHistoricalMargin: checked });
                    }
                  }}
                  label="Mantieni margine storico proporzionale"
                />
                {activeDoc && (
                  <Button
                    variant="modern"
                    size="sm"
                    icon={<Sliders size={14} />}
                    disabled={savingSettings}
                    onClick={() => handleApplyHeaderSettings()}
                  >
                    {savingSettings ? 'Ricalcolo...' : 'Ricalcola Documento'}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </AppSection>

      {/* Avviso Automatico Anti-Doppio Carico DDT */}
      {activeDoc &&
        (antiDoubleLoadAlert ||
          (activeDoc.referencedDdtNumbers && activeDoc.referencedDdtNumbers.length > 0)) && (
          <AlertBanner
            variant={accountingMode === 'ONLY_PRICES' ? 'success' : 'warning'}
            icon={<ShieldAlert size={20} />}
            title={
              accountingMode === 'ONLY_PRICES'
                ? `Scudo Anti-Doppio Carico Attivo — Riferimenti DDT rilevati (${
                    activeDoc.referencedDdtNumbers?.join(', ') || 'TD24'
                  })`
                : `Attenzione: il documento cita i DDT [${activeDoc.referencedDdtNumbers?.join(
                    ', '
                  )}] — verifica che non siano già stati caricati su PR!`
            }
            description={
              accountingMode === 'ONLY_PRICES'
                ? 'Le quantità fisiche sul magazzino fiscale PR NON verranno raddoppiate: Zucchetti riceverà esclusivamente ADHOC_PREZZI per i listini in aumento.'
                : 'Se avevi già caricato la merce all’arrivo della bolla cartacea, passa subito alla modalità "3. Solo Prezzi — Fattura Differita".'
            }
            actions={
              accountingMode !== 'ONLY_PRICES' ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setAccountingMode('ONLY_PRICES');
                    handleApplyHeaderSettings({ accountingMode: 'ONLY_PRICES' });
                  }}
                >
                  Attiva Solo Prezzi
                </Button>
              ) : undefined
            }
          />
        )}

      {/* Tabella Interattiva di Riconciliazione Righe Documento */}
      {activeDoc && (
        <AppSection
          title={`${activeDoc.supplierName} (P.IVA ${activeDoc.supplierVat}) — Doc. #${activeDoc.docNumber}`}
          subtitle={`Data: ${new Date(activeDoc.docDate).toLocaleDateString(
            'it-IT'
          )} · Imponibile Netto: ${formatEuroPrice(activeDoc.totalNetAmount)} · Fonte: ${
            activeDoc.sourceType
          } · Stato: ${activeDoc.status}`}
          badge={
            <Badge
              variant={unmatchedCount === 0 ? 'success' : 'warning'}
              size="md"
            >
              {unmatchedCount === 0
                ? `Tutte le ${docRows.length} righe abbinate`
                : `${unmatchedCount} righe da abbinare su ${docRows.length}`}
            </Badge>
          }
          actions={
            <div className="ui-row-wrap">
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
                size="md"
                icon={<CheckCircle2 size={15} />}
                disabled={
                  !canWrite ||
                  confirmingDoc ||
                  activeDoc.status === 'QUEUED' ||
                  activeDoc.status === 'APPLIED'
                }
                onClick={handleConfirmDocument}
              >
                {confirmingDoc
                  ? 'Invio in corso...'
                  : activeDoc.status === 'QUEUED'
                    ? 'Già Accodato a ERP'
                    : 'Conferma e Invia a Coda ERP'}
              </Button>
            </div>
          }
        >
          <DataTable
            columns={rowColumns}
            data={docRows}
            rowKey={(r) => r.id}
            maxHeight={520}
            getRowTone={(r) => {
              if (!r.zucchettiSku) return 'warning';
              const act = extractActionString(r.priceActionsJson?.B2B);
              if (act === 'BLOCKED_UNDERCOST') return 'danger';
              if (act === 'SKIP_HIGHER_EXISTING') return 'success';
              return 'default';
            }}
          />
        </AppSection>
      )}

      {/* Modal Ricerca Assistita SKU Zucchetti + Moltiplicatore */}
      <Modal
        isOpen={Boolean(pickerRow)}
        onClose={() => setPickerRow(null)}
        title={`Abbina Articolo Fornitore "${pickerRow?.supplierSku || ''}" al Catalogo Zucchetti`}
        size="lg"
      >
        <div className="ui-stack-md">
          <div className="ui-form-grid-3">
            <FieldBlock label="Cerca nel Catalogo Zucchetti (SKU / EAN / Descrizione)" grow>
              <TextInput
                value={pickerQuery}
                onChange={(e) => setPickerQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') runPickerSearch();
                }}
                leftIcon={<Search size={15} />}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Moltiplicatore Confezione (1 collo bolla = N unità ERP)">
              <TextInput
                type="number"
                step="0.01"
                value={pickerMultiplier}
                onChange={(e) => setPickerMultiplier(e.target.value)}
                fullWidth
              />
            </FieldBlock>
            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <Button variant="primary" icon={<Search size={14} />} onClick={runPickerSearch}>
                Cerca SKU
              </Button>
            </div>
          </div>

          <DataTable
            loading={pickerLoading}
            data={pickerResults}
            rowKey={(item) => item.sku}
            maxHeight={340}
            columns={[
              {
                key: 'sku',
                header: 'SKU Zucchetti',
                render: (item) => (
                  <div className="ui-stack-sm">
                    <span className="ui-mono ui-text-strong-sm">{item.sku}</span>
                    <span className="ui-text-muted-xs">{item.title || item.name}</span>
                  </div>
                ),
              },
              {
                key: 'cat',
                header: 'Tassonomia / UM',
                render: (item) => (
                  <div className="ui-row-wrap">
                    <Badge variant="neutral" size="sm" className="ui-mono">
                      {[item.groupCode, item.familyCode, item.categoryCode]
                        .filter(Boolean)
                        .join(' > ') || '—'}
                    </Badge>
                    {(item.unit || item.um1) && (
                      <Badge variant="primary" size="sm">
                        {item.unit || item.um1}{' '}
                        {(item.unitMultiplier ?? item.armoltip ?? 1) > 1
                          ? `(×${item.unitMultiplier ?? item.armoltip})`
                          : ''}
                      </Badge>
                    )}
                  </div>
                ),
              },
              {
                key: 'b2b',
                header: 'B2B Attuale',
                align: 'right',
                render: (item) => (
                  <span className="ui-mono">
                    {formatEuroPrice(
                      item.prices?.B2B ?? item.priceB2b ?? item.existingPrices?.B2B
                    )}
                  </span>
                ),
              },
              {
                key: 'select',
                header: 'Seleziona',
                align: 'right',
                render: (item) => (
                  <Button
                    variant="success"
                    size="sm"
                    onClick={async () => {
                      if (!pickerRow) return;
                      await handleUpdateRowInline(pickerRow, {
                        zucchettiSku: item.sku,
                        packMultiplier: Number(pickerMultiplier) || 1,
                      });
                      setPickerRow(null);
                    }}
                  >
                    Abbina & Memorizza
                  </Button>
                ),
              },
            ]}
          />
        </div>
      </Modal>

      {/* Modal Forzatura Prezzo Manuale Riga */}
      <Modal
        isOpen={Boolean(overrideRow)}
        onClose={() => setOverrideRow(null)}
        title={`Prezzo Manuale Riga #${overrideRow?.lineNumber ?? ''} (${overrideRow?.zucchettiSku || overrideRow?.supplierSku || ''})`}
        size="md"
        footer={
          <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
            <Button variant="modern" onClick={() => setOverrideRow(null)}>
              Annulla
            </Button>
            <Button variant="primary" onClick={handleSaveManualOverride}>
              Applica Prezzo Riga
            </Button>
          </div>
        }
      >
        <div className="ui-stack-md">
          <div className="ui-form-grid-3">
            <FieldBlock label="Listino B2B (€)">
              <TextInput
                type="number"
                step="0.01"
                value={overrideB2b}
                onChange={(e) => setOverrideB2b(e.target.value)}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Listino LVE (€)">
              <TextInput
                type="number"
                step="0.01"
                value={overrideLve}
                onChange={(e) => setOverrideLve(e.target.value)}
                fullWidth
              />
            </FieldBlock>
            <FieldBlock label="Listino ARC IVA incl. (€)">
              <TextInput
                type="number"
                step="0.01"
                value={overrideArc}
                onChange={(e) => setOverrideArc(e.target.value)}
                fullWidth
              />
            </FieldBlock>
          </div>
          <Switch
            checked={forceDowngrade}
            onChange={setForceDowngrade}
            label="Consenti ribasso manuale volontario sotto il listino esistente (eccezione Sezione 2.3)"
          />
        </div>
      </Modal>
    </div>
  );
}
