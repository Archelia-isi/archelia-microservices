import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Bot,
  Zap,
  Moon,
  Sparkles,
  RefreshCcw,
  Save,
  Trash2,
  Eye,
  Clock,
  Calendar,
  Package,
  Flame,
  CheckCircle2,
  AlertTriangle,
  Terminal,
  Plus,
  X,
  Filter,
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

type PromoAutoTabId = 'live' | 'daily' | 'flash' | 'std' | 'timeline';

interface LaunchItem {
  startH: number;
  startM: number;
  durH: number;
  durM: number;
}

interface TaxonomyOption {
  code: string;
  name: string;
}

interface TaxonomyBundle {
  brands: TaxonomyOption[];
  productGroups: TaxonomyOption[];
  families: TaxonomyOption[];
  categories: TaxonomyOption[];
}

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

type LiveOfferStatus = 'ACTIVE_NOW' | 'SCHEDULED' | 'EXPIRED' | 'PAUSED';

interface AutoOfferRow {
  id: string;
  numericId: string;
  handle: string;
  metaobjectType: 'archelia_giornaliero' | 'archelia_orario';
  category: 'DAILY_DEAL' | 'FLASH_DEAL' | 'STANDARD_HOURLY';
  typeLabel: string;
  title: string;
  slogan: string;
  discount: number;
  discountLabel: string;
  startsAt: string | null;
  endsAt: string | null;
  validDate: string;
  liveState: LiveOfferStatus;
  productCount: number;
  products: EnrichedPromoProduct[];
  isFlash: boolean;
  updatedAt: string | null;
}

interface AiPromoEventRow {
  id: string;
  promoType: string;
  title: string;
  description: string;
  discount: number;
  shopifyMetaId: string | null;
  startsAt: string;
  endsAt: string;
  isPushScheduled: boolean;
  createdAt: string;
  productCount: number;
  products: EnrichedPromoProduct[];
  liveState: LiveOfferStatus;
}

