/**
 * Parser FatturaPA XML SDI / buste firmate CAdES (.p7m) e rilevatore automatico
 * Modalità Contabile Anti-Doppio Carico DDT -> Fattura Differita.
 *
 * Zero dipendenze esterne fragili:
 * - Estrazione nativa ASN.1 DER / BER chunked (OCTET STRING primitiva e costruita) +
 *   Base64/PEM + fallback boundary tag per buste firmate `.xml.p7m`.
 * - Tokenizer/albero XML namespace-agnostic con supporto CDATA, entità XML/numeriche
 *   ed encoding UTF-8 / ISO-8859-1 / Windows-1252.
 */

export type SupplierDocType =
  | 'DDT'
  | 'INVOICE_IMMEDIATE'
  | 'INVOICE_DEFERRED'
  | 'CREDIT_NOTE';

export type SupplierAccountingMode =
  | 'STOCK_AND_PRICES'
  | 'ONLY_STOCK_PR'
  | 'ONLY_PRICES';

export type SupplierDocumentSourceType =
  | 'SDI_XML'
  | 'SDI_P7M'
  | 'PDF_VISION'
  | 'IMAGE_VISION';

export interface ParsedDdtReference {
  ddtNumber: string;
  ddtDate: string | null;
  /** Numeri linea espliciti `<RiferimentoNumeroLinea>`. Vuoto = riferito all'intero documento. */
  referencedLineNumbers: number[];
}

export interface ParsedSupplierDocumentRow {
  lineNumber: number;
  supplierSku: string;
  description: string;
  quantityRaw: number;
  unitRaw?: string | null;
  unitPriceGross: number;
  /**
   * Sequenza sconti/maggiorazioni in cascata:
   * - `SC` (sconto) -> valore positivo (es. `40` = -40%)
   * - `MG` (maggiorazione) -> valore negativo (es. `-5` = +5%)
   */
  discounts: number[];
  netUnitCost: number;
  referencedDdtNumber?: string | null;
  referencedDdtDate?: string | null;
  isFreightOrAccessoryLine: boolean;
  barcode?: string | null;
  lineTotalNet?: number;
  vatRate?: number;
  allArticleCodes?: Array<{ type: string; value: string }>;
  costReconciledFromLineTotal?: boolean;
}

export interface ParsedSupplierDocument {
  sourceType?: SupplierDocumentSourceType;
  rawTipoDocumento?: string;
  supplierVat: string;
  supplierFiscalCode?: string | null;
  supplierCountry?: string | null;
  supplierName: string;
  docType: SupplierDocType;
  docNumber: string;
  /** Data documento normalizzata `YYYY-MM-DD` */
  docDate: string;
  totalNetAmount: number;
  totalDocumentAmount?: number | null;
  referencedDdtNumbers: string[];
  ddtReferences?: ParsedDdtReference[];
  detectedFreightCost: number;
  rows: ParsedSupplierDocumentRow[];
}

export interface AccountingModeRecommendation {
  accountingMode: SupplierAccountingMode;
  /** Alias di `accountingMode` per ergonomia caller */
  mode: SupplierAccountingMode;
  matchedDdtNumbers: string[];
  unmatchedDdtNumbers: string[];
  isAntiDoubleLoadTriggered: boolean;
  /** Alias di `isAntiDoubleLoadTriggered` allineato al contratto API Gateway */
  antiDoubleLoadDetected: boolean;
  reason: string;
}

export type SdiRawInput =
  | string
  | Buffer
  | Uint8Array
  | {
      content?: string | Buffer | Uint8Array;
      bufferBase64?: string;
      contentBase64?: string;
      fileName?: string;
    };

// ============================================================================
// UTILITY DI NORMALIZZAZIONE NUMERI, PARTITE IVA E NUMERI DDT
// ============================================================================

