import { useState, useEffect, useCallback, useMemo, type FormEvent } from 'react';
import {
  Wand2,
  ListChecks,
  PlusCircle,
  Sparkles,
  RefreshCcw,
  Trash2,
  Power,
  Tag,
  Gift,
  Truck,
  Percent,
  BadgeEuro,
  Layers,
  Eye,
  Terminal,
  AlertTriangle,
  CheckCircle2,
  Sliders,
} from 'lucide-react';
import toast from 'react-hot-toast';

import AppSplashScreen from '../components/os/AppSplashScreen';
import AppShell, {
  AppToolbar,
  KpiGrid,
  AppSection,
  FieldBlock,
} from '../components/ui/AppShell';
import StickyHeader from '../components/ui/StickyHeader';
import Tabs from '../components/ui/Tabs';
import Badge from '../components/ui/Badge';
import Button from '../components/ui/Button';
import StatCard from '../components/ui/StatCard';
import DataTable, { type DataTableColumn } from '../components/ui/DataTable';
import AlertBanner from '../components/ui/AlertBanner';
import Switch from '../components/ui/Switch';
import TextInput from '../components/ui/TextInput';
import Select from '../components/ui/Select';
import SegmentedControl from '../components/ui/SegmentedControl';
import Modal from '../components/ui/Modal';
import { useWindowStore } from '../store/useWindowStore';
import { canWriteApp } from '../utils/permissions';

const API_URL =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD
    ? 'https://api-gateway-production-2ec6.up.railway.app'
    : 'http://localhost:3000');

type PromoManualTabId = 'campaigns' | 'create';
type ManualPromoFormat = 'percentuale' | 'fisso' | 'bxgy' | 'spedizione_gratuita';
type LiveOfferStatus = 'ACTIVE_NOW' | 'SCHEDULED' | 'EXPIRED' | 'PAUSED';

interface EnrichedPromoProduct {
  gid: string;
  sku: string;
  title: string;
  price: number;
  imageUrl: string | null;
  stock: number;
  stockEk: number;
  isFlashPromoLock: boolean;
  source: 'ZUCCHETTI' | 'ELMARK';
}

interface CollectionOption {
  id: string;
  numericId: string;
  handle: string;
  title: string;
  productCount: number;
}

interface ManualCampaignRow {
  id: string;
  numericId: string;
  handle: string;
  metaobjectType: string;
  title: string;
  description: string;
  promoType: string;
  attivo: boolean;
  liveState: LiveOfferStatus;
  discountPct: number | null;
  discountFixed: number | null;
  discountLabel: string;
  couponCode: string | null;
  nonCombinable: boolean;
  minQuantity: number | null;
  usesPerOrderLimit: number | null;
  startsAt: string | null;
  endsAt: string | null;
  badgeText: string;
  badgeColor: string;
  ctaText: string;
  ctaLink: string;
  mostraStrip: boolean;
  mostraBanner: boolean;
  collectionTarget: { id: string; title: string; handle: string } | null;
  productCount: number;
  targetProducts: EnrichedPromoProduct[];
  giftProductCount: number;
  giftProducts: EnrichedPromoProduct[];
  engineMode:
    | 'COMPARE_AT_PRICE'
    | 'BXGY_DISCOUNT'
    | 'COUPON_CODE'
    | 'FREE_SHIPPING'
    | 'NATIVE_DISCOUNT';
  usesVariantCompareAt: boolean;
  variantLocksActive: number;
  variantLocksScheduled: number;
  variantLockSampleSkus: string[];
  shopifyDiscountId: string | null;
  registryStatus: string | null;
  isDryRunOnly: boolean;
  updatedAt: string | null;
}

interface OverviewKpis {
  manualActiveNow: number;
  manualScheduled: number;
  manualTotal: number;
  variantLocksActive: number;
  variantLocksScheduled: number;
  collectionsCount: number;
}

function getAuthHeaders(): Record<string, string> {
  const token = localStorage.getItem('token') || '';
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      ...getAuthHeaders(),
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || data?.error || `Errore HTTP ${res.status}`);
  }
  return data as T;
}