interface TargetFilterSelection {
  brands: string[];
  groups: string[];
  families: string[];
  categories: string[];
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

export function decimalToHourMin(
  rawVal: string | number | undefined,
  fallbackH: number
): { h: number; m: number } {
  const num = typeof rawVal === 'number' ? rawVal : parseFloat(String(rawVal ?? '').trim());
  if (!Number.isFinite(num) || num < 0) {
    return { h: fallbackH, m: 0 };
  }
  const totalMinutes = Math.round(num * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return { h, m };
}

export function hourMinToDecimalString(h: number, m: number): string {
  const safeH = Number.isFinite(h) && h >= 0 ? Math.trunc(h) : 0;
  const safeM = Number.isFinite(m) && m >= 0 ? Math.trunc(m) : 0;
  const decimal = safeH + safeM / 60;
  return Number(decimal.toFixed(4)).toString();
}

function parseLaunchesFromStrings(
  hoursCsv: string | undefined,
  durationsCsv: string | undefined,
  expectedCount: number | undefined,
  defaultStartHour: number
): LaunchItem[] {
  const rawHours = String(hoursCsv ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawDurations = String(durationsCsv ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const count = Math.max(
    1,
    Math.min(12, rawHours.length > 0 ? rawHours.length : expectedCount || 1)
  );

  const items: LaunchItem[] = [];
  for (let i = 0; i < count; i++) {
    const startParsed = decimalToHourMin(rawHours[i], (defaultStartHour + i * 2) % 24);
    const durParsed = decimalToHourMin(rawDurations[i] ?? rawDurations[0] ?? '1', 1);
    items.push({
      startH: Math.min(23, Math.max(0, startParsed.h)),
      startM: Math.min(59, Math.max(0, startParsed.m)),
      durH: Math.min(24, Math.max(0, durParsed.h)),
      durM: Math.min(59, Math.max(0, durParsed.m)),
    });
  }
  return items;
}

function buildMinuteOptions(currentMinute: number): { value: string; label: string }[] {
  const base = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
  if (!base.includes(currentMinute) && currentMinute >= 0 && currentMinute < 60) {
    base.push(currentMinute);
    base.sort((a, b) => a - b);
  }
  return base.map((m) => ({
    value: String(m),
    label: `${String(m).padStart(2, '0')}m`,
  }));
}

function buildStartMinuteOptions(currentMinute: number): { value: string; label: string }[] {
  const base = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
  if (!base.includes(currentMinute) && currentMinute >= 0 && currentMinute < 60) {
    base.push(currentMinute);
    base.sort((a, b) => a - b);
  }
  return base.map((m) => ({
    value: String(m),
    label: String(m).padStart(2, '0'),
  }));
}

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => ({
  value: String(h),
  label: String(h).padStart(2, '0'),
}));

const DURATION_HOUR_OPTIONS = Array.from({ length: 25 }, (_, h) => ({
  value: String(h),
  label: `${h}h`,
}));

function formatRomeDateTime(isoOrDate: string | null | undefined, dateOnly = false): string {
  if (!isoOrDate) return '—';
  if (dateOnly || /^\d{4}-\d{2}-\d{2}$/.test(isoOrDate)) {
    const [y, m, d] = isoOrDate.slice(0, 10).split('-');
    return d && m && y ? `${d}/${m}/${y}` : isoOrDate;
  }
  const dt = new Date(isoOrDate);
  if (Number.isNaN(dt.getTime())) return isoOrDate;
  return dt.toLocaleString('it-IT', {
    timeZone: 'Europe/Rome',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatLaunchEndPreview(l: LaunchItem): string {
  const startTotal = l.startH * 60 + l.startM;
  const durTotal = Math.max(5, l.durH * 60 + l.durM);
  const endTotal = startTotal + durTotal;
  const nextDay = endTotal >= 24 * 60;
  const endH = Math.floor((endTotal % (24 * 60)) / 60);
  const endM = endTotal % 60;
  const startLabel = `${String(l.startH).padStart(2, '0')}:${String(l.startM).padStart(2, '0')}`;
  const endLabel = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}${
    nextDay ? ' (+1g)' : ''
  }`;
  return `${startLabel} → ${endLabel}`;
}

function extractNumericMetaobjectId(rawId: string): string {
  return String(rawId || '')
    .trim()
    .replace(/^gid:\/\/shopify\/Metaobject\//, '');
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

interface TaxonomyFilterEditorProps {
  label: string;
  selection: TargetFilterSelection;
  onChange: (next: TargetFilterSelection) => void;
  taxonomy: TaxonomyBundle;
  disabled?: boolean;
}

function TaxonomyFilterEditor({
  label,
  selection,
  onChange,
  taxonomy,
  disabled = false,
}: TaxonomyFilterEditorProps) {
  const [brandPick, setBrandPick] = useState('');
  const [groupPick, setGroupPick] = useState('');
  const [familyPick, setFamilyPick] = useState('');
  const [categoryPick, setCategoryPick] = useState('');

  const totalSelected =
    selection.brands.length +
    selection.groups.length +
    selection.families.length +
    selection.categories.length;

  const [expanded, setExpanded] = useState<boolean>(totalSelected > 0);

  useEffect(() => {
    if (totalSelected > 0) setExpanded(true);
  }, [totalSelected]);

  const addCode = (field: keyof TargetFilterSelection, code: string) => {
    const trimmed = code.trim();
    if (!trimmed || selection[field].includes(trimmed)) return;
    onChange({
      ...selection,
      [field]: [...selection[field], trimmed],
    });
  };

  const removeCode = (field: keyof TargetFilterSelection, code: string) => {
    onChange({
      ...selection,
      [field]: selection[field].filter((c) => c !== code),
    });
  };

  const resolveOptionLabel = (list: TaxonomyOption[], code: string) => {
    const found = list.find((o) => o.code === code);
    return found && found.name !== code ? `${code} · ${found.name}` : code;
  };

  return (
    <AppSection
      variant="light"
      padding="md"
      icon={<Filter size={16} />}
      title={label}
      subtitle={
        totalSelected > 0
          ? `${totalSelected} filtri tassonomici attivi: il Brain pescherà solo articoli corrispondenti.`
          : "Nessun filtro specifico: il Brain seleziona dall'intero catalogo idoneo (escluse le categorie in Blacklist)."
      }
      badge={
        <Badge variant={totalSelected > 0 ? 'primary' : 'neutral'} size="sm">
          {totalSelected > 0 ? `${totalSelected} attivi` : 'Tutto il catalogo'}
        </Badge>
      }
      actions={
        <Switch
          checked={expanded}
          onChange={(v) => {
            setExpanded(v);
            if (!v && totalSelected > 0) {
              onChange({ brands: [], groups: [], families: [], categories: [] });
            }
          }}
          label="Filtra"
          disabled={disabled}
        />
      }
    >
      {expanded && (
        <div className="ui-stack-md">
          <div className="ui-form-grid-2">
            <FieldBlock label={`Marche (${selection.brands.length})`}>
              <Select
                value={brandPick}
                disabled={disabled}
                placeholder="Aggiungi marca..."
                options={taxonomy.brands.map((b) => ({
                  value: b.code,
                  label: b.name !== b.code ? `${b.name} (${b.code})` : b.code,
                }))}
                onChange={(e) => {
                  addCode('brands', e.target.value);
                  setBrandPick('');
                }}
              />
              {selection.brands.length > 0 && (
                <div className="ui-pill-list">
                  {selection.brands.map((code) => (
                    <Badge key={code} variant="primary" size="sm">
                      {resolveOptionLabel(taxonomy.brands, code)}{' '}
                      {!disabled && (
                        <X
                          size={12}
                          style={{ cursor: 'pointer', marginLeft: 4, verticalAlign: 'middle' }}
                          onClick={() => removeCode('brands', code)}
                        />
                      )}
                    </Badge>
                  ))}
                </div>
              )}
            </FieldBlock>

            <FieldBlock label={`Gruppi Merceologici (${selection.groups.length})`}>
              <Select
                value={groupPick}
                disabled={disabled}
                placeholder="Aggiungi gruppo..."
                options={taxonomy.productGroups.map((g) => ({
                  value: g.code,
                  label: g.name !== g.code ? `${g.name} (${g.code})` : g.code,
                }))}
                onChange={(e) => {
                  addCode('groups', e.target.value);
                  setGroupPick('');
                }}
              />
              {selection.groups.length > 0 && (
                <div className="ui-pill-list">
                  {selection.groups.map((code) => (
                    <Badge key={code} variant="primary" size="sm">
                      {resolveOptionLabel(taxonomy.productGroups, code)}{' '}
                      {!disabled && (
                        <X
                          size={12}
                          style={{ cursor: 'pointer', marginLeft: 4, verticalAlign: 'middle' }}
                          onClick={() => removeCode('groups', code)}
                        />
                      )}
                    </Badge>
                  ))}
                </div>
              )}
            </FieldBlock>

            <FieldBlock label={`Famiglie (${selection.families.length})`}>
              <Select
                value={familyPick}
                disabled={disabled}
                placeholder="Aggiungi famiglia..."
                options={taxonomy.families.map((f) => ({
                  value: f.code,
                  label: f.name !== f.code ? `${f.name} (${f.code})` : f.code,
                }))}
                onChange={(e) => {
                  addCode('families', e.target.value);
                  setFamilyPick('');
                }}
              />
              {selection.families.length > 0 && (
                <div className="ui-pill-list">
                  {selection.families.map((code) => (
                    <Badge key={code} variant="primary" size="sm">
                      {resolveOptionLabel(taxonomy.families, code)}{' '}
                      {!disabled && (
                        <X
                          size={12}
                          style={{ cursor: 'pointer', marginLeft: 4, verticalAlign: 'middle' }}
                          onClick={() => removeCode('families', code)}
                        />
                      )}
                    </Badge>
                  ))}
                </div>
              )}
            </FieldBlock>

            <FieldBlock label={`Categorie Omogenee (${selection.categories.length})`}>
              <Select
                value={categoryPick}
                disabled={disabled}
                placeholder="Aggiungi categoria..."
                options={taxonomy.categories.map((c) => ({
                  value: c.code,
                  label: c.name !== c.code ? `${c.name} (${c.code})` : c.code,
                }))}
                onChange={(e) => {
                  addCode('categories', e.target.value);
                  setCategoryPick('');
                }}
              />
              {selection.categories.length > 0 && (
                <div className="ui-pill-list">
                  {selection.categories.map((code) => (
                    <Badge key={code} variant="primary" size="sm">
                      {resolveOptionLabel(taxonomy.categories, code)}{' '}
                      {!disabled && (
                        <X
                          size={12}
                          style={{ cursor: 'pointer', marginLeft: 4, verticalAlign: 'middle' }}
                          onClick={() => removeCode('categories', code)}
                        />
                      )}
                    </Badge>
                  ))}
                </div>
              )}
            </FieldBlock>
          </div>
        </div>
      )}
    </AppSection>
  );
}

export default function PromoAutoApp() {
  const canWrite = canWriteApp('promo_auto');
  const openWindow = useWindowStore((s) => s.openWindow);

  const [isAppReady, setIsAppReady] = useState(false);
  const [activeTab, setActiveTab] = useState<PromoAutoTabId>('live');
  const [liveFilter, setLiveFilter] = useState<string>('ALL');
  const [timelineView, setTimelineView] = useState<string>('SLOTS');

  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [isDirty, setIsDirty] = useState(false);

  const [dryRunMode, setDryRunMode] = useState(false);
  const [romeToday, setRomeToday] = useState('');
  const [shopifyWarning, setShopifyWarning] = useState<string | null>(null);

  // Impostazioni DB `auto_promo_settings`
  const [masterActive, setMasterActive] = useState(true);
  const [aiAutopilotEnabled, setAiAutopilotEnabled] = useState(false);
  const [aiPrioritySkus, setAiPrioritySkus] = useState<string[]>([]);
  const [newPrioritySku, setNewPrioritySku] = useState('');

  const [sloganMode, setSloganMode] = useState<'STATIC' | 'AI'>('AI');
  const [staticSlogansText, setStaticSlogansText] = useState('');
  const [blacklistedCategories, setBlacklistedCategories] = useState<string[]>([]);
  const [blacklistInput, setBlacklistInput] = useState('');

  const [dailySettings, setDailySettings] = useState({
    enabled: true,
    discount: '7',
    months: '6',
    count: '100',
  });
  const [dailyTargets, setDailyTargets] = useState<TargetFilterSelection>({
    brands: [],
    groups: [],
    families: [],
    categories: [],
  });

  const [flashSettings, setFlashSettings] = useState({
    enabled: true,
    discount: '20',
  });
  const [flashLaunches, setFlashLaunches] = useState<LaunchItem[]>([
    { startH: 14, startM: 0, durH: 1, durM: 0 },
    { startH: 23, startM: 0, durH: 1, durM: 0 },
  ]);
  const [flashTargets, setFlashTargets] = useState<TargetFilterSelection>({
    brands: [],
    groups: [],
    families: [],
    categories: [],
  });

  const [stdSettings, setStdSettings] = useState({
    enabled: true,
    discount: '15',
    months: '6',
  });
  const [stdLaunches, setStdLaunches] = useState<LaunchItem[]>([
    { startH: 7, startM: 0, durH: 1, durM: 0 },
    { startH: 12, startM: 30, durH: 1, durM: 0 },
    { startH: 16, startM: 0, durH: 1, durM: 0 },
    { startH: 20, startM: 0, durH: 1, durM: 0 },
    { startH: 21, startM: 0, durH: 1, durM: 0 },
    { startH: 22, startM: 0, durH: 1, durM: 0 },
  ]);
  const [stdTargets, setStdTargets] = useState<TargetFilterSelection>({
    brands: [],
    groups: [],
    families: [],
    categories: [],
  });

  const [taxonomy, setTaxonomy] = useState<TaxonomyBundle>({
    brands: [],
    productGroups: [],
    families: [],
    categories: [],
  });

  // Dati Live da Shopify + AiPromoEvent
  const [autoOffers, setAutoOffers] = useState<AutoOfferRow[]>([]);
  const [aiEvents, setAiEvents] = useState<AiPromoEventRow[]>([]);
  const [inspectedOffer, setInspectedOffer] = useState<AutoOfferRow | null>(null);

  const hydrateSettingsFromServer = useCallback((s: Record<string, any>) => {
    setMasterActive(Boolean(s.isActive));
    setAiAutopilotEnabled(Boolean(s.aiAutopilotEnabled));
    setAiPrioritySkus(Array.isArray(s.aiPrioritySkus) ? s.aiPrioritySkus : []);

    setSloganMode(s.sloganMode === 'AI' ? 'AI' : 'STATIC');
    setStaticSlogansText(Array.isArray(s.staticSlogans) ? s.staticSlogans.join('\n') : '');
    setBlacklistedCategories(
      Array.isArray(s.blacklistedCategories) ? s.blacklistedCategories : []
    );

    setDailySettings({
      enabled: s.dailyDealsEnabled !== false,
      discount: String(s.deadStockDiscount ?? 30),
      months: String(s.deadStockMonths ?? 6),
      count: String(s.deadStockItemCount ?? 10),
    });
    setDailyTargets({
      brands: Array.isArray(s.dailyTargetBrands) ? s.dailyTargetBrands : [],
      groups: Array.isArray(s.dailyTargetGroups) ? s.dailyTargetGroups : [],
      families: Array.isArray(s.dailyTargetFamilies) ? s.dailyTargetFamilies : [],
      categories: Array.isArray(s.dailyTargetCategories) ? s.dailyTargetCategories : [],
    });

    setFlashSettings({
      enabled: s.flashDealsEnabled !== false,
      discount: String(s.flashDealDiscount ?? 40),
    });
    setFlashLaunches(
      parseLaunchesFromStrings(
        s.flashDealHours,
        s.flashDealDurations,
        s.flashDealsPerDay,
        10
      )
    );
    setFlashTargets({
      brands: Array.isArray(s.flashTargetBrands) ? s.flashTargetBrands : [],
      groups: Array.isArray(s.flashTargetGroups) ? s.flashTargetGroups : [],
      families: Array.isArray(s.flashTargetFamilies) ? s.flashTargetFamilies : [],
      categories: Array.isArray(s.flashTargetCategories) ? s.flashTargetCategories : [],
    });

    setStdSettings({
      enabled: s.standardHourlyEnabled !== false,
      discount: String(s.standardHourlyDiscount ?? 30),
      months: String(s.standardHourlyMonths ?? 6),
    });
    setStdLaunches(
      parseLaunchesFromStrings(
        s.standardHourlyHours,
        s.standardHourlyDurations,
        s.standardHourlyPerDay,
        11
      )
    );
    setStdTargets({
      brands: Array.isArray(s.stdTargetBrands) ? s.stdTargetBrands : [],
      groups: Array.isArray(s.stdTargetGroups) ? s.stdTargetGroups : [],
      families: Array.isArray(s.stdTargetFamilies) ? s.stdTargetFamilies : [],
      categories: Array.isArray(s.stdTargetCategories) ? s.stdTargetCategories : [],
    });

    setIsDirty(false);
  }, []);

  const loadAllData = useCallback(
    async (opts?: { showSpinner?: boolean; preserveUnsavedSettings?: boolean }) => {
      if (opts?.showSpinner) setRefreshing(true);
      try {
        const [settingsRes, overviewRes, autopilotRes] = await Promise.allSettled([
          apiRequest<{
            success: boolean;
            settings: Record<string, any>;
            taxonomy: TaxonomyBundle;
            dryRunMode: boolean;
          }>('/api/admin/promo/auto/settings'),
          apiRequest<{
            success: boolean;
            dryRunMode: boolean;
            romeToday: string;
            shopifyWarning?: string | null;
            autoOffers: AutoOfferRow[];
            aiEvents: AiPromoEventRow[];
          }>('/api/admin/promo/live-overview'),
          apiRequest<{
            success: boolean;
            autopilotEnabled: boolean;
            prioritySkus: string[];
          }>('/api/admin/analytics/autopilot/status'),
        ]);

        if (settingsRes.status === 'fulfilled' && settingsRes.value?.settings) {
          setTaxonomy(
            settingsRes.value.taxonomy || {
              brands: [],
              productGroups: [],
              families: [],
              categories: [],
            }
          );
          setDryRunMode(Boolean(settingsRes.value.dryRunMode));
          if (!opts?.preserveUnsavedSettings) {
            hydrateSettingsFromServer(settingsRes.value.settings);
          }
        } else if (settingsRes.status === 'rejected') {
          toast.error(`Errore lettura impostazioni: ${settingsRes.reason?.message}`);
        }

        if (overviewRes.status === 'fulfilled') {
          setAutoOffers(overviewRes.value.autoOffers || []);
          setAiEvents(overviewRes.value.aiEvents || []);
          setRomeToday(overviewRes.value.romeToday || '');
          setShopifyWarning(overviewRes.value.shopifyWarning || null);
          setDryRunMode(Boolean(overviewRes.value.dryRunMode));
        } else if (overviewRes.status === 'rejected') {
          toast.error(`Errore panoramica live: ${overviewRes.reason?.message}`);
        }

        if (autopilotRes.status === 'fulfilled' && !opts?.preserveUnsavedSettings) {
          setAiAutopilotEnabled(Boolean(autopilotRes.value.autopilotEnabled));
          setAiPrioritySkus(autopilotRes.value.prioritySkus || []);
        }
      } finally {
        if (opts?.showSpinner) setRefreshing(false);
        setTimeout(() => setIsAppReady(true), 220);
      }
    },
    [hydrateSettingsFromServer]
  );

  useEffect(() => {
    loadAllData({ showSpinner: false });
  }, [loadAllData]);

  const handleSaveSettings = async () => {
    setSaving(true);
    try {
      const payload = {
        isActive: masterActive,
        aiAutopilotEnabled,
        aiPrioritySkus,
        dailyDealsEnabled: dailySettings.enabled,
        flashDealsEnabled: flashSettings.enabled,
        standardHourlyEnabled: stdSettings.enabled,

        deadStockDiscount: Math.max(1, Math.min(95, Number(dailySettings.discount) || 7)),
        deadStockMonths: Math.max(1, Number(dailySettings.months) || 6),
        deadStockItemCount: Math.max(1, Number(dailySettings.count) || 10),

        flashDealDiscount: Math.max(1, Math.min(95, Number(flashSettings.discount) || 20)),
        flashDealsPerDay: flashLaunches.length,
        flashDealHours: flashLaunches
          .map((l) => hourMinToDecimalString(l.startH, l.startM))
          .join(','),
        flashDealDurations: flashLaunches
          .map((l) => hourMinToDecimalString(l.durH, l.durM))
          .join(','),

        standardHourlyDiscount: Math.max(1, Math.min(95, Number(stdSettings.discount) || 15)),
        standardHourlyMonths: Math.max(1, Number(stdSettings.months) || 6),
        standardHourlyPerDay: stdLaunches.length,
        standardHourlyHours: stdLaunches
          .map((l) => hourMinToDecimalString(l.startH, l.startM))
          .join(','),
        standardHourlyDurations: stdLaunches
          .map((l) => hourMinToDecimalString(l.durH, l.durM))
          .join(','),

        blacklistedCategories,
        sloganMode,
        staticSlogans: staticSlogansText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),

        dailyTargetBrands: dailyTargets.brands,
        dailyTargetGroups: dailyTargets.groups,
        dailyTargetFamilies: dailyTargets.families,
        dailyTargetCategories: dailyTargets.categories,

        flashTargetBrands: flashTargets.brands,
        flashTargetGroups: flashTargets.groups,
        flashTargetFamilies: flashTargets.families,
        flashTargetCategories: flashTargets.categories,

        stdTargetBrands: stdTargets.brands,
        stdTargetGroups: stdTargets.groups,
        stdTargetFamilies: stdTargets.families,
        stdTargetCategories: stdTargets.categories,
      };

      const res = await apiRequest<{
        success: boolean;
        message: string;
        settings?: Record<string, any>;
      }>('/api/admin/promo/auto/settings', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (res.settings) {
        hydrateSettingsFromServer(res.settings);
      } else {
        setIsDirty(false);
      }
      toast.success(res.message || 'Impostazioni Brain Promozioni salvate!');
    } catch (err: any) {
      toast.error(err.message || 'Errore durante il salvataggio delle impostazioni.');
    } finally {
      setSaving(false);
    }
  };

  const handleRunFlashNow = async () => {
    setActionBusy('flash');
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        '/api/admin/promo/flash/run',
        { method: 'POST', body: JSON.stringify({}) }
      );
      toast.success(res.message || 'Flash Deal immediato accodato su worker-promo!');
      setTimeout(
        () => loadAllData({ showSpinner: false, preserveUnsavedSettings: true }),
        2200
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore avvio Flash Deal.');
    } finally {
      setActionBusy(null);
    }
  };

  const handleRunBrainToday = async () => {
    setActionBusy('brain');
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        '/api/admin/promo/auto/run',
        { method: 'POST', body: JSON.stringify({}) }
      );
      toast.success(res.message || 'Elaborazione Brain per OGGI accodata!');
      setTimeout(
        () => loadAllData({ showSpinner: false, preserveUnsavedSettings: true }),
        2800
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore avvio Brain Promozioni.');
    } finally {
      setActionBusy(null);
    }
  };

  const handleSyncState = async () => {
    setActionBusy('sync');
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        '/api/admin/promo/auto/sync-state',
        { method: 'POST', body: JSON.stringify({}) }
      );
      toast.success(res.message || 'Pulizia scadute e riallineamento lock accodati!');
      setTimeout(
        () => loadAllData({ showSpinner: false, preserveUnsavedSettings: true }),
        2200
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore sincronizzazione stato promozioni.');
    } finally {
      setActionBusy(null);
    }
  };

  const handleToggleAutopilot = async (enabled: boolean) => {
    setAiAutopilotEnabled(enabled);
    try {
      await apiRequest('/api/admin/analytics/autopilot/toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      });
      toast.success(
        enabled
          ? 'Autopilot Gemini attivato: inietterà gli SKU ad alto intento nel Brain.'
          : 'Autopilot Gemini disattivato.'
      );
    } catch (err: any) {
      setAiAutopilotEnabled(!enabled);
      toast.error(err.message || 'Errore aggiornamento Autopilot Gemini.');
    }
  };

  const handleTriggerAutopilot = async () => {
    setActionBusy('autopilot');
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        '/api/admin/analytics/autopilot/trigger',
        { method: 'POST', body: JSON.stringify({}) }
      );
      toast.success(res.message || 'Analisi Gemini Marketing Supervisor avviata!');
      setTimeout(
        () => loadAllData({ showSpinner: false, preserveUnsavedSettings: true }),
        2500
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore avvio Gemini Supervisor.');
    } finally {
      setActionBusy(null);
    }
  };

  const handleDeleteOffer = async (offer: AutoOfferRow) => {
    const cleanId = extractNumericMetaobjectId(offer.id);
    if (!cleanId) return;
    setDeletingId(offer.id);
    try {
      const res = await apiRequest<{ success: boolean; message: string }>(
        `/api/admin/promo/${encodeURIComponent(cleanId)}`,
        { method: 'DELETE' }
      );
      toast.success(res.message || 'Eliminazione offerta accodata.');
      setAutoOffers((prev) => prev.filter((o) => o.id !== offer.id));
      if (inspectedOffer?.id === offer.id) setInspectedOffer(null);
      setTimeout(
        () => loadAllData({ showSpinner: false, preserveUnsavedSettings: true }),
        2000
      );
    } catch (err: any) {
      toast.error(err.message || 'Errore eliminazione offerta.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleLaunchesCountChange = (
    rawVal: string,
    setter: React.Dispatch<React.SetStateAction<LaunchItem[]>>,
    defaultHour: number
  ) => {
    let count = parseInt(rawVal, 10);
    if (Number.isNaN(count) || count < 1) count = 1;
    if (count > 12) count = 12;
    setIsDirty(true);
    setter((prev) => {
      const next = [...prev];
      while (next.length > count) next.pop();
      while (next.length < count) {
        const last = next[next.length - 1];
        next.push(
          last
            ? { ...last, startH: (last.startH + 2) % 24 }
            : { startH: defaultHour, startM: 0, durH: 1, durM: 0 }
        );
      }
      return next;
    });
  };

  const renderLaunchesEditor = (
    launches: LaunchItem[],
    setter: React.Dispatch<React.SetStateAction<LaunchItem[]>>
  ) => (
    <div className="ui-form-grid-2">
      {launches.map((l, idx) => (
        <div
          key={idx}
          style={{
            padding: 'var(--spacing-md)',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--color-border)',
            background: 'var(--color-bg-elevated)',
          }}
          className="ui-stack-sm"
        >
          <div className="ui-row-between">
            <span className="ui-text-strong-sm">Lancio #{idx + 1}</span>
            <Badge variant="neutral" size="sm" className="ui-mono">
              {formatLaunchEndPreview(l)}
            </Badge>
          </div>

          <div className="ui-form-grid-2">
            <FieldBlock label="Orario Inizio (Ora : Min)">
              <div className="ui-row-wrap">
                <div style={{ flex: 1, minWidth: 72 }}>
                  <Select
                    value={String(l.startH)}
                    disabled={!canWrite}
                    options={HOUR_OPTIONS}
                    onChange={(e) => {
                      setIsDirty(true);
                      setter((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, startH: Number(e.target.value) } : item
                        )
                      );
                    }}
                  />
                </div>
                <span className="ui-text-strong-sm">:</span>
                <div style={{ flex: 1, minWidth: 72 }}>
                  <Select
                    value={String(l.startM)}
                    disabled={!canWrite}
                    options={buildStartMinuteOptions(l.startM)}
                    onChange={(e) => {
                      setIsDirty(true);
                      setter((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, startM: Number(e.target.value) } : item
                        )
                      );
                    }}
                  />
                </div>
              </div>
            </FieldBlock>

            <FieldBlock label="Durata (Ore + Min)">
              <div className="ui-row-wrap">
                <div style={{ flex: 1, minWidth: 72 }}>
                  <Select
                    value={String(l.durH)}
                    disabled={!canWrite}
                    options={DURATION_HOUR_OPTIONS}
                    onChange={(e) => {
                      setIsDirty(true);
                      setter((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, durH: Number(e.target.value) } : item
                        )
                      );
                    }}
                  />
                </div>
                <div style={{ flex: 1, minWidth: 72 }}>
                  <Select
                    value={String(l.durM)}
                    disabled={!canWrite}
                    options={buildMinuteOptions(l.durM)}
                    onChange={(e) => {
                      setIsDirty(true);
                      setter((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, durM: Number(e.target.value) } : item
                        )
                      );
                    }}
                  />
                </div>
              </div>
            </FieldBlock>
          </div>
        </div>
      ))}
    </div>
  );

  const activeNowCount = useMemo(
    () => autoOffers.filter((o) => o.liveState === 'ACTIVE_NOW').length,
    [autoOffers]
  );
  const scheduledCount = useMemo(
    () => autoOffers.filter((o) => o.liveState === 'SCHEDULED').length,
    [autoOffers]
  );
  const expiredCount = useMemo(
    () => autoOffers.filter((o) => o.liveState === 'EXPIRED').length,
    [autoOffers]
  );

  const filteredAutoOffers = useMemo(() => {
    return autoOffers.filter((o) => {
      if (liveFilter === 'ALL') return true;
      if (liveFilter === 'ACTIVE_NOW') return o.liveState === 'ACTIVE_NOW';
      if (liveFilter === 'SCHEDULED') return o.liveState === 'SCHEDULED';
      if (liveFilter === 'EXPIRED') return o.liveState === 'EXPIRED';
      return o.category === liveFilter;
    });
  }, [autoOffers, liveFilter]);

  const timelineScheduleRows = useMemo(() => {
    const rows: Array<{
      id: string;
      timestamp: number;
      dateTimeLabel: string;
      eventKind: 'START' | 'END';
      category: string;
      title: string;
      discountLabel: string;
      liveState: LiveOfferStatus;
    }> = [];

    for (const o of autoOffers) {
      if (o.startsAt) {
        const ts = new Date(o.startsAt).getTime();
        if (Number.isFinite(ts)) {
          rows.push({
            id: `${o.id}-start`,
            timestamp: ts,
            dateTimeLabel: formatRomeDateTime(o.startsAt, o.category === 'DAILY_DEAL'),
            eventKind: 'START',
            category: o.typeLabel,
            title: o.title,
            discountLabel: o.discountLabel,
            liveState: o.liveState,
          });
        }
      }
      if (o.endsAt && o.category !== 'DAILY_DEAL') {
        const ts = new Date(o.endsAt).getTime();
        if (Number.isFinite(ts)) {
          rows.push({
            id: `${o.id}-end`,
            timestamp: ts,
            dateTimeLabel: formatRomeDateTime(o.endsAt),
            eventKind: 'END',
            category: o.typeLabel,
            title: o.title,
            discountLabel: o.discountLabel,
            liveState: o.liveState,
          });
        }
      }
    }

    return rows.sort((a, b) => a.timestamp - b.timestamp);
  }, [autoOffers]);

  const liveOfferColumns: DataTableColumn<AutoOfferRow>[] = useMemo(
    () => [
      {
        key: 'status',
        header: 'Stato',
        width: 145,
        render: (row) => renderStatusBadge(row.liveState),
      },
      {
        key: 'type',
        header: 'Tipologia',
        width: 175,
        render: (row) => (
          <div className="ui-stack-sm">
            <Badge
              variant={
                row.category === 'FLASH_DEAL'
                  ? 'danger'
                  : row.category === 'DAILY_DEAL'
                    ? 'success'
                    : 'primary'
              }
              size="sm"
            >
              {row.typeLabel}
            </Badge>
            <span className="ui-text-muted-xs ui-mono">{row.handle}</span>
          </div>
        ),
      },
      {
        key: 'discount',
        header: 'Sconto',
        width: 95,
        align: 'center',
        render: (row) => (
          <Badge variant="warning" size="md" className="ui-mono">
            {row.discountLabel}
          </Badge>
        ),
      },
      {
        key: 'slogan',
        header: 'Slogan & Copy Live',
        render: (row) => (
          <div className="ui-stack-sm">
            <span className="ui-text-strong-sm">{row.title}</span>
            {row.products[0] && (
              <span className="ui-text-muted-xs">
                {row.productCount === 1
                  ? `[${row.products[0].sku}] ${row.products[0].title} · €${row.products[0].price.toFixed(2)}`
                  : `${row.productCount} articoli selezionati (es. ${row.products
                      .slice(0, 3)
                      .map((p) => p.sku)
                      .join(', ')})`}
              </span>
            )}
          </div>
        ),
      },
      {
        key: 'window',
        header: 'Finestra (Roma)',
        width: 195,
        render: (row) =>
          row.category === 'DAILY_DEAL' ? (
            <div className="ui-stack-sm">
              <span className="ui-text-strong-sm ui-mono">
                {formatRomeDateTime(row.validDate, true)}
              </span>
              <span className="ui-text-muted-xs">Intera giornata (00:00 → 23:59)</span>
            </div>
          ) : (
            <div className="ui-stack-sm ui-mono">
              <span className="ui-text-strong-sm">{formatRomeDateTime(row.startsAt)}</span>
              <span className="ui-text-muted-xs">fino a {formatRomeDateTime(row.endsAt)}</span>
            </div>
          ),
      },
      {
        key: 'products',
        header: 'Prodotti',
        width: 115,
        align: 'center',
        render: (row) => (
          <Button
            variant="modern"
            size="sm"
            icon={<Eye size={13} />}
            onClick={() => setInspectedOffer(row)}
          >
            {row.productCount} pz
          </Button>
        ),
      },
      {
        key: 'actions',
        header: 'Azioni',
        width: 110,
        align: 'right',
        stickyRight: true,
        render: (row) => (
          <Button
            variant="danger"
            size="sm"
            icon={<Trash2 size={13} />}
            disabled={!canWrite || deletingId === row.id}
            onClick={() => handleDeleteOffer(row)}
          >
            {deletingId === row.id ? '...' : 'Elimina'}
          </Button>
        ),
      },
    ],
    [canWrite, deletingId]
  );

  const aiEventColumns: DataTableColumn<AiPromoEventRow>[] = useMemo(
    () => [
      {
        key: 'state',
        header: 'Stato',
        width: 140,
        render: (row) => renderStatusBadge(row.liveState),
      },
      {
        key: 'type',
        header: 'Modulo AI',
        width: 155,
        render: (row) => (
          <Badge
            variant={
              row.promoType === 'FLASH_DEAL'
                ? 'danger'
                : row.promoType === 'DAILY_DEAL'
                  ? 'success'
                  : 'primary'
            }
            size="sm"
          >
            {row.promoType}
          </Badge>
        ),
      },
      {
        key: 'title',
        header: 'Titolo & Copy Generato',
        render: (row) => (
          <div className="ui-stack-sm">
            <span className="ui-text-strong-sm">{row.title}</span>
            <span className="ui-text-muted-xs">{row.description}</span>
          </div>
        ),
      },
      {
        key: 'discount',
        header: 'Sconto',
        width: 95,
        align: 'center',
        render: (row) => (
          <Badge variant="warning" size="sm" className="ui-mono">
            -{row.discount}%
          </Badge>
        ),
      },
      {
        key: 'window',
        header: 'Inizio → Fine',
        width: 210,
        render: (row) => (
          <div className="ui-stack-sm ui-mono">
            <span className="ui-text-strong-sm">{formatRomeDateTime(row.startsAt)}</span>
            <span className="ui-text-muted-xs">→ {formatRomeDateTime(row.endsAt)}</span>
          </div>
        ),
      },
      {
        key: 'items',
        header: 'Articoli',
        width: 100,
        align: 'center',
        render: (row) => <span className="ui-mono">{row.productCount}</span>,
      },
    ],
    []
  );

  return (
    <>
      <AppSplashScreen
        isLoading={!isAppReady}
        appName="Brain Promozioni (Auto)"
        icon={<Bot size={52} color="var(--color-primary)" />}
      />

      <AppShell
        isReady={isAppReady}
        header={
          <StickyHeader paddingY="sm">
            <AppToolbar
              navigation={
                <Tabs
                  activeTab={activeTab}
                  onChange={(id) => setActiveTab(String(id) as PromoAutoTabId)}
                  tabs={[
                    {
                      id: 'live',
                      label: `Offerte Attive & Programmate (${activeNowCount + scheduledCount})`,
                      icon: <CheckCircle2 size={14} />,
                    },
                    {
                      id: 'daily',
                      label: `Giornaliere (-${dailySettings.discount}%)`,
                      icon: <Package size={14} />,
                    },
                    {
                      id: 'flash',
                      label: `Flash (-${flashSettings.discount}% · ${flashLaunches.length})`,
                      icon: <Flame size={14} />,
                    },
                    {
                      id: 'std',
                      label: `Orarie Standard (-${stdSettings.discount}% · ${stdLaunches.length})`,
                      icon: <Clock size={14} />,
                    },
                    {
                      id: 'timeline',
                      label: `Timeline (${aiEvents.length})`,
                      icon: <Calendar size={14} />,
                    },
                  ]}
                />
              }
              actions={
                <>
                  <Badge variant={dryRunMode ? 'warning' : 'success'} size="sm">
                    {dryRunMode ? 'Dry-Run Shopify' : 'Shopify Live'}
                  </Badge>

                  <Switch
                    checked={masterActive}
                    disabled={!canWrite}
                    onChange={(v) => {
                      setMasterActive(v);
                      setIsDirty(true);
                    }}
                    label={masterActive ? 'Brain ON' : 'Brain OFF'}
                  />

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
                    onClick={() =>
                      loadAllData({ showSpinner: true, preserveUnsavedSettings: isDirty })
                    }
                  >
                    {refreshing ? 'Aggiorno...' : 'Aggiorna'}
                  </Button>

                  <Button
                    variant="primary"
                    size="sm"
                    icon={<Save size={14} />}
                    disabled={!canWrite || saving}
                    onClick={handleSaveSettings}
                  >
                    {saving
                      ? 'Salvataggio...'
                      : isDirty
                        ? 'Salva Impostazioni *'
                        : 'Salva Impostazioni'}
                  </Button>
                </>
              }
            />
          </StickyHeader>
        }
      >
        {isDirty && (
          <AlertBanner
            variant="warning"
            icon={<AlertTriangle size={18} />}
            title="Hai modifiche non ancora salvate nella configurazione del Brain Promozioni"
            description="Premi «Salva Impostazioni» in alto a destra per scrivere i nuovi parametri in auto_promo_settings."
            actions={
              <Button
                variant="primary"
                size="sm"
                icon={<Save size={14} />}
                disabled={saving}
                onClick={handleSaveSettings}
              >
                Salva Ora
              </Button>
            }
          />
        )}

        {shopifyWarning && (
          <AlertBanner
            variant="warning"
            icon={<AlertTriangle size={18} />}
            title="Avviso lettura live Shopify"
            description={shopifyWarning}
          />
        )}

        {/* TAB 1: OFFERTE ATTIVE & PROGRAMMATE */}
        {activeTab === 'live' && (
          <div className="ui-stack-lg">
            <KpiGrid>
              <StatCard
                title="Motore Brain AI"
                value={masterActive ? 'ATTIVO' : 'SPENTO'}
                icon={<Bot size={18} />}
              />
              <StatCard
                title="In Corso Ora su Shopify"
                value={activeNowCount}
                icon={<CheckCircle2 size={18} />}
              />
              <StatCard
                title="Programmate Oggi / Domani"
                value={scheduledCount}
                icon={<Clock size={18} />}
              />
              <StatCard
                title="Autopilot Gemini"
                value={
                  aiAutopilotEnabled
                    ? `ON (${aiPrioritySkus.length} SKU)`
                    : 'DISATTIVATO'
                }
                icon={<Sparkles size={18} />}
              />
            </KpiGrid>

            <AppSection
              icon={<Zap size={16} />}
              title="Regia Operativa & Comandi Manuali Worker-Promo"
              subtitle={`Data operativa Europe/Rome: ${
                romeToday ? formatRomeDateTime(romeToday, true) : 'Oggi'
              } · Slogan: ${sloganMode === 'AI' ? 'Dinamico Gemini AI' : 'Frasi Statiche'} · Daily -${
                dailySettings.discount
              }% (${dailySettings.count} pz) · Flash -${flashSettings.discount}% (${
                flashLaunches.length
              } lanci) · Orarie -${stdSettings.discount}% (${stdLaunches.length} lanci)`}
              badge={
                expiredCount > 0 ? (
                  <Badge variant="warning" size="sm">
                    {expiredCount} scadute da pulire
                  </Badge>
                ) : (
                  <Badge variant="success" size="sm">
                    Stato allineato
                  </Badge>
                )
              }
            >
              <div className="ui-row-between">
                <div className="ui-row-wrap">
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<Zap size={14} />}
                    disabled={!canWrite || actionBusy !== null}
                    onClick={handleRunFlashNow}
                  >
                    {actionBusy === 'flash' ? 'Avvio in corso...' : '⚡ 1 Flash Deal ORA'}
                  </Button>

                  <Button
                    variant="modern"
                    size="sm"
                    icon={<Moon size={14} />}
                    disabled={!canWrite || actionBusy !== null}
                    onClick={handleRunBrainToday}
                  >
                    {actionBusy === 'brain'
                      ? 'Elaborazione...'
                      : '🌙 Forza Elaborazione Oggi'}
                  </Button>

                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<RefreshCcw size={14} />}
                    disabled={!canWrite || actionBusy !== null}
                    onClick={handleSyncState}
                  >
                    {actionBusy === 'sync'
                      ? 'Pulizia...'
                      : '🧹 Pulisci Scadute & Riallinea'}
                  </Button>
                </div>

                <div className="ui-row-wrap">
                  <Switch
                    checked={aiAutopilotEnabled}
                    disabled={!canWrite}
                    onChange={handleToggleAutopilot}
                    label="Autopilot Gemini"
                  />
                  <Button
                    variant="modern"
                    size="sm"
                    icon={<Sparkles size={14} />}
                    disabled={!canWrite || actionBusy !== null}
                    onClick={handleTriggerAutopilot}
                  >
                    {actionBusy === 'autopilot' ? 'Analisi...' : 'Analizza SKU Prioritari'}
                  </Button>
                </div>
              </div>

              {(aiAutopilotEnabled || aiPrioritySkus.length > 0) && (
                <div
                  style={{
                    marginTop: 'var(--spacing-md)',
                    paddingTop: 'var(--spacing-md)',
                    borderTop: '1px solid var(--color-border)',
                  }}
                  className="ui-stack-sm"
                >
                  <div className="ui-row-between">
                    <span className="ui-field-label">
                      SKU ad Alto Intento raccomandati da Gemini Supervisor ({aiPrioritySkus.length})
                    </span>
                    <div className="ui-row-wrap">
                      <TextInput
                        placeholder="Aggiungi SKU prioritario..."
                        value={newPrioritySku}
                        onChange={(e) => setNewPrioritySku(e.target.value)}
                      />
                      <Button
                        variant="modern"
                        size="sm"
                        icon={<Plus size={14} />}
                        disabled={!canWrite || !newPrioritySku.trim()}
                        onClick={() => {
                          const s = newPrioritySku.trim().toUpperCase();
                          if (s && !aiPrioritySkus.includes(s)) {
                            setAiPrioritySkus([...aiPrioritySkus, s]);
                            setNewPrioritySku('');
                            setIsDirty(true);
                          }
                        }}
                      >
                        Aggiungi
                      </Button>
                    </div>
                  </div>

                  {aiPrioritySkus.length > 0 ? (
                    <div className="ui-pill-list">
                      {aiPrioritySkus.map((sku) => (
                        <Badge key={sku} variant="primary" size="sm" className="ui-mono">
                          {sku}
                          {canWrite && (
                            <X
                              size={12}
                              style={{ cursor: 'pointer', marginLeft: 4, verticalAlign: 'middle' }}
                              onClick={() => {
                                setAiPrioritySkus(aiPrioritySkus.filter((x) => x !== sku));
                                setIsDirty(true);
                              }}
                            />
                          )}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <span className="ui-text-muted-xs">
                      Nessuno SKU prioritario attualmente in coda. Premi «Analizza SKU Prioritari» o attendi il cron di mezzanotte.
                    </span>
                  )}
                </div>
              )}
            </AppSection>

            <AppSection
              icon={<CheckCircle2 size={16} />}
              title="Offerte Automatiche Live & Programmate su Shopify"
              subtitle="Lettura diretta in tempo reale dei Metaobject archelia_giornaliero e archelia_orario arricchiti con anagrafica Zucchetti / Elmark."
              actions={
                <SegmentedControl
                  value={liveFilter}
                  onChange={setLiveFilter}
                  options={[
                    { value: 'ALL', label: `Tutte (${autoOffers.length})` },
                    { value: 'ACTIVE_NOW', label: `In Corso (${activeNowCount})` },
                    { value: 'SCHEDULED', label: `Programmate (${scheduledCount})` },
                    {
                      value: 'DAILY_DEAL',
                      label: `Daily (${autoOffers.filter((o) => o.category === 'DAILY_DEAL').length})`,
                    },
                    {
                      value: 'FLASH_DEAL',
                      label: `Flash (${autoOffers.filter((o) => o.category === 'FLASH_DEAL').length})`,
                    },
                    {
                      value: 'STANDARD_HOURLY',
                      label: `Orarie (${
                        autoOffers.filter((o) => o.category === 'STANDARD_HOURLY').length
                      })`,
                    },
                  ]}
                />
              }
            >
              <DataTable
                columns={liveOfferColumns}
                data={filteredAutoOffers}
                rowKey={(row) => row.id}
                loading={refreshing && autoOffers.length === 0}
                emptyTitle="Nessuna offerta automatica trovata per questo filtro"
                emptySubtitle="Puoi avviare subito il Brain per oggi o lanciare un Flash Deal istantaneo dalla regia qui sopra."
                getRowTone={(row) =>
                  row.liveState === 'ACTIVE_NOW'
                    ? 'success'
                    : row.liveState === 'EXPIRED'
                      ? 'muted'
                      : 'default'
                }
              />
            </AppSection>
          </div>
        )}

        {/* TAB 2: GIORNALIERE (DEAD STOCK) */}
        {activeTab === 'daily' && (
          <div className="ui-stack-lg">
            <AppSection
              icon={<Package size={16} />}
              title="Promozioni Giornaliere (Selezione Dead Stock / Rotazione)"
              subtitle="Genera un blocco quotidiano valido dalle 00:00 alle 23:59 (fuso Europe/Rome) su archelia_giornaliero + sconto automatico Shopify."
              actions={
                <Switch
                  checked={dailySettings.enabled}
                  disabled={!canWrite}
                  onChange={(v) => {
                    setDailySettings({ ...dailySettings, enabled: v });
                    setIsDirty(true);
                  }}
                  label={dailySettings.enabled ? 'Modulo Attivo' : 'Modulo Disattivato'}
                />
              }
            >
              <div className="ui-form-grid-3">
                <TextInput
                  label="Sconto Fisso Giornaliero (%)"
                  type="number"
                  min={1}
                  max={95}
                  disabled={!canWrite}
                  value={dailySettings.discount}
                  onChange={(e) => {
                    setDailySettings({ ...dailySettings, discount: e.target.value });
                    setIsDirty(true);
                  }}
                />
                <TextInput
                  label="Soglia Fermo Magazzino (Mesi)"
                  type="number"
                  min={1}
                  disabled={!canWrite}
                  value={dailySettings.months}
                  onChange={(e) => {
                    setDailySettings({ ...dailySettings, months: e.target.value });
                    setIsDirty(true);
                  }}
                />
                <TextInput
                  label="Prodotti da Inserire ogni Giorno (Qtà)"
                  type="number"
                  min={1}
                  max={250}
                  disabled={!canWrite}
                  value={dailySettings.count}
                  onChange={(e) => {
                    setDailySettings({ ...dailySettings, count: e.target.value });
                    setIsDirty(true);
                  }}
                />
              </div>
            </AppSection>

            <TaxonomyFilterEditor
              label="Filtri Categoria / Marca per Promozioni Giornaliere"
              selection={dailyTargets}
              onChange={(next) => {
                setDailyTargets(next);
                setIsDirty(true);
              }}
              taxonomy={taxonomy}
              disabled={!canWrite}
            />
          </div>
        )}

        {/* TAB 3: FLASH DEALS */}
        {activeTab === 'flash' && (
          <div className="ui-stack-lg">
            <AppSection
              icon={<Flame size={16} />}
              title="Flash Deals a Scarsità Controllata (1 Solo Pezzo)"
              subtitle="Durante la finestra attiva blocca la disponibilità vetrina a 1 pezzo (isFlashPromoLock) e si chiude istantaneamente appena venduto o scaduto."
              actions={
                <Switch
                  checked={flashSettings.enabled}
                  disabled={!canWrite}
                  onChange={(v) => {
                    setFlashSettings({ ...flashSettings, enabled: v });
                    setIsDirty(true);
                  }}
                  label={flashSettings.enabled ? 'Modulo Attivo' : 'Modulo Disattivato'}
                />
              }
            >
              <div className="ui-stack-md">
                <div className="ui-form-grid-2">
                  <TextInput
                    label="Sconto Flash Deal (%)"
                    type="number"
                    min={1}
                    max={95}
                    disabled={!canWrite}
                    value={flashSettings.discount}
                    onChange={(e) => {
                      setFlashSettings({ ...flashSettings, discount: e.target.value });
                      setIsDirty(true);
                    }}
                  />
                  <TextInput
                    label="Numero Lanci Flash al Giorno (1 - 12)"
                    type="number"
                    min={1}
                    max={12}
                    disabled={!canWrite}
                    value={String(flashLaunches.length)}
                    onChange={(e) =>
                      handleLaunchesCountChange(e.target.value, setFlashLaunches, 14)
                    }
                  />
                </div>

                <FieldBlock label="Programmazione Orari e Durate Lanci Flash (Europe/Rome)">
                  {renderLaunchesEditor(flashLaunches, setFlashLaunches)}
                </FieldBlock>
              </div>
            </AppSection>

            <TaxonomyFilterEditor
              label="Filtri Categoria / Marca per Flash Deals"
              selection={flashTargets}
              onChange={(next) => {
                setFlashTargets(next);
                setIsDirty(true);
              }}
              taxonomy={taxonomy}
              disabled={!canWrite}
            />
          </div>
        )}

        {/* TAB 4: ORARIE STANDARD + REGOLE COPYWRITING & BLACKLIST */}
        {activeTab === 'std' && (
          <div className="ui-stack-lg">
            <AppSection
              icon={<Clock size={16} />}
              title="Offerte Orarie Standard a Tempo"
              subtitle="Offerte orarie multi-slot senza forzatura inventario a 1 pezzo. Supporta frazioni orarie esatte (es. 12:30 salvato come 12.5)."
              actions={
                <Switch
                  checked={stdSettings.enabled}
                  disabled={!canWrite}
                  onChange={(v) => {
                    setStdSettings({ ...stdSettings, enabled: v });
                    setIsDirty(true);
                  }}
                  label={stdSettings.enabled ? 'Modulo Attivo' : 'Modulo Disattivato'}
                />
              }
            >
              <div className="ui-stack-md">
                <div className="ui-form-grid-3">
                  <TextInput
                    label="Sconto Orario Standard (%)"
                    type="number"
                    min={1}
                    max={95}
                    disabled={!canWrite}
                    value={stdSettings.discount}
                    onChange={(e) => {
                      setStdSettings({ ...stdSettings, discount: e.target.value });
                      setIsDirty(true);
                    }}
                  />
                  <TextInput
                    label="Soglia Fermo Magazzino (Mesi)"
                    type="number"
                    min={1}
                    disabled={!canWrite}
                    value={stdSettings.months}
                    onChange={(e) => {
                      setStdSettings({ ...stdSettings, months: e.target.value });
                      setIsDirty(true);
                    }}
                  />
                  <TextInput
                    label="Numero Lanci Orari al Giorno (1 - 12)"
                    type="number"
                    min={1}
                    max={12}
                    disabled={!canWrite}
                    value={String(stdLaunches.length)}
                    onChange={(e) => handleLaunchesCountChange(e.target.value, setStdLaunches, 11)}
                  />
                </div>

                <FieldBlock label="Programmazione Orari e Durate Offerte Standard (Europe/Rome)">
                  {renderLaunchesEditor(stdLaunches, setStdLaunches)}
                </FieldBlock>
              </div>
            </AppSection>

            <TaxonomyFilterEditor
              label="Filtri Categoria / Marca per Offerte Orarie Standard"
              selection={stdTargets}
              onChange={(next) => {
                setStdTargets(next);
                setIsDirty(true);
              }}
              taxonomy={taxonomy}
              disabled={!canWrite}
            />

            <div className="ui-form-grid-2">
              <AppSection
                icon={<Sparkles size={16} />}
                title="Generazione Slogan & Copywriting"
                subtitle="Scegli se generare slogan unici con Gemini AI per ogni prodotto o ruotare una lista di frasi predefinite."
              >
                <div className="ui-stack-md">
                  <SegmentedControl
                    value={sloganMode}
                    disabled={!canWrite}
                    onChange={(val) => {
                      setSloganMode(val as 'STATIC' | 'AI');
                      setIsDirty(true);
                    }}
                    options={[
                      {
                        value: 'AI',
                        label: 'Dinamica Gemini AI',
                        icon: <Sparkles size={14} />,
                      },
                      {
                        value: 'STATIC',
                        label: 'Frasi Standard a Rotazione',
                      },
                    ]}
                  />

                  {sloganMode === 'STATIC' && (
                    <FieldBlock label="Frasi Standard (una per riga)">
                      <textarea
                        rows={4}
                        disabled={!canWrite}
                        value={staticSlogansText}
                        onChange={(e) => {
                          setStaticSlogansText(e.target.value);
                          setIsDirty(true);
                        }}
                        placeholder={'Offerta Imperdibile!\nSolo per poche ore...'}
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
                    </FieldBlock>
                  )}
                </div>
              </AppSection>

              <AppSection
                icon={<AlertTriangle size={16} />}
                title="Blacklist Categorie Escluse dal Brain"
                subtitle="Le categorie qui elencate non verranno mai messe in sconto automatico da Daily, Flash o Standard."
              >
                <div className="ui-stack-md">
                  <div className="ui-row-wrap">
                    <div style={{ flex: 1, minWidth: 180 }}>
                      <Select
                        value=""
                        disabled={!canWrite}
                        placeholder="Seleziona categoria da escludere..."
                        options={taxonomy.categories.map((c) => ({
                          value: c.code,
                          label: c.name !== c.code ? `${c.code} · ${c.name}` : c.code,
                        }))}
                        onChange={(e) => {
                          const code = e.target.value.trim();
                          if (code && !blacklistedCategories.includes(code)) {
                            setBlacklistedCategories([...blacklistedCategories, code]);
                            setIsDirty(true);
                          }
                        }}
                      />
                    </div>
                    <TextInput
                      placeholder="Oppure codice manuale (es. CV01)"
                      disabled={!canWrite}
                      value={blacklistInput}
                      onChange={(e) => setBlacklistInput(e.target.value)}
                    />
                    <Button
                      variant="modern"
                      size="sm"
                      icon={<Plus size={14} />}
                      disabled={!canWrite || !blacklistInput.trim()}
                      onClick={() => {
                        const codes = blacklistInput
                          .split(',')
                          .map((s) => s.trim().toUpperCase())
                          .filter(Boolean);
                        const merged = Array.from(new Set([...blacklistedCategories, ...codes]));
                        setBlacklistedCategories(merged);
                        setBlacklistInput('');
                        setIsDirty(true);
                      }}
                    >
                      Escludi
                    </Button>
                  </div>

                  {blacklistedCategories.length > 0 ? (
                    <div className="ui-pill-list">
                      {blacklistedCategories.map((code) => (
                        <Badge key={code} variant="danger" size="sm" className="ui-mono">
                          {code}
                          {canWrite && (
                            <X
                              size={12}
                              style={{ cursor: 'pointer', marginLeft: 4, verticalAlign: 'middle' }}
                              onClick={() => {
                                setBlacklistedCategories(
                                  blacklistedCategories.filter((c) => c !== code)
                                );
                                setIsDirty(true);
                              }}
                            />
                          )}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <span className="ui-text-muted-xs">
                      Nessuna categoria esclusa in Blacklist.
                    </span>
                  )}
                </div>
              </AppSection>
            </div>
          </div>
        )}

        {/* TAB 5: TIMELINE EVENTI */}
        {activeTab === 'timeline' && (
          <div className="ui-stack-lg">
            <AppSection
              icon={<Calendar size={16} />}
              title="Timeline Programmazione & Storico Brain AI"
              subtitle="Cronologia completa delle attivazioni/chiusure sui Metaobject Shopify e registro storico ai_promo_events su PostgreSQL."
              actions={
                <SegmentedControl
                  value={timelineView}
                  onChange={setTimelineView}
                  options={[
                    {
                      value: 'SLOTS',
                      label: `Transizioni Orarie Live (${timelineScheduleRows.length})`,
                    },
                    {
                      value: 'HISTORY',
                      label: `Storico AI Events DB (${aiEvents.length})`,
                    },
                  ]}
                />
              }
            >
              {timelineView === 'SLOTS' ? (
                <DataTable
                  columns={[
                    {
                      key: 'dt',
                      header: 'Data & Ora (Roma)',
                      width: 175,
                      render: (r) => <span className="ui-mono ui-text-strong-sm">{r.dateTimeLabel}</span>,
                    },
                    {
                      key: 'action',
                      header: 'Evento',
                      width: 140,
                      render: (r) => (
                        <Badge
                          variant={r.eventKind === 'START' ? 'success' : 'neutral'}
                          size="sm"
                        >
                          {r.eventKind === 'START' ? 'ATTIVAZIONE' : 'CHIUSURA'}
                        </Badge>
                      ),
                    },
                    {
                      key: 'cat',
                      header: 'Modulo',
                      width: 170,
                      render: (r) => <span className="ui-text-strong-sm">{r.category}</span>,
                    },
                    {
                      key: 'disc',
                      header: 'Sconto',
                      width: 95,
                      align: 'center',
                      render: (r) => (
                        <Badge variant="warning" size="sm" className="ui-mono">
                          {r.discountLabel}
                        </Badge>
                      ),
                    },
                    {
                      key: 'title',
                      header: 'Offerta Coinvolta',
                      render: (r) => <span>{r.title}</span>,
                    },
                    {
                      key: 'st',
                      header: 'Stato Attuale',
                      width: 145,
                      render: (r) => renderStatusBadge(r.liveState),
                    },
                  ]}
                  data={timelineScheduleRows}
                  rowKey={(r) => r.id}
                  emptyTitle="Nessuna transizione oraria attiva al momento"
                />
              ) : (
                <DataTable
                  columns={aiEventColumns}
                  data={aiEvents}
                  rowKey={(r) => r.id}
                  emptyTitle="Nessun evento registrato in ai_promo_events"
                />
              )}
            </AppSection>
          </div>
        )}
      </AppShell>

      {/* MODALE ISPEZIONE PRODOTTI COINVOLTI NELL'OFFERTA */}
      <Modal
        isOpen={Boolean(inspectedOffer)}
        onClose={() => setInspectedOffer(null)}
        size="lg"
        title={
          inspectedOffer
            ? `${inspectedOffer.typeLabel} · ${inspectedOffer.discountLabel} (${inspectedOffer.productCount} prodotti)`
            : 'Prodotti Offerta'
        }
        footer={
          <div className="ui-row-between" style={{ width: '100%' }}>
            <span className="ui-text-muted-xs ui-mono">{inspectedOffer?.id}</span>
            <Button variant="secondary" size="sm" onClick={() => setInspectedOffer(null)}>
              Chiudi
            </Button>
          </div>
        }
      >
        {inspectedOffer && (
          <div className="ui-stack-md">
            <div className="ui-row-between">
              <span className="ui-text-strong-sm">{inspectedOffer.title}</span>
              {renderStatusBadge(inspectedOffer.liveState)}
            </div>

            <DataTable
              density="compact"
              maxHeight={420}
              rowKey={(p) => p.gid}
              data={inspectedOffer.products}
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
                  render: (p) => (
                    <div className="ui-row-wrap">
                      {p.imageUrl && (
                        <img
                          src={p.imageUrl}
                          alt={p.sku}
                          style={{
                            width: 32,
                            height: 32,
                            objectFit: 'cover',
                            borderRadius: 'var(--radius-sm)',
                            border: '1px solid var(--color-border)',
                          }}
                        />
                      )}
                      <span>{p.title}</span>
                    </div>
                  ),
                },
                {
                  key: 'price',
                  header: 'Listino → Promo',
                  width: 155,
                  align: 'right',
                  render: (p) => {
                    const discounted =
                      p.price * (1 - (inspectedOffer.discount || 0) / 100);
                    return (
                      <div className="ui-stack-sm ui-mono">
                        <span className="ui-text-strong-sm">€{discounted.toFixed(2)}</span>
                        <span className="ui-text-muted-xs" style={{ textDecoration: 'line-through' }}>
                          €{p.price.toFixed(2)}
                        </span>
                      </div>
                    );
                  },
                },
                {
                  key: 'stock',
                  header: 'Stock PR / EK',
                  width: 130,
                  align: 'center',
                  render: (p) => (
                    <div className="ui-row-wrap">
                      <span className="ui-mono">
                        {p.stock} / {p.stockEk}
                      </span>
                      {p.isFlashPromoLock && (
                        <Badge variant="danger" size="sm">
                          LOCK 1pz
                        </Badge>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </div>
        )}
      </Modal>
    </>
  );
}