function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function parseSdiNumber(raw: string | null | undefined, fallback = 0): number {
  if (raw == null) return fallback;
  const cleaned = raw.trim().replace(/\s+/g, '').replace(',', '.');
  if (!cleaned) return fallback;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeIsoDate(raw: string | null | undefined): string {
  if (!raw) return new Date().toISOString().slice(0, 10);
  const trimmed = raw.trim();
  const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const itMatch = trimmed.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  if (itMatch) return `${itMatch[3]}-${itMatch[2]}-${itMatch[1]}`;
  return trimmed;
}

/**
 * Normalizza la Partita IVA / Codice Fiscale del fornitore:
 * rimuove spazi/separatori e l'eventuale prefisso `IT` ridondante su P.IVA italiana a 11 cifre.
 */
export function normalizeSupplierVat(vat: string | null | undefined, countryCode?: string | null): string {
  if (!vat) return '';
  const cleaned = vat.trim().replace(/[\s.-]+/g, '').toUpperCase();
  if (!cleaned) return '';
  const country = (countryCode || '').trim().toUpperCase();
  if ((!country || country === 'IT') && /^IT\d{11}$/.test(cleaned)) {
    return cleaned.slice(2);
  }
  return cleaned;
}

/**
 * Normalizza un numero DDT per il confronto anti-doppio carico:
 * es. `"001245/2026"`, `"1245/2026"`, `"DDT n. 001245 / 2026"` -> `"1245/2026"`.
 */
export function normalizeDdtNumber(ddtNumber: string | null | undefined): string {
  if (!ddtNumber) return '';
  let s = ddtNumber.trim().toUpperCase();
  if (!s) return '';
  s = s.replace(/^(?:DDT|BOLLA|DOCUMENTO|DOC\.?)\s*(?:NUMERO|NUM\.?|NR\.?|N\.?)?\s*[:#-]?\s*/i, '');
  s = s.replace(/^(?:NUMERO|NUM\.?|NR\.?|N\.?)\s*[:#-]?\s*/i, '');
  s = s.replace(/\s+/g, '');
  // Rimuove gli zeri iniziali sui segmenti puramente numerici preservando "0" singolo
  s = s
    .split(/([/-])/)
    .map((part) => (/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, '') : part))
    .join('');
  return s;
}

/**
 * Calcola il costo netto unitario applicando in cascata gli sconti/maggiorazioni.
 * `SC` positivo riduce il prezzo (`* (1 - sc/100)`), `MG` negativo lo aumenta (`* (1 + |mg|/100)`).
 */
export function computeCascadeNetUnitCost(unitPriceGross: number, discounts: number[]): number {
  let running = unitPriceGross;
  for (const d of discounts) {
    if (!Number.isFinite(d) || d === 0) continue;
    running = running * (1 - d / 100);
  }
  return roundTo(Math.max(0, running), 5);
}

// ============================================================================
// ESTRAZIONE BUSTA CAdES (.p7m) -> XML FATTURAPA PURO
// ============================================================================

/** OID PKCS#7 id-data (1.2.840.113549.1.7.1) in codifica DER */
const PKCS7_ID_DATA_OID = Buffer.from([
  0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01,
]);

function readAsn1Length(buf: Buffer, offset: number): { length: number; headerBytes: number; indefinite: boolean } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0x80) {
    return { length: -1, headerBytes: 1, indefinite: true };
  }
  if ((first & 0x80) === 0) {
    return { length: first, headerBytes: 1, indefinite: false };
  }
  const numBytes = first & 0x7f;
  if (numBytes === 0 || numBytes > 4 || offset + 1 + numBytes > buf.length) {
    return null;
  }
  let len = 0;
  for (let i = 0; i < numBytes; i++) {
    len = (len << 8) | buf[offset + 1 + i];
  }
  return { length: len, headerBytes: 1 + numBytes, indefinite: false };
}

/**
 * Estrae i byte dell'OCTET STRING `eContent` da una busta CMS/PKCS#7 SignedData,
 * gestendo sia DER definitivo (`0x04`) sia BER chunked/indefinite-length (`0x24 0x80` + chunk `0x04`).
 */
function extractPkcs7DataPayload(der: Buffer): Buffer | null {
  const oidIdx = der.indexOf(PKCS7_ID_DATA_OID);
  if (oidIdx === -1) return null;

  let cursor = oidIdx + PKCS7_ID_DATA_OID.length;
  if (cursor >= der.length || der[cursor] !== 0xa0) return null; // [0] EXPLICIT
  cursor += 1;
  const explicitLen = readAsn1Length(der, cursor);
  if (!explicitLen) return null;
  cursor += explicitLen.headerBytes;

  if (cursor >= der.length) return null;
  const tag = der[cursor];

  // Caso 1: OCTET STRING primitiva singola (0x04)
  if (tag === 0x04) {
    const octLen = readAsn1Length(der, cursor + 1);
    if (!octLen || octLen.indefinite) return null;
    const start = cursor + 1 + octLen.headerBytes;
    const end = start + octLen.length;
    if (end > der.length) return null;
    return der.subarray(start, end);
  }

  // Caso 2: OCTET STRING costruita / BER chunked (0x24)
  if (tag === 0x24) {
    const outerLen = readAsn1Length(der, cursor + 1);
    if (!outerLen) return null;
    let pos = cursor + 1 + outerLen.headerBytes;
    const limit = outerLen.indefinite ? der.length : Math.min(der.length, pos + outerLen.length);
    const chunks: Buffer[] = [];

    while (pos < limit) {
      // End-of-Contents (0x00 0x00) per lunghezza indefinita BER
      if (outerLen.indefinite && pos + 1 < der.length && der[pos] === 0x00 && der[pos + 1] === 0x00) {
        break;
      }
      if (der[pos] !== 0x04) break;
      const chunkLen = readAsn1Length(der, pos + 1);
      if (!chunkLen || chunkLen.indefinite) break;
      const start = pos + 1 + chunkLen.headerBytes;
      const end = start + chunkLen.length;
      if (end > der.length) break;
      chunks.push(der.subarray(start, end));
      pos = end;
    }

    if (chunks.length > 0) {
      return Buffer.concat(chunks);
    }
  }

  return null;
}

function decodeXmlBytes(buf: Buffer): string {
  let start = 0;
  // Rimuove UTF-8 BOM (EF BB BF)
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    start = 3;
  }
  const headAscii = buf.subarray(start, Math.min(buf.length, start + 250)).toString('latin1');
  const encMatch = headAscii.match(/<\?xml[^>]*encoding=["']([^"']+)["']/i);
  const encoding = (encMatch?.[1] || 'utf-8').toLowerCase();
  if (encoding.includes('8859-1') || encoding.includes('latin1') || encoding.includes('1252')) {
    return buf.subarray(start).toString('latin1');
  }
  return buf.subarray(start).toString('utf8');
}

function extractFatturaRootSlice(candidateText: string): string | null {
  // Trova il tag di apertura <FatturaElettronica ...> o <ns:FatturaElettronica ...>
  // evitando <FatturaElettronicaHeader> e <FatturaElettronicaBody>
  const openRegex = /<(?:([A-Za-z0-9_.-]+):)?FatturaElettronica(?=[\s>])/g;
  const openMatch = openRegex.exec(candidateText);
  if (!openMatch) return null;

  const prefix = openMatch[1];
  const closeTag = prefix ? `</${prefix}:FatturaElettronica>` : '</FatturaElettronica>';
  let closeIdx = candidateText.lastIndexOf(closeTag);
  let closeLen = closeTag.length;

  if (closeIdx === -1) {
    // Fallback su chiusura con eventuale prefisso/spazi arbitrari
    const genericCloseMatch = /<\/(?:[A-Za-z0-9_.-]+:)?FatturaElettronica\s*>/g;
    let lastMatch: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = genericCloseMatch.exec(candidateText)) !== null) {
      lastMatch = m;
    }
    if (!lastMatch) return null;
    closeIdx = lastMatch.index;
    closeLen = lastMatch[0].length;
  }

  if (closeIdx < openMatch.index) return null;

  const rawSlice = candidateText.slice(openMatch.index, closeIdx + closeLen);
  // Ripulisce eventuali byte di controllo binari residui da buste simulate o chunk BER non standard
  return rawSlice.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

