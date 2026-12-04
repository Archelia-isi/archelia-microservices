import { prisma } from '@archelia/database';
import { logger, env } from '@archelia/core';
import { buildBoXml, zucchettiClient, type ZucchettiCompany } from '@archelia/zucchetti';

/**
 * Task XML verso Zucchetti (formato persistito in `zelZucchettiCustomerQueue.xmlPayload`, identico a V1).
 */
export interface ZucchettiCustomerTask {
  action: 'ADHOC_CONTI' | 'ADHOC_SEDI' | 'DES_DIVE';
  payload: string;
}

export interface CustomerTaskInput {
  shopifyId: string;
  email?: string | null;
  phone?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  billingAddress?: any;
  addresses?: any[];
  fiscalData?: Record<string, any> | null;
}

/**
 * P0-02 — Builder XSD ad ATTRIBUTI per `ADHOC_CONTI` + Sedi Diverse (`ADHOC_SEDI` + `DES_DIVE`),
 * porting fedele di V1 `archelia-middleware/src/services/zucchetti/customerMapper.ts:64-174`.
 * Restituisce `null` se il cliente non ha un indirizzo completo (requisito minimo ERP).
 */
export function buildCustomerZucchettiTasks(
  record: CustomerTaskInput,
  targetArcId: string,
  isUpdate: boolean
): ZucchettiCustomerTask[] | null {
  const addresses = Array.isArray(record.addresses) ? record.addresses : [];
  let primaryAddress = record.billingAddress as any;
  if ((!primaryAddress || Object.keys(primaryAddress).length === 0) && addresses.length > 0) {
    primaryAddress = addresses[0];
  }
  if (!primaryAddress || !primaryAddress.address1 || !primaryAddress.city || !primaryAddress.zip) {
    return null;
  }

  const fiscalData = (record.fiscalData || {}) as Record<string, any>;
  const pIva = String(fiscalData.pIva || '');
  const cFiscale = String(fiscalData.cFiscale || '');

  let anforgiu = '';
  if (pIva) {
    anforgiu = primaryAddress.company ? 'SRL' : 'IND';
  } else {
    anforgiu = 'PER';
  }

  const nome = primaryAddress.first_name || record.firstName || '';
  const cognome = primaryAddress.last_name || record.lastName || '';
  const descrizione =
    String(primaryAddress.company || '').trim() || `${cognome} ${nome}`.trim() || record.email || 'Cliente';
  const descrizioneMax60 = descrizione.substring(0, 60);

  const customerFieldsBase: Record<string, string> = {
    '@_AddNew': isUpdate ? 'N' : 'S',
    '@_ANTIPCON_K': 'C',
    '@_ANCODICE_K': targetArcId,
    '@_ANCATCON': 'CLIG',
    '@_ANCONSUP': '01030201',
    '@_ANPARTSN': 'S',
    '@_ANCODPAG': '',
    '@_AN__NOME': nome,
    '@_ANCOGNOM': cognome,
    '@_AN_EMAIL': record.email || '',
    '@_ANNUMCEL': record.phone || primaryAddress.phone || '',
    '@_ANINDIRI': (primaryAddress.address1 + (primaryAddress.address2 ? ` ${primaryAddress.address2}` : '')).substring(0, 40),
    '@_ANLOCALI': primaryAddress.city,
    '@_ANPROVIN': primaryAddress.province_code || '',
    '@_AN___CAP': primaryAddress.zip,
    '@_ANCODFIS': cFiscale,
    '@_ANPARIVA': pIva,
    '@_ANFORGIU': anforgiu,
  };

  const finalCustomerFields = isUpdate
    ? customerFieldsBase
    : { ...customerFieldsBase, '@_DescriNoZoom': descrizioneMax60 };

  const operation = isUpdate ? 'Update' : 'Add';
  const tasks: ZucchettiCustomerTask[] = [
    { action: 'ADHOC_CONTI', payload: buildBoXml('ADHOC_CONTI', operation, finalCustomerFields) },
  ];

  const primaryId = primaryAddress.id;
  for (const addr of addresses) {
    if (!addr || addr.id === undefined || addr.id === null) continue;
    if (addr.id === primaryId) continue;
    if (!addr.address1 || !addr.city) continue;

    const sedeId = `S${addr.id.toString().substring(0, 9)}`;
    const sedeFields: Record<string, string> = {
      '@_OFOFFICEID_K': sedeId,
      '@_OFDESCRI': `${addr.first_name || nome} ${addr.last_name || cognome}`.substring(0, 40),
      '@_OFADDRESS': (addr.address1 + (addr.address2 ? ` ${addr.address2}` : '')).substring(0, 40),
      '@_OFLOCAL': addr.city,
      '@_OFPROV': addr.province_code || '',
      '@_OFCAP': addr.zip || '',
      '@_useMappingDirect': 'S',
    };
    tasks.push({ action: 'ADHOC_SEDI', payload: buildBoXml('ADHOC_SEDI', operation, sedeFields) });

    // Ordine attributi RIGOROSO (parser Zucchetti di produzione con .xsd mancante); DDCOMPANYID iniettato al dispatch
    const linkFields: Record<string, string> = {
      '@_DDCODDES_K': sedeId,
      '@_DDCODICE_K': targetArcId,
      '@_DDOFFICEID': sedeId,
      '@_DDTIPCON_K': 'C',
    };
    tasks.push({ action: 'DES_DIVE', payload: buildBoXml('DES_DIVE', operation, linkFields) });
  }

  return tasks;
}

