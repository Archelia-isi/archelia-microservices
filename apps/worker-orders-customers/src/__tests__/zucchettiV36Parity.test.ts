import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { XMLBuilder } from 'fast-xml-parser';

// Ambiente di test isolato: nessuna chiamata reale verso Zucchetti (fetch e token sono stub).
process.env.ZUCCHETTI_BASE_URL = 'https://zucchetti.test.invalid/ahrweb_test';
process.env.ZUCCHETTI_APPLICATION_ID = '00004';
process.env.ENABLE_GLOBAL_WRITES = 'false';
process.env.ENABLE_LISTINI_ERP_WRITES = 'false';

/** Replica VERBATIM di V1 `archelia-middleware/src/services/zucchetti/client.ts:60-64,214-226` (buildXml). */
const v1XmlBuilder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@_', format: true });
function v1BuildXml(businessObject: string, operation: string, fields: Record<string, string>, targetCompany?: string) {
  const targetAppId = targetCompany === 'A0001' ? '00009' : '00004';
  return v1XmlBuilder.build({
    [businessObject]: {
      '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      '@_ConsolidationDate': '01-01-1900',
      '@_applicationId': targetAppId,
      [`${operation}_${businessObject}`]: fields,
    },
  });
}

const sampleRecord = {
  shopifyId: '13298587828488',
  email: 'mario.rossi@example.com',
  phone: '+393331112222',
  firstName: 'Mario',
  lastName: 'Rossi',
  billingAddress: {
    id: 111,
    first_name: 'Mario',
    last_name: 'Rossi',
    company: 'Rossi Impianti',
    address1: 'Via Roma 1',
    address2: 'Scala B',
    city: 'Napoli',
    province_code: 'NA',
    zip: '80100',
    phone: '+390811234567',
  },
  addresses: [
    { id: 111, address1: 'Via Roma 1', city: 'Napoli', zip: '80100' },
    { id: 9988776655443, first_name: 'Luigi', last_name: 'Verdi', address1: 'Corso Italia 22', city: 'Salerno', province_code: 'SA', zip: '84100' },
  ],
  fiscalData: { pIva: '01234567890', cFiscale: 'RSSMRA80A01F839X', sdi: 'ABC1234', pec: 'rossi@pec.it' },
};

let mod: typeof import('../mappers/customer.js');
let orderMod: typeof import('../mappers/order.js');
let zucchetti: typeof import('@archelia/zucchetti');
let backoff: typeof import('../backoff.js');

before(async () => {
  zucchetti = await import('@archelia/zucchetti');
  mod = await import('../mappers/customer.js');
  orderMod = await import('../mappers/order.js');
  backoff = await import('../backoff.js');
});

after(() => {
  zucchetti?.__setZucchettiImportFetchForTests(null);
});