function tryDecodeBase64Buffer(text: string): Buffer | null {
  let cleaned = text.trim();
  // Data URL (es. data:application/pkcs7-mime;base64,...)
  const dataUrlIdx = cleaned.indexOf(';base64,');
  if (cleaned.startsWith('data:') && dataUrlIdx !== -1) {
    cleaned = cleaned.slice(dataUrlIdx + 8).trim();
  }
  // PEM PKCS7 headers
  cleaned = cleaned
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');

  if (cleaned.length < 32 || cleaned.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  return Buffer.from(cleaned, 'base64');
}

function normalizeInputToBuffer(input: SdiRawInput): { buf: Buffer; fileName?: string } {
  if (Buffer.isBuffer(input)) {
    return { buf: input };
  }
  if (input instanceof Uint8Array) {
    return { buf: Buffer.from(input) };
  }
  if (typeof input === 'string') {
    const maybeB64 = !input.includes('<') ? tryDecodeBase64Buffer(input) : null;
    return { buf: maybeB64 ?? Buffer.from(input, 'utf8') };
  }
  if (input && typeof input === 'object') {
    const fileName = input.fileName;
    if (input.content != null) {
      const inner = normalizeInputToBuffer(input.content);
      return { buf: inner.buf, fileName };
    }
    const b64 = input.contentBase64 ?? input.bufferBase64;
    if (typeof b64 === 'string' && b64.trim()) {
      const decoded = tryDecodeBase64Buffer(b64) ?? Buffer.from(b64, 'base64');
      return { buf: decoded, fileName };
    }
  }
  throw new Error('Input documento SDI vuoto o non valido.');
}

/**
 * Estrae il documento XML `<FatturaElettronica>` sia da file `.xml` puri sia da buste
 * firmate CAdES `.p7m` (binarie DER, BER chunked, Base64/PEM o buste simulate).
 */
export function extractXmlFromSdiInput(input: SdiRawInput): { xml: string; isP7m: boolean } {
  const { buf, fileName } = normalizeInputToBuffer(input);
  const fileLooksP7m = Boolean(fileName && /\.p7m$/i.test(fileName.trim()));

  // Se il buffer contiene un .p7m salvato come testo Base64 (molto comune in SDI Aruba/InfoCert),
  // decodifichiamolo un ulteriore livello.
  let workingBuf = buf;
  let wasBase64Envelope = false;
  const asciiPreview = workingBuf.subarray(0, Math.min(workingBuf.length, 64)).toString('latin1').trimStart();
  if (!asciiPreview.startsWith('<') && workingBuf[0] !== 0x30) {
    const asText = workingBuf.toString('latin1');
    if (!asText.includes('FatturaElettronica')) {
      const secondLevel = tryDecodeBase64Buffer(asText);
      if (secondLevel) {
        workingBuf = secondLevel;
        wasBase64Envelope = true;
      }
    }
  }

  const startsWithAsn1Seq = workingBuf.length > 4 && workingBuf[0] === 0x30;

  // 1) Estrazione nativa ASN.1 DER / BER chunked tramite OID PKCS#7 id-data
  if (startsWithAsn1Seq) {
    const asn1Payload = extractPkcs7DataPayload(workingBuf);
    if (asn1Payload) {
      const decoded = decodeXmlBytes(asn1Payload);
      const cleanSlice = extractFatturaRootSlice(decoded);
      if (cleanSlice) {
        return { xml: cleanSlice, isP7m: true };
      }
    }
  }

  // 2) Scansione diretta / fallback per XML puro o buste .p7m simulate con byte binari intorno all'XML
  const decodedDirect = decodeXmlBytes(workingBuf);
  const trimmedDirect = decodedDirect.trim();
  const hasBinaryEnvelope =
    startsWithAsn1Seq ||
    fileLooksP7m ||
    wasBase64Envelope ||
    !(trimmedDirect.startsWith('<?xml') || trimmedDirect.startsWith('<'));

  const slice = extractFatturaRootSlice(decodedDirect);
  if (slice) {
    return { xml: slice, isP7m: hasBinaryEnvelope };
  }

  // Ultimo tentativo in latin1 puro qualora UTF-8 avesse sequenze multi-byte spezzate sui bordi
  const latinSlice = extractFatturaRootSlice(workingBuf.toString('latin1'));
  if (latinSlice) {
    return { xml: latinSlice, isP7m: true };
  }

  throw new Error(
    'Impossibile individuare il nodo radice <FatturaElettronica> nel file XML / .p7m fornito.'
  );
}

export const unwrapP7mEnvelope = extractXmlFromSdiInput;

// ============================================================================
// PARSER XML LEGGERO NAMESPACE-AGNOSTIC (ZERO DIPENDENZE)
// ============================================================================

interface XmlNode {
  name: string; // localName senza prefisso namespace
  rawName: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function decodeXmlEntities(raw: string): string {
  if (!raw || !raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
          const code = parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        return full;
      }
    }
  });
}

