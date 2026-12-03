import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSdiInvoice,
  extractXmlFromSdiInput,
  recommendAccountingMode,
  normalizeDdtNumber,
  normalizeSupplierVat,
  computeCascadeNetUnitCost,
} from '../sdiInvoiceParser.js';

/**
 * Costruisce una busta PKCS#7 / CAdES (.p7m) DER autentica attorno al payload XML
 */
function buildDerP7mEnvelope(xmlBytes: Buffer): Buffer {
  // OID 1.2.840.113549.1.7.1 (id-data)
  const idDataOid = Buffer.from([
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01,
  ]);

  const encodeDerLen = (len: number): Buffer => {
    if (len < 128) return Buffer.from([len]);
    if (len < 256) return Buffer.from([0x81, len]);
    return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
  };

  const octetString = Buffer.concat([
    Buffer.from([0x04]),
    encodeDerLen(xmlBytes.length),
    xmlBytes,
  ]);
  const explicit0 = Buffer.concat([
    Buffer.from([0xa0]),
    encodeDerLen(octetString.length),
    octetString,
  ]);
  const fakeSignatureTail = Buffer.from([
    0x31, 0x10, 0x04, 0x0e, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66,
    0x77, 0x88, 0x99,
  ]);
  const innerContent = Buffer.concat([idDataOid, explicit0, fakeSignatureTail]);
  return Buffer.concat([Buffer.from([0x30]), encodeDerLen(innerContent.length), innerContent]);
}

/**
 * Costruisce una busta PKCS#7 / CAdES (.p7m) BER chunked (0x24 0x80 + chunk 0x04 + 0x00 0x00)
 * che spezza l'XML ogni `chunkSize` byte esattamente come Aruba / BouncyCastle.
 */
function buildBerChunkedP7mEnvelope(xmlBytes: Buffer, chunkSize = 120): Buffer {
  const idDataOid = Buffer.from([
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01,
  ]);
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < xmlBytes.length; offset += chunkSize) {
    const slice = xmlBytes.subarray(offset, Math.min(offset + chunkSize, xmlBytes.length));
    const lenBuf =
      slice.length < 128
        ? Buffer.from([slice.length])
        : Buffer.from([0x81, slice.length]);
    chunks.push(Buffer.from([0x04]), lenBuf, slice);
  }
  const constructedOctet = Buffer.concat([
    Buffer.from([0x24, 0x80]),
    ...chunks,
    Buffer.from([0x00, 0x00]), // EOC per 0x24 0x80
  ]);
  const explicit0 = Buffer.concat([
    Buffer.from([0xa0, 0x80]),
    constructedOctet,
    Buffer.from([0x00, 0x00]), // EOC per 0xa0 0x80
  ]);
  const trailer = Buffer.from([0x04, 0x04, 0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00]);
  return Buffer.concat([Buffer.from([0x30, 0x80]), idDataOid, explicit0, trailer]);
}