describe('P0-02 ADHOC_CONTI / ADHOC_SEDI / DES_DIVE — parità XML con V1', () => {
  it('Add: XML identico byte-per-byte al builder V1 (attributi XSD, DescriNoZoom, AddNew="S")', () => {
    const tasks = mod.buildCustomerZucchettiTasks(sampleRecord, 'ARC000123A', false)!;
    assert.ok(tasks);
    assert.deepEqual(tasks.map((t) => t.action), ['ADHOC_CONTI', 'ADHOC_SEDI', 'DES_DIVE']);

    const expectedConti = v1BuildXml('ADHOC_CONTI', 'Add', {
      '@_AddNew': 'S',
      '@_ANTIPCON_K': 'C',
      '@_ANCODICE_K': 'ARC000123A',
      '@_ANCATCON': 'CLIG',
      '@_ANCONSUP': '01030201',
      '@_ANPARTSN': 'S',
      '@_ANCODPAG': '',
      '@_AN__NOME': 'Mario',
      '@_ANCOGNOM': 'Rossi',
      '@_AN_EMAIL': 'mario.rossi@example.com',
      '@_ANNUMCEL': '+393331112222',
      '@_ANINDIRI': 'Via Roma 1 Scala B',
      '@_ANLOCALI': 'Napoli',
      '@_ANPROVIN': 'NA',
      '@_AN___CAP': '80100',
      '@_ANCODFIS': 'RSSMRA80A01F839X',
      '@_ANPARIVA': '01234567890',
      '@_ANFORGIU': 'SRL',
      '@_DescriNoZoom': 'Rossi Impianti',
    });
    assert.equal(tasks[0].payload, expectedConti);
    assert.match(tasks[0].payload, /<ADHOC_CONTI xmlns:xsi="http:\/\/www\.w3\.org\/2001\/XMLSchema-instance" ConsolidationDate="01-01-1900" applicationId="00004">/);
    assert.match(tasks[0].payload, /<Add_ADHOC_CONTI AddNew="S" ANTIPCON_K="C" ANCODICE_K="ARC000123A"/);
    assert.doesNotMatch(tasks[0].payload, /AHR_REQUEST|ANAGESTESE|<COCODICE>/);

    const expectedSede = v1BuildXml('ADHOC_SEDI', 'Add', {
      '@_OFOFFICEID_K': 'S998877665',
      '@_OFDESCRI': 'Luigi Verdi',
      '@_OFADDRESS': 'Corso Italia 22',
      '@_OFLOCAL': 'Salerno',
      '@_OFPROV': 'SA',
      '@_OFCAP': '84100',
      '@_useMappingDirect': 'S',
    });
    assert.equal(tasks[1].payload, expectedSede);

    const expectedLink = v1BuildXml('DES_DIVE', 'Add', {
      '@_DDCODDES_K': 'S998877665',
      '@_DDCODICE_K': 'ARC000123A',
      '@_DDOFFICEID': 'S998877665',
      '@_DDTIPCON_K': 'C',
    });
    assert.equal(tasks[2].payload, expectedLink);
  });

  it('Update: AddNew="N", niente DescriNoZoom; privato senza P.IVA → ANFORGIU="PER"', () => {
    const privato = { ...sampleRecord, fiscalData: { cFiscale: 'RSSMRA80A01F839X' }, addresses: [] };
    const tasks = mod.buildCustomerZucchettiTasks(privato, 'ARC000124A', true)!;
    assert.equal(tasks.length, 1);
    assert.match(tasks[0].payload, /<Update_ADHOC_CONTI AddNew="N"/);
    assert.doesNotMatch(tasks[0].payload, /DescriNoZoom/);
    assert.match(tasks[0].payload, /ANFORGIU="PER"/);
  });

  it('indirizzo incompleto → null (nessun invio ERP)', () => {
    assert.equal(mod.buildCustomerZucchettiTasks({ ...sampleRecord, billingAddress: { city: 'Napoli' }, addresses: [] }, 'ARC1', false), null);
  });

  it('iniezione CompanyId, conversione A0001 (00009 + CLIBE) e fallback UPSERT come V1', () => {
    const tasks = mod.buildCustomerZucchettiTasks(sampleRecord, 'ARC000123A', false)!;
    assert.match(mod.injectCompanyIdIntoTask(tasks[1], 'XYZ'), /<Add_ADHOC_SEDI OFCOMPANYID_K="XYZ" OFOFFICEID_K=/);
    assert.match(mod.injectCompanyIdIntoTask(tasks[2], 'XYZ'), /<Add_DES_DIVE DDCOMPANYID="XYZ" DDCODDES_K=/);

    const a0001 = mod.toA0001Payload(tasks[0]);
    assert.match(a0001, /applicationId="00009"/);
    assert.match(a0001, /ANCATCON="CLIBE"/);

    const upd = mod.buildCustomerZucchettiTasks(sampleRecord, 'ARC000123A', true)![0].payload;
    const toAdd = mod.buildUpsertFallbackPayload(upd, 'Update fallito: entità inesistente')!;
    assert.match(toAdd, /<Add_ADHOC_CONTI DescriNoZoom="Rossi Mario" AddNew="S"/);
    const toUpd = mod.buildUpsertFallbackPayload(tasks[0].payload, 'Record già presente')!;
    assert.match(toUpd, /<Update_ADHOC_CONTI AddNew="N"/);
    assert.equal(mod.buildUpsertFallbackPayload(tasks[0].payload, 'Timeout'), null);
  });
});