/** Inietta `OFCOMPANYID_K` / `DDCOMPANYID` reali (estratti da `zzna_clienti`) nelle Sedi Diverse (parità V1). */
export function injectCompanyIdIntoTask(task: ZucchettiCustomerTask, companyId: string): string {
  if (task.action === 'ADHOC_SEDI') {
    return task.payload.replace(/<(Add_|Update_)(ADHOC_SEDI)(\s|>)/, `<$1$2 OFCOMPANYID_K="${companyId}"$3`);
  }
  if (task.action === 'DES_DIVE') {
    return task.payload.replace(/<(Add_|Update_)(DES_DIVE)(\s|>)/, `<$1$2 DDCOMPANYID="${companyId}"$3`);
  }
  return task.payload;
}

/** Converte un payload A0002 nel flusso A0001 (applicationId 00009, ANCATCON CLIBE per ADHOC_CONTI). */
export function toA0001Payload(task: ZucchettiCustomerTask): string {
  let payload = task.payload.replace(/applicationId="[^"]+"/, 'applicationId="00009"');
  if (task.action === 'ADHOC_CONTI') {
    payload = payload.replace(/ANCATCON="[^"]+"/, 'ANCATCON="CLIBE"');
  }
  return payload;
}

/**
 * Fallback UPSERT (parità V1 `customerSyncWorker.ts:16-63`):
 * Update su entità inesistente → Add (con `DescriNoZoom` + `AddNew="S"`); Add su entità esistente → Update.
 */
export function buildUpsertFallbackPayload(payload: string, errorMsg: string): string | null {
  const msg = errorMsg || '';
  const lower = msg.toLowerCase();
  if (
    payload.includes('<Update_') &&
    (msg.includes('401') ||
      msg.includes('non risulta inviata') ||
      msg.includes('non è mai stata inviata') ||
      msg.includes('entità inesistente') ||
      msg.includes('Update fallito'))
  ) {
    let fallback = payload.replace(/<Update_/g, '<Add_').replace(/<\/Update_/g, '</Add_');
    if (fallback.includes('<Add_ADHOC_CONTI')) {
      const nome = fallback.match(/AN__NOME="([^"]*)"/)?.[1] || '';
      const cognome = fallback.match(/ANCOGNOM="([^"]*)"/)?.[1] || '';
      const email = fallback.match(/AN_EMAIL="([^"]*)"/)?.[1] || 'Cliente';
      const descrizione = (`${cognome} ${nome}`.trim() || email).substring(0, 60);
      fallback = fallback.replace('<Add_ADHOC_CONTI ', `<Add_ADHOC_CONTI DescriNoZoom="${descrizione}" `);
      fallback = fallback.replace('AddNew="N"', 'AddNew="S"');
    }
    return fallback;
  }
  if (
    payload.includes('<Add_') &&
    (lower.includes('già present') || lower.includes('duplicat') || lower.includes('already exists'))
  ) {
    return payload.replace(/<Add_/g, '<Update_').replace(/<\/Add_/g, '</Update_').replace('AddNew="S"', 'AddNew="N"');
  }
  return null;
}

async function zucchettiUpsert(action: string, payload: string, company: ZucchettiCompany, recordArcId: string) {
  try {
    await zucchettiClient.importBusinessObject(action, payload, company);
  } catch (err: any) {
    const fallback = buildUpsertFallbackPayload(payload, err?.message || '');
    if (!fallback) throw err;
    logger.warn(`⚠️ [${recordArcId}] Zucchetti ${action} su ${company}: fallback UPSERT (${err?.message || err})`);
    await zucchettiClient.importBusinessObject(action, fallback, company);
  }
}

async function extractCompanyId(arcId: string, company: ZucchettiCompany): Promise<string> {
  const qRes = await zucchettiClient.query('zzna_clienti', { Ancodice: arcId }, company, { silent: true });
  if (qRes && typeof qRes === 'object') {
    const parsed = qRes as any;
    const list = parsed.dataset || parsed.data || parsed.zzna_clienti || (Array.isArray(parsed) ? parsed : [parsed]);
    const records = Array.isArray(list) ? list : list ? [list] : [];
    if (records.length > 0) {
      return records[0].Ancompanyid || records[0].ANCOMPANYID || records[0].ancompanyid || '';
    }
  }
  return '';
}

