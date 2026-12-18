import {
  logger,
  redis,
  env,
  imageService,
  sanitizeValidGtin,
  extractValidGtinFromText,
  pickPreferredUnitGtin,
  decodeHtmlEntities,
  sanitizeProductTitle,
  type UnitBarcodeCandidate,
} from '@archelia/core';
import { prisma, Prisma } from '@archelia/database';
import { zucchettiClient, normalizeErpDate } from '@archelia/zucchetti';
import {
  loadMarkupRegistryContext,
  isActiveBaseTierPriceRow,
  resolveSyncedArticlePrices,
  type ExistingDbProductSnapshot,
  type UnitPriceAndCostSources,
} from './markupLookup.js';

const LISTINI_ECOMMERCE = ['ARC', 'VAELK'];
const LISTINI_B2B = ['B2B'];
const LISTINI_VENDITA_ATTIVI = ['ARC', 'VAELK', 'B2B', 'LVE'];
const LISTINI_COSTO = ['NETT', 'ELK', 'GBT', 'MAP', 'ISI'];
const MAGAZZINI_ABILITATI = ['PR', 'EK'];

// Articoli disattivati permanentemente sul portale B2B (non devono mai tornare publishedOnB2b=true con i sync Zucchetti)
const B2B_DISABLED_SKUS_SET = new Set<string>([
  'IL216.HG570',
  'IL217.HG577',
  'IL218.HG585',
  'IL219.HG572',
  'IL220.HG586',
  'IL226.HG577',
  'IL227.HG585',
]);

function isB2bDisabledZucchettiSku(sku?: string | null): boolean {
  if (!sku) return false;
  return B2B_DISABLED_SKUS_SET.has(String(sku).trim().toUpperCase());
}

/**
 * Interfaccia completa a 42 colonne della query VQR `zzna_art_sal` su Zucchetti AHRW V3.6.
 */
export interface ZucchettiArticle {
  arcodart: string;
  arcodar2: string;
  ardesart: string;
  ardessup?: string;
  ardescat?: string;
  arunmis1: string;
  arunmis2?: string;
  armoltip: string;
  arcodmar?: string;
  armarca?: string;
  argrumer?: string;
  argruppo?: string;
  arcodfam?: string;
  arfamigl?: string;
  arcatomo?: string;
  arcatego?: string;
  /** Classe di ricarico in testata articolo Zucchetti (es. '200', '220', '250', '300') */
  arcodric?: string;
  arpubweb: string;
  armetatitle?: string;
  arkeyword?: string;
  armetadescri?: string;
  /** Progressivo riga listino Zucchetti (`CPROWNUM_K`) */
  cprownum?: string | number;
  liprezzo: string;
  licodlis: string;
  /** Data inizio validità prezzo (`YYYY-MM-DD`) */
  lidatatt?: string;
  /** Data fine validità prezzo (`YYYY-MM-DD`, es. `2900-12-31` o `2025-12-31` se scaduto) */
  lidatdis?: string;
  /** Scaglione quantità minima (`0` / `0.00` = prezzo unitario base) */
  liquanti?: string | number;
  slcodmag: string;
  slqtaper: string;
  slesiste?: string;
  slqtrper: string;
  slqtiper: string;
  /** Ultimo costo d'acquisto registrato a magazzino (`UCA`) */
  slvaluca?: string | number;
  /** Data ultimo costo d'acquisto (`UCA`) */
  sldatuca?: string;
  arpesnet?: string;
  arpeslor?: string;
  zzpesvol?: string;
  arumdime?: string;
  ardimlun?: string;
  ardimlar?: string;
  ardimalt?: string;
  utdc?: string;
  utdv?: string;
  ardatainse?: string;
  ardatamodi?: string;
  /** Eventuali campi codice a barre (`KEY_ARTI`) esposti dalla VQR Zucchetti */
  arcodbar?: string;
  key_arti?: string;
  cacodice?: string;
  ean?: string;
  barcode?: string;
  kaunimis?: string;
  caukcodi?: string;
}

interface ActiveListSlot {
  price: number;
  lidatattIso: string;
  cprownum: number;
}

interface AggregatedArticleBucket {
  baseArticle: ZucchettiArticle;
  barcodeCandidates: UnitBarcodeCandidate[];
  resolvedBarcode: string | null;
  activeListMap: Map<string, ActiveListSlot>;
  sources: UnitPriceAndCostSources;
  hasPrUca: boolean;
  price: number;
  priceList: string | null;
  priceB2b: number;
  priceListB2b: string | null;
  stockPr: number;
  rawStockPr: number;
  reservedStockPr: number;
  committedStockPr: number;
  stockEk: number;
  rawStockEk: number;
  reservedStockEk: number;
  committedStockEk: number;
  seenPr: boolean;
  seenEk: boolean;
}

