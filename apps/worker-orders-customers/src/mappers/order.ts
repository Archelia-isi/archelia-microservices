import { prisma } from '@archelia/database';
import { logger, env, redis } from '@archelia/core';
import { zucchettiClient } from '@archelia/zucchetti';
import { TelegramNotifier } from '../utils/telegram.js';
import { OrderMailer } from '../utils/mailer.js';
import { processCustomerSync } from './customer.js';

export class ZucchettiCustomerNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZucchettiCustomerNotReadyError';
  }
}

/** Un altro job (orders/create vs orders/paid) sta già sincronizzando lo stesso ordine: riprovare più tardi. */
export class OrderSyncInProgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderSyncInProgressError';
  }
}

const ORDER_DOC_MARKER_TTL_SECONDS = 60 * 60 * 24 * 30;
const ORDER_LOCK_TTL_MS = 10 * 60 * 1000;

/**
 * Builder XML `ADHOC_DOCUMENTI` (parità 1:1 V1 `orderSyncWorker.ts:147-171`):
 * - A0002 Izzo Distribuzione: ORDCL logistico, flusso 00004, prezzi netti, MVCODORN C000074, MVSERIAL_K `L<n>`;
 * - A0001 Izzo Software: ORDCE commerciale, flusso 00009, prezzi IVA inclusa, MVSPETRA lordo, MVSERIAL_K `F<n>`.
 */
export function buildOrderDocumentsXml(input: {
  customerArcId: string;
  orderDateFormatted: string;
  shortOrderId: string;
  shippingPrice: number;
  xmlRigheA0002: string;
  xmlRigheA0001: string;
}): { xmlA0002: string; xmlA0001: string } {
  const { customerArcId, orderDateFormatted, shortOrderId, shippingPrice, xmlRigheA0002, xmlRigheA0001 } = input;
  const xmlA0002 = `
<ADHOC_DOCUMENTI xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ConsolidationDate="01-01-1900" applicationId="00004">
  <Add_ADHOC_DOCUMENTI MVCLADOC="OR" MVCODCON="${customerArcId}" MVCODORN="C000074" MVDATDOC="${orderDateFormatted}" MVDATREG="${orderDateFormatted}" MVFLVEAC="V" MVSERIAL_K="L${shortOrderId}" MVTIPDOC="ORDCL">
    <BO_ADHOC_DOCUMENTI_d>
${xmlRigheA0002}
    </BO_ADHOC_DOCUMENTI_d>
  </Add_ADHOC_DOCUMENTI>
</ADHOC_DOCUMENTI>`.trim();

  const xmlA0001 = `
<ADHOC_DOCUMENTI xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ConsolidationDate="01-01-1900" applicationId="00009">
  <Add_ADHOC_DOCUMENTI MVCLADOC="OR" MVCODCON="${customerArcId}" MVDATDOC="${orderDateFormatted}" MVDATREG="${orderDateFormatted}" MVFLVEAC="V" MVSERIAL_K="F${shortOrderId}" MVTIPDOC="ORDCE" MVSPETRA="${shippingPrice}">
    <BO_ADHOC_DOCUMENTI_d>
${xmlRigheA0001}
    </BO_ADHOC_DOCUMENTI_d>
  </Add_ADHOC_DOCUMENTI>
</ADHOC_DOCUMENTI>`.trim();

  return { xmlA0002, xmlA0001 };
}

/**
 * Mappa un array di Line Items Shopify in XML righe documento Zucchetti.
 */
