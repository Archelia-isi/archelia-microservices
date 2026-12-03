import { useState, useEffect } from 'react';
import {
  History,
  Code2,
  ShieldCheck,
  Activity,
  FileCheck2,
  RefreshCcw,
} from 'lucide-react';
import toast from 'react-hot-toast';
import StatCard from '../../components/ui/StatCard';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Modal from '../../components/ui/Modal';
import DataTable, { type DataTableColumn } from '../../components/ui/DataTable';
import AlertBanner from '../../components/ui/AlertBanner';
import CodeBlockViewer from '../../components/ui/CodeBlockViewer';
import { formatEuroPrice } from '../../components/ui/PriceComparisonCell';
import { AppSection, KpiGrid } from '../../components/ui/AppShell';
import { zucchettiListiniApi } from './api';
import type { HistoryResponse, InboundSupplierDocumentItem } from './types';

export default function HistoryAndAuditTab() {
  const [loading, setLoading] = useState<boolean>(false);
  const [historyData, setHistoryData] = useState<HistoryResponse | null>(null);
  const [xmlModalItem, setXmlModalItem] = useState<{
    title: string;
    serial?: string | null;
    xml: string;
  } | null>(null);

  const loadHistory = async () => {
    setLoading(true);
    try {
      const data = await zucchettiListiniApi.getHistory();
      setHistoryData(data);
    } catch (err: any) {
      toast.error(err.message || 'Errore caricamento storico audit ERP');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadHistory();
  }, []);

  const docs = historyData?.documents || [];
  const priceHistory = historyData?.priceHistory || [];
  const xmlLogs = historyData?.xmlLogs || [];
  const queueCounts = historyData?.queueStatus?.counts || historyData?.queueStatus || {};
  const isDryRun = historyData?.dryRunMode !== false;

  const docColumns: DataTableColumn<InboundSupplierDocumentItem>[] = [
    {
      key: 'date',
      header: 'Data / Ora',
      render: (d) => (
        <span className="ui-mono ui-text-muted-xs">
          {new Date(d.updatedAt || d.createdAt).toLocaleString('it-IT')}
        </span>
      ),
    },
    {
      key: 'doc',
      header: 'Fornitore & Documento',
      render: (d) => (
        <div className="ui-stack-sm">
          <span className="ui-text-strong-sm">
            {d.supplierName} — #{d.docNumber}
          </span>
          <span className="ui-text-muted-xs ui-mono">
            P.IVA {d.supplierVat} · {d.docType} ({d.sourceType})
          </span>
        </div>
      ),
    },
    {
      key: 'mode',
      header: 'Modalità Contabile',
      render: (d) => {
        if (d.accountingMode === 'ONLY_PRICES') {
          return <Badge variant="warning">3. Solo Prezzi (Anti-Doppio Carico)</Badge>;
        }
        if (d.accountingMode === 'ONLY_STOCK_PR') {
          return <Badge variant="neutral">2. Solo Giacenza PR</Badge>;
        }
        return <Badge variant="primary">1. Giacenza PR + Prezzi</Badge>;
      },
    },
    {
      key: 'serial',
      header: 'Seriale ERP (MMSERIAL)',
      render: (d) => (
        <span className="ui-mono ui-text-strong-sm">
          {d.erpSerialNumber || (d.status.includes('DRY_RUN') ? 'DRY-RUN-SIM' : '—')}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Stato Esecuzione',
      render: (d) => {
        const variant =
          d.status === 'APPLIED' || d.status === 'APPLIED_DRY_RUN'
            ? 'success'
            : d.status === 'FAILED'
              ? 'danger'
              : d.status === 'QUEUED'
                ? 'primary'
                : 'neutral';
        return <Badge variant={variant}>{d.status}</Badge>;
      },
    },
    {
      key: 'xml',
      header: 'Tracciato XML V3.6',
      align: 'right',
      stickyRight: true,
      render: (d) => (
        <Button
          variant="secondary"
          size="sm"
          icon={<Code2 size={13} />}
          onClick={() =>
            setXmlModalItem({
              title: `${d.supplierName} #${d.docNumber} (${d.accountingMode})`,
              serial: d.erpSerialNumber,
              xml:
                d.erpXmlLog ||
                `<!-- Documento in stato ${d.status}: tracciato XML generato dal worker all'esecuzione del job -->`,
            })
          }
        >
          Ispeziona XML
        </Button>
      ),
    },
  ];

  return (
    <div className="ui-stack-lg">
      <AlertBanner
        variant={isDryRun ? 'info' : 'warning'}
        icon={<ShieldCheck size={20} />}
        title={
          isDryRun
            ? 'Protezione Ambiente v2-development Attiva (ENABLE_GLOBAL_WRITES=false)'
            : 'Modalità Scrittura Live ERP Attiva (ENABLE_GLOBAL_WRITES=true)'
        }
        description={
          isDryRun
            ? 'Tutti i job generano e validano i tracciati XML reali V3.6 (ADHOC_PREZZI e ADHOC_DOCUMENTI_LOGISTICA) salvandoli nel registro di audit senza alterare Zucchetti di produzione.'
            : 'I job confermati scrivono direttamente sui Business Object REST Zucchetti AHRW V3.6 con mutex Redis sul token Soapserv.'
        }
        actions={
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCcw size={14} />}
            disabled={loading}
            onClick={loadHistory}
          >
            Aggiorna Audit
          </Button>
        }
      />

      <KpiGrid>
        <StatCard
          title="Job in Coda / Attivi"
          value={(queueCounts.waiting ?? 0) + (queueCounts.active ?? 0)}
          icon={<Activity size={20} />}
        />
        <StatCard
          title="Job Completati (BullMQ)"
          value={queueCounts.completed ?? 0}
          icon={<FileCheck2 size={20} />}
        />
        <StatCard
          title="Documenti Elaborati"
          value={docs.length}
          icon={<History size={20} />}
        />
        <StatCard
          title="Variazioni PriceHistory"
          value={priceHistory.length}
          icon={<Code2 size={20} />}
        />
      </KpiGrid>

      {/* Storico Bolle/Fatture & Tracciati XML Zucchetti */}
      <AppSection
        title="Storico Bolle, Fatture & Coda Business Object Zucchetti V3.6"
        subtitle="Ispeziona stato di esecuzione, seriali logistici MMSERIAL e payload XML completi (ADHOC_PREZZI / ADHOC_DOCUMENTI_LOGISTICA)."
        icon={<FileCheck2 size={18} />}
        actions={
          xmlLogs.length > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<Code2 size={14} />}
              onClick={() => {
                const latest = xmlLogs[0];
                setXmlModalItem({
                  title: latest.label || latest.docNumber || 'Ultimo Batch XML',
                  serial: latest.erpSerialNumber,
                  xml: latest.xmlPayload || latest.xml || '',
                });
              }}
            >
              Ultimo XML Batch ({xmlLogs.length})
            </Button>
          ) : undefined
        }
      >
        <DataTable
          columns={docColumns}
          data={docs}
          rowKey={(d) => d.id}
          loading={loading}
          maxHeight={380}
          emptyTitle="Nessun documento fornitore registrato nello storico"
        />
      </AppSection>

      {/* Cronologia PriceHistory */}
      <AppSection
        title="Registro Audit Variazioni Prezzi (PriceHistory)"
        subtitle="Tracciabilità completa di ogni aggiornamento prezzo con vecchio valore, nuovo valore, listino e sorgente."
        icon={<History size={18} />}
      >
        <DataTable
          loading={loading}
          data={priceHistory}
          rowKey={(h) => h.id}
          maxHeight={380}
          emptyTitle="Nessuna variazione di prezzo registrata finora"
          columns={[
            {
              key: 'date',
              header: 'Data / Ora',
              render: (h) => {
                const ts = h.changedAt || h.createdAt;
                return (
                  <span className="ui-mono ui-text-muted-xs">
                    {ts ? new Date(ts).toLocaleString('it-IT') : '—'}
                  </span>
                );
              },
            },
            {
              key: 'sku',
              header: 'SKU / Prodotto',
              render: (h) => (
                <div className="ui-stack-sm">
                  <span className="ui-mono ui-text-strong-sm">
                    {h.sku || h.product?.sku || h.productId || '—'}
                  </span>
                  {(h.title || h.productTitle || h.product?.title) && (
                    <span className="ui-text-muted-xs">
                      {h.title || h.productTitle || h.product?.title}
                    </span>
                  )}
                </div>
              ),
            },
            {
              key: 'list',
              header: 'Listino',
              render: (h) => (
                <Badge variant="primary" size="sm" className="ui-mono">
                  {h.listCode || 'B2B'}
                </Badge>
              ),
            },
            {
              key: 'prices',
              header: 'Vecchio → Nuovo Prezzo',
              align: 'right',
              render: (h) => {
                const oldP = h.oldPrice ?? h.previousPrice;
                const newP = h.newPrice ?? h.price;
                return (
                  <span className="ui-mono ui-text-strong-sm">
                    {formatEuroPrice(oldP)} → {formatEuroPrice(newP)}
                  </span>
                );
              },
            },
            {
              key: 'source',
              header: 'Fonte / Operatore',
              render: (h) => (
                <span className="ui-text-muted-xs">
                  {h.source || h.reason || 'Sync Listini'}{' '}
                  {h.changedBy ? `· ${h.changedBy}` : ''}
                </span>
              ),
            },
          ]}
        />
      </AppSection>

      {/* Modal Ispezione XML Zucchetti V3.6 */}
      <Modal
        isOpen={Boolean(xmlModalItem)}
        onClose={() => setXmlModalItem(null)}
        title={`Ispezione Tracciato XML Zucchetti V3.6 — ${xmlModalItem?.title || ''}`}
        size="xl"
        footer={
          <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setXmlModalItem(null)}>
              Chiudi
            </Button>
          </div>
        }
      >
        <div className="ui-stack-md">
          {xmlModalItem?.serial && (
            <Badge variant="success" size="md" className="ui-mono">
              MMSERIAL ERP: {xmlModalItem.serial}
            </Badge>
          )}
          <CodeBlockViewer
            title="ADHOC_PREZZI / ADHOC_DOCUMENTI_LOGISTICA"
            languageBadge="AHRW REST V3.6"
            code={xmlModalItem?.xml || ''}
            maxHeight={480}
          />
        </div>
      </Modal>
    </div>
  );
}