function stripXmlNamespace(tagName: string): string {
  const colonIdx = tagName.indexOf(':');
  return colonIdx === -1 ? tagName : tagName.slice(colonIdx + 1);
}

function parseAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!attrString.trim()) return attrs;
  const attrRegex = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(attrString)) !== null) {
    const key = stripXmlNamespace(m[1]);
    const val = decodeXmlEntities(m[2] ?? m[3] ?? '');
    attrs[key] = val;
  }
  return attrs;
}

function parseXmlTree(xml: string): XmlNode {
  const rootWrapper: XmlNode = {
    name: '__root__',
    rawName: '__root__',
    attributes: {},
    children: [],
    text: '',
  };
  const stack: XmlNode[] = [rootWrapper];
  let i = 0;
  const n = xml.length;

  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      const tail = decodeXmlEntities(xml.slice(i));
      if (tail) stack[stack.length - 1].text += tail;
      break;
    }

    if (lt > i) {
      const txt = decodeXmlEntities(xml.slice(i, lt));
      if (txt) stack[stack.length - 1].text += txt;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const endCdata = xml.indexOf(']]>', lt + 9);
      if (endCdata === -1) {
        stack[stack.length - 1].text += xml.slice(lt + 9);
        break;
      }
      stack[stack.length - 1].text += xml.slice(lt + 9, endCdata);
      i = endCdata + 3;
      continue;
    }

    // Commento XML: <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      i = endComment === -1 ? n : endComment + 3;
      continue;
    }

    // Processing Instruction <?...?>
    if (xml.startsWith('<?', lt)) {
      const endPi = xml.indexOf('?>', lt + 2);
      i = endPi === -1 ? n : endPi + 2;
      continue;
    }

    // DOCTYPE / Dichiarazione <! ... >
    if (xml.startsWith('<!', lt)) {
      const endDecl = xml.indexOf('>', lt + 2);
      i = endDecl === -1 ? n : endDecl + 1;
      continue;
    }

    // Trova il `>` di chiusura del tag rispettando le virgolette negli attributi
    let gt = lt + 1;
    let quote: string | null = null;
    while (gt < n) {
      const ch = xml[gt];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt++;
    }
    if (gt >= n) break;

    const rawTagContent = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTagContent) continue;

    // Tag di chiusura </Tag>
    if (rawTagContent.startsWith('/')) {
      const closeLocal = stripXmlNamespace(rawTagContent.slice(1).trim());
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].name === closeLocal) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTagContent.endsWith('/');
    const contentWithoutSlash = selfClosing ? rawTagContent.slice(0, -1).trim() : rawTagContent;
    const spaceIdx = contentWithoutSlash.search(/\s/);
    const rawTagName = spaceIdx === -1 ? contentWithoutSlash : contentWithoutSlash.slice(0, spaceIdx);
    const attrStr = spaceIdx === -1 ? '' : contentWithoutSlash.slice(spaceIdx + 1);
    const localName = stripXmlNamespace(rawTagName);

    const node: XmlNode = {
      name: localName,
      rawName: rawTagName,
      attributes: parseAttributes(attrStr),
      children: [],
      text: '',
    };

    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  const fatturaRoot =
    rootWrapper.children.find((c) => c.name === 'FatturaElettronica') ?? rootWrapper.children[0];
  if (!fatturaRoot) {
    throw new Error('Struttura XML FatturaPA vuota o non valida.');
  }
  return fatturaRoot;
}

function findChild(node: XmlNode | undefined, name: string): XmlNode | undefined {
  if (!node) return undefined;
  return node.children.find((c) => c.name === name);
}

function findChildren(node: XmlNode | undefined, name: string): XmlNode[] {
  if (!node) return [];
  return node.children.filter((c) => c.name === name);
}

function findPath(node: XmlNode | undefined, ...path: string[]): XmlNode | undefined {
  let cur = node;
  for (const segment of path) {
    cur = findChild(cur, segment);
    if (!cur) return undefined;
  }
  return cur;
}

