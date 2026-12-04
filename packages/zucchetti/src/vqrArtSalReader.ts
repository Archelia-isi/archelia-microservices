import { Agent } from 'undici';
import { env, logger, pickPreferredUnitGtin, type UnitBarcodeCandidate } from '@archelia/core';
import { getZucchettiBasicAuth } from './constants.js';
import { resolveZucchettiBaseUrl } from './boClientV36.js';
import { getTodayRomeIsoDate, normalizeErpDate } from './adhocPrezziXml.js';

/**
 * Riga grezza a 42 colonne restituita da `GET /ahrweb/servlet/api/SPVQRProducer/zzna_art_sal?sp_company=A0002`
 * (accetta anche gli alias alternativi per piena retrocompatibilità e test).
 */
export interface ZznaArtSalRawRow {
  arcodart?: string;
  arcodar2?: string;
  ardesart?: string;
  ardessup?: string;
  ardescat?: string;
  armetatitle?: string;
  arkeyword?: string;
  armetadescri?: string;
  arpubweb?: string;
  arunmis1?: string;
  arunmis2?: string;
  armoltip?: string | number;
  argrumer?: string;
  /** Alias opzionale per `argrumer` */
  argruppo?: string;
  arcodfam?: string;
  /** Alias opzionale per `arcodfam` */
  arfamigl?: string;
  arcatomo?: string;
  /** Alias opzionale per `arcatomo` */
  arcatego?: string;
  arcodmar?: string;
  /** Alias opzionale per `arcodmar` */
  armarca?: string;
  arcodric?: string;
  arcatscm?: string;
  arcodiva?: string;
  arpesnet?: string | number;
  arpeslor?: string | number;
  zzpesvol?: string | number;
  arumdime?: string;
  ardimlun?: string | number;
  ardimlar?: string | number;
  ardimalt?: string | number;
  cprownum?: string | number;
  licodlis?: string;
  liprezzo?: string | number;
  lidatatt?: string;
  lidatdis?: string;
  liquanti?: string | number;
  slcodmag?: string;
  slqtaper?: string | number;
  /** Alias opzionale per `slqtaper` */
  slesiste?: string | number;
  slqtrper?: string | number;
  slqtoper?: string | number;
  slqtiper?: string | number;
  slvaluca?: string | number;
  sldatuca?: string;
  utdc?: string;
  utdv?: string;
  cpupdtms?: string;
  /** Campi codice a barre / alias articolo da `KEY_ARTI` quando esposti nella VQR */
  arcodbar?: string;
  key_arti?: string;
  cacodice?: string;
  ean?: string;
  barcode?: string;
  kaunimis?: string;
  caukcodi?: string;
}

export interface VqrPriceTierEntry {
  liquanti: number;
  price: number;
  cprownum: number;
  lidatatt: string;
  lidatdis: string;
}

export interface VqrActivePriceInfo {
  listCode: string;
  /** Prezzo base attivo oggi (`liquanti === 0`, oppure primo scaglione disponibile) */
  price: number;
  /** `CPROWNUM_K` esatto della riga attiva su Zucchetti */
  cprownum: number;
  lidatatt: string;
  lidatdis: string;
  liquanti: number;
  /** Tutti gli scaglioni attivi oggi per questo listino ordinati per `liquanti` crescente */
  tiers: VqrPriceTierEntry[];
}

export interface VqrDeduplicatedPriceRow {
  listCode: string;
  cprownum: number;
  price: number;
  liquanti: number;
  lidatatt: string;
  lidatdis: string;
  isActive: boolean;
}