describe('P0-01 / P0-03 importBusinessObject REST V3.6 (token separati A0002/A0001)', () => {
  it('Dry-Run: con ENABLE_GLOBAL_WRITES=false non effettua alcuna chiamata di rete', async () => {
    let calls = 0;
    zucchetti.__setZucchettiImportFetchForTests(async () => {
      calls++;
      return new Response('{}');
    });
    process.env.ENABLE_GLOBAL_WRITES = 'false';
    const res = await zucchetti.zucchettiClient.importBusinessObject('ADHOC_DOCUMENTI', '<x/>', 'A0002');
    assert.equal(res.dryRun, true);
    assert.equal(calls, 0);
  });

  it('POST /api/00004|00009/<BO> con form data=, token per azienda e rilevazione GenericResult="ko"', async () => {
    const auth = zucchetti.zucchettiAuth as any;
    const originalWithToken = auth.withToken;
    const tokenCompanies: string[] = [];
    auth.withToken = async (op: (t: string) => Promise<any>, company?: string) => {
      tokenCompanies.push(String(company));
      return op(`token-${company}`);
    };
    const requests: Array<{ url: string; auth: string; body: string }> = [];
    let nextLog = 'Entities Processed: 1, Errors: 0 GenericResult="ok"';
    zucchetti.__setZucchettiImportFetchForTests(async (url: string, options: RequestInit) => {
      requests.push({ url, auth: String((options.headers as any).authorization), body: String(options.body) });
      return new Response(
        JSON.stringify({ responseStatus: { message: 'ok' }, responseData: { result: Buffer.from(nextLog).toString('base64') } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    process.env.ENABLE_GLOBAL_WRITES = 'true';
    try {
      await zucchetti.zucchettiClient.importBusinessObject('ADHOC_DOCUMENTI', '<A2/>', 'A0002');
      await zucchetti.zucchettiClient.importBusinessObject('ADHOC_DOCUMENTI', '<A1/>', 'A0001');
      assert.deepEqual(tokenCompanies, ['A0002', 'A0001']);
      assert.equal(requests[0].url, 'https://zucchetti.test.invalid/ahrweb_test/api/00004/ADHOC_DOCUMENTI');
      assert.equal(requests[1].url, 'https://zucchetti.test.invalid/ahrweb_test/api/00009/ADHOC_DOCUMENTI');
      assert.equal(requests[0].auth, 'token-A0002');
      assert.equal(requests[1].auth, 'token-A0001');
      assert.equal(new URLSearchParams(requests[0].body).get('data'), '<A2/>');

      nextLog = '<Log GenericResult="ko" ErrorMessage="Cliente inesistente"/>';
      await assert.rejects(
        zucchetti.zucchettiClient.importBusinessObject('ADHOC_DOCUMENTI', '<A2/>', 'A0002'),
        /Cliente inesistente/
      );
      nextLog = 'Entities Processed: 0, Errors: 1';
      await assert.rejects(zucchetti.zucchettiClient.importBusinessObject('ADHOC_CONTI', '<A2/>', 'A0002'), /Errors: 1/);
    } finally {
      auth.withToken = originalWithToken;
      process.env.ENABLE_GLOBAL_WRITES = 'false';
    }
  });
});

describe('P0-04 ordini: XML ADHOC_DOCUMENTI V1 e backoff custom', () => {
  it('genera ORDCL (00004, netto, C000074, L<n>) e ORDCE (00009, MVSPETRA, F<n>) come V1', () => {
    const righeA2 = orderMod.buildXmlLineItems([{ sku: 'E65.40410', price: '122.00', quantity: 2, total_discount: '0', tax_lines: [{ rate: 0.22 }] }], true);
    const righeA1 = orderMod.buildXmlLineItems([{ sku: 'E65.40410', price: '122.00', quantity: 2, total_discount: '0', tax_lines: [{ rate: 0.22 }] }], false);
    assert.match(righeA2, /<MVPREZZO>100\.00000<\/MVPREZZO>/);
    assert.match(righeA1, /<MVPREZZO>122\.00000<\/MVPREZZO>/);
    const { xmlA0002, xmlA0001 } = orderMod.buildOrderDocumentsXml({
      customerArcId: 'ARC000123A',
      orderDateFormatted: '2026-12-04',
      shortOrderId: '1066',
      shippingPrice: 9.9,
      xmlRigheA0002: righeA2,
      xmlRigheA0001: righeA1,
    });
    assert.match(xmlA0002, /applicationId="00004"/);
    assert.match(xmlA0002, /MVCODORN="C000074"[^>]*MVSERIAL_K="L1066" MVTIPDOC="ORDCL"/);
    assert.match(xmlA0001, /applicationId="00009"/);
    assert.match(xmlA0001, /MVSERIAL_K="F1066" MVTIPDOC="ORDCE" MVSPETRA="9.9"/);
  });

  it('backoff: interlock lineare 10s.., errori ERP esponenziali 10s..160s (6 tentativi)', () => {
    const notReady = Object.assign(new Error('x'), { name: 'ZucchettiCustomerNotReadyError' });
    const busy = Object.assign(new Error('x'), { name: 'OrderSyncInProgressError' });
    assert.deepEqual([1, 2, 3, 4, 5].map((a) => backoff.orderBackoffStrategy(a, 'custom', notReady)), [10000, 20000, 30000, 40000, 50000]);
    assert.equal(backoff.orderBackoffStrategy(2, 'custom', busy), 20000);
    assert.deepEqual([1, 2, 3, 4, 5].map((a) => backoff.orderBackoffStrategy(a, 'custom', new Error('HTTP 500'))), [10000, 20000, 40000, 80000, 160000]);
  });

  it('la coda shopify-orders usa attempts: 6 e backoff custom', async () => {
    const core = await import('@archelia/core');
    const opts = (core.shopifyOrdersQueue as any).defaultJobOptions;
    assert.equal(opts.attempts, 6);
    assert.deepEqual(opts.backoff, { type: 'custom' });
  });
});