export function buildXmlLineItems(
  lineItems: any[],
  isLogistica: boolean = false,
  skuMultiplierMap?: Map<string, number>
): string {
  return lineItems.map((item, index) => {
    // Calcola il prezzo base unitario e sottrai la porzione di sconto totale applicata alla singola riga
    const basePrice = parseFloat(item.price || 0);
    const lineDiscount = parseFloat(item.total_discount || 0);
    const qty = parseInt(item.quantity) || 1;
    let price = basePrice - (lineDiscount / qty);

    let sku = item.sku;
    if (!sku) {
      logger.warn(`L'articolo ${item.title} non ha SKU. Verrà ignorato.`);
      return '';
    }

    // Se logistica (A0002), Zucchetti richiede il prezzo NETTO (scorporato dall'IVA)
    let finalPrice = price;
    if (isLogistica) {
      const itemTaxRate = item.tax_lines && item.tax_lines.length > 0 
        ? item.tax_lines.reduce((sum: number, tax: any) => sum + parseFloat(tax.rate || 0), 0) 
        : 0;
      if (itemTaxRate > 0) {
        finalPrice = price / (1 + itemTaxRate);
      }
    }

    // Se lo SKU è venduto a Box/Kit/Matassa (unitMultiplier > 1), scala quantità e prezzo unitario per Zucchetti
    const rawMult = skuMultiplierMap?.get(String(sku).trim().toUpperCase()) ?? 1;
    const mult = rawMult > 1 ? rawMult : 1;
    const zucchettiQty = qty * mult;
    const zucchettiUnitPrice = finalPrice / mult;

    const priceNode = `<MVPREZZO>${zucchettiUnitPrice.toFixed(5)}</MVPREZZO>`;

    return `
      <ADHOC_DOCUMENTI_d>
        <CPROWNUM_K>${index + 1}</CPROWNUM_K>
        <MVNUMRIF_K>0</MVNUMRIF_K>
        <MVCODICE>${sku}</MVCODICE>
        <MVQTAMOV>${zucchettiQty}</MVQTAMOV>
        ${priceNode}
        <useMappingDirect>N</useMappingDirect>
      </ADHOC_DOCUMENTI_d>`;
  }).join('');
}

export async function processOrderSync(orderPayload: any) {
  const shopifyOrderIdStr = orderPayload.id.toString();
  const shopifyCustomerId = orderPayload.customer?.id?.toString();

  logger.info(`📦 OrderWorker: Avvio sincronizzazione per ordine Shopify ID ${shopifyOrderIdStr}`);

  if (!shopifyCustomerId) {
    throw new Error(`Nessun cliente associato all'ordine ${shopifyOrderIdStr}`);
  }

  const orderDateRaw = new Date(orderPayload.created_at || Date.now()).toISOString();
  const orderDateFormatted = orderDateRaw.substring(0, 10);
  const shortOrderId = orderPayload.name ? orderPayload.name.replace('#', '') : orderPayload.id.toString().substring(0, 5);

  // 0. Verifica se è un nuovo ordine per inviare le notifiche
  const existingOrder = await prisma.zelShopifyOrder.findUnique({
    where: { shopifyOrderId: shopifyOrderIdStr }
  });
  
  if (!existingOrder) {
    try {
      const settings = await prisma.globalSettings.findUnique({ where: { id: 'default' }});
      if (settings?.config) {
        const config = JSON.parse(settings.config);

        // Arricchimento miniature prodotti da DB locale
        const productGids = orderPayload.line_items
          ?.filter((i: any) => i.product_id)
          .map((i: any) => `gid://shopify/Product/${i.product_id}`) || [];

        if (productGids.length > 0) {
          try {
            const products = await prisma.product.findMany({
              where: { shopifyId: { in: productGids } },
              select: { shopifyId: true, imageUrl: true }
            });
            const imageMap = new Map(products.map(p => [p.shopifyId, p.imageUrl]));
            orderPayload.line_items.forEach((item: any) => {
              if (item.product_id) {
                item.image_url = imageMap.get(`gid://shopify/Product/${item.product_id}`);
              }
            });
          } catch (err) {
            logger.error({ error: err }, 'Errore durante fetch immagini per notifica ordine');
          }
        }

        if (config.telegramChatId) {
          TelegramNotifier.sendNewOrderMessage(config.telegramChatId, orderPayload).catch(e => logger.error(e, `Telegram error`));
        }
        if (config.orderNotificationEmails && config.orderNotificationEmails.length > 0) {
          OrderMailer.sendNewOrderEmails(config.orderNotificationEmails, orderPayload).catch(e => logger.error(e, `Mailer error`));
        }
      }
    } catch (e) {
      logger.error({ error: e }, 'Errore durante invio notifiche ordine');
    }
  }

  // SICUREZZA CRITICA DRY-RUN: finché ENABLE_GLOBAL_WRITES è false, la coda ordini verso Zucchetti
  // è gestita dal sistema legacy (archelia-middleware). Non toccare MAI zel_shopify_order né
  // zel_zucchetti_order_queue (evita di sovrascrivere status = 'SYNCED' o azzerare lastError).
  if (!env.ENABLE_GLOBAL_WRITES) {
    logger.warn(
      `⚠️ [DRY-RUN] ENABLE_GLOBAL_WRITES=false — skip totale scritture su coda ordini e Zucchetti per ordine ${shopifyOrderIdStr} (${orderPayload.name || shortOrderId}). Gestito dal middleware legacy.`
    );
    return;
  }

  // P1-13: lock distribuito per ordine (orders/create e orders/paid arrivano quasi insieme e il worker ha concurrency 2)
  const lockKey = `zucchetti:order-lock:${shopifyOrderIdStr}`;
  const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const acquired = await redis.set(lockKey, lockToken, 'PX', ORDER_LOCK_TTL_MS, 'NX');
  if (!acquired) {
    throw new OrderSyncInProgressError(`Ordine ${shopifyOrderIdStr} già in sincronizzazione da un altro job.`);
  }
  try {
    await syncOrderToZucchettiLocked(orderPayload, shopifyOrderIdStr, shopifyCustomerId, orderDateFormatted, shortOrderId);
  } finally {
    try {
      if ((await redis.get(lockKey)) === lockToken) {
        await redis.del(lockKey);
      }
    } catch (lockErr: any) {
      logger.warn(`Rilascio lock ordine ${shopifyOrderIdStr} non riuscito: ${lockErr?.message || lockErr}`);
    }
  }
}