async function generateNextArcId(): Promise<string> {
  const [lastQueue, lastCustomer] = await Promise.all([
    prisma.zelZucchettiCustomerQueue.findFirst({
      where: { arcId: { startsWith: 'ARC' } },
      orderBy: { arcId: 'desc' },
      select: { arcId: true },
    }),
    prisma.zelShopifyCustomer.findFirst({
      where: { zucchettiArcId: { startsWith: 'ARC' } },
      orderBy: { zucchettiArcId: 'desc' },
      select: { zucchettiArcId: true },
    }),
  ]);
  let maxNumber = 0;
  for (const code of [lastQueue?.arcId, lastCustomer?.zucchettiArcId]) {
    const m = String(code || '').match(/^ARC(\d{6})[A-Z]$/);
    if (m) maxNumber = Math.max(maxNumber, parseInt(m[1], 10));
  }
  if (maxNumber === 0 && (lastQueue || lastCustomer)) {
    return `ARC${Date.now().toString().slice(-6)}A`;
  }
  return `ARC${(maxNumber + 1).toString().padStart(6, '0')}A`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function processCustomerSync(customerPayload: any) {
  const shopifyId = customerPayload.id?.toString();
  if (!shopifyId) return;

  if (!env.ENABLE_GLOBAL_WRITES) {
    logger.warn(
      `⚠️ [DRY-RUN] ENABLE_GLOBAL_WRITES=false — skip totale scritture su coda clienti e Zucchetti per cliente Shopify ID ${shopifyId}.`
    );
    return;
  }

  logger.info(`📦 CustomerWorker: Avvio sincronizzazione per cliente Shopify ID ${shopifyId}`);

  // 1. Upsert CRM locale (senza azzerare dati fiscali/indirizzi già cristallizzati dagli ordini)
  const pAddresses = Array.isArray(customerPayload.addresses) ? customerPayload.addresses : [];
  const pPrimaryAddress = customerPayload.default_address || pAddresses[0] || null;
  let pFiscalData: Record<string, any> = {};
  if (Array.isArray(customerPayload.metafields)) {
    const pick = (key: string) => customerPayload.metafields.find((m: any) => m?.key === key)?.value;
    const candidate = { pIva: pick('partita_iva'), cFiscale: pick('codice_fiscale'), sdi: pick('codice_sdi'), pec: pick('pec') };
    pFiscalData = Object.fromEntries(Object.entries(candidate).filter(([, v]) => typeof v === 'string' && v.trim()));
  }

  const existing = await prisma.zelShopifyCustomer.findUnique({ where: { shopifyId } });
  const mergedFiscal = { ...((existing?.fiscalData as Record<string, any>) || {}), ...pFiscalData };

  const shopifyRecord = await prisma.zelShopifyCustomer.upsert({
    where: { shopifyId },
    update: {
      email: customerPayload.email || existing?.email || null,
      firstName: customerPayload.first_name || existing?.firstName || null,
      lastName: customerPayload.last_name || existing?.lastName || null,
      phone: customerPayload.phone || existing?.phone || null,
      ...(pPrimaryAddress ? { billingAddress: pPrimaryAddress } : {}),
      ...(pAddresses.length > 0 ? { addresses: pAddresses } : {}),
      ...(Object.keys(mergedFiscal).length > 0 ? { fiscalData: mergedFiscal } : {}),
    },
    create: {
      shopifyId,
      email: customerPayload.email || null,
      firstName: customerPayload.first_name || null,
      lastName: customerPayload.last_name || null,
      phone: customerPayload.phone || null,
      billingAddress: pPrimaryAddress || {},
      addresses: pAddresses,
      fiscalData: mergedFiscal,
    },
  });

  const existingQueue = await prisma.zelZucchettiCustomerQueue.findUnique({ where: { shopifyId } });

  // 2. Update vs Add (parità V1): se la creazione precedente è fallita in Add, si ritenta in Add
  let isUpdate = Boolean(shopifyRecord.zucchettiArcId) || existingQueue?.status === 'SYNCED';
  if (isUpdate && existingQueue && existingQueue.status === 'ERROR') {
    if (JSON.stringify(existingQueue.xmlPayload).includes('Add_ADHOC_CONTI')) {
      isUpdate = false;
    }
  }

  // ⚠️ REGOLA BUSINESS (V1): solo i clienti che hanno acquistato entrano in Zucchetti
  if (!isUpdate) {
    const hasOrder = await prisma.zelShopifyOrder.findFirst({
      where: { shopifyCustomerId: shopifyId },
      select: { shopifyOrderId: true },
    });
    if (!hasOrder) {
      logger.info(`ℹ️ Mapper Engine: Cliente ${shopifyId} senza ordini — non entra in Zucchetti.`);
      return;
    }
  }

  // Riusa sempre lo stesso codice ARC per lo stesso cliente (evita anagrafiche orfane in caso di retry)
  const targetArcId = shopifyRecord.zucchettiArcId || existingQueue?.arcId || (await generateNextArcId());

  const tasks = buildCustomerZucchettiTasks(
    {
      shopifyId,
      email: shopifyRecord.email,
      phone: shopifyRecord.phone,
      firstName: shopifyRecord.firstName,
      lastName: shopifyRecord.lastName,
      billingAddress: shopifyRecord.billingAddress,
      addresses: (shopifyRecord.addresses as any[]) || [],
      fiscalData: shopifyRecord.fiscalData as any,
    },
    targetArcId,
    isUpdate
  );

  if (!tasks) {
    logger.warn(`⚠️ Mapper Engine: Shopify ID ${shopifyId} senza indirizzo completo. Impossibile promuovere in Zucchetti.`);
    return;
  }

  if (existingQueue && existingQueue.arcId !== targetArcId) {
    // La PK della coda è arcId: allinea il record esistente al codice definitivo
    await prisma.zelZucchettiCustomerQueue.delete({ where: { shopifyId } });
  }
  await prisma.zelZucchettiCustomerQueue.upsert({
    where: { shopifyId },
    update: { arcId: targetArcId, xmlPayload: tasks as any, status: 'PENDING', updatedAt: new Date() },
    create: { shopifyId, arcId: targetArcId, xmlPayload: tasks as any, status: 'PENDING' },
  });

  try {
    const contiTask = tasks.find((t) => t.action === 'ADHOC_CONTI')!;
    const sediTasks = tasks.filter((t) => t.action !== 'ADHOC_CONTI');

    // STEP 1: ADHOC_CONTI su A0002 (token A0002, flusso 00004)
    await zucchettiUpsert('ADHOC_CONTI', contiTask.payload, 'A0002', targetArcId);
    logger.info(`✅ [${targetArcId}] Cliente creato/aggiornato su A0002.`);

    // STEP 2: Sedi Diverse su A0002 con Ancompanyid reale
    if (sediTasks.length > 0) {
      await sleep(2000);
      const companyIdA0002 = await extractCompanyId(targetArcId, 'A0002');
      if (!companyIdA0002) {
        throw new Error(`Impossibile estrarre Ancompanyid da A0002 per ${targetArcId} (zzna_clienti).`);
      }
      for (const task of sediTasks) {
        await zucchettiUpsert(task.action, injectCompanyIdIntoTask(task, companyIdA0002), 'A0002', targetArcId);
      }
    }

    // STEP 3: ADHOC_CONTI su A0001 (token A0001 separato, flusso 00009, ANCATCON CLIBE)
    await zucchettiUpsert('ADHOC_CONTI', toA0001Payload(contiTask), 'A0001', targetArcId);
    logger.info(`✅ [${targetArcId}] Multi-Company completato su A0001 per ADHOC_CONTI.`);

    if (sediTasks.length > 0) {
      await sleep(2000);
      const companyIdA0001 = await extractCompanyId(targetArcId, 'A0001');
      if (!companyIdA0001) {
        logger.warn(`⚠️ [${targetArcId}] Impossibile estrarre Ancompanyid da A0001. Sedi Diverse saltate per A0001.`);
      } else {
        for (const task of sediTasks) {
          const a0001Task = { ...task, payload: toA0001Payload(task) };
          await zucchettiUpsert(task.action, injectCompanyIdIntoTask(a0001Task, companyIdA0001), 'A0001', targetArcId);
        }
      }
    }

    await prisma.zelShopifyCustomer.update({ where: { shopifyId }, data: { zucchettiArcId: targetArcId } });
    await prisma.zelZucchettiCustomerQueue.update({
      where: { shopifyId },
      data: { status: 'SYNCED', updatedAt: new Date(), lastError: null },
    });
    logger.info(`✅ Mapper Engine: Cliente ${shopifyId} sincronizzato (Multi-Company) in Zucchetti con ID: ${targetArcId}`);
  } catch (err: any) {
    logger.error(`❌ Mapper Engine: Errore Zucchetti per ${shopifyId} — ${err.message}`);
    await prisma.zelZucchettiCustomerQueue.update({
      where: { shopifyId },
      data: { status: 'ERROR', lastError: err.message, attempts: { increment: 1 }, updatedAt: new Date() },
    });
    throw err;
  }
}