export interface VqrWarehouseStockInfo {
  warehouse: string;
  /** Giacenza contabile (`slqtaper` / `slesiste`) */
  slesiste: number;
  slqtaper: number;
  /** Quantità riservata (`slqtrper`) */
  slqtrper: number;
  /** Quantità ordinata a fornitore (`slqtoper`) */
  slqtoper: number;
  /** Quantità impegnata da ordini cliente (`slqtiper`) */
  slqtiper: number;
  /** Disponibilità netta vendibile (`max(0, slesiste - slqtrper - slqtiper)`) */
  availableStock: number;
  /** Ultimo costo d'acquisto registrato sul magazzino (`slvaluca`) */
  slvaluca: number;
  /** Data ultimo costo d'acquisto (`sldatuca`) */
  sldatuca: string;
}

export interface VqrWeightsAndDimensions {
  netWeight: number;
  grossWeight: number;
  volumetricWeight: number;
  dimUnit: string;
  length: number;
  width: number;
  height: number;
}

export interface VqrAggregatedArticle {
  /** Codice SKU commerciale (`arcodar2` trimmato, fallback `arcodart`) */
  sku: string;
  /** Chiave interna GUID Zucchetti (`arcodart`) */
  arcodart: string;
  /** Codice articolo commerciale (`arcodar2`) */
  arcodar2: string;
  /** Codice a barre EAN/GTIN validato GS1 Modulo-10 (priorità unità singola `arunmis1`) */
  barcode: string | null;
  /** Descrizione principale (`ardesart`) */
  ardesart: string;
  ardessup: string;
  ardescat: string;
  armetatitle: string;
  arkeyword: string;
  armetadescri: string;
  /** Gruppo merceologico (`argrumer`, es. `'EL'`, `'IL'`, `'UT'`) */
  groupCode: string;
  argrumer: string;
  /** Famiglia (`arcodfam`, es. `'CT'`, `'ILI'`, `'PAS'`) */
  familyCode: string;
  arcodfam: string;
  /** Categoria omogenea (`arcatomo`, es. `'CA'`, `'CTAC'`, `'PLA'`) */
  categoryCode: string;
  arcatomo: string;
  /** Marca (`arcodmar`, es. `'EK'`) */
  brandCode: string;
  arcodmar: string;
  /** 1^ unità di misura (`arunmis1`, es. `'PZ'`, `'MT'`, `'BR'`) */
  arunmis1: string;
  /** 2^ unità di misura (`arunmis2`, es. confezione/matassa) */
  arunmis2: string;
  /** Fattore moltiplicativo tra `arunmis1` e `arunmis2` (`armoltip`) */
  armoltip: number;
  /** Classe di ricarico in testata articolo (`arcodric`, es. `'200'`, `'220'`, `'250'`, `''`) */
  arcodric: string;
  arcatscm: string;
  arcodiva: string;
  arpubweb: boolean;
  arpesnet: number;
  arpeslor: number;
  zzpesvol: number;
  arumdime: string;
  ardimlun: number;
  ardimlar: number;
  ardimalt: number;
  weightsAndDimensions: VqrWeightsAndDimensions;
  /** Massimo `cprownum` su TUTTE le righe listino dell'articolo (attive e scadute), fondamentale per `maxRowNum + 1` */
  maxCprownum: number;
  /** Mappa dei soli listini ATTIVI alla data di riferimento (`today >= lidatatt && today <= lidatdis`) con relativo `cprownum` */
  activePrices: Record<string, VqrActivePriceInfo>;
  /** Mappa piatta rapida `{ [licodlis]: number }` dei soli prezzi base attivi (`liquanti === 0`) */
  activePriceValues: Record<string, number>;
  /** Tutte le righe listino deduplicate (sia attive sia scadute) per audit e storicizzazione */
  allPriceRows: VqrDeduplicatedPriceRow[];
  /** Saldi e UCA per magazzino (`PR`, `EK`, `MU`, ...) */
  warehouses: Record<string, VqrWarehouseStockInfo>;
  /** Ultimo costo d'acquisto prioritizzato sul magazzino principale `PR` (`slvaluca`) */
  slvaluca: number;
  /** Data ultimo costo d'acquisto (`sldatuca`) */
  sldatuca: string;
  /** Miglior costo netto d'acquisto attivo stimato su Zucchetti (escludendo righe `nett` scadute!) */
  bestActiveNetCost: number | null;
  bestActiveNetCostSource: 'nett' | 'ELK' | 'GBT' | 'map' | 'slvaluca' | 'isi/1.2' | 'VAELK/3.5' | null;
  utdc: string;
  utdv: string;
  cpupdtms: string;
}