async function syncOrderToZucchettiLocked(
  orderPayload: any,
  shopifyOrderIdStr: string,
  shopifyCustomerId: string,
  orderDateFormatted: string,
  shortOrderId: string
): Promise<void> {
  // 0.5. Idempotenza (deduplica orders/create + orders/paid sullo stesso ordine già sincronizzato)
  const existingQueueOrder = await prisma.zelZucchettiOrderQueue.findUnique({
    where: { shopifyOrderId: shopifyOrderIdStr },
  });
  if (existingQueueOrder?.status === 'SYNCED') {
    logger.info(
      `✅ OrderWorker: Ordine ${shopifyOrderIdStr} (${orderPayload.name || shortOrderId}) già SYNCED in Zucchetti — skip duplicato.`
    );
    return;
  }

  // 0.8. Parità V1: Cristallizza dati di fatturazione/fiscali dall'ordine e promuove automaticamente il cliente se non ancora SYNCED
  const orderBillingAddress =
    orderPayload.billing_address ||
    orderPayload.shipping_address ||
    orderPayload.customer?.default_address ||
    null;
  const noteAttributes = Array.isArray(orderPayload.note_attributes)
    ? orderPayload.note_attributes
    : [];
  const orderFiscalData: Record<string, string> = {};
  for (const attr of noteAttributes) {
    const rawName = String(attr?.name || '').trim().toLowerCase();
    const rawVal = typeof attr?.value === 'string' ? attr.value.trim() : '';
    if (!rawVal) continue;
    if (rawName === 'partita iva' || rawName === 'partita_iva' || rawName === 'p.iva') {
      orderFiscalData.pIva = rawVal;
    } else if (rawName === 'codice fiscale' || rawName === 'codice_fiscale' || rawName === 'cf') {
      orderFiscalData.cFiscale = rawVal;
    } else if (
      rawName === 'codice destinatario (sdi)' ||
      rawName === 'codice_sdi' ||
      rawName === 'sdi'
    ) {
      orderFiscalData.sdi = rawVal;
    } else if (rawName === 'indirizzo pec' || rawName === 'pec') {
      orderFiscalData.pec = rawVal;
    }
  }

  const existingCustomerRecord = await prisma.zelShopifyCustomer.findUnique({
    where: { shopifyId: shopifyCustomerId },
  });
  const mergedFiscalData = {
    ...(((existingCustomerRecord?.fiscalData as Record<string, any>) || {})),
    ...orderFiscalData,
  };
  const hasNewOrderFiscal =
    Object.keys(orderFiscalData).length > 0 &&
    Object.entries(orderFiscalData).some(
      ([k, v]) => ((existingCustomerRecord?.fiscalData as Record<string, any>) || {})[k] !== v
    );

  if (orderPayload.customer) {
    await prisma.zelShopifyCustomer.upsert({
      where: { shopifyId: shopifyCustomerId },
      update: {
        email: orderPayload.customer.email || existingCustomerRecord?.email || null,
        firstName: orderPayload.customer.first_name || existingCustomerRecord?.firstName || null,
        lastName: orderPayload.customer.last_name || existingCustomerRecord?.lastName || null,
        phone: orderPayload.customer.phone || orderBillingAddress?.phone || existingCustomerRecord?.phone || null,
        ...(orderBillingAddress ? { billingAddress: orderBillingAddress } : {}),
        ...(Array.isArray(orderPayload.customer.addresses) && orderPayload.customer.addresses.length > 0
          ? { addresses: orderPayload.customer.addresses }
          : {}),
        ...(Object.keys(mergedFiscalData).length > 0 ? { fiscalData: mergedFiscalData } : {}),
      },
      create: {
        shopifyId: shopifyCustomerId,
        email: orderPayload.customer.email || orderPayload.email || null,
        firstName: orderPayload.customer.first_name || orderBillingAddress?.first_name || null,
        lastName: orderPayload.customer.last_name || orderBillingAddress?.last_name || null,
        phone: orderPayload.customer.phone || orderBillingAddress?.phone || null,
        billingAddress: orderBillingAddress || {},
        addresses: Array.isArray(orderPayload.customer.addresses) ? orderPayload.customer.addresses : [],
        fiscalData: mergedFiscalData,
      },
    });
  }

  // 1. Salvataggio preliminare dell'ordine in zelShopifyOrder
  const totalPrice = parseFloat(orderPayload.total_price || orderPayload.current_total_price || '0');
  await prisma.zelShopifyOrder.upsert({
    where: { shopifyOrderId: shopifyOrderIdStr },
    update: {
      orderNumber: orderPayload.order_number?.toString() || shortOrderId,
      totalPrice,
      shopifyCustomerId: shopifyCustomerId
    },
    create: {
      shopifyOrderId: shopifyOrderIdStr,
      orderNumber: orderPayload.order_number?.toString() || shortOrderId,
      shopifyCustomerId: shopifyCustomerId,
      totalPrice
    }
  });

  // 1.5. Inizializza coda Zucchetti PRIMA dell'Interlock per esporre subito il JSON alla UI
  await prisma.zelZucchettiOrderQueue.upsert({
    where: { shopifyOrderId: shopifyOrderIdStr },
    update: { 
      payload: orderPayload, 
      totalPrice: totalPrice,
      status: 'PENDING', 
      updatedAt: new Date() 
    },
    create: { 
      shopifyOrderId: shopifyOrderIdStr, 
      payload: orderPayload, 
      totalPrice: totalPrice,
      status: 'PENDING' 
    }
  });

  // 1b. Auto-promozione Cliente in Zucchetti (parità V1 triggerZucchettiMapper) + Interlock di Sicurezza
  let customerQueue = await prisma.zelZucchettiCustomerQueue.findUnique({
    where: { shopifyId: shopifyCustomerId }
  });

  if (!customerQueue || customerQueue.status !== 'SYNCED' || hasNewOrderFiscal) {
    logger.info(
      `🔄 OrderWorker: Promozione/allineamento anagrafica cliente ${shopifyCustomerId} su Zucchetti prima dell'invio ordine ${shopifyOrderIdStr}...`
    );
    const enrichedCustomerPayload = {
      ...(orderPayload.customer || {}),
      id: shopifyCustomerId,
      default_address:
        orderBillingAddress ||
        orderPayload.customer?.default_address ||
        existingCustomerRecord?.billingAddress ||
        {},
      metafields: [
        ...(Array.isArray(orderPayload.customer?.metafields) ? orderPayload.customer.metafields : []),
        ...(mergedFiscalData.pIva ? [{ key: 'partita_iva', value: mergedFiscalData.pIva }] : []),
        ...(mergedFiscalData.cFiscale ? [{ key: 'codice_fiscale', value: mergedFiscalData.cFiscale }] : []),
        ...(mergedFiscalData.sdi ? [{ key: 'codice_sdi', value: mergedFiscalData.sdi }] : []),
        ...(mergedFiscalData.pec ? [{ key: 'pec', value: mergedFiscalData.pec }] : []),
      ],
    };
    await processCustomerSync(enrichedCustomerPayload);
    customerQueue = await prisma.zelZucchettiCustomerQueue.findUnique({
      where: { shopifyId: shopifyCustomerId },
    });
  }

  if (!customerQueue || customerQueue.status !== 'SYNCED') {
    logger.warn(`🛑 Interlock [Ordine: ${shopifyOrderIdStr}]: Cliente non ancora pronto in Zucchetti (Status: ${customerQueue?.status}). Attesa Semaforo Verde...`);
    throw new ZucchettiCustomerNotReadyError(`Cliente ${shopifyCustomerId} non pronto in Zucchetti.`);
  }

  const customerArcId = customerQueue.arcId;

  // Calcolo Spese di Spedizione (MVSPETRA)
  let shippingPrice = 0;
  if (orderPayload.shipping_lines && orderPayload.shipping_lines.length > 0) {
    const sLine = orderPayload.shipping_lines[0];
    shippingPrice = parseFloat(sLine.price || 0);
  }

  // Carica eventuali moltiplicatori Box/Kit (unitMultiplier > 1) per scaricare le unità reali in Zucchetti
  const lineSkus: string[] = Array.from(
    new Set<string>(
      (orderPayload.line_items || [])
        .map((li: any): string => (li?.sku ? String(li.sku).trim() : ''))
        .filter((s: string) => s.length > 0)
    )
  );
  const skuMultiplierMap = new Map<string, number>();
  if (lineSkus.length > 0) {
    const prodMults = await prisma.product.findMany({
      where: { sku: { in: lineSkus } },
      select: { sku: true, unitMultiplier: true, kitTitle: true, kitFormatoVendita: true },
    });
    for (const pm of prodMults) {
      const isBox = Boolean(pm.kitTitle || pm.kitFormatoVendita);
      if (isBox && pm.unitMultiplier && pm.unitMultiplier > 1) {
        skuMultiplierMap.set(pm.sku.trim().toUpperCase(), pm.unitMultiplier);
      }
    }
  }

  // Generazione righe XML differenziate per politica IVA
  const xmlRigheA0001 = buildXmlLineItems(orderPayload.line_items || [], false, skuMultiplierMap); // IVA Inclusa
  const xmlRigheA0002 = buildXmlLineItems(orderPayload.line_items || [], true, skuMultiplierMap);  // IVA Scorporata

  if (!xmlRigheA0001 && !xmlRigheA0002) {
    throw new Error('L\'ordine non ha righe valide (SKU mancanti o carrello vuoto). Impossibile importare.');
  }


  try {
    if (!env.ENABLE_GLOBAL_WRITES) {
      logger.warn(`⚠️ ENABLE_GLOBAL_WRITES è false. Bypass invio ordine a Zucchetti per sicurezza.`);
    } else {
      const { xmlA0002, xmlA0001 } = buildOrderDocumentsXml({
        customerArcId: String(customerArcId),
        orderDateFormatted,
        shortOrderId,
        shippingPrice,
        xmlRigheA0002,
        xmlRigheA0001,
      });

      // P0-01/P0-03: due import BO separati, ciascuno col PROPRIO token aziendale (A0002 → 00004, A0001 → 00009).
      // Marker Redis per azienda: se A0002 è già andato a buon fine e fallisce solo A0001, il retry NON
      // reinvia l'ORDCL logistico (MVSERIAL_K statico → evita duplicati/errori "già presente").
      const doneA0002Key = `zucchetti:order-doc:${shopifyOrderIdStr}:A0002`;
      const doneA0001Key = `zucchetti:order-doc:${shopifyOrderIdStr}:A0001`;

      if (await redis.get(doneA0002Key)) {
        logger.info(`↪️ [A0002] ORDCL già importato per ${orderPayload.name} — skip reinvio.`);
      } else {
        logger.info(`➤ [A0002] Lancio Ordine Logistico (ORDCL) per ${orderPayload.name}...`);
        await zucchettiClient.importBusinessObject('ADHOC_DOCUMENTI', xmlA0002, 'A0002');
        await redis.set(doneA0002Key, new Date().toISOString(), 'EX', ORDER_DOC_MARKER_TTL_SECONDS);
        logger.info(`✅ [A0002] Logistica OK.`);
      }

      if (await redis.get(doneA0001Key)) {
        logger.info(`↪️ [A0001] ORDCE già importato per ${orderPayload.name} — skip reinvio.`);
      } else {
        logger.info(`➤ [A0001] Lancio Documento Commerciale (ORDCE) per ${orderPayload.name}...`);
        await zucchettiClient.importBusinessObject('ADHOC_DOCUMENTI', xmlA0001, 'A0001');
        await redis.set(doneA0001Key, new Date().toISOString(), 'EX', ORDER_DOC_MARKER_TTL_SECONDS);
        logger.info(`✅ [A0001] Commerciale OK.`);
      }
    }

    await prisma.zelZucchettiOrderQueue.update({
      where: { shopifyOrderId: shopifyOrderIdStr },
      data: { status: 'SYNCED', updatedAt: new Date(), lastError: null }
    });

    logger.info(`✅ OrderWorker: Ordine ${shopifyOrderIdStr} sincronizzato (Logistica + Commerciale) con successo.`);
  } catch (err: any) {
    logger.error(`❌ OrderWorker: Errore pipeline ordine [${shopifyOrderIdStr}] — ${err.message}`);
    
    // Non incrementiamo 'attempts' manualmente se gestito da BullMQ, ma aggiorniamo status.
    await prisma.zelZucchettiOrderQueue.update({
      where: { shopifyOrderId: shopifyOrderIdStr },
      data: { status: 'ERROR', lastError: err.message, updatedAt: new Date() }
    });
    
    throw err;
  }
}