function getText(node: XmlNode | undefined, ...path: string[]): string | null {
  const target = path.length > 0 ? findPath(node, ...path) : node;
  if (!target) return null;
  const trimmed = target.text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ============================================================================
// REGOLE DI PRIORITÀ CODICE ARTICOLO & RILEVAMENTO TRASPORTO / ACCESSORI
// ============================================================================

function scoreArticleCodeType(rawType: string): number {
  const t = rawType.trim().toUpperCase();
  if (!t) return 30;
  // 1) FORNITORE / PRODUTTORE / METEL
  if (/FORN|PRODUTT|VENDOR|SUPPLIER|ELMARK|METEL/.test(t)) return 100;
  // 2) COD / CODICE ARTICOLO / SKU (escludendo codici doganali/lotto/cliente)
  if (
    /^(COD|CODICE|COD[._\s-]*ART[A-Z.]*|CODICE\s+ARTICOLO|ART|ARTICOLO|SKU|PART[_\s-]*NUMBER)$/.test(
      t
    )
  ) {
    return 80;
  }
  // 3) INTERNO
  if (/INTERN|PROPRIO/.test(t)) return 60;
  // 4) EAN / GTIN / BARCODE
  if (/EAN|GTIN|BARCODE|EN13|UPC/.test(t)) return 40;
  // Codici doganali / lotto / cliente solo come ultima risorsa
  if (/TARIC|NOMENCL|DOGANA|LOTTO|BATCH/.test(t)) return 10;
  return 30;
}

function selectBestSupplierSku(codes: Array<{ type: string; value: string }>): {
  supplierSku: string;
  barcode: string | null;
} {
  let barcode: string | null = null;
  for (const c of codes) {
    if (/EAN|GTIN|BARCODE|EN13|UPC/i.test(c.type) && c.value) {
      barcode = c.value;
      break;
    }
  }

  if (codes.length === 0) {
    return { supplierSku: '', barcode: null };
  }

  let best = codes[0];
  let bestScore = scoreArticleCodeType(best.type);

  for (let i = 1; i < codes.length; i++) {
    const candidate = codes[i];
    if (!candidate.value) continue;
    const score = scoreArticleCodeType(candidate.type);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return {
    supplierSku: best.value,
    barcode,
  };
}

const FREIGHT_SKU_REGEX =
  /^(TRASP|TRASPORTO|SPED|SPEDIZIONE|IMBALLO|IMBALLAGGIO|IMB|CONAI|SPESE[_\s-]*INC[A-Z]*|BOLLO|PORTO|CORRIERE|CONTRASSEGNO)$/i;

const FREIGHT_DESC_STRONG_REGEX =
  /\b(spese\s+(?:di\s+)?trasporto|costo\s+(?:di\s+)?trasporto|contributo\s+(?:di\s+|spese\s+)?trasporto|trasporto\s+(?:su\s+fattura|a\s+mezzo|merce|corriere)|addebito\s+trasporto|spese\s+(?:di\s+)?spedizione|contributo\s+(?:di\s+)?spedizione|porto\s+assegnato|spese\s+(?:di\s+)?imballo|contributo\s+imballo|trasporto\s+e\s+imballo|imballo\s+e\s+trasporto|addebito\s+(?:imballo|pallet|pedana)|contributo\s+conai|conai\s+su\s+imballaggi|spese\s+(?:di\s+)?incasso|spese\s+riba|spese\s+bancarie|commissioni\s+incasso|imposta\s+di\s+bollo|bollo\s+(?:virtuale|su\s+fattura)|contributo\s+(?:minimo\s+ordine|ordine\s+minimo|gestione\s+ordine)|spese\s+(?:amministrative|contrassegno)|diritti\s+di\s+contrassegno)\b/i;

const FREIGHT_DESC_NO_SKU_REGEX =
  /^(trasporto|spedizione|corriere|imballo|imballaggio|conai|spese\s+varie|nolo)\b/i;

function detectFreightOrAccessoryLine(params: {
  tipoCessione: string | null;
  supplierSku: string;
  description: string;
}): boolean {
  const { tipoCessione, supplierSku, description } = params;
  // In FatturaPA `AC` identifica ufficialmente una "Spesa accessoria"
  if (tipoCessione && tipoCessione.toUpperCase() === 'AC') {
    return true;
  }
  if (supplierSku && FREIGHT_SKU_REGEX.test(supplierSku.trim())) {
    return true;
  }
  if (FREIGHT_DESC_STRONG_REGEX.test(description)) {
    return true;
  }
  if (!supplierSku && FREIGHT_DESC_NO_SKU_REGEX.test(description.trim())) {
    return true;
  }
  return false;
}

function mapTipoDocumento(rawTipo: string | null): SupplierDocType {
  const code = (rawTipo || 'TD01').trim().toUpperCase();
  if (code === 'TD24' || code === 'TD25') return 'INVOICE_DEFERRED';
  if (code === 'TD04' || code === 'TD08') return 'CREDIT_NOTE';
  if (code === 'DDT' || code === 'TD_DDT') return 'DDT';
  return 'INVOICE_IMMEDIATE';
}

// ============================================================================
// PARSER PRINCIPALE FATTURAPA SDI (.xml / .p7m)
// ============================================================================

export function parseSdiInvoice(input: SdiRawInput): ParsedSupplierDocument {
  const { xml, isP7m } = extractXmlFromSdiInput(input);
  const root = parseXmlTree(xml);

  // Rimuove eventuali nodi XMLDSig <Signature> per non interferire
  root.children = root.children.filter((c) => c.name !== 'Signature');

  const header = findChild(root, 'FatturaElettronicaHeader');
  const body = findChild(root, 'FatturaElettronicaBody');
  if (!body) {
    throw new Error('Blocco <FatturaElettronicaBody> mancante nel documento XML SDI.');
  }

  // 1. CedentePrestatore (Fornitore)
  const datiAnagrafici = findPath(header, 'CedentePrestatore', 'DatiAnagrafici');
  const idPaese = getText(datiAnagrafici, 'IdFiscaleIVA', 'IdPaese');
  const idCodice = getText(datiAnagrafici, 'IdFiscaleIVA', 'IdCodice');
  const codiceFiscale = getText(datiAnagrafici, 'CodiceFiscale');

  const supplierVat = normalizeSupplierVat(idCodice || codiceFiscale || '', idPaese);
  const anagrafica = findChild(datiAnagrafici, 'Anagrafica');
  const denominazione = getText(anagrafica, 'Denominazione');
  const nome = getText(anagrafica, 'Nome');
  const cognome = getText(anagrafica, 'Cognome');
  const supplierName = (
    denominazione ||
    [nome, cognome].filter(Boolean).join(' ').trim() ||
    'Fornitore Sconosciuto'
  ).replace(/\s+/g, ' ');

  // 2. DatiGeneraliDocumento & DatiDDT
  const datiGenerali = findChild(body, 'DatiGenerali');
  const datiDoc = findChild(datiGenerali, 'DatiGeneraliDocumento');
  const rawTipoDocumento = (getText(datiDoc, 'TipoDocumento') || 'TD01').toUpperCase();
  const docType = mapTipoDocumento(rawTipoDocumento);
  const docNumber = getText(datiDoc, 'Numero') || '';
  const docDate = normalizeIsoDate(getText(datiDoc, 'Data'));
  const rawTotalDoc = getText(datiDoc, 'ImportoTotaleDocumento');
  const totalDocumentAmount = rawTotalDoc != null ? roundTo(parseSdiNumber(rawTotalDoc, 0), 2) : null;

  const datiDdtNodes = findChildren(datiGenerali, 'DatiDDT');
  const ddtReferences: ParsedDdtReference[] = [];
  const referencedDdtNumbers: string[] = [];
  const seenDdtNorm = new Set<string>();
  const lineToDdtMap = new Map<number, { ddtNumber: string; ddtDate: string | null }>();

  for (const ddtNode of datiDdtNodes) {
    const ddtNumber = (getText(ddtNode, 'NumeroDDT') || '').trim();
    if (!ddtNumber) continue;
    const rawDdtDate = getText(ddtNode, 'DataDDT');
    const ddtDate = rawDdtDate ? normalizeIsoDate(rawDdtDate) : null;

    const lineRefNodes = findChildren(ddtNode, 'RiferimentoNumeroLinea');
    const referencedLineNumbers: number[] = [];
    for (const lr of lineRefNodes) {
      const lineInt = parseInt(lr.text.trim(), 10);
      if (Number.isFinite(lineInt) && lineInt > 0) {
        referencedLineNumbers.push(lineInt);
        if (!lineToDdtMap.has(lineInt)) {
          lineToDdtMap.set(lineInt, { ddtNumber, ddtDate });
        }
      }
    }

    ddtReferences.push({ ddtNumber, ddtDate, referencedLineNumbers });

    const normKey = normalizeDdtNumber(ddtNumber);
    if (normKey && !seenDdtNorm.has(normKey)) {
      seenDdtNorm.add(normKey);
      referencedDdtNumbers.push(ddtNumber);
    }
  }

  // Secondo specifica FatturaPA: se un blocco <DatiDDT> non valorizza <RiferimentoNumeroLinea>,
  // quel DDT si riferisce a tutte le linee della fattura.
  const wholeInvoiceDdts = ddtReferences.filter((d) => d.referencedLineNumbers.length === 0);
  const defaultInvoiceDdt = wholeInvoiceDdts.length === 1 ? wholeInvoiceDdts[0] : null;

  // 3. DatiBeniServizi -> DettaglioLinee & DatiRiepilogo
  const datiBeniServizi = findChild(body, 'DatiBeniServizi');
  const dettaglioNodes = findChildren(datiBeniServizi, 'DettaglioLinee');
  const rows: ParsedSupplierDocumentRow[] = [];
  let detectedFreightCost = 0;
  let sumLinesTotalNet = 0;

  for (let idx = 0; idx < dettaglioNodes.length; idx++) {
    const lineNode = dettaglioNodes[idx];
    const lineNumber = parseInt(getText(lineNode, 'NumeroLinea') || '', 10) || idx + 1;
    const tipoCessione = getText(lineNode, 'TipoCessionePrestazione');
    const description = (getText(lineNode, 'Descrizione') || '').replace(/\s+/g, ' ').trim();

    // Estrazione di tutti i blocchi <CodiceArticolo>
    const codeNodes = findChildren(lineNode, 'CodiceArticolo');
    const allArticleCodes: Array<{ type: string; value: string }> = [];
    for (const cn of codeNodes) {
      const cVal = (getText(cn, 'CodiceValore') || '').trim();
      if (!cVal) continue;
      const cType = (getText(cn, 'CodiceTipo') || 'COD').trim();
      allArticleCodes.push({ type: cType, value: cVal });
    }
    const { supplierSku, barcode } = selectBestSupplierSku(allArticleCodes);

    const rawQtyStr = getText(lineNode, 'Quantita');
    const hasExplicitQuantity = rawQtyStr !== null;
    const parsedQty = hasExplicitQuantity ? parseSdiNumber(rawQtyStr, 1) : 1;
    const quantityRaw = parsedQty !== 0 ? parsedQty : 1;

    const rawUnit = getText(lineNode, 'UnitaMisura');
    const unitRaw = rawUnit ? rawUnit.toUpperCase().trim() : null;

    const unitPriceGross = roundTo(parseSdiNumber(getText(lineNode, 'PrezzoUnitario'), 0), 5);
    const rawPrezzoTotale = getText(lineNode, 'PrezzoTotale');
    const hasExplicitPrezzoTotale = rawPrezzoTotale !== null;
    const lineTotalNet = hasExplicitPrezzoTotale ? roundTo(parseSdiNumber(rawPrezzoTotale, 0), 5) : undefined;
    const vatRate = roundTo(parseSdiNumber(getText(lineNode, 'AliquotaIVA'), 22), 2);

    // Ignora pure righe descrittive/commento FatturaPA (senza codice, senza quantità, prezzo e totale = 0)
    if (
      docType !== 'DDT' &&
      !supplierSku &&
      !hasExplicitQuantity &&
      unitPriceGross === 0 &&
      (lineTotalNet ?? 0) === 0
    ) {
      continue;
    }

    // Estrazione blocchi <ScontoMaggiorazione> in cascata
    const scontoNodes = findChildren(lineNode, 'ScontoMaggiorazione');
    const discounts: number[] = [];
    let cascadePrice = unitPriceGross;

    for (const sn of scontoNodes) {
      const tipo = (getText(sn, 'Tipo') || 'SC').toUpperCase().trim();
      const rawPct = getText(sn, 'Percentuale');
      const rawAmt = getText(sn, 'Importo');

      if (rawPct !== null) {
        const pct = Math.abs(parseSdiNumber(rawPct, 0));
        if (pct > 0) {
          const signedPct = tipo === 'MG' ? -roundTo(pct, 4) : roundTo(pct, 4);
          discounts.push(signedPct);
          cascadePrice = cascadePrice * (1 - signedPct / 100);
        }
      } else if (rawAmt !== null) {
        const amt = Math.abs(parseSdiNumber(rawAmt, 0));
        if (amt > 0) {
          if (cascadePrice > 0) {
            const eqPct = roundTo((amt / cascadePrice) * 100, 4);
            discounts.push(tipo === 'MG' ? -eqPct : eqPct);
          }
          cascadePrice = tipo === 'MG' ? cascadePrice + amt : Math.max(0, cascadePrice - amt);
        }
      }
    }

    let netUnitCost = roundTo(Math.max(0, cascadePrice), 5);
    let costReconciledFromLineTotal = false;

    // Righe omaggio/sconto merce/abbuono con PrezzoTotale <= 0
    if (
      tipoCessione &&
      ['SC', 'PR', 'AB'].includes(tipoCessione.toUpperCase()) &&
      lineTotalNet !== undefined &&
      lineTotalNet <= 0
    ) {
      netUnitCost = 0;
    } else if (lineTotalNet !== undefined && quantityRaw > 0) {
      // Verifica contro PrezzoTotale / Quantita:
      // - Mantiene la precisione a 5 decimali del calcolo in cascata quando rientra nella tolleranza
      //   di arrotondamento a 2 decimali di PrezzoTotale (es. 5.238 vs 5.24 su qty=1);
      // - Se invece lo scostamento supera sia 0.02€ sia lo 0.5% (es. sconto applicato direttamente
      //   su PrezzoTotale senza <ScontoMaggiorazione>), riallinea al valore fiscale effettivo.
      const impliedUnitFromTotal = lineTotalNet / quantityRaw;
      const diff = Math.abs(netUnitCost - impliedUnitFromTotal);
      const tolerance = Math.max(0.02, netUnitCost * 0.005);
      if (diff > tolerance) {
        netUnitCost = roundTo(Math.max(0, impliedUnitFromTotal), 5);
        costReconciledFromLineTotal = true;
      }
    }

    const effectiveLineTotal =
      lineTotalNet !== undefined ? lineTotalNet : roundTo(netUnitCost * quantityRaw, 2);
    sumLinesTotalNet += effectiveLineTotal;

    const isFreightOrAccessoryLine = detectFreightOrAccessoryLine({
      tipoCessione,
      supplierSku,
      description,
    });

    if (isFreightOrAccessoryLine && effectiveLineTotal > 0) {
      detectedFreightCost += effectiveLineTotal;
    }

    const explicitDdt = lineToDdtMap.get(lineNumber);
    const fallbackDdt = !isFreightOrAccessoryLine ? defaultInvoiceDdt : null;
    const matchedDdt = explicitDdt ?? fallbackDdt;

    rows.push({
      lineNumber,
      supplierSku,
      description,
      quantityRaw: roundTo(quantityRaw, 4),
      unitRaw,
      unitPriceGross,
      discounts,
      netUnitCost,
      referencedDdtNumber: matchedDdt?.ddtNumber ?? null,
      referencedDdtDate: matchedDdt?.ddtDate ?? null,
      isFreightOrAccessoryLine,
      barcode,
      lineTotalNet: roundTo(effectiveLineTotal, 2),
      vatRate,
      allArticleCodes,
      costReconciledFromLineTotal,
    });
  }

  // 4. Calcolo totalNetAmount da <DatiRiepilogo><ImponibileImporto> (con fallback sulla somma linee)
  const riepilogoNodes = findChildren(datiBeniServizi, 'DatiRiepilogo');
  let sumRiepilogoNet = 0;
  let hasImponibileInRiepilogo = false;
  for (const rn of riepilogoNodes) {
    const rawImp = getText(rn, 'ImponibileImporto');
    if (rawImp !== null) {
      hasImponibileInRiepilogo = true;
      sumRiepilogoNet += parseSdiNumber(rawImp, 0);
    }
  }

  const totalNetAmount = roundTo(
    hasImponibileInRiepilogo ? sumRiepilogoNet : sumLinesTotalNet,
    2
  );

  return {
    sourceType: isP7m ? 'SDI_P7M' : 'SDI_XML',
    rawTipoDocumento,
    supplierVat,
    supplierFiscalCode: codiceFiscale || null,
    supplierCountry: idPaese || null,
    supplierName,
    docType,
    docNumber,
    docDate,
    totalNetAmount,
    totalDocumentAmount,
    referencedDdtNumbers,
    ddtReferences,
    detectedFreightCost: roundTo(detectedFreightCost, 2),
    rows,
  };
}

export const parseSdiInvoiceXml = parseSdiInvoice;
export const parseFatturaPaXml = parseSdiInvoice;

// ============================================================================
// RACCOMANDAZIONE AUTOMATICA MODALITÀ CONTABILE (ANTI-DOPPIO CARICO PR)
// ============================================================================

/**
 * Determina automaticamente la Modalità Contabile consigliata (Sezione 4 Piano):
 * - Modalità 3 (`ONLY_PRICES` — Anti-Doppio Carico): se `docType === 'INVOICE_DEFERRED'`
 *   (`TD24`/`TD25`) oppure se almeno uno dei `referencedDdtNumbers` risulta già caricato su `PR`;
 * - Modalità 2 (`ONLY_STOCK_PR`): se il documento è senza prezzi (`totalNetAmount === 0`);
 * - Modalità 1 (`STOCK_AND_PRICES`): fattura accompagnatoria/immediata o DDT prezzato.
 */
export function recommendAccountingMode(
  parsedDoc: Pick<ParsedSupplierDocument, 'docType' | 'referencedDdtNumbers' | 'totalNetAmount'> & {
    rows?: Array<Pick<ParsedSupplierDocumentRow, 'referencedDdtNumber' | 'netUnitCost' | 'isFreightOrAccessoryLine'>>;
  },
  existingLoadedDdtNumbers: string[] = []
): AccountingModeRecommendation {
  const loadedNormalizedSet = new Set<string>();
  for (const existing of existingLoadedDdtNumbers) {
    const norm = normalizeDdtNumber(existing);
    if (norm) loadedNormalizedSet.add(norm);
  }

  // Raccoglie sia i DDT di testata sia eventuali DDT presenti sulle singole righe
  const docDdtCandidates: string[] = [];
  const seenCandidateNorm = new Set<string>();
  const addCandidate = (raw: string | null | undefined) => {
    if (!raw) return;
    const norm = normalizeDdtNumber(raw);
    if (norm && !seenCandidateNorm.has(norm)) {
      seenCandidateNorm.add(norm);
      docDdtCandidates.push(raw.trim());
    }
  };

  for (const ddt of parsedDoc.referencedDdtNumbers || []) {
    addCandidate(ddt);
  }
  for (const row of parsedDoc.rows || []) {
    addCandidate(row.referencedDdtNumber);
  }

  const matchedDdtNumbers: string[] = [];
  const unmatchedDdtNumbers: string[] = [];
  for (const candidate of docDdtCandidates) {
    const norm = normalizeDdtNumber(candidate);
    if (norm && loadedNormalizedSet.has(norm)) {
      matchedDdtNumbers.push(candidate);
    } else {
      unmatchedDdtNumbers.push(candidate);
    }
  }

  // 1) Modalità 3: Fattura Differita (TD24/TD25) o DDT già caricato su magazzino PR
  if (parsedDoc.docType === 'INVOICE_DEFERRED' || matchedDdtNumbers.length > 0) {
    let reason: string;
    if (matchedDdtNumbers.length > 0) {
      reason = `Anti-Doppio Carico attivo: DDT già caricati su magazzino PR (${matchedDdtNumbers.join(
        ', '
      )}). Verranno aggiornati esclusivamente costi e listini.`;
    } else if (docDdtCandidates.length > 0) {
      reason = `Fattura Differita (${docDdtCandidates.join(
        ', '
      )}) — Modalità Solo Prezzi consigliata per evitare doppio carico quantità su PR.`;
    } else {
      reason =
        'Fattura Differita (TD24/TD25) — Modalità Solo Prezzi consigliata per evitare doppio carico quantità su PR.';
    }

    return {
      accountingMode: 'ONLY_PRICES',
      mode: 'ONLY_PRICES',
      matchedDdtNumbers,
      unmatchedDdtNumbers,
      isAntiDoubleLoadTriggered: true,
      antiDoubleLoadDetected: true,
      reason,
    };
  }

  // 2) Modalità 2: DDT non valorizzato / documento a importo netto zero
  const allMerchandiseZeroPrice =
    Array.isArray(parsedDoc.rows) &&
    parsedDoc.rows.length > 0 &&
    parsedDoc.rows.filter((r) => !r.isFreightOrAccessoryLine).every((r) => (r.netUnitCost || 0) <= 0);

  if (parsedDoc.totalNetAmount === 0 || (parsedDoc.docType === 'DDT' && allMerchandiseZeroPrice)) {
    return {
      accountingMode: 'ONLY_STOCK_PR',
      mode: 'ONLY_STOCK_PR',
      matchedDdtNumbers: [],
      unmatchedDdtNumbers,
      isAntiDoubleLoadTriggered: false,
      antiDoubleLoadDetected: false,
      reason:
        'Documento senza prezzi (imponibile 0,00 €) — Carico immediato delle sole quantità fisiche su magazzino PR in attesa di fattura.',
    };
  }

  // 3) Modalità 1: Fattura immediata / accompagnatoria o DDT già prezzato
  return {
    accountingMode: 'STOCK_AND_PRICES',
    mode: 'STOCK_AND_PRICES',
    matchedDdtNumbers: [],
    unmatchedDdtNumbers,
    isAntiDoubleLoadTriggered: false,
    antiDoubleLoadDetected: false,
    reason:
      'Documento completo di quantità e prezzi — Carico giacenza su magazzino PR e aggiornamento listini Zucchetti.',
  };
}
