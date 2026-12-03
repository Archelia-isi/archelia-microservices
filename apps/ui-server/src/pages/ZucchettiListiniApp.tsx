import { useState, useEffect, useCallback } from 'react';
import {
  Zap,
  UploadCloud,
  Layers,
  Search,
  History,
  RefreshCcw,
  Tags,
  Terminal,
} from 'lucide-react';
import toast from 'react-hot-toast';
import AppSplashScreen from '../components/os/AppSplashScreen';
import StickyHeader from '../components/ui/StickyHeader';
import Tabs from '../components/ui/Tabs';
import Badge from '../components/ui/Badge';
import Button from '../components/ui/Button';
import SegmentedControl from '../components/ui/SegmentedControl';
import AppShell, { AppToolbar } from '../components/ui/AppShell';
import { useWindowStore } from '../store/useWindowStore';
import { canWriteApp } from '../utils/permissions';

import { zucchettiListiniApi } from './zucchetti-listini/api';
import type {
  OverviewResponse,
  RegistryResponse,
  InboundSupplierDocumentItem,
} from './zucchetti-listini/types';
import ElmarkAutopilotTab from './zucchetti-listini/ElmarkAutopilotTab';
import MarkupRegistryCleanTab from './zucchetti-listini/MarkupRegistryCleanTab';
import InboundDocumentsTab from './zucchetti-listini/InboundDocumentsTab';
import CatalogExplorerTab from './zucchetti-listini/CatalogExplorerTab';
import HistoryAndAuditTab from './zucchetti-listini/HistoryAndAuditTab';

export type ZucchettiListiniTabId = 'elmark' | 'documents' | 'registry' | 'catalog';

export default function ZucchettiListiniApp() {
  const canWrite = canWriteApp('zucchetti_listini');
  const openWindow = useWindowStore((s) => s.openWindow);

  const [isAppReady, setIsAppReady] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<ZucchettiListiniTabId>('elmark');
  const [catalogSubView, setCatalogSubView] = useState<string>('SEARCH');
  const [refreshing, setRefreshing] = useState<boolean>(false);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [registry, setRegistry] = useState<RegistryResponse | null>(null);
  const [documents, setDocuments] = useState<InboundSupplierDocumentItem[]>([]);

  const loadCoreData = useCallback(async (showSpinner = false) => {
    if (showSpinner) setRefreshing(true);
    try {
      const [ovRes, regRes, docsRes] = await Promise.allSettled([
        zucchettiListiniApi.getOverview(),
        zucchettiListiniApi.getRegistry(),
        zucchettiListiniApi.listDocuments(),
      ]);

      if (ovRes.status === 'fulfilled') setOverview(ovRes.value);
      if (regRes.status === 'fulfilled') setRegistry(regRes.value);
      if (docsRes.status === 'fulfilled') setDocuments(docsRes.value.documents || []);
    } catch (err: any) {
      toast.error(err.message || 'Errore caricamento Listini & Carichi Zucchetti');
    } finally {
      if (showSpinner) setRefreshing(false);
      setTimeout(() => setIsAppReady(true), 280);
    }
  }, []);

  useEffect(() => {
    loadCoreData(false);
  }, [loadCoreData]);

  const isDryRun = overview?.dryRunMode !== false;

  return (
    <>
      <AppSplashScreen
        isLoading={!isAppReady}
        appName="Listini & Carichi"
        icon={<Tags size={52} color="var(--color-primary)" />}
      />

      <AppShell
        isReady={isAppReady}
        header={
          <StickyHeader paddingY="sm">
            <AppToolbar
              navigation={
                <Tabs
                  activeTab={activeTab}
                  onChange={(id) => setActiveTab(String(id) as ZucchettiListiniTabId)}
                  tabs={[
                    {
                      id: 'elmark',
                      label: 'Elmark Automatico',
                      icon: <Zap size={14} />,
                    },
                    {
                      id: 'documents',
                      label:
                        documents.length > 0
                          ? `Carica Bolla / Fattura (${documents.length})`
                          : 'Carica Bolla / Fattura',
                      icon: <UploadCloud size={14} />,
                    },
                    {
                      id: 'registry',
                      label: 'Registro Ricarichi',
                      icon: <Layers size={14} />,
                    },
                    {
                      id: 'catalog',
                      label: 'Cerca Articolo & Storico',
                      icon: <Search size={14} />,
                    },
                  ]}
                />
              }
              actions={
                <>
                  <Badge variant={isDryRun ? 'warning' : 'success'} size="sm">
                    {isDryRun ? 'Modalità Test (Dry-Run)' : 'Scrittura Zucchetti Attiva'}
                  </Badge>

                  <Button
                    variant="modern"
                    size="sm"
                    icon={<Terminal size={14} />}
                    onClick={() => openWindow('logs')}
                  >
                    Logs
                  </Button>

                  <Button
                    variant="modern"
                    size="sm"
                    icon={<RefreshCcw size={14} />}
                    disabled={refreshing}
                    onClick={() => loadCoreData(true)}
                  >
                    {refreshing ? 'Aggiorno...' : 'Aggiorna'}
                  </Button>
                </>
              }
            />
          </StickyHeader>
        }
      >
        {activeTab === 'elmark' && (
          <ElmarkAutopilotTab
            canWrite={canWrite}
            onJumpToRegistry={() => setActiveTab('registry')}
          />
        )}

        {activeTab === 'documents' && (
          <InboundDocumentsTab
            canWrite={canWrite}
            documents={documents}
            onRefreshAll={() => loadCoreData(false)}
          />
        )}

        {activeTab === 'registry' && (
          <MarkupRegistryCleanTab
            canWrite={canWrite}
            registry={registry}
            onRefreshAll={() => loadCoreData(false)}
          />
        )}

        {activeTab === 'catalog' && (
          <div className="ui-stack-lg">
            <div className="ui-row-between">
              <SegmentedControl
                value={catalogSubView}
                onChange={setCatalogSubView}
                options={[
                  {
                    value: 'SEARCH',
                    label: 'Cerca / Modifica Singolo Articolo',
                    icon: <Search size={14} />,
                  },
                  {
                    value: 'HISTORY',
                    label: 'Storico Aggiornamenti & Bolle',
                    icon: <History size={14} />,
                  },
                ]}
              />
            </div>

            {catalogSubView === 'SEARCH' ? (
              <CatalogExplorerTab canWrite={canWrite} onRefreshAll={() => loadCoreData(false)} />
            ) : (
              <HistoryAndAuditTab />
            )}
          </div>
        )}
      </AppShell>
    </>
  );
}