/**
 * Codici sede GLS per smistamento righe ordine in base a `custom.listino` (Task S4 Piano Operativo):
 * - `ARC`: magazzino Benevento -> GLS `010571`
 * - `VAELK`: magazzino Trieste EL -> GLS `413677`
 */
export const GLS_CARRIER_CODE_BY_WAREHOUSE = {
  ARC: '010571',
  VAELK: '413677',
} as const;

export interface WarehouseSplitBucket<TLine = any> {
  warehouse: 'ARC' | 'VAELK';
  glsCode: string;
  lines: TLine[];
}

export function splitOrderLinesByWarehouse<TLine extends { sku?: string | null; priceList?: string | null }>(
  lineItems: readonly TLine[],
  skuToPriceList?: ReadonlyMap<string, string | null | undefined>
): {
  arc: WarehouseSplitBucket<TLine>;
  vaelk: WarehouseSplitBucket<TLine>;
  isMixedOrder: boolean;
} {
  const arcLines: TLine[] = [];
  const vaelkLines: TLine[] = [];

  for (const item of lineItems) {
    const skuKey = String(item.sku || '').trim().toUpperCase();
    const rawList = (item.priceList ?? (skuKey ? skuToPriceList?.get(skuKey) : undefined) ?? 'ARC')
      .toString()
      .trim()
      .toUpperCase();
    if (rawList === 'VAELK') {
      vaelkLines.push(item);
    } else {
      arcLines.push(item);
    }
  }

  return {
    arc: { warehouse: 'ARC', glsCode: GLS_CARRIER_CODE_BY_WAREHOUSE.ARC, lines: arcLines },
    vaelk: { warehouse: 'VAELK', glsCode: GLS_CARRIER_CODE_BY_WAREHOUSE.VAELK, lines: vaelkLines },
    isMixedOrder: arcLines.length > 0 && vaelkLines.length > 0,
  };
}
