import { Agent } from 'undici';
import { env, logger } from '@archelia/core';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';

export class ZucchettiImportError extends Error {
  constructor(message: string, public xmlLog?: string) {
    super(message);
    this.name = 'ZucchettiImportError';
  }
}

const zucchettiDispatcher = new Agent({ connect: { rejectUnauthorized: false } });

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;

async function zFetch(url: string | URL, options: RequestInit = {}): Promise<Response> {
  const urlStr = url.toString();
  const fetchOptions = { ...options, dispatcher: zucchettiDispatcher } as unknown as RequestInit;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fetch(urlStr, fetchOptions);
    } catch (err: any) {
      if (attempt < MAX_RETRIES) {
        const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
        logger.warn(`⚠️ zFetch tentativo ${attempt}/${MAX_RETRIES} fallito — retry tra ${delay / 1000}s...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      } else {
        logger.error(`zFetch FAILED dopo ${MAX_RETRIES} tentativi — url: "${urlStr}" — error: ${err.message}\n${err.stack}`);
        throw err;
      }
    }
  }

  throw new Error('zFetch: max retries exceeded');
}

export const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: '_text',
});

export const xmlBuilder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  format: true,
  suppressEmptyNode: true,
});

/**
 * Builder XML ad ATTRIBUTI per i Business Object REST V3.6 (parità 1:1 con V1 `zucchettiClient.buildXml`):
 * `<BO xmlns:xsi=".." ConsolidationDate="01-01-1900" applicationId="00004|00009"><Add_BO a="..".../></BO>`.
 * I campi devono essere passati con prefisso `@_` (es. `{ '@_ANCODICE_K': 'ARC000001A' }`).
 */
const boAttributeXmlBuilder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  format: true,
});

export type ZucchettiCompany = 'A0001' | 'A0002';

export function resolveBoApplicationId(company?: string): string {
  return company === 'A0001' ? '00009' : env.ZUCCHETTI_APPLICATION_ID || '00004';
}

export function buildBoXml(
  businessObject: string,
  operation: 'Add' | 'Update' | string,
  fields: Record<string, string>,
  targetCompany?: string
): string {
  const obj = {
    [businessObject]: {
      '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      '@_ConsolidationDate': '01-01-1900',
      '@_applicationId': resolveBoApplicationId(targetCompany),
      [`${operation}_${businessObject}`]: fields,
    },
  };
  return boAttributeXmlBuilder.build(obj);
}

export interface ZucchettiBoImportResult {
  success: boolean;
  businessObject: string;
  company: string;
  applicationId: string;
  log: string;
  dryRun: boolean;
}

type ZucchettiFetchFn = (url: string, options: RequestInit) => Promise<Response>;
let zucchettiImportFetch: ZucchettiFetchFn = (url, options) => zFetch(url, options);

/** Solo per unit test: sostituisce il trasporto HTTP degli import BO (ripristinare con `null`). */
export function __setZucchettiImportFetchForTests(fn: ZucchettiFetchFn | null): void {
  zucchettiImportFetch = fn ?? ((url, options) => zFetch(url, options));
}

function isGlobalWritesEnabledNow(): boolean {
  const raw = process.env.ENABLE_GLOBAL_WRITES;
  if (raw !== undefined) {
    const normalized = String(raw).trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return Boolean(env.ENABLE_GLOBAL_WRITES);
}

export class ZucchettiClientService {
  /**
   * P0-01 — Import REST Business Object Zucchetti AHRW V3.6 (parità V1 `client.ts:139-209`):
   * `POST ${ZUCCHETTI_BASE_URL}/api/<00004|00009>/<BO>` con form `data=<xml>` e header `authorization: <token>`.
   * - Token SEPARATO per azienda (`withToken(..., company)`): A0002 → flusso 00004, A0001 → flusso 00009.
   * - Risposta JSON `{ responseStatus.message, responseData.result (Base64) }` analizzata con
   *   `decodeZucchettiBoResponse` (`GenericResult="ko"`, `Errors: >0`, eccezioni) → `ZucchettiImportError`.
   * - Guardia `ENABLE_GLOBAL_WRITES` (Dry-Run: nessuna chiamata di rete, nemmeno getToken).
   */
  async importBusinessObject(
    businessObject: string,
    xmlData: string,
    company: ZucchettiCompany
  ): Promise<ZucchettiBoImportResult> {
    const applicationId = resolveBoApplicationId(company);
    if (!isGlobalWritesEnabledNow()) {
      logger.warn(
        `🛡️ [DRY-RUN ZUCCHETTI] importBusinessObject ${businessObject} (${company}/${applicationId}) bloccato: ENABLE_GLOBAL_WRITES=false`
      );
      return { success: true, businessObject, company, applicationId, log: 'DRY-RUN', dryRun: true };
    }

    const { zucchettiAuth } = await import('./auth.js');
    const { decodeZucchettiBoResponse } = await import('./boClientV36.js');

    return zucchettiAuth.withToken(async (token) => {
      const url = `${env.ZUCCHETTI_BASE_URL}/api/${applicationId}/${businessObject}`;
      logger.info(`📤 Import Zucchetti BO ${businessObject} su ${company} (flusso ${applicationId})`);

      const formData = new URLSearchParams();
      formData.set('data', xmlData);

      const response = await zucchettiImportFetch(url, {
        method: 'POST',
        headers: {
          authorization: token,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: formData.toString(),
      });

      const rawBody = await response.text();
      if (!response.ok) {
        logger.error(`❌ Import Zucchetti ${businessObject} (${company}) HTTP ${response.status}: ${rawBody.substring(0, 500)}`);
        throw new ZucchettiImportError(`Import Zucchetti ${businessObject} fallito: HTTP ${response.status}`, rawBody);
      }

      const decoded = decodeZucchettiBoResponse(rawBody);
      if (!decoded.ok) {
        logger.error(`❌ Import Zucchetti ${businessObject} (${company}) KO: ${decoded.errorMessage}`);
        throw new ZucchettiImportError(
          `Import Zucchetti ${businessObject}: ${decoded.errorMessage || 'errore sconosciuto'}`,
          decoded.decodedLog
        );
      }

      logger.info(`✅ Import Zucchetti ${businessObject} su ${company} completato.`);
      return { success: true, businessObject, company, applicationId, log: decoded.decodedLog, dryRun: false };
    }, company);
  }

  /**
   * @deprecated Endpoint legacy `/api/importData` NON esiste su AHRW V3.6: usare `importBusinessObject()`.
   */
  async importData(token: string, xmlPayload: string, instance: string = 'SERVLET'): Promise<string> {
    if (!env.ENABLE_GLOBAL_WRITES) {
      logger.warn(`🛡️ [ZUCCHETTI SDK] importData bloccato da regola di sicurezza globale.`);
      return `<out><result>ok</result><log>BLOCKED BY ENABLE_GLOBAL_WRITES</log></out>`;
    }
    const url = `${env.ZUCCHETTI_BASE_URL}/api/importData`;
    const formData = new URLSearchParams();
    formData.set('instance', instance);
    formData.set('xml_import', xmlPayload);

    logger.debug(`📤 Zucchetti Import Data URL: ${url}`);
    
    const response = await zFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'authorization': token
      },
      body: formData.toString()
    });

    const responseText = await response.text();

    if (!response.ok) {
      logger.error(`❌ Errore HTTP da Zucchetti (${response.status}): ${responseText}`);
      throw new ZucchettiImportError(`HTTP ${response.status}: ${responseText}`);
    }

    try {
      const parsed = xmlParser.parse(responseText);
      const isOk = parsed?.out?.result === 'ok';

      if (!isOk) {
        logger.error(`❌ Zucchetti Import restituito Errore Logico.`);
        throw new ZucchettiImportError(`Zucchetti XML Error: ${parsed?.out?.log || 'Errore sconosciuto'}`, parsed?.out?.log);
      }

      logger.info(`✅ Zucchetti Import completato con successo.`);
      return responseText;
    } catch (e: any) {
      if (e instanceof ZucchettiImportError) throw e;
      logger.error(`❌ Errore parsing risposta Zucchetti: ${e.message}`);
      throw new Error(`Errore parsing Zucchetti: ${e.message}`);
    }
  }

  async query(queryName: string, params: Record<string, string> = {}, company?: string, options?: { silent?: boolean }): Promise<unknown> {
    const { zucchettiAuth } = await import('./auth.js');
    const rawUrl = `${env.ZUCCHETTI_BASE_URL}/servlet/api/SPVQRProducer/${queryName}`;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch (e) {
      logger.error(`Invalid URL: "${rawUrl}"`);
      throw new Error(`Invalid URL: ${rawUrl}`);
    }

    url.searchParams.set('sp_company', company || env.ZUCCHETTI_SP_COMPANY || 'A0002');

    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }

    if (!options?.silent) {
      logger.debug({ queryName, params }, `Query Zucchetti: ${queryName}`);
    }

    const response = await zFetch(url.toString(), {
      method: 'GET',
      headers: {
        authorization: zucchettiAuth.getBasicAuthHeader(),
      },
    });

    if (!response.ok) {
      const body = await response.text();
      logger.error({ status: response.status, body, queryName }, 'Errore query Zucchetti');
      throw new Error(`Query Zucchetti ${queryName} fallita: HTTP ${response.status}`);
    }

    const contentType = response.headers.get('content-type') || '';
    const body = await response.text();

    if (contentType.includes('xml') || body.trim().startsWith('<')) {
      return xmlParser.parse(body);
    }

    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }
}

export const zucchettiClient = new ZucchettiClientService();
