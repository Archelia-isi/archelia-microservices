import { useState, useEffect, useCallback } from 'react';
import {
  Layers,
  UploadCloud,
  Search,
  History,
  RefreshCcw,
  Tags,
  RotateCcw,
  Terminal,
  Settings2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import AppSplashScreen from '../components/os/AppSplashScreen';
import StickyHeader from '../components/ui/StickyHeader';
import Tabs from '../components/ui/Tabs';
import Badge from '../components/ui/Badge';
import Button from '../components/ui/Button';
import DropdownMenu from '../components/ui/DropdownMenu';
import AppShell, { AppToolbar } from '../components/ui/AppShell';
import { useWindowStore } from '../store/useWindowStore';
import { canWriteApp } from '../utils/permissions';

import { zucchettiListiniApi } from './zucchetti-listini/api';
import type {
  OverviewResponse,
  RegistryResponse,
  InboundSupplierDocumentItem,
} from './zucchetti-listini/types';
import RegistryAndSimulatorTab from './zucchetti-listini/RegistryAndSimulatorTab';
import InboundDocumentsTab from './zucchetti-listini/InboundDocumentsTab';
import CatalogExplorerTab from './zucchetti-listini/CatalogExplorerTab';
import HistoryAndAuditTab from './zucchetti-listini/HistoryAndAuditTab';

export type ZucchettiListiniTabId = 'registry' | 'documents' | 'catalog' | 'history';

export default function ZucchettiListiniApp() {
  const canWrite = canWriteApp('zucchetti_listini');
  const openWindow = useWindowStore((s) => s.openWindow);

  const [isAppReady, setIsAppReady] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<ZucchettiListiniTabId>('registry');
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
      setTimeout(() => setIsAppReady(true), 320);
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
                      id: 'registry',
                      label: 'Registro Ricarichi & Fornitori',
                      icon: <Layers size={14} />,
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
                      id: 'catalog',
                      label: 'Esplora & Modifica Listini',
                      icon: <Search size={14} />,
                    },
                    {
                      id: 'history',
                      label: 'Storico, Audit & Coda ERP',
                      icon: <History size={14} />,
                    },
                  ]}
                />
              }
              actions={
                <>
                  <Badge variant={isDryRun ? 'warning' : 'success'} size="sm">
                    {isDryRun ? 'DRY-RUN ATTIVO (v2-dev)' : 'LIVE ERP ZUCCHETTI'}
                  </Badge>

                  <DropdownMenu
                    label="Strumenti ERP"
                    icon={<Settings2 size={15} />}
                    items={[
                      {
                        id: 'upload-quick',
                        label: 'Nuovo Carico DDT / Fattura SDI',
                        icon: <UploadCloud size={14} />,
                        variant: 'primary',
                        onClick: () => setActiveTab('documents'),
                      },
                      {
                        id: 'reseed-rules',
                        label: 'Ripristina Regole Ufficiali Ricarichi',
                        icon: <RotateCcw size={14} />,
                        disabled: !canWrite,
                        onClick: async () => {
                          try {
                            await zucchettiListiniApi.reseedRegistry();
                            toast.success('Matrice ufficiale ricarichi ripristinata');
                            await loadCoreData(true);
                          } catch (err: any) {
                            toast.error(err.message || 'Errore ripristino regole');
                          }
                        },
                      },
                      {
                        id: 'sync-arcodric',
                        label: 'Allinea ARCODRIC su Zucchetti',
                        icon: <Tags size={14} />,
                        disabled: !canWrite,
                        onClick: async () => {
                          try {
                            const res = await zucchettiListiniApi.syncRegistryArcodric({
                              targetSandbox: true,
                            });
                            toast.success(
                              `Job allineamento ARCODRIC accodato (${
                                res.dryRunMode ? 'Dry-Run' : 'LIVE'
                              })`
                            );
                          } catch (err: any) {
                            toast.error(err.message || 'Errore sync ARCODRIC');
                          }
                        },
                      },
                      {
                        id: 'open-logs',
                        label: 'Apri System Logs Worker',
                        icon: <Terminal size={14} />,
                        dividerBefore: true,
                        onClick: () => openWindow('logs'),
                      },
                    ]}
                  />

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
        {activeTab === 'registry' && (
          <RegistryAndSimulatorTab
            canWrite={canWrite}
            overview={overview}
            registry={registry}
            onRefreshAll={() => loadCoreData(false)}
          />
        )}

        {activeTab === 'documents' && (
          <InboundDocumentsTab
            canWrite={canWrite}
            documents={documents}
            onRefreshAll={() => loadCoreData(false)}
          />
        )}

        {activeTab === 'catalog' && (
          <CatalogExplorerTab
            canWrite={canWrite}
            onRefreshAll={() => loadCoreData(false)}
          />
        )}

        {activeTab === 'history' && <HistoryAndAuditTab />}
      </AppShell>
    </>
  );
}