export interface VqrArtSalQueryOptions {
  /** Codice azienda Zucchetti (default `'A0002'`) */
  company?: string;
  /** Se true, interroga `/ahrweb_test/servlet/api/SPVQRProducer/zzna_art_sal` */
  useSandboxTest?: boolean;
  baseUrl?: string;
  /** Limite massimo righe (default `250000` per scarico completo catalogo) */
  limit?: number;
  offset?: number;
  /** Data di riferimento per filtrare i listini attivi (`YYYY-MM-DD`, default oggi `Europe/Rome`) */
  referenceDate?: string | Date;
  /** Filtri opzionali sugli SKU (normalizzati case-insensitive in post-aggregazione) */
  skus?: string[];
  /** Parametri query extra per SPVQRProducer (es. `pcpupdtms`) */
  extraParams?: Record<string, string>;
  timeoutMs?: number;
}

export interface VqrArtSalCatalogSnapshot {
  company: string;
  referenceDate: string;
  totalRawRows: number;
  totalUniqueSkus: number;
  bySku: Map<string, VqrAggregatedArticle>;
  items: VqrAggregatedArticle[];
}

const vqrDispatcher = new Agent({ connect: { rejectUnauthorized: false } });

function toCleanString(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

function toFiniteNumber(val: unknown, fallback = 0): number {
  if (val === null || val === undefined || val === '') return fallback;
  const parsed = typeof val === 'number' ? val : parseFloat(String(val).replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toSafeDateBound(raw: unknown, openDefault: string): string {
  const s = toCleanString(raw);
  if (!s) return openDefault;
  try {
    return normalizeErpDate(s, openDefault);
  } catch {
    return openDefault;
  }
}

/**
 * Verifica se una riga prezzo Zucchetti è attiva alla data di riferimento:
 * `referenceDateIso >= lidatatt && referenceDateIso <= lidatdis`.
 * Ignora rigorosamente le righe scadute (es. vecchi `nett` 2025).
 */
export function isZucchettiPriceRowActive(
  lidatatt?: string | null,
  lidatdis?: string | null,
  referenceDateIso: string = getTodayRomeIsoDate()
): boolean {
  const today = normalizeErpDate(referenceDateIso);
  const start = toSafeDateBound(lidatatt, '1900-01-01');
  const end = toSafeDateBound(lidatdis, '2900-12-31');
  return today >= start && today <= end;
}

/**
 * Aggrega le righe piatte di `zzna_art_sal` (prodotto cartesiano `ART_ICO × LIS_TIN × SAL_MAG`)
 * per SKU, deduplicando righe prezzo e magazzini, calcolando `maxCprownum` globale sull'articolo
 * e isolando rigorosamente i soli listini attivi oggi (`today >= lidatatt && today <= lidatdis`).
 */
export function aggregateVqrArtSalRows(
  rawRows: ZznaArtSalRawRow[],
  options?: {
    referenceDate?: string | Date;
    skusFilter?: string[];
  }
): VqrArtSalCatalogSnapshot {
  const referenceDate = normalizeErpDate(options?.referenceDate, getTodayRomeIsoDate());
  const filterSet =
    options?.skusFilter && options.skusFilter.length > 0
      ? new Set(options.skusFilter.map((s) => s.trim().toUpperCase()).filter(Boolean))
      : null;

  interface InternalBucket {
    article: VqrAggregatedArticle;
    seenPriceKeys: Set<string>;
    activeRowsByList: Map<string, VqrDeduplicatedPriceRow[]>;
    barcodeCandidates: UnitBarcodeCandidate[];
  }

  const buckets = new Map<string, InternalBucket>();

  for (const row of rawRows) {
    const arcodar2 = toCleanString(row.arcodar2);
    const arcodart = toCleanString(row.arcodart);
    const sku = arcodar2 || arcodart;
    if (!sku) continue;

    if (filterSet && !filterSet.has(sku.toUpperCase())) {
      continue;
    }

    let bucket = buckets.get(sku);
    if (!bucket) {
      const groupCode = toCleanString(row.argrumer ?? row.argruppo);
      const familyCode = toCleanString(row.arcodfam ?? row.arfamigl);
      const categoryCode = toCleanString(row.arcatomo ?? row.arcatego);
      const brandCode = toCleanString(row.arcodmar ?? row.armarca);

      const arpesnet = toFiniteNumber(row.arpesnet, 0);
      const arpeslor = toFiniteNumber(row.arpeslor, 0);
      const zzpesvol = toFiniteNumber(row.zzpesvol, 0);
      const arumdime = toCleanString(row.arumdime);
      const ardimlun = toFiniteNumber(row.ardimlun, 0);
      const ardimlar = toFiniteNumber(row.ardimlar, 0);
      const ardimalt = toFiniteNumber(row.ardimalt, 0);

      const article: VqrAggregatedArticle = {
        sku,
        arcodart,
        arcodar2: arcodar2 || sku,
        barcode: null,
        ardesart: toCleanString(row.ardesart),
        ardessup: toCleanString(row.ardessup),
        ardescat: toCleanString(row.ardescat),
        armetatitle: toCleanString(row.armetatitle),
        arkeyword: toCleanString(row.arkeyword),
        armetadescri: toCleanString(row.armetadescri),
        groupCode,
        argrumer: groupCode,
        familyCode,
        arcodfam: familyCode,
        categoryCode,
        arcatomo: categoryCode,
        brandCode,
        arcodmar: brandCode,
        arunmis1: toCleanString(row.arunmis1) || 'PZ',
        arunmis2: toCleanString(row.arunmis2),
        armoltip: toFiniteNumber(row.armoltip, 0),
        arcodric: toCleanString(row.arcodric),
        arcatscm: toCleanString(row.arcatscm),
        arcodiva: toCleanString(row.arcodiva) || '22',
        arpubweb: toCleanString(row.arpubweb).toUpperCase() === 'S',
        arpesnet,
        arpeslor,
        zzpesvol,
        arumdime,
        ardimlun,
        ardimlar,
        ardimalt,
        weightsAndDimensions: {
          netWeight: arpesnet,
          grossWeight: arpeslor,
          volumetricWeight: zzpesvol,
          dimUnit: arumdime,
          length: ardimlun,
          width: ardimlar,
          height: ardimalt,
        },
        maxCprownum: 0,
        activePrices: {},
        activePriceValues: {},
        allPriceRows: [],
        warehouses: {},
        slvaluca: 0,
        sldatuca: '',
        bestActiveNetCost: null,
        bestActiveNetCostSource: null,
        utdc: toCleanString(row.utdc),
        utdv: toCleanString(row.utdv),
        cpupdtms: toCleanString(row.cpupdtms),
      };

      bucket = {
        article,
        seenPriceKeys: new Set<string>(),
        activeRowsByList: new Map<string, VqrDeduplicatedPriceRow[]>(),
        barcodeCandidates: [],
      };
      buckets.set(sku, bucket);
    }

    const { article } = bucket;

    const rawBarcode = toCleanString(
      row.arcodbar ?? row.ean ?? row.barcode ?? row.key_arti ?? row.cacodice
    );
    if (rawBarcode) {
      bucket.barcodeCandidates.push({
        barcode: rawBarcode,
        uom: toCleanString(row.kaunimis ?? row.caukcodi) || undefined,
      });
    }

    // 1. Aggiorna maxCprownum su qualsiasi riga listino presente (anche scaduta!)
    const rowNum = Math.trunc(toFiniteNumber(row.cprownum, 0));
    if (rowNum > article.maxCprownum) {
      article.maxCprownum = rowNum;
    }

    // 2. Aggregazione saldi e UCA per magazzino (deduplicato per slcodmag)
    const warehouse = toCleanString(row.slcodmag).toUpperCase();
    if (warehouse) {
      const slesiste = toFiniteNumber(row.slqtaper ?? row.slesiste, 0);
      const slqtrper = toFiniteNumber(row.slqtrper, 0);
      const slqtoper = toFiniteNumber(row.slqtoper, 0);
      const slqtiper = toFiniteNumber(row.slqtiper, 0);
      const slvaluca = toFiniteNumber(row.slvaluca, 0);
      const sldatuca = toCleanString(row.sldatuca);

      const existingWh = article.warehouses[warehouse];
      if (!existingWh) {
        article.warehouses[warehouse] = {
          warehouse,
          slesiste,
          slqtaper: slesiste,
          slqtrper,
          slqtoper,
          slqtiper,
          availableStock: Math.max(0, slesiste - slqtrper - slqtiper),
          slvaluca,
          sldatuca,
        };
      } else if (slvaluca > 0 && existingWh.slvaluca <= 0) {
        existingWh.slvaluca = slvaluca;
        existingWh.sldatuca = sldatuca;
      }

      // Priorità UCA: magazzino fiscale principale PR vince sugli altri magazzini (es. MU ha spesso 0)
      if (slvaluca > 0) {
        if (warehouse === 'PR' || article.slvaluca <= 0) {
          article.slvaluca = slvaluca;
          article.sldatuca = sldatuca;
        }
      }
    }

    // 3. Deduplica e filtro listini per (cprownum, licodlis, liquanti, lidatatt, lidatdis)
    const listCode = toCleanString(row.licodlis);
    const price = toFiniteNumber(row.liprezzo, 0);
    if (listCode && price > 0) {
      const liquanti = toFiniteNumber(row.liquanti, 0);
      const lidatatt = toSafeDateBound(row.lidatatt, '1900-01-01');
      const lidatdis = toSafeDateBound(row.lidatdis, '2900-12-31');
      const priceKey = `${rowNum}|${listCode}|${liquanti.toFixed(8)}|${lidatatt}|${lidatdis}`;

      if (!bucket.seenPriceKeys.has(priceKey)) {
        bucket.seenPriceKeys.add(priceKey);
        const isActive = referenceDate >= lidatatt && referenceDate <= lidatdis;
        const dedupRow: VqrDeduplicatedPriceRow = {
          listCode,
          cprownum: rowNum,
          price,
          liquanti,
          lidatatt,
          lidatdis,
          isActive,
        };
        article.allPriceRows.push(dedupRow);

        if (isActive) {
          let listArr = bucket.activeRowsByList.get(listCode);
          if (!listArr) {
            listArr = [];
            bucket.activeRowsByList.set(listCode, listArr);
          }
          listArr.push(dedupRow);
        }
      }
    }
  }

  // Finalizza per ogni SKU la mappa `activePrices` (scegliendo per ogni scaglione la riga attiva più recente/specifica)
  const bySku = new Map<string, VqrAggregatedArticle>();
  const items: VqrAggregatedArticle[] = [];

  for (const [sku, bucket] of buckets.entries()) {
    const { article, activeRowsByList } = bucket;

    article.allPriceRows.sort((a, b) => a.cprownum - b.cprownum || a.liquanti - b.liquanti);

    for (const [listCode, activeRows] of activeRowsByList.entries()) {
      // Se per lo stesso scaglione `liquanti` esistono due righe attive sovrapposte (es. base + promo a tempo),
      // prevale la riga con `lidatatt` più recente e, a parità, `cprownum` più alto.
      const bestByTier = new Map<string, VqrDeduplicatedPriceRow>();
      for (const r of activeRows) {
        const tierKey = r.liquanti.toFixed(8);
        const prev = bestByTier.get(tierKey);
        if (
          !prev ||
          r.lidatatt > prev.lidatatt ||
          (r.lidatatt === prev.lidatatt && r.cprownum > prev.cprownum)
        ) {
          bestByTier.set(tierKey, r);
        }
      }

      const tiers: VqrPriceTierEntry[] = Array.from(bestByTier.values())
        .sort((a, b) => a.liquanti - b.liquanti)
        .map((r) => ({
          liquanti: r.liquanti,
          price: r.price,
          cprownum: r.cprownum,
          lidatatt: r.lidatatt,
          lidatdis: r.lidatdis,
        }));

      if (tiers.length > 0) {
        const baseTier = tiers.find((t) => t.liquanti === 0) ?? tiers[0];
        article.activePrices[listCode] = {
          listCode,
          price: baseTier.price,
          cprownum: baseTier.cprownum,
          lidatatt: baseTier.lidatatt,
          lidatdis: baseTier.lidatdis,
          liquanti: baseTier.liquanti,
          tiers,
        };
        if (baseTier.liquanti === 0) {
          article.activePriceValues[listCode] = baseTier.price;
        }
      }
    }

    // Calcolo miglior costo netto d'acquisto attivo su Zucchetti (mai da righe scadute!)
    const ap = article.activePriceValues;
    if (ap.nett && ap.nett > 0) {
      article.bestActiveNetCost = ap.nett;
      article.bestActiveNetCostSource = 'nett';
    } else if (ap.ELK && ap.ELK > 0) {
      article.bestActiveNetCost = ap.ELK;
      article.bestActiveNetCostSource = 'ELK';
    } else if (ap.GBT && ap.GBT > 0) {
      article.bestActiveNetCost = ap.GBT;
      article.bestActiveNetCostSource = 'GBT';
    } else if (ap.map && ap.map > 0) {
      article.bestActiveNetCost = ap.map;
      article.bestActiveNetCostSource = 'map';
    } else if (article.slvaluca > 0) {
      article.bestActiveNetCost = article.slvaluca;
      article.bestActiveNetCostSource = 'slvaluca';
    } else if (ap.isi && ap.isi > 0) {
      article.bestActiveNetCost = Number((ap.isi / 1.2).toFixed(5));
      article.bestActiveNetCostSource = 'isi/1.2';
    } else if (ap.VAELK && ap.VAELK > 0) {
      article.bestActiveNetCost = Number((ap.VAELK / 3.5).toFixed(5));
      article.bestActiveNetCostSource = 'VAELK/3.5';
    }

    if (bucket.barcodeCandidates.length > 0) {
      article.barcode = pickPreferredUnitGtin(
        bucket.barcodeCandidates,
        article.arunmis1,
        article.arunmis2
      );
    }

    bySku.set(sku, article);
    items.push(article);
  }

  return {
    company: 'A0002',
    referenceDate,
    totalRawRows: rawRows.length,
    totalUniqueSkus: items.length,
    bySku,
    items,
  };
}

/**
 * Estrattore tollerante dell'array di record dalla risposta JSON di `SPVQRProducer/zzna_art_sal`.
 */
export function extractVqrDataArray(payload: unknown): ZznaArtSalRawRow[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload as ZznaArtSalRawRow[];
  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) return obj.data as ZznaArtSalRawRow[];
    if (Array.isArray(obj.dataset)) return obj.dataset as ZznaArtSalRawRow[];
    if (Array.isArray(obj.records)) return obj.records as ZznaArtSalRawRow[];
    if (Array.isArray(obj.zzna_art_sal)) return obj.zzna_art_sal as ZznaArtSalRawRow[];
  }
  return [];
}

/**
 * Client tipizzato di sola lettura (GET Basic Auth) per la vista VQR `zzna_art_sal` (42 colonne).
 */
export class VqrArtSalReader {
  /**
   * Scarica le righe grezze da `GET /ahrweb/servlet/api/SPVQRProducer/zzna_art_sal?sp_company=A0002`.
   */
  async fetchRawRows(options?: VqrArtSalQueryOptions): Promise<ZznaArtSalRawRow[]> {
    const company = (
      options?.company ||
      process.env.ZUCCHETTI_SP_COMPANY ||
      env.ZUCCHETTI_SP_COMPANY ||
      'A0002'
    ).trim();

    const baseUrl = resolveZucchettiBaseUrl({
      baseUrl: options?.baseUrl,
      useSandboxTest: options?.useSandboxTest,
    });

    if (!baseUrl) {
      throw new Error('[VqrArtSalReader] ZUCCHETTI_BASE_URL non configurato');
    }

    const url = new URL(`${baseUrl}/servlet/api/SPVQRProducer/zzna_art_sal`);
    url.searchParams.set('sp_company', company);
    url.searchParams.set('limit', String(options?.limit ?? 250000));
    if (options?.offset !== undefined) {
      url.searchParams.set('offset', String(options.offset));
    }
    if (options?.extraParams) {
      for (const [k, v] of Object.entries(options.extraParams)) {
        url.searchParams.set(k, v);
      }
    }

    const basicToken = process.env.ZUCCHETTI_USERNAME
      ? Buffer.from(
          `${process.env.ZUCCHETTI_USERNAME}:${process.env.ZUCCHETTI_PASSWORD || ''}`
        ).toString('base64')
      : getZucchettiBasicAuth();

    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? 60000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          authorization: `Basic ${basicToken}`,
        },
        signal: controller.signal,
        dispatcher: vqrDispatcher,
      } as unknown as RequestInit);

      const text = await response.text();
      if (!response.ok) {
        logger.error(
          { status: response.status, company, body: text.slice(0, 500) },
          '[VqrArtSalReader] Errore HTTP lettura zzna_art_sal'
        );
        throw new Error(`[VqrArtSalReader] HTTP ${response.status} su zzna_art_sal`);
      }

      const parsed = JSON.parse(text) as unknown;
      return extractVqrDataArray(parsed);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Scarica e aggrega per SKU l'intero catalogo `zzna_art_sal` (o il sottoinsieme `options.skus`),
   * restituendo `maxCprownum` e i soli listini attivi alla data odierna con relativo `cprownum`.
   */
  async readCatalogSnapshot(options?: VqrArtSalQueryOptions): Promise<VqrArtSalCatalogSnapshot> {
    const company = (
      options?.company ||
      process.env.ZUCCHETTI_SP_COMPANY ||
      env.ZUCCHETTI_SP_COMPANY ||
      'A0002'
    ).trim();
    const rawRows = await this.fetchRawRows(options);
    const snapshot = aggregateVqrArtSalRows(rawRows, {
      referenceDate: options?.referenceDate,
      skusFilter: options?.skus,
    });
    snapshot.company = company;
    return snapshot;
  }

  /**
   * Legge lo stato attivo Zucchetti per una lista di SKU restituendo una mappa `sku -> VqrAggregatedArticle`.
   */
  async readBySkus(
    skus: string[],
    options?: Omit<VqrArtSalQueryOptions, 'skus'>
  ): Promise<Map<string, VqrAggregatedArticle>> {
    const snapshot = await this.readCatalogSnapshot({ ...options, skus });
    return snapshot.bySku;
  }
}

export const vqrArtSalReader = new VqrArtSalReader();

/** Helper funzionale diretto per leggere lo snapshot aggregato `zzna_art_sal` */
export async function readVqrArtSalCatalog(
  options?: VqrArtSalQueryOptions
): Promise<VqrArtSalCatalogSnapshot> {
  return vqrArtSalReader.readCatalogSnapshot(options);
}