const SAMPLE_TD24_XML = `<?xml version="1.0" encoding="UTF-8"?>
<p:FatturaElettronica versione="FPR12" xmlns:p="http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
  <FatturaElettronicaHeader>
    <CedentePrestatore>
      <DatiAnagrafici>
        <IdFiscaleIVA>
          <IdPaese>IT</IdPaese>
          <IdCodice>IT01234567890</IdCodice>
        </IdFiscaleIVA>
        <CodiceFiscale>01234567890</CodiceFiscale>
        <Anagrafica>
          <Denominazione><![CDATA[ElettroForniture Italia S.p.A. & C.]]></Denominazione>
        </Anagrafica>
      </DatiAnagrafici>
    </CedentePrestatore>
  </FatturaElettronicaHeader>
  <FatturaElettronicaBody>
    <DatiGenerali>
      <DatiGeneraliDocumento>
        <TipoDocumento>TD24</TipoDocumento>
        <Divisa>EUR</Divisa>
        <Data>2026-11-30</Data>
        <Numero>FT/2026/9841</Numero>
        <ImportoTotaleDocumento>1946.88</ImportoTotaleDocumento>
      </DatiGeneraliDocumento>
      <DatiDDT>
        <NumeroDDT>00451/2026</NumeroDDT>
        <DataDDT>2026-11-12</DataDDT>
        <RiferimentoNumeroLinea>1</RiferimentoNumeroLinea>
      </DatiDDT>
      <DatiDDT>
        <NumeroDDT>00489/2026</NumeroDDT>
        <DataDDT>2026-11-24</DataDDT>
        <RiferimentoNumeroLinea>2</RiferimentoNumeroLinea>
      </DatiDDT>
    </DatiGenerali>
    <DatiBeniServizi>
      <DettaglioLinee>
        <NumeroLinea>1</NumeroLinea>
        <CodiceArticolo>
          <CodiceTipo>EAN</CodiceTipo>
          <CodiceValore>3800131295520</CodiceValore>
        </CodiceArticolo>
        <CodiceArticolo>
          <CodiceTipo>INTERNO</CodiceTipo>
          <CodiceValore>INT-95520</CodiceValore>
        </CodiceArticolo>
        <CodiceArticolo>
          <CodiceTipo>FORNITORE</CodiceTipo>
          <CodiceValore>ELM-95520</CodiceValore>
        </CodiceArticolo>
        <Descrizione>Interruttore Magnetotermico C16 1P+N 4.5kA &amp; curva C</Descrizione>
        <Quantita>100.00</Quantita>
        <UnitaMisura>PZ</UnitaMisura>
        <PrezzoUnitario>10.00000</PrezzoUnitario>
        <ScontoMaggiorazione>
          <Tipo>SC</Tipo>
          <Percentuale>40.00</Percentuale>
        </ScontoMaggiorazione>
        <ScontoMaggiorazione>
          <Tipo>SC</Tipo>
          <Percentuale>10.00</Percentuale>
        </ScontoMaggiorazione>
        <ScontoMaggiorazione>
          <Tipo>SC</Tipo>
          <Percentuale>3.00</Percentuale>
        </ScontoMaggiorazione>
        <PrezzoTotale>523.80</PrezzoTotale>
        <AliquotaIVA>22.00</AliquotaIVA>
      </DettaglioLinee>
      <DettaglioLinee>
        <NumeroLinea>2</NumeroLinea>
        <CodiceArticolo>
          <CodiceTipo>INTERNO</CodiceTipo>
          <CodiceValore>INT-CA40</CodiceValore>
        </CodiceArticolo>
        <CodiceArticolo>
          <CodiceTipo>COD</CodiceTipo>
          <CodiceValore>CA-40X40-2M</CodiceValore>
        </CodiceArticolo>
        <Descrizione>Canalina passacavi asolata 40x40mm barra 2m</Descrizione>
        <Quantita>50.00</Quantita>
        <UnitaMisura>MT</UnitaMisura>
        <PrezzoUnitario>25.00000</PrezzoUnitario>
        <ScontoMaggiorazione>
          <Tipo>SC</Tipo>
          <Percentuale>20.00</Percentuale>
        </ScontoMaggiorazione>
        <ScontoMaggiorazione>
          <Tipo>MG</Tipo>
          <Percentuale>5.00</Percentuale>
        </ScontoMaggiorazione>
        <PrezzoTotale>1050.00</PrezzoTotale>
        <AliquotaIVA>22.00</AliquotaIVA>
      </DettaglioLinee>
      <DettaglioLinee>
        <NumeroLinea>3</NumeroLinea>
        <TipoCessionePrestazione>AC</TipoCessionePrestazione>
        <Descrizione>Spese di trasporto corriere espresso</Descrizione>
        <PrezzoUnitario>18.50</PrezzoUnitario>
        <PrezzoTotale>18.50</PrezzoTotale>
        <AliquotaIVA>22.00</AliquotaIVA>
      </DettaglioLinee>
      <DettaglioLinee>
        <NumeroLinea>4</NumeroLinea>
        <CodiceArticolo>
          <CodiceTipo>COD</CodiceTipo>
          <CodiceValore>CONAI</CodiceValore>
        </CodiceArticolo>
        <Descrizione>Contributo CONAI su imballaggi</Descrizione>
        <Quantita>1.00</Quantita>
        <UnitaMisura>NR</UnitaMisura>
        <PrezzoUnitario>3.50</PrezzoUnitario>
        <PrezzoTotale>3.50</PrezzoTotale>
        <AliquotaIVA>22.00</AliquotaIVA>
      </DettaglioLinee>
      <DettaglioLinee>
        <NumeroLinea>5</NumeroLinea>
        <Descrizione>Rif. Vs. Ordine B2B n. 772 del 10/11/2026</Descrizione>
        <PrezzoUnitario>0.00</PrezzoUnitario>
        <PrezzoTotale>0.00</PrezzoTotale>
        <AliquotaIVA>22.00</AliquotaIVA>
      </DettaglioLinee>
      <DatiRiepilogo>
        <AliquotaIVA>22.00</AliquotaIVA>
        <ImponibileImporto>1595.80</ImponibileImporto>
        <Imposta>351.08</Imposta>
      </DatiRiepilogo>
    </DatiBeniServizi>
  </FatturaElettronicaBody>
  <ds:Signature>
    <ds:SignedInfo />
  </ds:Signature>
</p:FatturaElettronica>`;