function toSafeFloat(val: unknown, fallback = 0): number {
  if (val === null || val === undefined || val === '') return fallback;
  const parsed = typeof val === 'number' ? val : parseFloat(String(val).replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function safeIsoStartDate(raw?: string | null): string {
  if (!raw || !String(raw).trim()) return '1900-01-01';
  try {
    return normalizeErpDate(String(raw).trim(), '1900-01-01');
  } catch {
    return '1900-01-01';
  }
}

/**
 * Aggiorna lo slot del prezzo base attivo per uno specifico listino (`licodlis` maiuscolo):
 * se esistono più righe attive sullo scaglione 0 (es. listino standard + promo a tempo attiva oggi),
 * vince la riga con `lidatatt` più recente e, a parità, `cprownum` più alto (e infine prezzo maggiore).
 */
function upsertActiveListPrice(
  activeListMap: Map<string, ActiveListSlot>,
  sources: UnitPriceAndCostSources,
  rawListCode: string,
  unitPrice: number,
  lidatatt?: string | null,
  cprownum?: string | number | null
): void {
  const upperList = rawListCode.trim().toUpperCase();
  if (!upperList || unitPrice <= 0) return;

  const lidatattIso = safeIsoStartDate(lidatatt);
  const rowNum = Math.trunc(toSafeFloat(cprownum, 0));
  const prev = activeListMap.get(upperList);

  const shouldTake =
    !prev ||
    lidatattIso > prev.lidatattIso ||
    (lidatattIso === prev.lidatattIso && rowNum > prev.cprownum) ||
    (lidatattIso === prev.lidatattIso && rowNum === prev.cprownum && unitPrice > prev.price);

  if (!shouldTake) return;

  activeListMap.set(upperList, { price: unitPrice, lidatattIso, cprownum: rowNum });

  switch (upperList) {
    case 'ARC':
      sources.unitArc = unitPrice;
      break;
    case 'VAELK':
      sources.unitVaelk = unitPrice;
      break;
    case 'LVE':
      sources.unitLve = unitPrice;
      break;
    case 'B2B':
      sources.unitB2b = unitPrice;
      break;
    case 'NETT':
      sources.unitNett = unitPrice;
      break;
    case 'ELK':
      sources.unitElk = unitPrice;
      break;
    case 'GBT':
      sources.unitGbt = unitPrice;
      break;
    case 'MAP':
      sources.unitMap = unitPrice;
      break;
    case 'ISI':
      sources.unitIsi = unitPrice;
      break;
  }
}

export class ZucchettiPullService {
  private async fetchAllArticles(): Promise<ZucchettiArticle[]> {
    logger.info(`🔄 Fetch MASSIVO articoli (42 colonne zzna_art_sal)...`);
    const page = (await zucchettiClient.query('zzna_art_sal', {
      offset: '0',
      limit: '250000',
      pcpupdtms: '01-01-2000 00:00:00',
    }, 'A0002')) as { data?: ZucchettiArticle[] } | ZucchettiArticle[];

    let allArticles: ZucchettiArticle[] = [];
    if (Array.isArray(page)) {
      allArticles = page;
    } else if (page && Array.isArray(page.data)) {
      allArticles = page.data;
    }

    if (!Array.isArray(allArticles) || allArticles.length === 0) {
      logger.error('❌ Chiamata massiva vuota o non valida!');
      return [];
    }

    logger.info(`✅ Totale scaricati da Zucchetti in un blocco: ${allArticles.length} record`);
    return allArticles;
  }

  private loadPdfSkus(): string[] {
    try {
      const fs = require('fs');
      if (fs.existsSync('/tmp/pdf_skus.json')) {
        const data = JSON.parse(fs.readFileSync('/tmp/pdf_skus.json', 'utf-8'));
        logger.info(
          { module: 'worker-zucchetti-pull' },
          `📋 Caricati ${data.length} SKU dal PDF (/tmp/pdf_skus.json)`
        );
        return data;
      }
    } catch {
      logger.warn(
        { module: 'worker-zucchetti-pull' },
        `⚠️ Impossibile caricare SKU PDF da /tmp/pdf_skus.json`
      );
    }
    return [];
  }

  /**
   * Alias semantico per `importProducts()` usato dai workflow di sincronizzazione catalogo.
   */
  async syncZucchettiProducts(): Promise<{
    created: number;
    updated: number;
    errors: number;
    diagnostics?: any;
  }> {
    return this.importProducts();
  }

  async importProducts(): Promise<{
    created: number;
    updated: number;
    errors: number;
    diagnostics?: any;
  }> {
    const result = { created: 0, updated: 0, errors: 0, diagnostics: {} as any };

    const diagnostics = {
      pdfSkuCount: 0,
      zucchettiTotalCount: 0,
      dbTotalProducts: 0,
      zucchettiLveCount: 0,
      dbUpsertedCount: 0,
      expiredPriceRowsIgnored: 0,
      higherMarkupAppliedCount: 0,
      soloAlRialzoProtectedCount: 0,
      lockedSkusProtectedCount: 0,
      pdfSkusFoundInZucchetti: 0,
      pdfSkusMissingFromZucchetti: [] as string[],
      pdfSkusFilteredOutNotLve: [] as string[],
      pdfSkusWithDifferentListino: [] as any[],
      uniqueListinos: {} as Record<string, number>,
      upsertErrors: [] as any[],
    };

    try {
      logger.info('📥 Avvio IMPORT PRODOTTI ZUCCHETTI → DB (CON REGISTRO RICARICHI ARCHELIA OS)');

      if (!env.ENABLE_GLOBAL_WRITES) {
        logger.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass import prodotti su Neon per sicurezza.');
        return result;
      }

      const pdfSkus = this.loadPdfSkus();
      diagnostics.pdfSkuCount = pdfSkus.length;

      // Caricamento batch di regole attive, SKU Price Lock, mappa dual-key Elmark e codici EAN Elmark
      const [allArticles, markupLookup, dbTotalProducts, elmarkProcessedBarcodes, elmarkRawBarcodes] = await Promise.all([
        this.fetchAllArticles(),
        loadMarkupRegistryContext(),
        prisma.product.count(),
        prisma.elmarkProcessedProduct.findMany({
          select: { sku: true, elmarkCode: true, barcode: true },
        }),
        prisma.elmarkRawProduct.findMany({
          select: { elmarkId: true, rawData: true },
        }),
      ]);

      const elmarkBarcodeMap = new Map<string, string>();
      const elmarkKnownSkus = new Set<string>();
      for (const r of elmarkRawBarcodes) {
        const rd = typeof r.rawData === 'string' ? JSON.parse(r.rawData) : (r.rawData as any) || {};
        const valid = sanitizeValidGtin(rd?.barcode);
        const codeUpper = String(r.elmarkId || '').trim().toUpperCase();
        if (codeUpper && valid) {
          elmarkBarcodeMap.set(codeUpper, valid);
        }
      }
      for (const ep of elmarkProcessedBarcodes) {
        const skuUpper = String(ep.sku || '').trim().toUpperCase();
        const codeUpper = String(ep.elmarkCode || '').trim().toUpperCase();
        if (skuUpper) elmarkKnownSkus.add(skuUpper);
        const valid =
          sanitizeValidGtin(ep.barcode) ??
          (codeUpper ? elmarkBarcodeMap.get(codeUpper) ?? null : null);
        if (valid) {
          if (skuUpper) elmarkBarcodeMap.set(skuUpper, valid);
          if (codeUpper) elmarkBarcodeMap.set(codeUpper, valid);
        }
      }

      diagnostics.zucchettiTotalCount = allArticles.length;
      diagnostics.dbTotalProducts = dbTotalProducts;

      await imageService.loadImageMap();

      if (allArticles.length === 0) {
        logger.warn('⚠️ Nessun articolo trovato da Zucchetti');
        result.diagnostics = diagnostics;
        return result;
      }

      const todayIso = markupLookup.todayIso;

      for (const a of allArticles) {
        const lis = (a.licodlis || '').trim() || '(vuoto)';
        diagnostics.uniqueListinos[lis] = (diagnostics.uniqueListinos[lis] || 0) + 1;
      }

      if (pdfSkus.length > 0) {
        const zucchettiSkuMap = new Map<string, ZucchettiArticle[]>();
        for (const a of allArticles) {
          const sku = (a.arcodar2 || '').trim();
          if (!sku) continue;
          if (!zucchettiSkuMap.has(sku)) {
            zucchettiSkuMap.set(sku, []);
          }
          zucchettiSkuMap.get(sku)!.push(a);
        }

        for (const pdfSku of pdfSkus) {
          const found = zucchettiSkuMap.get(pdfSku);
          if (found) {
            diagnostics.pdfSkusFoundInZucchetti++;
            const lveEntry = found.find(
              (a) =>
                (LISTINI_ECOMMERCE.includes((a.licodlis || '').trim().toUpperCase()) ||
                  LISTINI_B2B.includes((a.licodlis || '').trim().toUpperCase())) &&
                isActiveBaseTierPriceRow(a, todayIso)
            );
            if (!lveEntry) {
              const listini = found.map((a) => a.licodlis).join(', ');
              diagnostics.pdfSkusFilteredOutNotLve.push(pdfSku);
              diagnostics.pdfSkusWithDifferentListino.push({ sku: pdfSku, listino: listini });
            }
          } else {
            diagnostics.pdfSkusMissingFromZucchetti.push(pdfSku);
          }
        }
      }

      const skuMap = new Map<string, AggregatedArticleBucket>();

      for (const a of allArticles) {
        const sku = (a.arcodar2 || '').trim();
        if (!sku || markupLookup.isDiscardedSku(sku)) {
          continue;
        }

        let agg = skuMap.get(sku);
        if (!agg) {
          agg = {
            baseArticle: a,
            barcodeCandidates: [],
            resolvedBarcode: null,
            activeListMap: new Map<string, ActiveListSlot>(),
            sources: {},
            hasPrUca: false,
            price: 0,
            priceList: null,
            priceB2b: 0,
            priceListB2b: null,
            stockPr: 0,
            rawStockPr: 0,
            reservedStockPr: 0,
            committedStockPr: 0,
            stockEk: 0,
            rawStockEk: 0,
            reservedStockEk: 0,
            committedStockEk: 0,
            seenPr: false,
            seenEk: false,
          };
          skuMap.set(sku, agg);
        } else if (!agg.baseArticle.arcodric && a.arcodric && a.arcodric.trim()) {
          agg.baseArticle = { ...agg.baseArticle, arcodric: a.arcodric.trim() };
        }

        const rawErpBarcode = (
          a.arcodbar ??
          a.ean ??
          a.barcode ??
          a.key_arti ??
          a.cacodice ??
          ''
        ).trim();
        if (rawErpBarcode) {
          agg.barcodeCandidates.push({
            barcode: rawErpBarcode,
            uom: (a.kaunimis ?? a.caukcodi ?? '').trim() || undefined,
          });
        }

        // 1. Estrazione Ultimo Costo d'Acquisto (`slvaluca`), con priorità al magazzino fiscale `PR`
        const warehouse = (a.slcodmag || '').trim().toUpperCase();
        const ucaVal = toSafeFloat(a.slvaluca, 0);
        if (ucaVal > 0) {
          if (warehouse === 'PR') {
            agg.sources.unitSlvaluca = ucaVal;
            agg.hasPrUca = true;
          } else if (!agg.hasPrUca && !agg.sources.unitSlvaluca) {
            agg.sources.unitSlvaluca = ucaVal;
          }
        }

        // 2. Aggregazione Giacenze per magazzini abilitati (`PR` ed `EK`)
        if (MAGAZZINI_ABILITATI.includes(warehouse)) {
          const moltip = toSafeFloat(a.armoltip, 1) || 1;
          const hasUm2 = Boolean(a.arunmis2 && a.arunmis2.trim() !== '');
          const esistenza = toSafeFloat(a.slqtaper ?? a.slesiste, 0);
          const riservata = toSafeFloat(a.slqtrper, 0);
          const impegnata = toSafeFloat(a.slqtiper, 0);
          let stockNetto = Math.max(0, Math.floor(esistenza - riservata - impegnata));
          if (hasUm2 && moltip > 0 && moltip !== 1) {
            stockNetto = Math.floor(stockNetto / moltip);
          }

          if (warehouse === 'PR' && !agg.seenPr) {
            agg.stockPr = stockNetto;
            agg.rawStockPr = esistenza;
            agg.reservedStockPr = riservata;
            agg.committedStockPr = impegnata;
            agg.seenPr = true;
          } else if (warehouse === 'EK' && !agg.seenEk) {
            agg.stockEk = stockNetto;
            agg.rawStockEk = esistenza;
            agg.reservedStockEk = riservata;
            agg.committedStockEk = impegnata;
            agg.seenEk = true;
          }
        }

        // 3. Filtro rigoroso validità temporale (`today BETWEEN lidatatt AND lidatdis`) e scaglione base (`liquanti == 0`):
        //    le vecchie righe `nett` o `B2B` scadute (es. 2025) vengono scartate e non sporcano mai costi né prezzi!
        const rawList = (a.licodlis || '').trim();
        const rawUnitPrice = toSafeFloat(a.liprezzo, 0);
        if (rawList && rawUnitPrice > 0) {
          if (isActiveBaseTierPriceRow(a, todayIso)) {
            upsertActiveListPrice(
              agg.activeListMap,
              agg.sources,
              rawList,
              rawUnitPrice,
              a.lidatatt,
              a.cprownum
            );
          } else {
            diagnostics.expiredPriceRowsIgnored++;
          }
        }
      }

      // Seleziona gli articoli abilitati su magazzini PR/EK con almeno un listino vendita attivo
      const articles: AggregatedArticleBucket[] = [];
      for (const agg of skuMap.values()) {
        const hasEnabledWarehouse = agg.seenPr || agg.seenEk;
        const hasActiveSalesList =
          (agg.sources.unitArc ?? 0) > 0 ||
          (agg.sources.unitVaelk ?? 0) > 0 ||
          (agg.sources.unitB2b ?? 0) > 0 ||
          (agg.sources.unitLve ?? 0) > 0;

        if (hasEnabledWarehouse && hasActiveSalesList) {
          articles.push(agg);
        }
      }

      diagnostics.zucchettiLveCount = articles.length;
      logger.info(
        `📊 FILTRO E-COMMERCE/B2B + PR/EK: ${articles.length} articoli unici da importare (${diagnostics.expiredPriceRowsIgnored} righe prezzo scadute/scaglioni ignorate)`
      );

      const BATCH_SIZE = 20;
      let progressCounter = 0;

      for (let i = 0; i < articles.length; i += BATCH_SIZE) {
        const batch = articles.slice(i, i + BATCH_SIZE);
        const skus = batch.map((a) => a.baseArticle.arcodar2.trim());

        const existingProducts = await prisma.product.findMany({
          where: { sku: { in: skus } },
          select: {
            sku: true,
            barcode: true,
            imageUrl: true,
            price: true,
            priceList: true,
            priceB2b: true,
            priceListB2b: true,
            isFlashPromoLock: true,
            productGroup: true,
            family: true,
            category: true,
            brand: true,
            title: true,
            description: true,
            kitTitle: true,
            kitDescription: true,
            kitFormatoVendita: true,
            unitMultiplier: true,
            grossWeight: true,
          },
        });
        const existingMap = new Map<string, ExistingDbProductSnapshot>(
          existingProducts.map((p) => [p.sku, p])
        );

        // Risoluzione prezzi con Registro dei Ricarichi Archelia OS, SKU Price Lock e Regola Solo al Rialzo
        for (const agg of batch) {
          const article = agg.baseArticle;
          const cleanSku = article.arcodar2.trim();
          const existingDb = existingMap.get(cleanSku) ?? null;

          const resolved = resolveSyncedArticlePrices({
            article: {
              sku: cleanSku,
              groupCode: article.argrumer ?? article.argruppo ?? null,
              familyCode: article.arcodfam ?? article.arfamigl ?? null,
              categoryCode: article.arcatomo ?? article.arcatego ?? null,
              brandCode: article.arcodmar ?? article.armarca ?? null,
              arcodric: article.arcodric ?? null,
              arunmis2: article.arunmis2 ?? null,
              armoltip: article.armoltip ?? null,
            },
            sources: agg.sources,
            lookup: markupLookup,
            existingDbProduct: existingDb,
            preserveExistingExplicitDbB2b: false,
          });

          agg.price = resolved.price;
          agg.priceList = resolved.priceList;
          agg.priceB2b = resolved.priceB2b;
          agg.priceListB2b = resolved.priceListB2b;

          const skuUpper = cleanSku.toUpperCase();
          const dotIdx = skuUpper.indexOf('.');
          const afterDot = dotIdx !== -1 ? skuUpper.slice(dotIdx + 1).trim() : skuUpper;
          const brandUpper = (article.arcodmar ?? article.armarca ?? '').trim().toUpperCase();
          const isElmarkOrigin =
            elmarkKnownSkus.has(skuUpper) ||
            agg.priceList === 'VAELK' ||
            brandUpper === 'EK' ||
            agg.seenEk;

          const erpUnitGtin =
            agg.barcodeCandidates.length > 0
              ? pickPreferredUnitGtin(agg.barcodeCandidates, article.arunmis1, article.arunmis2)
              : null;
          const elmarkGtin = isElmarkOrigin
            ? elmarkBarcodeMap.get(skuUpper) ?? elmarkBarcodeMap.get(afterDot) ?? null
            : null;
          const textGtin = extractValidGtinFromText(article.ardessup);
          const preservedDbGtin = sanitizeValidGtin(existingDb?.barcode);

          agg.resolvedBarcode = erpUnitGtin ?? elmarkGtin ?? textGtin ?? preservedDbGtin ?? null;

          if (resolved.isB2bLocked || resolved.isRetailLocked) {
            diagnostics.lockedSkusProtectedCount++;
          } else if (resolved.priceListB2b === 'B2B' && (agg.sources.unitB2b ?? 0) > 0) {
            diagnostics.soloAlRialzoProtectedCount++;
          } else if (resolved.kB2b > 3.0) {
            diagnostics.higherMarkupAppliedCount++;
          }
        }

        try {
          const batchWithImages = await Promise.all(
            batch.map(async (agg) => {
              const images = await imageService.getImagesForSku(agg.baseArticle.arcodar2.trim());
              return { agg, images };
            })
          );

          const txs = batchWithImages.map(({ agg, images }) => {
            const article = agg.baseArticle;
            const cleanSku = article.arcodar2.trim();

            if (existingMap.has(cleanSku)) result.updated++;
            else result.created++;

            const groupCode = (article.argrumer ?? article.argruppo)?.trim() || null;
            const familyCode = (article.arcodfam ?? article.arfamigl)?.trim() || null;
            const categoryCode = (article.arcatomo ?? article.arcatego)?.trim() || null;
            const brandCode = (article.arcodmar ?? article.armarca)?.trim() || null;
            const parsedNetWeight = toSafeFloat(article.arpesnet, 0);
            const parsedGrossWeight = toSafeFloat(article.arpeslor, 0);
            const parsedVolume = toSafeFloat(article.zzpesvol, 0);
            const parsedLength = toSafeFloat(article.ardimlun, 0);
            const parsedWidth = toSafeFloat(article.ardimlar, 0);
            const parsedHeight = toSafeFloat(article.ardimalt, 0);

            const existingDb = existingMap.get(cleanSku) as {
              imageUrl?: string | null;
              kitTitle?: string | null;
              kitDescription?: string | null;
              kitFormatoVendita?: string | null;
              unitMultiplier?: number | null;
              price?: number | null;
              grossWeight?: number | null;
              title?: string | null;
              description?: string | null;
            } | undefined;
            const existingImg = existingDb?.imageUrl || null;
            const isKitBoxProduct = Boolean(
              existingDb?.kitTitle || (existingDb?.unitMultiplier && existingDb.unitMultiplier > 1)
            );
            const kitMult =
              isKitBoxProduct && existingDb?.unitMultiplier && existingDb.unitMultiplier > 1
                ? existingDb.unitMultiplier
                : 1;
            const computedStockPr = Math.floor(Math.max(0, agg.stockPr) / kitMult);
            const computedStockEk = Math.floor(Math.max(0, agg.stockEk) / kitMult);
            const hasOnlyBrokenSecondaryCloudinary =
              images.length > 0 && images.every((u) => /%20%28\d+%29\.webp$/i.test(u) || /\s\(\d+\)\.webp$/i.test(u));
            const shouldPreserveExistingImage = Boolean(existingImg && (images.length === 0 || hasOnlyBrokenSecondaryCloudinary));

            return prisma.product.upsert({
              where: { sku: cleanSku },
              update: {
                ...(agg.resolvedBarcode !== null ? { barcode: agg.resolvedBarcode } : {}),
                // Prodotti Box/Kit: preserva titolo, descrizione, prezzo Box, peso Box e unitMultiplier
                ...(isKitBoxProduct
                  ? {}
                  : {
                      title: sanitizeProductTitle(article.armetatitle || article.ardesart, 150) || decodeHtmlEntities(article.ardesart) || cleanSku,
                      description: article.ardescat || null,
                      unitMultiplier: toSafeFloat(article.armoltip, 1) || 1,
                      price: agg.price,
                      grossWeight: parsedGrossWeight,
                    }),
                originalName: decodeHtmlEntities(article.ardesart).trim() || article.ardesart,
                technicalDesc: article.ardessup || null,
                metaDescription: article.armetadescri || null,
                keywords: article.arkeyword || null,
                brand: brandCode,
                productGroup: groupCode,
                family: familyCode,
                category: categoryCode,
                unit: article.arunmis1 || null,
                unit2: article.arunmis2 || null,
                priceList: agg.priceList,
                priceB2b: agg.priceB2b,
                priceListB2b: agg.priceListB2b,
                stock: computedStockPr,
                rawStock: agg.rawStockPr,
                reservedStock: agg.reservedStockPr,
                committedStock: agg.committedStockPr,
                stockEk: computedStockEk,
                rawStockEk: agg.rawStockEk,
                reservedStockEk: agg.reservedStockEk,
                committedStockEk: agg.committedStockEk,
                ...(shouldPreserveExistingImage
                  ? {}
                  : {
                      imageUrl: images.length > 0 ? images[0] : null,
                      imageUrls: images.length > 0 ? images : Prisma.DbNull,
                    }),
                ...(isKitBoxProduct ? {} : { grossWeight: parsedGrossWeight }),
                ...(parsedNetWeight > 0 ? { netWeight: parsedNetWeight } : {}),
                ...(parsedVolume > 0 ? { volume: parsedVolume } : {}),
                ...(parsedLength > 0 ? { length: parsedLength } : {}),
                ...(parsedWidth > 0 ? { width: parsedWidth } : {}),
                ...(parsedHeight > 0 ? { height: parsedHeight } : {}),
                publishedOnWeb: article.arpubweb === 'S',
                publishedOnB2b: isB2bDisabledZucchettiSku(cleanSku)
                  ? false
                  : article.arpubweb === 'S',
                zucchettiUpdatedAt: article.utdv || null,
              },
              create: {
                zucchettiCode: article.arcodart,
                sku: cleanSku,
                barcode: agg.resolvedBarcode,
                title: sanitizeProductTitle(article.armetatitle || article.ardesart, 150) || decodeHtmlEntities(article.ardesart) || cleanSku,
                originalName: decodeHtmlEntities(article.ardesart).trim() || article.ardesart,
                description: article.ardescat || null,
                technicalDesc: article.ardessup || null,
                metaDescription: article.armetadescri || null,
                keywords: article.arkeyword || null,
                brand: brandCode,
                productGroup: groupCode,
                family: familyCode,
                category: categoryCode,
                unit: article.arunmis1 || null,
                unit2: article.arunmis2 || null,
                unitMultiplier: toSafeFloat(article.armoltip, 1) || 1,
                price: agg.price,
                priceList: agg.priceList,
                priceB2b: agg.priceB2b,
                priceListB2b: agg.priceListB2b,
                stock: agg.stockPr,
                rawStock: agg.rawStockPr,
                reservedStock: agg.reservedStockPr,
                committedStock: agg.committedStockPr,
                stockEk: agg.stockEk,
                rawStockEk: agg.rawStockEk,
                reservedStockEk: agg.reservedStockEk,
                committedStockEk: agg.committedStockEk,
                ...(shouldPreserveExistingImage
                  ? {}
                  : {
                      imageUrl: images.length > 0 ? images[0] : null,
                      imageUrls: images.length > 0 ? images : Prisma.DbNull,
                    }),
                netWeight: parsedNetWeight,
                grossWeight: parsedGrossWeight,
                volume: parsedVolume,
                length: parsedLength,
                width: parsedWidth,
                height: parsedHeight,
                publishedOnWeb: article.arpubweb === 'S',
                publishedOnB2b: isB2bDisabledZucchettiSku(cleanSku)
                  ? false
                  : article.arpubweb === 'S',
                zucchettiCreatedAt: article.utdc || null,
                zucchettiUpdatedAt: article.utdv || null,
              },
            });
          });

          await prisma.$transaction(txs);

          diagnostics.dbUpsertedCount += batch.length;
          progressCounter += batch.length;
          logger.info(
            `   💾 Progresso: ${progressCounter}/${articles.length} (creati: ${result.created}, aggiornati: ${result.updated})`
          );
        } catch {
          logger.warn(
            `⚠️ Transazione fallita sul blocco di ${batch.length} articoli. Avvio recupero sequenziale...`
          );

          for (const agg of batch) {
            const article = agg.baseArticle;
            const cleanSku = article.arcodar2.trim();
            const groupCode = (article.argrumer ?? article.argruppo)?.trim() || null;
            const familyCode = (article.arcodfam ?? article.arfamigl)?.trim() || null;
            const categoryCode = (article.arcatomo ?? article.arcatego)?.trim() || null;
            const brandCode = (article.arcodmar ?? article.armarca)?.trim() || null;

            try {
              const existingSeq = existingMap.get(cleanSku) as {
                kitTitle?: string | null;
                unitMultiplier?: number | null;
              } | undefined;
              const isKitSeq = Boolean(
                existingSeq?.kitTitle || (existingSeq?.unitMultiplier && existingSeq.unitMultiplier > 1)
              );
              const seqMult =
                isKitSeq && existingSeq?.unitMultiplier && existingSeq.unitMultiplier > 1
                  ? existingSeq.unitMultiplier
                  : 1;
              await prisma.product.upsert({
                where: { sku: cleanSku },
                update: {
                  zucchettiCode: article.arcodart,
                  ...(agg.resolvedBarcode !== null ? { barcode: agg.resolvedBarcode } : {}),
                  ...(isKitSeq
                    ? {}
                    : {
                        title: sanitizeProductTitle(article.armetatitle || article.ardesart, 150) || decodeHtmlEntities(article.ardesart) || cleanSku,
                        description: article.ardescat || null,
                        unitMultiplier: toSafeFloat(article.armoltip, 1) || 1,
                        price: agg.price,
                        grossWeight: toSafeFloat(article.arpeslor, 0),
                      }),
                  originalName: decodeHtmlEntities(article.ardesart).trim() || article.ardesart,
                  technicalDesc: article.ardessup || null,
                  metaDescription: article.armetadescri || null,
                  keywords: article.arkeyword || null,
                  brand: brandCode,
                  productGroup: groupCode,
                  family: familyCode,
                  category: categoryCode,
                  unit: article.arunmis1 || null,
                  unit2: article.arunmis2 || null,
                  priceList: agg.priceList,
                  priceB2b: agg.priceB2b,
                  priceListB2b: agg.priceListB2b,
                  stock: Math.floor(Math.max(0, agg.stockPr) / seqMult),
                  rawStock: agg.rawStockPr,
                  reservedStock: agg.reservedStockPr,
                  committedStock: agg.committedStockPr,
                  stockEk: Math.floor(Math.max(0, agg.stockEk) / seqMult),
                  rawStockEk: agg.rawStockEk,
                  reservedStockEk: agg.reservedStockEk,
                  committedStockEk: agg.committedStockEk,
                  publishedOnWeb: article.arpubweb === 'S',
                  publishedOnB2b: isB2bDisabledZucchettiSku(cleanSku)
                    ? false
                    : article.arpubweb === 'S',
                  zucchettiUpdatedAt: article.utdv || null,
                },
                create: {
                  zucchettiCode: article.arcodart,
                  sku: cleanSku,
                  barcode: agg.resolvedBarcode,
                  title: sanitizeProductTitle(article.armetatitle || article.ardesart, 150) || decodeHtmlEntities(article.ardesart) || cleanSku,
                  originalName: decodeHtmlEntities(article.ardesart).trim() || article.ardesart,
                  description: article.ardescat || null,
                  technicalDesc: article.ardessup || null,
                  metaDescription: article.armetadescri || null,
                  keywords: article.arkeyword || null,
                  brand: brandCode,
                  productGroup: groupCode,
                  family: familyCode,
                  category: categoryCode,
                  unit: article.arunmis1 || null,
                  unit2: article.arunmis2 || null,
                  unitMultiplier: toSafeFloat(article.armoltip, 1) || 1,
                  price: agg.price,
                  priceList: agg.priceList,
                  priceB2b: agg.priceB2b,
                  priceListB2b: agg.priceListB2b,
                  stock: agg.stockPr,
                  rawStock: agg.rawStockPr,
                  reservedStock: agg.reservedStockPr,
                  committedStock: agg.committedStockPr,
                  stockEk: agg.stockEk,
                  rawStockEk: agg.rawStockEk,
                  reservedStockEk: agg.reservedStockEk,
                  committedStockEk: agg.committedStockEk,
                  grossWeight: toSafeFloat(article.arpeslor, 0),
                  publishedOnWeb: article.arpubweb === 'S',
                  publishedOnB2b: isB2bDisabledZucchettiSku(cleanSku)
                    ? false
                    : article.arpubweb === 'S',
                  zucchettiCreatedAt: article.utdc || null,
                  zucchettiUpdatedAt: article.utdv || null,
                },
              });
              result.updated++;
              diagnostics.dbUpsertedCount++;
            } catch (singleErr: any) {
              result.errors++;
              diagnostics.upsertErrors.push({ sku: cleanSku, error: singleErr.message });
              logger.error(
                `❌ Errore isolato SKU ${cleanSku || article.arcodart}: ${singleErr.message}`
              );
            }
          }
          progressCounter += batch.length;
        }
      }

      result.diagnostics = diagnostics;

      try {
        const fs = require('fs');
        fs.writeFileSync('/tmp/import_diagnostics.json', JSON.stringify(diagnostics, null, 2));
        logger.info(
          { module: 'worker-zucchetti-pull' },
          '💾 Diagnostica salvata in /tmp/import_diagnostics.json'
        );
      } catch {
        /* ignore */
      }

      logger.info(
        `✅ Import completato: ${result.created} nuovi, ${result.updated} aggiornati, ${result.errors} errori (rincari Registro: ${diagnostics.higherMarkupAppliedCount}, protetti Solo al Rialzo: ${diagnostics.soloAlRialzoProtectedCount}, SKU lock: ${diagnostics.lockedSkusProtectedCount}).`
      );
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Errore sconosciuto';
      logger.error(`❌ Errore fatale import prodotti: ${message}`);
      throw error;
    }
  }

  async syncInventory(): Promise<{
    updated: number;
    skipped: number;
    errors: number;
    total: number;
  }> {
    const result = { updated: 0, skipped: 0, errors: 0, total: 0 };
    try {
      logger.info('📦 Avvio SYNC GIACENZE DIFFERENZIALE ZUCCHETTI → DB');

      if (!env.ENABLE_GLOBAL_WRITES) {
        logger.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass sync giacenze su Neon per sicurezza.');
        return result;
      }

      let pcpupdtms = '01-01-2000 00:00:00';
      const lastSyncStr = await redis.get('zucchetti:last_inventory_sync');

      if (lastSyncStr) {
        const d = new Date(parseInt(lastSyncStr, 10));
        d.setHours(d.getHours() - 3); // 3 hours margin

        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        const hh = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');

        pcpupdtms = `${dd}-${mm}-${yyyy} ${hh}:${min}:${ss}`;
      }

      logger.info(`📦 Fetch giacenze modificate dal: ${pcpupdtms}...`);

      const page = (await zucchettiClient.query('zzna_art_sal', {
        offset: '0',
        limit: '250000',
        pcpupdtms,
      }, 'A0002')) as { data?: ZucchettiArticle[] } | ZucchettiArticle[];

      let articles: ZucchettiArticle[] = [];
      if (Array.isArray(page)) articles = page;
      else if (page && Array.isArray(page.data)) articles = page.data;

      result.total = articles.length;

      if (articles.length === 0) {
        logger.info('✅ Nessuna variazione di giacenza trovata.');
        await redis.set('zucchetti:last_inventory_sync', Date.now().toString());
        return result;
      }

      const filtered = articles.filter((a) =>
        MAGAZZINI_ABILITATI.includes((a.slcodmag || '').trim().toUpperCase())
      );

      const skusSet = new Set(filtered.map((a) => (a.arcodar2 || '').trim()).filter(Boolean));
      const existingProducts = await prisma.product.findMany({
        where: { sku: { in: Array.from(skusSet) } },
        select: { sku: true },
      });
      const validSkus = new Set(existingProducts.map((p) => p.sku));

      const skuAggregated = new Map<string, any>();
      for (const a of filtered) {
        const sku = (a.arcodar2 || '').trim();
        if (!sku || !validSkus.has(sku)) {
          result.skipped++;
          continue;
        }

        const mag = (a.slcodmag || '').trim().toUpperCase();
        const rawStock = toSafeFloat(a.slqtaper ?? a.slesiste, 0);
        const reservedStock = toSafeFloat(a.slqtrper, 0);
        const committedStock = toSafeFloat(a.slqtiper, 0);
        const moltip = toSafeFloat(a.armoltip, 1) || 1;
        const hasUm2 = !!(a.arunmis2 && a.arunmis2.trim() !== '');

        let stockNetto = Math.max(0, Math.floor(rawStock - reservedStock - committedStock));
        if (hasUm2 && moltip > 0 && moltip !== 1) {
          stockNetto = Math.floor(stockNetto / moltip);
        }

        const cacheKey = `${sku}_${mag}`;
        skuAggregated.set(cacheKey, {
          sku,
          mag,
          rawStock,
          reservedStock,
          committedStock,
          stockNetto,
        });
      }

      const updates = Array.from(skuAggregated.values());
      const CONCURRENCY = 10;

      for (let i = 0; i < updates.length; i += CONCURRENCY) {
        const batch = updates.slice(i, i + CONCURRENCY);
        const batchSkus = batch.map((u) => u.sku);
        const kitMetaRows = await prisma.product.findMany({
          where: { sku: { in: batchSkus } },
          select: { sku: true, unitMultiplier: true, kitTitle: true },
        });
        const kitMultMap = new Map(
          kitMetaRows.map((k) => [
            k.sku,
            k.unitMultiplier && k.unitMultiplier > 1 ? k.unitMultiplier : 1,
          ])
        );
        const nowSynced = new Date();
        const promises = batch.map(async (u) => {
          const mult = kitMultMap.get(u.sku) ?? 1;
          const productStock = mult > 1 ? Math.floor(Math.max(0, u.stockNetto) / mult) : u.stockNetto;
          const prodData =
            u.mag === 'PR'
              ? {
                  stock: productStock,
                  rawStock: u.rawStock,
                  reservedStock: u.reservedStock,
                  committedStock: u.committedStock,
                }
              : {
                  stockEk: productStock,
                  rawStockEk: u.rawStock,
                  reservedStockEk: u.reservedStock,
                  committedStockEk: u.committedStock,
                };
          const elmarkData =
            u.mag === 'PR'
              ? {
                  stock: u.stockNetto,
                  rawStock: u.rawStock,
                  reservedStock: u.reservedStock,
                  committedStock: u.committedStock,
                }
              : {
                  stockEk: u.stockNetto,
                  rawStockEk: u.rawStock,
                  reservedStockEk: u.reservedStock,
                  committedStockEk: u.committedStock,
                };

          const prodRes = await prisma.product.updateMany({ where: { sku: u.sku }, data: prodData });
          // Mantieni allineata anche elmark_processed_products (evita giacenze stale su viste B2B/Equalizzatore)
          await prisma.elmarkProcessedProduct.updateMany({
            where: { sku: u.sku },
            data: { ...elmarkData, zucchettiStockSyncedAt: nowSynced },
          });
          return prodRes;
        });

        const batchResults = await Promise.allSettled(promises);
        for (const res of batchResults) {
          if (res.status === 'fulfilled') result.updated++;
          else result.errors++;
        }
      }

      await redis.set('zucchetti:last_inventory_sync', Date.now().toString());
      logger.info(
        `✅ Sync giacenze completato: ${result.updated} aggiornati, ${result.skipped} saltati, ${result.errors} errori.`
      );
      return result;
    } catch (error) {
      logger.error(`❌ Errore fatale sync giacenze: ${(error as Error).message}`);
      throw error;
    }
  }

  async syncPricing(): Promise<{
    updated: number;
    skipped: number;
    errors: number;
    total: number;
  }> {
    const result = { updated: 0, skipped: 0, errors: 0, total: 0 };
    try {
      logger.info('💰 Avvio SYNC PREZZI DIFFERENZIALE ZUCCHETTI → DB (CON REGISTRO RICARICHI)');

      if (!env.ENABLE_GLOBAL_WRITES) {
        logger.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass sync prezzi su Neon per sicurezza.');
        return result;
      }

      let pcpupdtms = '01-01-2000 00:00:00';
      const lastSyncStr = await redis.get('zucchetti:last_pricing_sync');

      if (lastSyncStr) {
        const d = new Date(parseInt(lastSyncStr, 10));
        d.setHours(d.getHours() - 3);

        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        const hh = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');

        pcpupdtms = `${dd}-${mm}-${yyyy} ${hh}:${min}:${ss}`;
      }

      logger.info(`💰 Fetch prezzi modificati dal: ${pcpupdtms}...`);

      const [page, markupLookup] = await Promise.all([
        zucchettiClient.query('zzna_art_sal', {
          offset: '0',
          limit: '250000',
          pcpupdtms,
        }, 'A0002') as Promise<{ data?: ZucchettiArticle[] } | ZucchettiArticle[]>,
        loadMarkupRegistryContext(),
      ]);

      let articles: ZucchettiArticle[] = [];
      if (Array.isArray(page)) articles = page;
      else if (page && Array.isArray(page.data)) articles = page.data;

      result.total = articles.length;

      if (articles.length === 0) {
        logger.info('✅ Nessuna variazione di prezzo trovata.');
        await redis.set('zucchetti:last_pricing_sync', Date.now().toString());
        return result;
      }

      const todayIso = markupLookup.todayIso;

      // Considera righe con listini di vendita o costo rilevanti per il ricalcolo
      const relevantRows = articles.filter((a) => {
        const lisUpper = (a.licodlis || '').trim().toUpperCase();
        const hasRelevantList =
          LISTINI_VENDITA_ATTIVI.includes(lisUpper) || LISTINI_COSTO.includes(lisUpper);
        const hasUca = toSafeFloat(a.slvaluca, 0) > 0;
        return hasRelevantList || hasUca;
      });

      const skusSet = new Set(relevantRows.map((a) => (a.arcodar2 || '').trim()).filter(Boolean));
      const existingProducts = await prisma.product.findMany({
        where: { sku: { in: Array.from(skusSet) } },
        select: {
          id: true,
          sku: true,
          price: true,
          priceList: true,
          priceB2b: true,
          priceListB2b: true,
          isFlashPromoLock: true,
          productGroup: true,
          family: true,
          category: true,
          brand: true,
          kitTitle: true,
          unitMultiplier: true,
        },
      });
      const oldPriceMap = new Map(existingProducts.map((p) => [p.sku, p]));

      interface DiffBucket {
        sku: string;
        baseArticle: ZucchettiArticle;
        activeListMap: Map<string, ActiveListSlot>;
        sources: UnitPriceAndCostSources;
        hasPrUca: boolean;
      }

      const skuBuckets = new Map<string, DiffBucket>();
      for (const a of relevantRows) {
        const sku = (a.arcodar2 || '').trim();
        if (!sku || !oldPriceMap.has(sku) || markupLookup.isDiscardedSku(sku)) {
          result.skipped++;
          continue;
        }

        let bucket = skuBuckets.get(sku);
        if (!bucket) {
          bucket = {
            sku,
            baseArticle: a,
            activeListMap: new Map<string, ActiveListSlot>(),
            sources: {},
            hasPrUca: false,
          };
          skuBuckets.set(sku, bucket);
        } else if (!bucket.baseArticle.arcodric && a.arcodric && a.arcodric.trim()) {
          bucket.baseArticle = { ...bucket.baseArticle, arcodric: a.arcodric.trim() };
        }

        const warehouse = (a.slcodmag || '').trim().toUpperCase();
        const ucaVal = toSafeFloat(a.slvaluca, 0);
        if (ucaVal > 0) {
          if (warehouse === 'PR') {
            bucket.sources.unitSlvaluca = ucaVal;
            bucket.hasPrUca = true;
          } else if (!bucket.hasPrUca && !bucket.sources.unitSlvaluca) {
            bucket.sources.unitSlvaluca = ucaVal;
          }
        }

        const rawList = (a.licodlis || '').trim();
        const rawUnitPrice = toSafeFloat(a.liprezzo, 0);
        if (rawList && rawUnitPrice > 0 && isActiveBaseTierPriceRow(a, todayIso)) {
          upsertActiveListPrice(
            bucket.activeListMap,
            bucket.sources,
            rawList,
            rawUnitPrice,
            a.lidatatt,
            a.cprownum
          );
        }
      }

      interface PendingPriceUpdate {
        sku: string;
        newPrice: number | null;
        priceList: string | null;
        newPriceB2b: number | null;
        priceListB2b: string | null;
      }

      const updates: PendingPriceUpdate[] = [];

      for (const bucket of skuBuckets.values()) {
        const old = oldPriceMap.get(bucket.sku);
        if (!old) continue;

        const article = bucket.baseArticle;
        const resolved = resolveSyncedArticlePrices({
          article: {
            sku: bucket.sku,
            groupCode: article.argrumer ?? article.argruppo ?? old.productGroup ?? null,
            familyCode: article.arcodfam ?? article.arfamigl ?? old.family ?? null,
            categoryCode: article.arcatomo ?? article.arcatego ?? old.category ?? null,
            brandCode: article.arcodmar ?? article.armarca ?? old.brand ?? null,
            arcodric: article.arcodric ?? null,
            arunmis2: article.arunmis2 ?? null,
            armoltip: article.armoltip ?? null,
          },
          sources: bucket.sources,
          lookup: markupLookup,
          existingDbProduct: old,
          preserveExistingExplicitDbB2b: true,
        });

        const hasRetailInDelta =
          (bucket.sources.unitArc ?? 0) > 0 || (bucket.sources.unitVaelk ?? 0) > 0;
        const hasB2bOrCostInDelta =
          (bucket.sources.unitB2b ?? 0) > 0 ||
          resolved.unitCost > 0 ||
          (bucket.sources.unitLve ?? 0) > 0 ||
          (bucket.sources.unitArc ?? 0) > 0;

        const isKitPriceProtected = Boolean(
          old.kitTitle || (old.unitMultiplier && old.unitMultiplier > 1)
        );
        const newPrice = !isKitPriceProtected && hasRetailInDelta && resolved.price > 0 ? resolved.price : null;
        const newPriceB2b = hasB2bOrCostInDelta && resolved.priceB2b > 0 ? resolved.priceB2b : null;

        if (newPrice !== null || newPriceB2b !== null) {
          updates.push({
            sku: bucket.sku,
            newPrice,
            priceList: newPrice !== null ? resolved.priceList : null,
            newPriceB2b,
            priceListB2b: newPriceB2b !== null ? resolved.priceListB2b : null,
          });
        }
      }

      const historyData: any[] = [];
      const changelogData: any[] = [];
      const CONCURRENCY = 15;

      for (let i = 0; i < updates.length; i += CONCURRENCY) {
        const batch = updates.slice(i, i + CONCURRENCY);
        const promises = batch.map((u) => {
          const updateData: any = {};
          if (u.newPrice !== null) {
            updateData.price = u.newPrice;
            updateData.priceList = u.priceList;
          }
          if (u.newPriceB2b !== null) {
            updateData.priceB2b = u.newPriceB2b;
            updateData.priceListB2b = u.priceListB2b;
          }
          return prisma.product.updateMany({
            where: { sku: u.sku },
            data: updateData,
          });
        });

        const batchResults = await Promise.allSettled(promises);
        for (let j = 0; j < batchResults.length; j++) {
          if (batchResults[j].status === 'fulfilled') {
            result.updated++;
            const old = oldPriceMap.get(batch[j].sku);
            if (old) {
              if (batch[j].newPrice !== null && old.price !== batch[j].newPrice) {
                historyData.push({
                  productId: old.id,
                  oldPrice: old.price,
                  newPrice: batch[j].newPrice,
                });
                changelogData.push({
                  productId: old.id,
                  field: 'price',
                  oldValue: String(old.price),
                  newValue: String(batch[j].newPrice),
                  source: 'PRICE_SYNC',
                });
              }
              if (batch[j].newPriceB2b !== null && old.priceB2b !== batch[j].newPriceB2b) {
                changelogData.push({
                  productId: old.id,
                  field: 'priceB2b',
                  oldValue: String(old.priceB2b),
                  newValue: String(batch[j].newPriceB2b),
                  source: 'PRICE_SYNC',
                });
              }
            }
          } else {
            result.errors++;
          }
        }
      }

      if (historyData.length > 0 || changelogData.length > 0) {
        try {
          const ops: any[] = [];
          if (historyData.length > 0) {
            ops.push(prisma.priceHistory.createMany({ data: historyData, skipDuplicates: true }));
          }
          if (changelogData.length > 0) {
            ops.push(
              prisma.productChange.createMany({ data: changelogData, skipDuplicates: true })
            );
          }
          if (ops.length > 0) {
            await prisma.$transaction(ops);
          }
        } catch {
          logger.error(`⚠️ Errore salvataggio storico prezzi`);
        }
      }

      await redis.set('zucchetti:last_pricing_sync', Date.now().toString());
      logger.info(
        `✅ Sync prezzi completato: ${result.updated} aggiornati, ${result.skipped} saltati, ${result.errors} errori.`
      );
      return result;
    } catch (error) {
      logger.error(`❌ Errore fatale sync prezzi: ${(error as Error).message}`);
      throw error;
    }
  }
}

export const zucchettiPullService = new ZucchettiPullService();