function extractNumericMetaobjectId(rawId: string): string {
  return String(rawId || '')
    .trim()
    .replace(/^gid:\/\/shopify\/Metaobject\//, '');
}

function getTodayIsoDate(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function formatDateIt(dateStr: string | null | undefined): string {
  if (!dateStr) return 'Sempre attiva';
  const clean = dateStr.slice(0, 10);
  const [y, m, d] = clean.split('-');
  return d && m && y ? `${d}/${m}/${y}` : dateStr;
}

function renderStatusBadge(state: LiveOfferStatus) {
  switch (state) {
    case 'ACTIVE_NOW':
      return (
        <Badge variant="success" size="sm">
          IN CORSO ORA
        </Badge>
      );
    case 'SCHEDULED':
      return (
        <Badge variant="primary" size="sm">
          PROGRAMMATA
        </Badge>
      );
    case 'PAUSED':
      return (
        <Badge variant="warning" size="sm">
          DISATTIVATA
        </Badge>
      );
    case 'EXPIRED':
    default:
      return (
        <Badge variant="danger" size="sm">
          SCADUTA
        </Badge>
      );
  }
}

function renderEngineBadge(row: ManualCampaignRow) {
  switch (row.engineMode) {
    case 'COMPARE_AT_PRICE':
      return (
        <div className="ui-stack-sm">
          <Badge variant="primary" size="sm">
            compare_at_price
          </Badge>
          <span className="ui-text-muted-xs ui-mono">
            Lock: {row.variantLocksActive} attivi · {row.variantLocksScheduled} prog.
          </span>
        </div>
      );
    case 'BXGY_DISCOUNT':
      return (
        <div className="ui-stack-sm">
          <Badge variant="success" size="sm">
            BXGY Vault Premi
          </Badge>
          <span className="ui-text-muted-xs">
            {row.giftProductCount > 0 ? `${row.giftProductCount} SKU omaggio` : 'Sconto Automatico'}
          </span>
        </div>
      );
    case 'COUPON_CODE':
      return (
        <div className="ui-stack-sm">
          <Badge variant="warning" size="sm" className="ui-mono">
            COUPON: {row.couponCode || 'CODICE'}
          </Badge>
          <span className="ui-text-muted-xs">DiscountCodeBasic</span>
        </div>
      );
    case 'FREE_SHIPPING':
      return (
        <div className="ui-stack-sm">
          <Badge variant="success" size="sm">
            Free Shipping
          </Badge>
          <span className="ui-text-muted-xs">Sconto Spedizione Nativo</span>
        </div>
      );
    default:
      return (
        <Badge variant="neutral" size="sm">
          Sconto Automatico
        </Badge>
      );
  }
}

export default function PromoManualApp() {
  const canWrite = canWriteApp('promo_manual');
  const openWindow = useWindowStore((s) => s.openWindow);

  const [isAppReady, setIsAppReady] = useState(false);
  const [activeTab, setActiveTab] = useState<PromoManualTabId>('campaigns');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  const [refreshing, setRefreshing] = useState(false);
  const [dryRunMode, setDryRunMode] = useState(false);
  const [shopifyWarning, setShopifyWarning] = useState<string | null>(null);

  const [campaigns, setCampaigns] = useState<ManualCampaignRow[]>([]);
  const [collections, setCollections] = useState<CollectionOption[]>([]);
  const [kpis, setKpis] = useState<OverviewKpis>({
    manualActiveNow: 0,
    manualScheduled: 0,
    manualTotal: 0,
    variantLocksActive: 0,
    variantLocksScheduled: 0,
    collectionsCount: 0,
  });

  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [aligningCombines, setAligningCombines] = useState(false);
  const [inspectedCampaign, setInspectedCampaign] = useState<ManualCampaignRow | null>(null);

  // Stato Form Nuova Campagna
  const [formData, setFormData] = useState({
    tipo_promozione: 'percentuale' as ManualPromoFormat,
    target_mode: 'collection' as 'collection' | 'sku',
    collezione_target: '',
    prodotti_target: '',
    data_inizio: getTodayIsoDate(),
    data_fine: '',

    valore_sconto: '20',
    prodotti_regalo: '',
    quantita_minima: '1',
    uses_per_order_limit: '1',
    bxgy_discount_pct: '100',

    codice_sconto: '',
    non_cumulabile: false,
    inviaNotificaPush: false,

    mostra_strip: true,
    mostra_banner: true,
    badge_testo: 'PROMO -20%',
    badge_colore: '#E53935',
    testo_cta: 'Scopri la Promo',
    link_cta: '/collections/all',

    regia_ai: '',
    titolo: '',
    descrizione: '',
  });

  const [aiGenerating, setAiGenerating] = useState<'all' | 'titolo' | 'descrizione' | null>(
    null
  );
  const [submitting, setSubmitting] = useState(false);

  const loadOverview = useCallback(async (showSpinner = false) => {
    if (showSpinner) setRefreshing(true);
    try {
      const res = await apiRequest<{
        success: boolean;
        dryRunMode: boolean;
        shopifyWarning?: string | null;
        kpis: OverviewKpis;
        manualCampaigns: ManualCampaignRow[];
        collections: CollectionOption[];
      }>('/api/admin/promo/live-overview');

      setCampaigns(res.manualCampaigns || []);
      setCollections(res.collections || []);
      if (res.kpis) setKpis(res.kpis);
      setDryRunMode(Boolean(res.dryRunMode));
      setShopifyWarning(res.shopifyWarning || null);
    } catch (err: any) {
      toast.error(err.message || 'Errore caricamento campagne promozionali.');
    } finally {
      if (showSpinner) setRefreshing(false);
      setTimeout(() => setIsAppReady(true), 220);
    }
  }, []);

  useEffect(() => {
    loadOverview(false);
  }, [loadOverview]);

  const handleToggleCampaignActive = async (row: ManualCampaignRow) => {
    const cleanId = extractNumericMetaobjectId(row.id);
    if (!cleanId) return;
    const nextActive = !row.attivo;
    setRowBusyId(row.id);
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        `/api/admin/promo/${encodeURIComponent(cleanId)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ attivo: nextActive }),
        }
      );
      toast.success(
        res.message ||
          (nextActive ? 'Riattivazione campagna accodata.' : 'Disattivazione campagna accodata.')
      );
      setCampaigns((prev) =>
        prev.map((c) =>
          c.id === row.id
            ? {
                ...c,
                attivo: nextActive,
                liveState: nextActive ? 'ACTIVE_NOW' : 'PAUSED',
              }
            : c
        )
      );
      setTimeout(() => loadOverview(false), 2200);
    } catch (err: any) {
      toast.error(err.message || 'Errore aggiornamento stato campagna.');
    } finally {
      setRowBusyId(null);
    }
  };

  const handleDeleteCampaign = async (row: ManualCampaignRow) => {
    const cleanId = extractNumericMetaobjectId(row.id);
    if (!cleanId) return;
    setRowBusyId(row.id);
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        `/api/admin/promo/${encodeURIComponent(cleanId)}`,
        { method: 'DELETE' }
      );
      toast.success(res.message || 'Eliminazione campagna e ripristino prezzi accodati.');
      setCampaigns((prev) => prev.filter((c) => c.id !== row.id));
      if (inspectedCampaign?.id === row.id) setInspectedCampaign(null);
      setTimeout(() => loadOverview(false), 2200);
    } catch (err: any) {
      toast.error(err.message || 'Errore eliminazione campagna.');
    } finally {
      setRowBusyId(null);
    }
  };

  const handleAlignCombinesWith = async () => {
    setAligningCombines(true);
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        '/api/admin/promo/align-combines-with',
        { method: 'POST', body: JSON.stringify({}) }
      );
      toast.success(res.message || 'Allineamento combinesWith accodato su worker-promo.');
    } catch (err: any) {
      toast.error(err.message || 'Errore allineamento combinesWith.');
    } finally {
      setAligningCombines(false);
    }
  };

  const selectedCollectionObj = useMemo(
    () => collections.find((c) => c.id === formData.collezione_target),
    [collections, formData.collezione_target]
  );

  const resolveAiTargetDescription = (): string => {
    if (formData.target_mode === 'sku' && formData.prodotti_target.trim()) {
      return `Articoli SKU: ${formData.prodotti_target.trim()}`;
    }
    if (selectedCollectionObj) {
      return selectedCollectionObj.title;
    }
    if (formData.collezione_target === 'all') {
      return 'Tutto il Catalogo Archelia';
    }
    return 'Selezione Professionale Archelia';
  };

  const handleGenerateAiCopy = async (field: 'all' | 'titolo' | 'descrizione') => {
    setAiGenerating(field);
    try {
      const discountNum =
        formData.tipo_promozione === 'bxgy'
          ? Number(formData.bxgy_discount_pct) || 100
          : formData.tipo_promozione === 'spedizione_gratuita'
            ? undefined
            : Number(formData.valore_sconto) || undefined;

      const res = await apiRequest<{
        success: boolean;
        titolo: string;
        descrizione: string;
        badge_testo: string;
        usedFallback?: boolean;
      }>('/api/admin/promo/ai-copy', {
        method: 'POST',
        body: JSON.stringify({
          tipo_promozione: formData.tipo_promozione,
          valore_sconto: discountNum,
          regia_ai: formData.regia_ai.trim() || undefined,
          target: resolveAiTargetDescription(),
          field,
        }),
      });

      setFormData((prev) => ({
        ...prev,
        titolo: field === 'all' || field === 'titolo' ? res.titolo : prev.titolo,
        descrizione:
          field === 'all' || field === 'descrizione' ? res.descrizione : prev.descrizione,
        badge_testo:
          field === 'all' || !prev.badge_testo.trim() ? res.badge_testo : prev.badge_testo,
      }));

      toast.success(
        res.usedFallback
          ? 'Copy generato con template rapido (Gemini non raggiungibile).'
          : 'Copy generato con Gemini AI!'
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore generazione copy con AI.');
    } finally {
      setAiGenerating(null);
    }
  };

  const allowsGlobalCatalogTarget =
    formData.tipo_promozione === 'spedizione_gratuita' ||
    Boolean(formData.codice_sconto.trim());

  const handleSubmitCampaign = async (e: FormEvent) => {
    e.preventDefault();
    if (!formData.titolo.trim()) {
      toast.error('Inserisci o genera con AI il Titolo della campagna.');
      return;
    }
    if (!formData.data_inizio) {
      toast.error('Seleziona la Data di Inizio della campagna.');
      return;
    }
    if (formData.data_fine && formData.data_fine <= formData.data_inizio) {
      toast.error('La Data di Fine deve essere successiva alla Data di Inizio.');
      return;
    }

    if (formData.target_mode === 'collection') {
      if (!formData.collezione_target) {
        toast.error('Seleziona una Collezione Shopify dal menu.');
        return;
      }
      if (formData.collezione_target === 'all' && !allowsGlobalCatalogTarget) {
        toast.error(
          'Per campagne compare_at_price o BXGY senza codice coupon seleziona una Collezione specifica oppure degli SKU singoli.'
        );
        return;
      }
    } else if (!formData.prodotti_target.trim()) {
      toast.error('Inserisci almeno uno SKU target (separati da virgola).');
      return;
    }

    if (formData.tipo_promozione === 'bxgy' && !formData.prodotti_regalo.trim()) {
      toast.error('Per la meccanica BXGY Vault Premi inserisci almeno uno SKU Regalo/Omaggio.');
      return;
    }

    const numericVal = Number(formData.valore_sconto);
    if (
      (formData.tipo_promozione === 'percentuale' || formData.tipo_promozione === 'fisso') &&
      (!Number.isFinite(numericVal) || numericVal <= 0)
    ) {
      toast.error('Inserisci un valore di sconto maggiore di zero.');
      return;
    }

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        titolo: formData.titolo.trim(),
        descrizione: formData.descrizione.trim() || undefined,
        tipo_promozione: formData.tipo_promozione,
        attivo: true,
        target_mode: formData.target_mode,
        collezione_target:
          formData.target_mode === 'collection' ? formData.collezione_target : undefined,
        prodotti_target:
          formData.target_mode === 'sku'
            ? formData.prodotti_target
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined,
        data_inizio: formData.data_inizio,
        data_fine: formData.data_fine || undefined,
        codice_sconto: formData.codice_sconto.trim() || undefined,
        non_cumulabile: formData.non_cumulabile,
        inviaNotificaPush: formData.inviaNotificaPush,
        mostra_strip: formData.mostra_strip,
        mostra_banner: formData.mostra_banner,
        badge_testo: formData.badge_testo.trim() || undefined,
        badge_colore: formData.badge_colore,
        testo_cta: formData.testo_cta.trim() || undefined,
        link_cta: formData.link_cta.trim() || undefined,
        regia_ai: formData.regia_ai.trim() || undefined,
      };

      if (formData.tipo_promozione === 'percentuale') {
        payload.valore_sconto = numericVal;
        payload.sconto_percentuale = numericVal;
      } else if (formData.tipo_promozione === 'fisso') {
        payload.valore_sconto = numericVal;
        payload.sconto_fisso = numericVal;
      } else if (formData.tipo_promozione === 'bxgy') {
        const bxgyPct = Math.min(100, Math.max(1, Number(formData.bxgy_discount_pct) || 100));
        payload.sconto_percentuale = bxgyPct;
        payload.valore_sconto = bxgyPct;
        payload.prodotti_regalo = formData.prodotti_regalo
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        payload.quantita_minima = Math.max(1, Math.trunc(Number(formData.quantita_minima) || 1));
        payload.uses_per_order_limit = Math.max(
          1,
          Math.trunc(Number(formData.uses_per_order_limit) || 1)
        );
      }

      const res = await apiRequest<{ success: boolean; message: string }>(
        '/api/admin/promo/manual',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );

      toast.success(res.message || 'Campagna promozionale accodata con successo!');
      setActiveTab('campaigns');
      setTimeout(() => loadOverview(false), 2000);
    } catch (err: any) {
      toast.error(err.message || 'Errore durante la creazione della campagna.');
    } finally {
      setSubmitting(false);
    }
  };

  const filteredCampaigns = useMemo(() => {
    return campaigns.filter((c) => {
      if (statusFilter === 'ALL') return true;
      if (statusFilter === 'COMPARE_AT') return c.engineMode === 'COMPARE_AT_PRICE';
      if (statusFilter === 'BXGY') return c.engineMode === 'BXGY_DISCOUNT';
      return c.liveState === statusFilter;
    });
  }, [campaigns, statusFilter]);

  const campaignColumns: DataTableColumn<ManualCampaignRow>[] = useMemo(
    () => [
      {
        key: 'status',
        header: 'Stato',
        width: 145,
        render: (row) => (
          <div className="ui-stack-sm">
            {renderStatusBadge(row.liveState)}
            {row.isDryRunOnly && (
              <Badge variant="warning" size="sm">
                DRY-RUN DB
              </Badge>
            )}
          </div>
        ),
      },
      {
        key: 'title',
        header: 'Campagna & Badge',
        render: (row) => (
          <div className="ui-stack-sm">
            <div className="ui-row-wrap">
              <span className="ui-text-strong-sm">{row.title}</span>
              {row.badgeText && (
                <span
                  style={{
                    background: row.badgeColor || 'var(--color-primary)',
                    color: '#fff',
                    fontSize: 11,
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: 'var(--radius-sm)',
                  }}
                >
                  {row.badgeText}
                </span>
              )}
              {row.nonCombinable && (
                <Badge variant="neutral" size="sm">
                  Non cumulabile
                </Badge>
              )}
            </div>
            {row.description && <span className="ui-text-muted-xs">{row.description}</span>}
          </div>
        ),
      },
      {
        key: 'discount',
        header: 'Offerta',
        width: 155,
        render: (row) => (
          <Badge variant="warning" size="md" className="ui-mono">
            {row.discountLabel}
          </Badge>
        ),
      },
      {
        key: 'engine',
        header: 'Motore Prezzi / Sconto',
        width: 195,
        render: (row) => renderEngineBadge(row),
      },
      {
        key: 'target',
        header: 'Target',
        width: 210,
        render: (row) => (
          <div className="ui-stack-sm">
            {row.collectionTarget ? (
              <span className="ui-text-strong-sm">
                Collezione: {row.collectionTarget.title}
              </span>
            ) : row.productCount > 0 ? (
              <Button
                variant="modern"
                size="sm"
                icon={<Eye size={13} />}
                onClick={() => setInspectedCampaign(row)}
              >
                {row.productCount} SKU target
                {row.giftProductCount > 0 ? ` + ${row.giftProductCount} omaggio` : ''}
              </Button>
            ) : (
              <span className="ui-text-muted-xs">Intero catalogo</span>
            )}
            {row.variantLockSampleSkus.length > 0 && (
              <span className="ui-text-muted-xs ui-mono">
                {row.variantLockSampleSkus.slice(0, 3).join(', ')}
                {row.variantLockSampleSkus.length > 3 ? '…' : ''}
              </span>
            )}
          </div>
        ),
      },
      {
        key: 'dates',
        header: 'Validità',
        width: 165,
        render: (row) => (
          <div className="ui-stack-sm ui-mono">
            <span className="ui-text-strong-sm">{formatDateIt(row.startsAt)}</span>
            <span className="ui-text-muted-xs">→ {formatDateIt(row.endsAt)}</span>
          </div>
        ),
      },
      {
        key: 'actions',
        header: 'Azioni',
        width: 200,
        align: 'right',
        stickyRight: true,
        render: (row) => (
          <div className="ui-row-wrap" style={{ justifyContent: 'flex-end' }}>
            <Button
              variant="modern"
              size="sm"
              icon={<Power size={13} />}
              disabled={!canWrite || rowBusyId === row.id}
              onClick={() => handleToggleCampaignActive(row)}
            >
              {row.attivo ? 'Pausa' : 'Attiva'}
            </Button>
            <Button
              variant="danger"
              size="sm"
              icon={<Trash2 size={13} />}
              disabled={!canWrite || rowBusyId === row.id}
              onClick={() => handleDeleteCampaign(row)}
            >
              Elimina
            </Button>
          </div>
        ),
      },
    ],
    [canWrite, rowBusyId]
  );

  const collectionSelectOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [];
    if (allowsGlobalCatalogTarget) {
      opts.push({ value: 'all', label: 'Tutti i prodotti (Intero Catalogo)' });
    }
    for (const c of collections) {
      opts.push({
        value: c.id,
        label:
          c.productCount > 0 ? `${c.title} (${c.productCount} prod.)` : c.title,
      });
    }
    return opts;
  }, [collections, allowsGlobalCatalogTarget]);

  return (
    <>
      <AppSplashScreen
        isLoading={!isAppReady}
        appName="Generatore Promo (Manuale)"
        icon={<Wand2 size={52} color="var(--color-primary)" />}
      />

      <AppShell
        isReady={isAppReady}
        header={
          <StickyHeader paddingY="sm">
            <AppToolbar
              navigation={
                <Tabs
                  activeTab={activeTab}
                  onChange={(id) => setActiveTab(String(id) as PromoManualTabId)}
                  tabs={[
                    {
                      id: 'campaigns',
                      label: `Campagne Attive (${campaigns.length})`,
                      icon: <ListChecks size={14} />,
                    },
                    {
                      id: 'create',
                      label: 'Nuova Campagna',
                      icon: <PlusCircle size={14} />,
                    },
                  ]}
                />
              }
              actions={
                <>
                  <Badge variant={dryRunMode ? 'warning' : 'success'} size="sm">
                    {dryRunMode ? 'Dry-Run Shopify' : 'Shopify Live'}
                  </Badge>

                  <Button
                    variant="modern"
                    size="sm"
                    icon={<Sliders size={14} />}
                    disabled={!canWrite || aligningCombines}
                    onClick={handleAlignCombinesWith}
                  >
                    {aligningCombines ? 'Allineo...' : 'Riallinea CombinesWith'}
                  </Button>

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
                    onClick={() => loadOverview(true)}
                  >
                    {refreshing ? 'Aggiorno...' : 'Aggiorna'}
                  </Button>
                </>
              }
            />
          </StickyHeader>
        }
      >
        {shopifyWarning && (
          <AlertBanner
            variant="warning"
            icon={<AlertTriangle size={18} />}
            title="Avviso sincronizzazione Shopify"
            description={shopifyWarning}
          />
        )}

        {/* TAB 1: CAMPAGNE ATTIVE */}
        {activeTab === 'campaigns' && (
          <div className="ui-stack-lg">
            <KpiGrid>
              <StatCard
                title="Campagne In Corso Ora"
                value={kpis.manualActiveNow}
                icon={<CheckCircle2 size={18} />}
              />
              <StatCard
                title="Varianti compare_at_price"
                value={`${kpis.variantLocksActive} attive / ${kpis.variantLocksScheduled} prog.`}
                icon={<Tag size={18} />}
              />
              <StatCard
                title="Campagne BXGY / Vault Premi"
                value={campaigns.filter((c) => c.engineMode === 'BXGY_DISCOUNT').length}
                icon={<Gift size={18} />}
              />
              <StatCard
                title="Collezioni Reali Caricate"
                value={collections.length}
                icon={<Layers size={18} />}
              />
            </KpiGrid>

            <AppSection
              icon={<ListChecks size={16} />}
              title="Registro Campagne Promozionali Manuali (archelia_promozione)"
              subtitle="Stato unificato tra Metaobject Shopify, ShopifyPromotionRegistry e lock prezzi compare_at_price. L'eliminazione ripristina automaticamente i prezzi originali."
              actions={
                <div className="ui-row-wrap">
                  <SegmentedControl
                    value={statusFilter}
                    onChange={setStatusFilter}
                    options={[
                      { value: 'ALL', label: `Tutte (${campaigns.length})` },
                      {
                        value: 'ACTIVE_NOW',
                        label: `In Corso (${
                          campaigns.filter((c) => c.liveState === 'ACTIVE_NOW').length
                        })`,
                      },
                      {
                        value: 'COMPARE_AT',
                        label: `compare_at_price (${
                          campaigns.filter((c) => c.engineMode === 'COMPARE_AT_PRICE').length
                        })`,
                      },
                      {
                        value: 'BXGY',
                        label: `BXGY (${
                          campaigns.filter((c) => c.engineMode === 'BXGY_DISCOUNT').length
                        })`,
                      },
                    ]}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<PlusCircle size={14} />}
                    onClick={() => setActiveTab('create')}
                  >
                    Nuova Campagna
                  </Button>
                </div>
              }
            >
              <DataTable
                columns={campaignColumns}
                data={filteredCampaigns}
                rowKey={(r) => r.id}
                loading={refreshing && campaigns.length === 0}
                emptyTitle="Nessuna campagna promozionale manuale presente"
                emptySubtitle="Crea una nuova campagna percentuale, sconto fisso, BXGY Vault Premi o spedizione gratuita."
                emptyAction={
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<PlusCircle size={14} />}
                    onClick={() => setActiveTab('create')}
                  >
                    Crea Prima Campagna
                  </Button>
                }
                getRowTone={(r) =>
                  r.liveState === 'ACTIVE_NOW'
                    ? 'success'
                    : r.liveState === 'PAUSED'
                      ? 'warning'
                      : r.liveState === 'EXPIRED'
                        ? 'muted'
                        : 'default'
                }
              />
            </AppSection>
          </div>
        )}

        {/* TAB 2: NUOVA CAMPAGNA */}
        {activeTab === 'create' && (
          <form onSubmit={handleSubmitCampaign} className="ui-stack-lg">
            {/* SEZIONE 1: FORMATO & TARGET */}
            <AppSection
              icon={<Tag size={16} />}
              title="1. Meccanica Promozionale & Target Catalogo"
              subtitle="Le campagne Percentuale e Fisso senza coupon applicano automaticamente compare_at_price sulle varianti; BXGY, Coupon e Spedizione Gratuita creano lo sconto nativo Shopify."
            >
              <div className="ui-stack-md">
                <FieldBlock label="Formato Promozione *">
                  <SegmentedControl
                    variant="cards"
                    value={formData.tipo_promozione}
                    onChange={(val) => {
                      const nextTipo = val as ManualPromoFormat;
                      setFormData((prev) => ({
                        ...prev,
                        tipo_promozione: nextTipo,
                        collezione_target:
                          prev.collezione_target === 'all' &&
                          nextTipo !== 'spedizione_gratuita' &&
                          !prev.codice_sconto.trim()
                            ? ''
                            : prev.collezione_target,
                        badge_testo:
                          nextTipo === 'spedizione_gratuita'
                            ? 'SPEDIZIONE FREE'
                            : nextTipo === 'bxgy'
                              ? 'OMAGGIO IN CARRELLO'
                              : nextTipo === 'fisso'
                                ? `SCONTO -€${prev.valore_sconto || '10'}`
                                : `PROMO -${prev.valore_sconto || '20'}%`,
                      }));
                    }}
                    options={[
                      {
                        value: 'percentuale',
                        label: 'Sconto Percentuale (%)',
                        description:
                          'Prezzo barrato compare_at_price automatico (o Discount Code se inserisci un coupon).',
                        icon: <Percent size={15} />,
                      },
                      {
                        value: 'fisso',
                        label: 'Sconto Fisso (€)',
                        description:
                          'Taglio netto in Euro sul prezzo variante con ripristino automatico a fine promo.',
                        icon: <BadgeEuro size={15} />,
                      },
                      {
                        value: 'bxgy',
                        label: 'Compra X Ottieni Y — Vault Premi',
                        description:
                          'Sblocca uno o più SKU in omaggio (o scontati) al raggiungimento della soglia.',
                        icon: <Gift size={15} />,
                      },
                      {
                        value: 'spedizione_gratuita',
                        label: 'Spedizione Gratuita',
                        description:
                          'Azzera automaticamente le spese di spedizione sul target selezionato.',
                        icon: <Truck size={15} />,
                      },
                    ]}
                  />
                </FieldBlock>

                <div className="ui-form-grid-2">
                  <FieldBlock label="Modalità Selezione Target">
                    <SegmentedControl
                      value={formData.target_mode}
                      onChange={(val) =>
                        setFormData((prev) => ({
                          ...prev,
                          target_mode: val as 'collection' | 'sku',
                        }))
                      }
                      options={[
                        { value: 'collection', label: 'Collezione Shopify Intera' },
                        { value: 'sku', label: 'Prodotti Singoli (SKU)' },
                      ]}
                    />
                  </FieldBlock>

                  {formData.target_mode === 'collection' ? (
                    <FieldBlock
                      label={`Collezione Target Reale (${collections.length} disponibili) *`}
                    >
                      <Select
                        value={formData.collezione_target}
                        placeholder="Seleziona una collezione Shopify..."
                        options={collectionSelectOptions}
                        onChange={(e) => {
                          const collId = e.target.value;
                          const found = collections.find((c) => c.id === collId);
                          setFormData((prev) => ({
                            ...prev,
                            collezione_target: collId,
                            link_cta: found?.handle
                              ? `/collections/${found.handle}`
                              : '/collections/all',
                          }));
                        }}
                      />
                    </FieldBlock>
                  ) : (
                    <TextInput
                      label="Prodotti Target (SKU separati da virgola) *"
                      placeholder="Es. EL99201, ILPALA00104, 951002..."
                      value={formData.prodotti_target}
                      onChange={(e) =>
                        setFormData((prev) => ({ ...prev, prodotti_target: e.target.value }))
                      }
                    />
                  )}
                </div>

                <div className="ui-form-grid-2">
                  <TextInput
                    label="Data Inizio (Europe/Rome) *"
                    type="date"
                    value={formData.data_inizio}
                    onChange={(e) =>
                      setFormData((prev) => ({ ...prev, data_inizio: e.target.value }))
                    }
                  />
                  <TextInput
                    label="Data Fine (Opzionale — lascia vuoto per senza scadenza)"
                    type="date"
                    value={formData.data_fine}
                    onChange={(e) =>
                      setFormData((prev) => ({ ...prev, data_fine: e.target.value }))
                    }
                  />
                </div>
              </div>
            </AppSection>

            {/* SEZIONE 2: REGOLE SCONTO, COUPON & CUMULABILITÀ */}
            <AppSection
              icon={<BadgeEuro size={16} />}
              title="2. Condizioni Economiche, Coupon & Cumulabilità"
              subtitle="Imposta il valore dello sconto, gli eventuali SKU omaggio per il Vault Premi e le regole di cumulabilità cassa."
            >
              <div className="ui-stack-md">
                {formData.tipo_promozione === 'percentuale' && (
                  <div className="ui-form-grid-2">
                    <TextInput
                      label="Percentuale di Sconto (%) *"
                      type="number"
                      min={1}
                      max={99}
                      placeholder="Es. 20"
                      value={formData.valore_sconto}
                      onChange={(e) =>
                        setFormData((prev) => ({
                          ...prev,
                          valore_sconto: e.target.value,
                        }))
                      }
                    />
                    <TextInput
                      label="Codice Coupon Opzionale (lascia vuoto per prezzo barrato automatico)"
                      placeholder="Es. ESTATE20"
                      value={formData.codice_sconto}
                      onChange={(e) =>
                        setFormData((prev) => ({
                          ...prev,
                          codice_sconto: e.target.value.toUpperCase(),
                        }))
                      }
                    />
                  </div>
                )}

                {formData.tipo_promozione === 'fisso' && (
                  <div className="ui-form-grid-2">
                    <TextInput
                      label="Importo Sconto Fisso (€) *"
                      type="number"
                      min={0.5}
                      step="0.01"
                      placeholder="Es. 15"
                      value={formData.valore_sconto}
                      onChange={(e) =>
                        setFormData((prev) => ({
                          ...prev,
                          valore_sconto: e.target.value,
                        }))
                      }
                    />
                    <TextInput
                      label="Codice Coupon Opzionale (lascia vuoto per taglio prezzo automatico)"
                      placeholder="Es. BONUS15"
                      value={formData.codice_sconto}
                      onChange={(e) =>
                        setFormData((prev) => ({
                          ...prev,
                          codice_sconto: e.target.value.toUpperCase(),
                        }))
                      }
                    />
                  </div>
                )}

                {formData.tipo_promozione === 'bxgy' && (
                  <div className="ui-stack-md">
                    <div className="ui-form-grid-3">
                      <TextInput
                        label="Prodotti Regalo / Premio (SKU separati da virgola) *"
                        placeholder="Es. OMAGGIO01, LEDSTRIP02..."
                        value={formData.prodotti_regalo}
                        onChange={(e) =>
                          setFormData((prev) => ({
                            ...prev,
                            prodotti_regalo: e.target.value,
                          }))
                        }
                      />
                      <TextInput
                        label="Quantità Minima Acquisto (Compra X)"
                        type="number"
                        min={1}
                        value={formData.quantita_minima}
                        onChange={(e) =>
                          setFormData((prev) => ({
                            ...prev,
                            quantita_minima: e.target.value,
                          }))
                        }
                      />
                      <TextInput
                        label="Max Omaggi per Singolo Ordine"
                        type="number"
                        min={1}
                        value={formData.uses_per_order_limit}
                        onChange={(e) =>
                          setFormData((prev) => ({
                            ...prev,
                            uses_per_order_limit: e.target.value,
                          }))
                        }
                      />
                    </div>
                    <div className="ui-form-grid-2">
                      <TextInput
                        label="Sconto sul Prodotto Premio (% — 100% = Gratis)"
                        type="number"
                        min={1}
                        max={100}
                        value={formData.bxgy_discount_pct}
                        onChange={(e) =>
                          setFormData((prev) => ({
                            ...prev,
                            bxgy_discount_pct: e.target.value,
                          }))
                        }
                      />
                      <TextInput
                        label="Codice Coupon Opzionale (vuoto = Automatico nel Vault Premi)"
                        placeholder="Lascia vuoto per sconto automatico BXGY"
                        value={formData.codice_sconto}
                        onChange={(e) =>
                          setFormData((prev) => ({
                            ...prev,
                            codice_sconto: e.target.value.toUpperCase(),
                          }))
                        }
                      />
                    </div>
                  </div>
                )}

                {formData.tipo_promozione === 'spedizione_gratuita' && (
                  <div className="ui-form-grid-2">
                    <FieldBlock label="Beneficio Applicato">
                      <Badge variant="success" size="md">
                        Spedizione Gratuita Automatica (100% off shipping)
                      </Badge>
                    </FieldBlock>
                    <TextInput
                      label="Codice Coupon Opzionale (vuoto = Spedizione Gratuita Automatica)"
                      placeholder="Es. FREESHIP"
                      value={formData.codice_sconto}
                      onChange={(e) =>
                        setFormData((prev) => ({
                          ...prev,
                          codice_sconto: e.target.value.toUpperCase(),
                        }))
                      }
                    />
                  </div>
                )}

                <div
                  className="ui-row-wrap"
                  style={{
                    paddingTop: 'var(--spacing-sm)',
                    borderTop: '1px solid var(--color-border)',
                    gap: 'var(--spacing-lg)',
                  }}
                >
                  <Switch
                    checked={formData.non_cumulabile}
                    onChange={(v) => setFormData((prev) => ({ ...prev, non_cumulabile: v }))}
                    label="Non cumulabile con altri sconti ordine/prodotto"
                  />
                  <Switch
                    checked={formData.inviaNotificaPush}
                    onChange={(v) => setFormData((prev) => ({ ...prev, inviaNotificaPush: v }))}
                    label="Invia Notifica Web Push agli iscritti al lancio"
                  />
                </div>
              </div>
            </AppSection>

            {/* SEZIONE 3: DESIGN VETRINA & BADGE */}
            <AppSection
              icon={<Layers size={16} />}
              title="3. Visibilità Vetrina, Badge Prodotto & Call-To-Action"
              subtitle="Personalizza l'aspetto del badge sulle card prodotto, la presenza nella strip superiore e il link di atterraggio."
            >
              <div className="ui-stack-md">
                <div className="ui-row-wrap" style={{ gap: 'var(--spacing-lg)' }}>
                  <Switch
                    checked={formData.mostra_strip}
                    onChange={(v) => setFormData((prev) => ({ ...prev, mostra_strip: v }))}
                    label="Mostra nella Strip / Ticker Superiore"
                  />
                  <Switch
                    checked={formData.mostra_banner}
                    onChange={(v) => setFormData((prev) => ({ ...prev, mostra_banner: v }))}
                    label="Mostra nella Sezione Banner Promo"
                  />
                </div>

                <div className="ui-form-grid-4">
                  <TextInput
                    label="Testo Badge Prodotto"
                    placeholder="Es. SUPER PROMO"
                    value={formData.badge_testo}
                    onChange={(e) =>
                      setFormData((prev) => ({ ...prev, badge_testo: e.target.value }))
                    }
                  />
                  <FieldBlock label="Colore Badge (Hex)">
                    <div className="ui-row-wrap">
                      <input
                        type="color"
                        value={formData.badge_colore}
                        onChange={(e) =>
                          setFormData((prev) => ({ ...prev, badge_colore: e.target.value }))
                        }
                        style={{
                          width: 40,
                          height: 38,
                          padding: 0,
                          border: '1px solid var(--color-border)',
                          borderRadius: 'var(--radius-sm)',
                          cursor: 'pointer',
                          background: 'transparent',
                        }}
                      />
                      <div style={{ flex: 1, minWidth: 95 }}>
                        <TextInput
                          value={formData.badge_colore}
                          onChange={(e) =>
                            setFormData((prev) => ({ ...prev, badge_colore: e.target.value }))
                          }
                        />
                      </div>
                    </div>
                  </FieldBlock>
                  <TextInput
                    label="Testo Bottone CTA"
                    placeholder="Es. Scopri l'Offerta"
                    value={formData.testo_cta}
                    onChange={(e) =>
                      setFormData((prev) => ({ ...prev, testo_cta: e.target.value }))
                    }
                  />
                  <TextInput
                    label="Link Bottone CTA"
                    placeholder="Es. /collections/illuminazione"
                    value={formData.link_cta}
                    onChange={(e) =>
                      setFormData((prev) => ({ ...prev, link_cta: e.target.value }))
                    }
                  />
                </div>
              </div>
            </AppSection>

            {/* SEZIONE 4: COPYWRITING AI GEMINI & PUBBLICAZIONE */}
            <AppSection
              icon={<Sparkles size={16} />}
              title="4. Copywriting AI Gemini & Lancio Campagna"
              subtitle="Genera istantaneamente Titolo, Descrizione e Badge persuasivi contestualizzati sulla collezione o sugli SKU scelti."
              actions={
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  icon={<Sparkles size={14} />}
                  disabled={aiGenerating !== null}
                  onClick={() => handleGenerateAiCopy('all')}
                >
                  {aiGenerating === 'all'
                    ? 'Generazione Gemini...'
                    : '✨ Genera Tutto con AI'}
                </Button>
              }
            >
              <div className="ui-stack-md">
                <TextInput
                  label="Regia per l'AI (Istruzioni opzionali di tono/stile per Gemini)"
                  placeholder="Es. Tono tecnico professionale, sottolinea la pronta consegna e la disponibilità limitata..."
                  value={formData.regia_ai}
                  onChange={(e) =>
                    setFormData((prev) => ({ ...prev, regia_ai: e.target.value }))
                  }
                />

                <div className="ui-stack-sm">
                  <div className="ui-row-between">
                    <span className="ui-field-label">Titolo Promozione (Obbligatorio) *</span>
                    <Button
                      type="button"
                      variant="modern"
                      size="sm"
                      icon={<Sparkles size={13} />}
                      disabled={aiGenerating !== null}
                      onClick={() => handleGenerateAiCopy('titolo')}
                    >
                      {aiGenerating === 'titolo' ? 'Genero...' : '✨ Genera Titolo AI'}
                    </Button>
                  </div>
                  <TextInput
                    placeholder="Es. Speciale Illuminazione LED -20%"
                    value={formData.titolo}
                    onChange={(e) =>
                      setFormData((prev) => ({ ...prev, titolo: e.target.value }))
                    }
                    required
                  />
                </div>

                <div className="ui-stack-sm">
                  <div className="ui-row-between">
                    <span className="ui-field-label">Descrizione Persuasiva Banner / Strip</span>
                    <Button
                      type="button"
                      variant="modern"
                      size="sm"
                      icon={<Sparkles size={13} />}
                      disabled={aiGenerating !== null}
                      onClick={() => handleGenerateAiCopy('descrizione')}
                    >
                      {aiGenerating === 'descrizione'
                        ? 'Genero...'
                        : '✨ Genera Descrizione AI'}
                    </Button>
                  </div>
                  <textarea
                    rows={3}
                    placeholder="Copy commerciale che accompagna il banner della promozione..."
                    value={formData.descrizione}
                    onChange={(e) =>
                      setFormData((prev) => ({ ...prev, descrizione: e.target.value }))
                    }
                    style={{
                      width: '100%',
                      padding: 'var(--spacing-sm)',
                      borderRadius: 'var(--radius-md)',
                      border: '1px solid var(--color-border)',
                      background: 'var(--color-bg-elevated)',
                      color: 'var(--color-text-main)',
                      resize: 'vertical',
                    }}
                  />
                </div>

                <div
                  className="ui-row-between"
                  style={{
                    paddingTop: 'var(--spacing-md)',
                    borderTop: '1px solid var(--color-border)',
                  }}
                >
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setActiveTab('campaigns')}
                  >
                    Annulla
                  </Button>

                  <Button
                    type="submit"
                    variant="primary"
                    icon={<Wand2 size={15} />}
                    disabled={!canWrite || submitting}
                  >
                    {submitting ? 'Accodamento in corso...' : 'Lancia Campagna Promozionale'}
                  </Button>
                </div>
              </div>
            </AppSection>
          </form>
        )}
      </AppShell>

      {/* MODALE ISPEZIONE PRODOTTI TARGET / OMAGGIO */}
      <Modal
        isOpen={Boolean(inspectedCampaign)}
        onClose={() => setInspectedCampaign(null)}
        size="lg"
        title={
          inspectedCampaign
            ? `${inspectedCampaign.title} · ${inspectedCampaign.discountLabel}`
            : 'Dettaglio Prodotti Campagna'
        }
        footer={
          <div className="ui-row-between" style={{ width: '100%' }}>
            <span className="ui-text-muted-xs ui-mono">{inspectedCampaign?.id}</span>
            <Button variant="secondary" size="sm" onClick={() => setInspectedCampaign(null)}>
              Chiudi
            </Button>
          </div>
        }
      >
        {inspectedCampaign && (
          <div className="ui-stack-md">
            <FieldBlock label={`Prodotti Target (${inspectedCampaign.targetProducts.length})`}>
              <DataTable
                density="compact"
                maxHeight={260}
                rowKey={(p) => p.gid}
                data={inspectedCampaign.targetProducts}
                columns={[
                  {
                    key: 'sku',
                    header: 'SKU',
                    width: 135,
                    render: (p) => <span className="ui-mono ui-text-strong-sm">{p.sku}</span>,
                  },
                  {
                    key: 'title',
                    header: 'Articolo',
                    render: (p) => <span>{p.title}</span>,
                  },
                  {
                    key: 'price',
                    header: 'Listino',
                    width: 110,
                    align: 'right',
                    render: (p) => <span className="ui-mono">€{p.price.toFixed(2)}</span>,
                  },
                  {
                    key: 'stock',
                    header: 'Stock PR/EK',
                    width: 110,
                    align: 'center',
                    render: (p) => (
                      <span className="ui-mono">
                        {p.stock} / {p.stockEk}
                      </span>
                    ),
                  },
                ]}
              />
            </FieldBlock>

            {inspectedCampaign.giftProducts.length > 0 && (
              <FieldBlock
                label={`Prodotti Premio / Omaggio BXGY (${inspectedCampaign.giftProducts.length})`}
              >
                <DataTable
                  density="compact"
                  maxHeight={200}
                  rowKey={(p) => `gift-${p.gid}`}
                  data={inspectedCampaign.giftProducts}
                  columns={[
                    {
                      key: 'sku',
                      header: 'SKU Premio',
                      width: 135,
                      render: (p) => <span className="ui-mono ui-text-strong-sm">{p.sku}</span>,
                    },
                    {
                      key: 'title',
                      header: 'Articolo in Omaggio',
                      render: (p) => <span>{p.title}</span>,
                    },
                    {
                      key: 'price',
                      header: 'Valore Listino',
                      width: 120,
                      align: 'right',
                      render: (p) => <span className="ui-mono">€{p.price.toFixed(2)}</span>,
                    },
                  ]}
                />
              </FieldBlock>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