describe('sdiInvoiceParser — FatturaPA XML SDI, Buste .p7m & Anti-Doppio Carico DDT', () => {
  it('parsa correttamente una Fattura Differita TD24 con <DatiDDT>, sconti 40%+10%+3%, maggiorazioni e spese trasporto', () => {
    const doc = parseSdiInvoice(SAMPLE_TD24_XML);

    assert.equal(doc.sourceType, 'SDI_XML');
    assert.equal(doc.supplierVat, '01234567890');
    assert.equal(doc.supplierName, 'ElettroForniture Italia S.p.A. & C.');
    assert.equal(doc.docType, 'INVOICE_DEFERRED');
    assert.equal(doc.rawTipoDocumento, 'TD24');
    assert.equal(doc.docNumber, 'FT/2026/9841');
    assert.equal(doc.docDate, '2026-11-30');
    assert.equal(doc.totalNetAmount, 1595.8);
    assert.equal(doc.totalDocumentAmount, 1946.88);
    assert.deepEqual(doc.referencedDdtNumbers, ['00451/2026', '00489/2026']);
    assert.equal(doc.detectedFreightCost, 22.0);

    // La linea 5 puramente descrittiva a valore zero viene ignorata
    assert.equal(doc.rows.length, 4);

    // Riga 1: priorità FORNITORE > INTERNO > EAN e sconto cascata 40% + 10% + 3% su 10€ = 5.238€
    const r1 = doc.rows[0];
    assert.equal(r1.lineNumber, 1);
    assert.equal(r1.supplierSku, 'ELM-95520');
    assert.equal(r1.barcode, '3800131295520');
    assert.equal(r1.description, 'Interruttore Magnetotermico C16 1P+N 4.5kA & curva C');
    assert.equal(r1.quantityRaw, 100);
    assert.equal(r1.unitRaw, 'PZ');
    assert.equal(r1.unitPriceGross, 10);
    assert.deepEqual(r1.discounts, [40, 10, 3]);
    assert.equal(r1.netUnitCost, 5.238);
    assert.equal(r1.referencedDdtNumber, '00451/2026');
    assert.equal(r1.referencedDdtDate, '2026-11-12');
    assert.equal(r1.isFreightOrAccessoryLine, false);

    // Riga 2: priorità COD > INTERNO e sconto 20% + maggiorazione 5% su 25€ = 21.00€
    const r2 = doc.rows[1];
    assert.equal(r2.lineNumber, 2);
    assert.equal(r2.supplierSku, 'CA-40X40-2M');
    assert.deepEqual(r2.discounts, [20, -5]);
    assert.equal(r2.netUnitCost, 21);
    assert.equal(r2.referencedDdtNumber, '00489/2026');
    assert.equal(r2.isFreightOrAccessoryLine, false);

    // Riga 3: Spese di trasporto senza <Quantita> -> quantityRaw default = 1, isFreightOrAccessoryLine = true
    const r3 = doc.rows[2];
    assert.equal(r3.quantityRaw, 1);
    assert.equal(r3.netUnitCost, 18.5);
    assert.equal(r3.isFreightOrAccessoryLine, true);
    assert.equal(r3.referencedDdtNumber, null);

    // Riga 4: Contributo CONAI -> isFreightOrAccessoryLine = true
    const r4 = doc.rows[3];
    assert.equal(r4.isFreightOrAccessoryLine, true);
    assert.equal(r4.netUnitCost, 3.5);
  });

  it('estrae e parsa buste firmate CAdES .p7m (DER binario, BER chunked Base64 PEM e busta simulata)', () => {
    const xmlBytes = Buffer.from(SAMPLE_TD24_XML, 'utf8');

    // 1) Busta .p7m DER binaria
    const derP7m = buildDerP7mEnvelope(xmlBytes);
    const parsedDer = parseSdiInvoice(derP7m);
    assert.equal(parsedDer.sourceType, 'SDI_P7M');
    assert.equal(parsedDer.docNumber, 'FT/2026/9841');
    assert.equal(parsedDer.rows[0].netUnitCost, 5.238);

    // 2) Busta .p7m BER chunked (spezzata ogni 90 byte) codificata in Base64 PEM
    const berChunked = buildBerChunkedP7mEnvelope(xmlBytes, 90);
    const pemB64 = `-----BEGIN PKCS7-----\n${berChunked
      .toString('base64')
      .replace(/(.{64})/g, '$1\r\n')}\n-----END PKCS7-----`;
    const parsedPem = parseSdiInvoice({
      fileName: 'IT01234567890_00001.xml.p7m',
      contentBase64: Buffer.from(pemB64, 'utf8').toString('base64'),
    });
    assert.equal(parsedPem.sourceType, 'SDI_P7M');
    assert.equal(parsedPem.supplierVat, '01234567890');
    assert.equal(parsedPem.rows.length, 4);
    assert.equal(parsedPem.rows[0].supplierSku, 'ELM-95520');

    // 3) Busta .p7m simulata con header/trailer binari arbitrari e namespace custom ns3: + Nome/Cognome
    const customNsXml = `<ns3:FatturaElettronica versione="FPR12" xmlns:ns3="http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2">
      <FatturaElettronicaHeader>
        <CedentePrestatore>
          <DatiAnagrafici>
            <CodiceFiscale>RSSMRA80A01H501U</CodiceFiscale>
            <Anagrafica>
              <Nome>Mario</Nome>
              <Cognome>Rossi</Cognome>
            </Anagrafica>
          </DatiAnagrafici>
        </CedentePrestatore>
      </FatturaElettronicaHeader>
      <FatturaElettronicaBody>
        <DatiGenerali>
          <DatiGeneraliDocumento>
            <TipoDocumento>TD01</TipoDocumento>
            <Data>2026-12-01</Data>
            <Numero>15/2026</Numero>
          </DatiGeneraliDocumento>
          <DatiDDT>
            <NumeroDDT>77/A</NumeroDDT>
            <DataDDT>2026-11-29</DataDDT>
          </DatiDDT>
        </DatiGenerali>
        <DatiBeniServizi>
          <DettaglioLinee>
            <NumeroLinea>1</NumeroLinea>
            <CodiceArticolo>
              <CodiceTipo>EAN13</CodiceTipo>
              <CodiceValore>8012345678901</CodiceValore>
            </CodiceArticolo>
            <Descrizione>Faretto LED incasso 12W</Descrizione>
            <Quantita>10.00</Quantita>
            <PrezzoUnitario>4.50</PrezzoUnitario>
            <PrezzoTotale>45.00</PrezzoTotale>
            <AliquotaIVA>22.00</AliquotaIVA>
          </DettaglioLinee>
        </DatiBeniServizi>
      </FatturaElettronicaBody>
    </ns3:FatturaElettronica>`;

    const simulatedP7m = Buffer.concat([
      Buffer.from([0x30, 0x82, 0x05, 0x10, 0x06, 0x09, 0x00, 0x02, 0x15]),
      Buffer.from(customNsXml, 'utf8'),
      Buffer.from([0x00, 0x31, 0x82, 0x01, 0x00, 0xff, 0xaa, 0x55]),
    ]);

    const extracted = extractXmlFromSdiInput(simulatedP7m);
    assert.equal(extracted.isP7m, true);

    const parsedSim = parseSdiInvoice(simulatedP7m);
    assert.equal(parsedSim.sourceType, 'SDI_P7M');
    assert.equal(parsedSim.supplierVat, 'RSSMRA80A01H501U');
    assert.equal(parsedSim.supplierName, 'Mario Rossi');
    assert.equal(parsedSim.docType, 'INVOICE_IMMEDIATE');
    assert.equal(parsedSim.totalNetAmount, 45.0);
    // <DatiDDT> senza <RiferimentoNumeroLinea> viene associato automaticamente alle righe merce
    assert.equal(parsedSim.rows[0].referencedDdtNumber, '77/A');
    assert.equal(parsedSim.rows[0].supplierSku, '8012345678901');
  });

  it('raccomanda automaticamente la Modalità Contabile corretta (Anti-Doppio Carico ONLY_PRICES, ONLY_STOCK_PR, STOCK_AND_PRICES)', () => {
    const td24Doc = parseSdiInvoice(SAMPLE_TD24_XML);

    // Caso A: TD24 con uno dei DDT già caricato su PR (con formato "DDT n. 451/2026" senza zeri iniziali)
    const recMatched = recommendAccountingMode(td24Doc, ['DDT n. 451/2026', '999/2026']);
    assert.equal(recMatched.accountingMode, 'ONLY_PRICES');
    assert.equal(recMatched.isAntiDoubleLoadTriggered, true);
    assert.equal(recMatched.antiDoubleLoadDetected, true);
    assert.deepEqual(recMatched.matchedDdtNumbers, ['00451/2026']);
    assert.deepEqual(recMatched.unmatchedDdtNumbers, ['00489/2026']);

    // Caso B: TD24 anche quando nessun DDT risulta ancora a DB -> comunque ONLY_PRICES (Fattura Differita)
    const recDeferred = recommendAccountingMode(td24Doc, []);
    assert.equal(recDeferred.accountingMode, 'ONLY_PRICES');
    assert.equal(recDeferred.isAntiDoubleLoadTriggered, true);

    // Caso C: Fattura Immediata TD01 che però cita un DDT già caricato su PR -> scatta Anti-Doppio Carico ONLY_PRICES!
    const recTd01WithLoadedDdt = recommendAccountingMode(
      {
        docType: 'INVOICE_IMMEDIATE',
        referencedDdtNumbers: ['0077/A'],
        totalNetAmount: 45,
      },
      ['77/A']
    );
    assert.equal(recTd01WithLoadedDdt.accountingMode, 'ONLY_PRICES');
    assert.deepEqual(recTd01WithLoadedDdt.matchedDdtNumbers, ['0077/A']);

    // Caso D: DDT senza prezzi (totalNetAmount === 0) -> Modalità 2 ONLY_STOCK_PR
    const recDdtNoPrices = recommendAccountingMode(
      {
        docType: 'DDT',
        referencedDdtNumbers: [],
        totalNetAmount: 0,
      },
      []
    );
    assert.equal(recDdtNoPrices.accountingMode, 'ONLY_STOCK_PR');
    assert.equal(recDdtNoPrices.isAntiDoubleLoadTriggered, false);

    // Caso E: Fattura Accompagnatoria / Immediata TD01 senza DDT pregressi -> Modalità 1 STOCK_AND_PRICES
    const recImmediate = recommendAccountingMode(
      {
        docType: 'INVOICE_IMMEDIATE',
        referencedDdtNumbers: [],
        totalNetAmount: 320.5,
      },
      ['451/2026']
    );
    assert.equal(recImmediate.accountingMode, 'STOCK_AND_PRICES');
    assert.equal(recImmediate.isAntiDoubleLoadTriggered, false);
  });

  it('verifica TD04 Nota di Credito, riallineamento PrezzoTotale netto e normalizzatori helper', () => {
    const td04Xml = `<?xml version="1.0" encoding="UTF-8"?>
    <FatturaElettronica versione="FPR12">
      <FatturaElettronicaHeader>
        <CedentePrestatore>
          <DatiAnagrafici>
            <IdFiscaleIVA><IdPaese>BG</IdPaese><IdCodice>103533621</IdCodice></IdFiscaleIVA>
            <Anagrafica><Denominazione>ELMARK INDUSTRIES SC</Denominazione></Anagrafica>
          </DatiAnagrafici>
        </CedentePrestatore>
      </FatturaElettronicaHeader>
      <FatturaElettronicaBody>
        <DatiGenerali>
          <DatiGeneraliDocumento>
            <TipoDocumento>TD04</TipoDocumento>
            <Data>2026-12-02</Data>
            <Numero>NC-88</Numero>
          </DatiGeneraliDocumento>
        </DatiGenerali>
        <DatiBeniServizi>
          <DettaglioLinee>
            <NumeroLinea>1</NumeroLinea>
            <CodiceArticolo><CodiceTipo>FORNITORE</CodiceTipo><CodiceValore>95301</CodiceValore></CodiceArticolo>
            <Descrizione>Reso proiettore LED 50W</Descrizione>
            <Quantita>5.00</Quantita>
            <PrezzoUnitario>10.00</PrezzoUnitario>
            <PrezzoTotale>40.00</PrezzoTotale>
            <AliquotaIVA>22.00</AliquotaIVA>
          </DettaglioLinee>
        </DatiBeniServizi>
      </FatturaElettronicaBody>
    </FatturaElettronica>`;

    const doc = parseSdiInvoice(td04Xml);
    assert.equal(doc.docType, 'CREDIT_NOTE');
    assert.equal(doc.supplierCountry, 'BG');
    assert.equal(doc.supplierVat, '103533621');
    // PrezzoUnitario 10.00 ma PrezzoTotale 40.00 su qty 5 -> riallineato a 8.00€
    assert.equal(doc.rows[0].netUnitCost, 8.0);
    assert.equal(doc.rows[0].costReconciledFromLineTotal, true);

    assert.equal(computeCascadeNetUnitCost(10, [40, 10, 3]), 5.238);
    assert.equal(normalizeDdtNumber('DDT Nr. 000451 / 2026'), '451/2026');
    assert.equal(normalizeDdtNumber('Bolla Num. 0098'), '98');
    assert.equal(normalizeSupplierVat('IT 01234567890', 'IT'), '01234567890');
  });

  it('gestisce encoding ISO-8859-1, sconti a Importo fisso, multi-aliquota DatiRiepilogo, TD25 e assenza falsi positivi trasporto', () => {
    const latinXmlText = `<?xml version="1.0" encoding="ISO-8859-1"?>
    <FatturaElettronica versione="FPR12">
      <FatturaElettronicaHeader>
        <CedentePrestatore>
          <DatiAnagrafici>
            <IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>09876543210</IdCodice></IdFiscaleIVA>
            <Anagrafica><Denominazione>Società Elettrica Più S.r.l.</Denominazione></Anagrafica>
          </DatiAnagrafici>
        </CedentePrestatore>
      </FatturaElettronicaHeader>
      <FatturaElettronicaBody>
        <DatiGenerali>
          <DatiGeneraliDocumento>
            <TipoDocumento>TD25</TipoDocumento>
            <Data>2026-12-02</Data>
            <Numero>TRI-2026-12</Numero>
          </DatiGeneraliDocumento>
        </DatiGenerali>
        <DatiBeniServizi>
          <DettaglioLinee>
            <NumeroLinea>1</NumeroLinea>
            <CodiceArticolo><CodiceTipo>COD</CodiceTipo><CodiceValore>FG16-3G25</CodiceValore></CodiceArticolo>
            <Descrizione>Cavo trasporto energia FG16OR16 3G2,5 mm² qualità superiore</Descrizione>
            <Quantita>100.00</Quantita>
            <UnitaMisura>MT</UnitaMisura>
            <PrezzoUnitario>2.00</PrezzoUnitario>
            <ScontoMaggiorazione>
              <Tipo>SC</Tipo>
              <Importo>0.50</Importo>
            </ScontoMaggiorazione>
            <PrezzoTotale>150.00</PrezzoTotale>
            <AliquotaIVA>22.00</AliquotaIVA>
          </DettaglioLinee>
          <DettaglioLinee>
            <NumeroLinea>2</NumeroLinea>
            <CodiceArticolo><CodiceTipo>FORNITORE</CodiceTipo><CodiceValore>PANO-450W</CodiceValore></CodiceArticolo>
            <Descrizione>Pannello fotovoltaico monocristallino 450W</Descrizione>
            <Quantita>2.00</Quantita>
            <UnitaMisura>PZ</UnitaMisura>
            <PrezzoUnitario>80.00</PrezzoUnitario>
            <PrezzoTotale>160.00</PrezzoTotale>
            <AliquotaIVA>10.00</AliquotaIVA>
          </DettaglioLinee>
          <DatiRiepilogo>
            <AliquotaIVA>22.00</AliquotaIVA>
            <ImponibileImporto>150.00</ImponibileImporto>
            <Imposta>33.00</Imposta>
          </DatiRiepilogo>
          <DatiRiepilogo>
            <AliquotaIVA>10.00</AliquotaIVA>
            <ImponibileImporto>160.00</ImponibileImporto>
            <Imposta>16.00</Imposta>
          </DatiRiepilogo>
        </DatiBeniServizi>
      </FatturaElettronicaBody>
    </FatturaElettronica>`;

    const latinBuf = Buffer.from(latinXmlText, 'latin1');
    const doc = parseSdiInvoice(latinBuf);

    assert.equal(doc.supplierName, 'Società Elettrica Più S.r.l.');
    assert.equal(doc.docType, 'INVOICE_DEFERRED');
    assert.equal(doc.totalNetAmount, 310.0);
    assert.equal(doc.detectedFreightCost, 0);
    assert.equal(doc.rows[0].isFreightOrAccessoryLine, false);
    assert.equal(doc.rows[0].netUnitCost, 1.5);
    assert.deepEqual(doc.rows[0].discounts, [25]);

    const rec = recommendAccountingMode(doc, []);
    assert.equal(rec.accountingMode, 'ONLY_PRICES');
  });
});
