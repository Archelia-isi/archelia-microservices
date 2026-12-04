import { Agent } from 'undici';
import { env, isListiniErpWriteEnabled, logger } from '@archelia/core';
import { XMLParser } from 'fast-xml-parser';

/**
 * Business Object ufficiali abilitati su Zucchetti AHRW REST V3.6
 * (Documento Tecnico Rest IZZO SOFTWARE v3.6 — 30/11/2026)
 */
export type ZucchettiBoName =
  | 'ADHOC_PREZZI'
  | 'ADHOC_DOCUMENTI_LOGISTICA'
  | 'ADHOC_SALDI'
  | 'ADHOC_ARTICOLI'
  | 'ADHOC_DOCUMENTI'
  | 'ADHOC_CONTI'
  | 'ADHOC_SEDI'
  | 'DES_DIVE'
  | 'ADHOC_FAMARTI'
  | 'ADHOC_CATEGOMO'
  | 'ADHOC_GRUPPIMERCEOLOGICI'
  | 'ADHOC_MARCHE';

export interface ZucchettiBoCallOptions {
  /** Codice azienda Zucchetti (default: 'A0002'; per Izzo Software usare 'A0001' -> flusso '00009') */
  company?: string;
  /** Override esplicito applicationId (default: '00004' per A0002, '00009' per A0001) */
  applicationId?: string;
  /** Se true, punta a /ahrweb_test anziché /ahrweb come raccomandato da Documento Tecnico V3.6 sez. 1.2 */
  useSandboxTest?: boolean;
  /** Override opzionale base URL */
  baseUrl?: string;
  /** Istanza autenticazione token (default: 'SERVLET') */
  instance?: string;
  /** Token pre-acquisito se il chiamante gestisce una sessione batch */
  token?: string;
  /** Se true, rilascia il token subito dopo la chiamata */
  releaseTokenAfter?: boolean;
  /** Se true, lancia ZucchettiBoError in caso di errore HTTP/logico/silenzioso (default: false -> restituisce ok:false) */
  throwOnError?: boolean;
}

export interface ZucchettiBoCallResult {
  ok: boolean;
  dryRun: boolean;
  boName: ZucchettiBoName | string;
  xmlPayload: string;
  simulatedAt?: string;
  company: string;
  applicationId: string;
  endpointUrl: string;
  httpStatus?: number;
  rawResponse?: unknown;
  decodedLog?: string;
  genericResult?: string;
  errorsCount?: number;
  entitiesProcessed?: number;
  errorMessage?: string;
}

export interface DecodedZucchettiBoPayload {
  ok: boolean;
  statusMessage: string;
  decodedLog: string;
  genericResult?: string;
  errorsCount: number;
  entitiesProcessed?: number;
  errorMessage?: string;
}

export class ZucchettiBoError extends Error {
  constructor(
    message: string,
    public readonly boName: string,
    public readonly result: ZucchettiBoCallResult
  ) {
    super(message);
    this.name = 'ZucchettiBoError';
  }
}

const FISCAL_SALDI_FORBIDDEN_ERROR =
  'VIETATO: ADHOC_SALDI non ammesso su magazzino fiscale PR; usare ADHOC_DOCUMENTI_LOGISTICA';

const boDispatcher = new Agent({ connect: { rejectUnauthorized: false } });

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1500;

const boLogXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
});

async function fetchWithRetry(url: string, options: RequestInit = {}): Promise<Response> {
  const fetchOptions = { ...options, dispatcher: boDispatcher } as unknown as RequestInit;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fetch(url, fetchOptions);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < MAX_RETRIES) {
        const delayMs = BASE_DELAY_MS * Math.pow(2, attempt - 1);
        logger.warn(
          { url, attempt, delayMs, error: msg },
          `[ZucchettiBoV36] Tentativo rete ${attempt}/${MAX_RETRIES} fallito, nuovo tentativo...`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      } else {
        logger.error({ url, error: msg }, `[ZucchettiBoV36] Errore rete definitivo dopo ${MAX_RETRIES} tentativi`);
        throw err;
      }
    }
  }

  throw new Error('[ZucchettiBoV36] Max retries superati');
}

/**
 * Verifica rigorosa e dinamica della doppia guardia di sicurezza Listini/Carichi ERP (AGENTS.md Regola 3):
 * restituisce `true` ESCLUSIVAMENTE quando ENTRAMBE `ENABLE_GLOBAL_WRITES` ed `ENABLE_LISTINI_ERP_WRITES`
 * sono esplicitamente `true`.
 */
export function isZucchettiListiniErpWriteEnabled(): boolean {
  return isListiniErpWriteEnabled();
}

export function isZucchettiGlobalWriteEnabled(): boolean {
  return isListiniErpWriteEnabled();
}

/**
 * Risolve l'URL base Zucchetti supportando lo switch verso la sandbox `/ahrweb_test`.
 */
export function resolveZucchettiBaseUrl(options?: {
  baseUrl?: string;
  useSandboxTest?: boolean;
}): string {
  const rawBase = (options?.baseUrl ?? process.env.ZUCCHETTI_BASE_URL ?? env.ZUCCHETTI_BASE_URL ?? '')
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/\/+$/, '');

  if (!options?.useSandboxTest) {
    return rawBase;
  }

  if (!rawBase) {
    return 'https://infinity.immobiliareizzo.com/ahrweb_test';
  }

  if (/\/ahrweb_test\b/i.test(rawBase)) {
    return rawBase;
  }

  if (/\/ahrweb\b/i.test(rawBase)) {
    return rawBase.replace(/\/ahrweb\b/i, '/ahrweb_test');
  }

  return `${rawBase}/ahrweb_test`;
}

/**
 * Risolve il codice flusso applicationId per azienda:
 * - A0001 (Izzo Software) -> '00009'
 * - A0002 (Izzo Distribuzione, default) -> '00004'
 */
export function resolveZucchettiApplicationId(
  company?: string,
  explicitApplicationId?: string
): string {
  if (explicitApplicationId && explicitApplicationId.trim().length > 0) {
    return explicitApplicationId.trim();
  }
  const normalizedCompany = (company || '').trim().toUpperCase();
  if (normalizedCompany === 'A0001') {
    return '00009';
  }
  const envAppId = (process.env.ZUCCHETTI_APPLICATION_ID || env.ZUCCHETTI_APPLICATION_ID || '00004').trim();
  return envAppId || '00004';
}

/**
 * Guardia anti-corruzione inventario fiscale: blocca qualsiasi tentativo di usare ADHOC_SALDI su PR
 * ispezionando sia il parametro magazzino esplicito sia il payload XML.
 */
export function assertAdhocSaldiPayloadSafe(xmlPayload: string, explicitWarehouse?: string): void {
  if (explicitWarehouse && explicitWarehouse.trim().toUpperCase() === 'PR') {
    throw new Error(FISCAL_SALDI_FORBIDDEN_ERROR);
  }
  const hasPrAttr = /SLCODMAG(?:_K)?\s*=\s*["']\s*PR\s*["']/i.test(xmlPayload);
  const hasPrTag = /<SLCODMAG(?:_K)?>\s*PR\s*<\/SLCODMAG(?:_K)?>/i.test(xmlPayload);
  if (hasPrAttr || hasPrTag) {
    throw new Error(FISCAL_SALDI_FORBIDDEN_ERROR);
  }
}

/**
 * Decodifica sicura Base64 del campo responseData.result restituito da Zucchetti AHRW.
 */
export function decodeZucchettiBase64Log(encodedOrPlain?: string | null): string {
  if (!encodedOrPlain) return '';
  const trimmed = encodedOrPlain.trim();
  if (!trimmed) return '';

  // Se inizia già come XML o JSON leggibile, non è Base64
  if (trimmed.startsWith('<') || trimmed.startsWith('{')) {
    return trimmed;
  }

  const base64Candidate = trimmed.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(base64Candidate) || base64Candidate.length % 4 !== 0) {
    return trimmed;
  }

  try {
    const decoded = Buffer.from(base64Candidate, 'base64').toString('utf-8');
    // Verifica assenza di caratteri binari non stampabili spuri
    if (/[\x00-\x08\x0E-\x1F]/.test(decoded)) {
      return trimmed;
    }
    return decoded;
  } catch {
    return trimmed;
  }
}

/**
 * Analizza in profondità la risposta di un Business Object Zucchetti V3.6 controllando:
 * 1) responseStatus.message === 'ok' (o message === 'ok')
 * 2) GenericResult !== 'ko' nel log decodificato Base64
 * 3) Assenza di errori silenziosi `Errors: >0` / `NumeroErrori > 0` / eccezioni server
 */
export function decodeZucchettiBoResponse(rawBody: string | Record<string, unknown>): DecodedZucchettiBoPayload {
  let parsedJson: Record<string, any> | null = null;

  if (typeof rawBody === 'string') {
    const trimmed = rawBody.trim();
    if (trimmed.startsWith('{')) {
      try {
        parsedJson = JSON.parse(trimmed) as Record<string, any>;
      } catch {
        parsedJson = null;
      }
    }
  } else if (rawBody && typeof rawBody === 'object') {
    parsedJson = rawBody as Record<string, any>;
  }

  let statusMessage = 'ok';
  let rawLogSource = '';

  if (parsedJson) {
    const respStatusMsg = parsedJson.responseStatus?.message ?? parsedJson.message ?? '';
    statusMessage = String(respStatusMsg || '').trim();
    rawLogSource = String(parsedJson.responseData?.result ?? parsedJson.log ?? '');
  } else if (typeof rawBody === 'string') {
    rawLogSource = rawBody;
  }

  const decodedLog = decodeZucchettiBase64Log(rawLogSource);

  // 1. Estrazione GenericResult (attributo o nodo XML)
  let genericResult: string | undefined;
  const genericAttrMatch = decodedLog.match(/GenericResult\s*=\s*["']([^"']+)["']/i);
  if (genericAttrMatch) {
    genericResult = genericAttrMatch[1].trim();
  } else {
    const genericTagMatch = decodedLog.match(/<GenericResult>\s*([^<\s]+)\s*<\/GenericResult>/i);
    if (genericTagMatch) {
      genericResult = genericTagMatch[1].trim();
    }
  }

  // Tentativo opzionale di ispezione XML strutturata sul log decodificato
  if (!genericResult && decodedLog.trim().startsWith('<')) {
    try {
      const xmlObj = boLogXmlParser.parse(decodedLog) as Record<string, any>;
      for (const rootVal of Object.values(xmlObj)) {
        if (rootVal && typeof rootVal === 'object' && typeof rootVal['@_GenericResult'] === 'string') {
          genericResult = rootVal['@_GenericResult'];
          break;
        }
      }
    } catch {
      // Ignora errori di parsing su log testuali misti
    }
  }

  // 2. Conteggio Errors: >0 (errori silenziosi Zucchetti anche con GenericResult="ok")
  let errorsCount = 0;
  const errorsPatterns = [
    /\bErrors\s*:\s*(\d+)/gi,
    /<Errors>\s*(\d+)\s*<\/Errors>/gi,
    /\bErrorCount\s*=\s*["'](\d+)["']/gi,
    /\bNumeroErrori\s*=\s*["'](\d+)["']/gi,
    /\bErrorsCount\s*=\s*["'](\d+)["']/gi,
  ];
  for (const regex of errorsPatterns) {
    let m: RegExpExecArray | null;
    while ((m = regex.exec(decodedLog)) !== null) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > errorsCount) {
        errorsCount = n;
      }
    }
  }

  // 3. Conteggio Entities Processed (diagnostica silent failure)
  let entitiesProcessed: number | undefined;
  const entitiesMatch = decodedLog.match(/Entities\s+Processed\s*:\s*(\d+)/i);
  if (entitiesMatch) {
    const parsedEntities = parseInt(entitiesMatch[1], 10);
    if (Number.isFinite(parsedEntities)) {
      entitiesProcessed = parsedEntities;
    }
  }

  // 4. Rilevamento eccezioni silenziose o messaggi di errore espliciti nel log
  const explicitErrorAttr = decodedLog.match(/ErrorMessage\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
  const detailTechMatch = decodedLog.match(/Dettaglio\s+tecnico\s*\[([^\]]+)\]/i)?.[1]?.trim();
  const errorTagMatch = decodedLog.match(/<(?:Error|ErrorMessage|Exception|Errore)>\s*([\s\S]*?)\s*<\/(?:Error|ErrorMessage|Exception|Errore)>/i)?.[1]?.trim();
  const silentJavaExceptionMatch = decodedLog.match(
    /\b(?:NullPointerException|SQLException|ClassCastException|NumberFormatException|RuntimeException|SQLState)\b[^\r\n<]*/i
  )?.[0]?.trim();

  const isStatusKo = parsedJson !== null && statusMessage.toLowerCase() !== 'ok';
  const isGenericKo = genericResult !== undefined && genericResult.toLowerCase() === 'ko';
  const hasErrorsCount = errorsCount > 0;
  const hasExplicitError = Boolean(explicitErrorAttr) || Boolean(silentJavaExceptionMatch);

  const ok = !isStatusKo && !isGenericKo && !hasErrorsCount && !hasExplicitError;

  let errorMessage: string | undefined;
  if (!ok) {
    errorMessage =
      detailTechMatch ||
      explicitErrorAttr ||
      errorTagMatch ||
      silentJavaExceptionMatch ||
      (isStatusKo ? `Zucchetti responseStatus non OK: "${statusMessage || 'vuoto'}"` : undefined) ||
      (isGenericKo ? `Zucchetti GenericResult="ko" nel log di importazione` : undefined) ||
      (hasErrorsCount ? `Zucchetti Silent Error rilevato nel log (Errors: ${errorsCount})` : undefined) ||
      decodedLog.substring(0, 500) ||
      'Errore sconosciuto Zucchetti BO V3.6';
  }

  return {
    ok,
    statusMessage: statusMessage || (ok ? 'ok' : 'ko'),
    decodedLog,
    genericResult,
    errorsCount,
    entitiesProcessed,
    errorMessage,
  };
}

/**
 * Client REST Zucchetti Ad Hoc Revolution Web V3.6 per azioni Business Object (`/api/00004/<BO>`).
 * Implementa:
 * - Doppia guardia ferrea `ENABLE_GLOBAL_WRITES && ENABLE_LISTINI_ERP_WRITES` (Dry-Run obbligatorio di default)
 * - Blocco hard `ADHOC_SALDI` sul magazzino fiscale `PR`
 * - Switch sandbox `/ahrweb_test` e multi-company `00004` (`A0002`) / `00009` (`A0001`)
 * - Gestione token `getToken` / `releaseToken` cachata per `(baseUrl, company)`
 * - Decodifica Base64 log Zucchetti con controllo `GenericResult !== 'ko'` + `Errors: >0`
 */
export class ZucchettiBoClientV36 {
  private cachedTokens = new Map<string, { token: string; expiry: number }>();
  private readonly TOKEN_TTL_MS = 4 * 60 * 1000;

  private buildTokenCacheKey(baseUrl: string, company: string, instance: string): string {
    return `${baseUrl}::${company}::${instance}`;
  }

  /**
   * Acquisisce un token `Soapserv` su `/ahrweb/api/getToken` (o `/ahrweb_test/api/getToken`).
   * NOTA: Non inviare mai richieste token se `!isListiniErpWriteEnabled()` quando invocato da `postBusinessObject`.
   */
  async getToken(options?: {
    company?: string;
    useSandboxTest?: boolean;
    baseUrl?: string;
    instance?: string;
    forceRefresh?: boolean;
  }): Promise<string> {
    const targetCompany = (
      options?.company ||
      process.env.ZUCCHETTI_SP_COMPANY ||
      env.ZUCCHETTI_SP_COMPANY ||
      'A0002'
    ).trim();
    const instance = (options?.instance || 'SERVLET').trim();
    const baseUrl = resolveZucchettiBaseUrl({
      baseUrl: options?.baseUrl,
      useSandboxTest: options?.useSandboxTest,
    });

    if (!baseUrl) {
      throw new Error('[ZucchettiBoV36] ZUCCHETTI_BASE_URL non configurato');
    }

    const cacheKey = this.buildTokenCacheKey(baseUrl, targetCompany, instance);
    const cached = this.cachedTokens.get(cacheKey);
    if (!options?.forceRefresh && cached && Date.now() < cached.expiry) {
      return cached.token;
    }

    const username = (process.env.ZUCCHETTI_USERNAME ?? env.ZUCCHETTI_USERNAME ?? '').trim();
    const password = (process.env.ZUCCHETTI_PASSWORD ?? env.ZUCCHETTI_PASSWORD ?? '').trim();

    const url = `${baseUrl}/api/getToken`;
    const formData = new URLSearchParams();
    formData.set('username', username);
    formData.set('password', password);
    formData.set('company', targetCompany);
    formData.set('instance', instance);

    const response = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formData.toString(),
    });

    const responseText = await response.text();
    if (!response.ok) {
      logger.error(
        { status: response.status, body: responseText, company: targetCompany, url },
        '[ZucchettiBoV36] Errore HTTP getToken'
      );
      throw new Error(`[ZucchettiBoV36] Errore getToken HTTP ${response.status}: ${responseText}`);
    }

    let token = '';
    try {
      const json = JSON.parse(responseText) as {
        responseStatus?: { message?: string };
        responseData?: { result?: string };
      };
      if (json.responseStatus?.message?.toLowerCase() === 'ok' && json.responseData?.result) {
        token = json.responseData.result.trim();
      } else {
        throw new Error(`Risposta getToken non valida: ${responseText}`);
      }
    } catch (err) {
      if (responseText && !responseText.trim().startsWith('{')) {
        token = responseText.trim();
      } else {
        throw err;
      }
    }

    if (!token) {
      throw new Error('[ZucchettiBoV36] Token vuoto restituito da Zucchetti getToken');
    }

    this.cachedTokens.set(cacheKey, {
      token,
      expiry: Date.now() + this.TOKEN_TTL_MS,
    });

    return token;
  }

  /**
   * Rilascia esplicitamente il token su `/api/releaseToken` (Header `authorization: <token>`).
   */
  async releaseToken(options?: {
    company?: string;
    useSandboxTest?: boolean;
    baseUrl?: string;
    instance?: string;
    token?: string;
  }): Promise<void> {
    const targetCompany = (
      options?.company ||
      process.env.ZUCCHETTI_SP_COMPANY ||
      env.ZUCCHETTI_SP_COMPANY ||
      'A0002'
    ).trim();
    const instance = (options?.instance || 'SERVLET').trim();
    const baseUrl = resolveZucchettiBaseUrl({
      baseUrl: options?.baseUrl,
      useSandboxTest: options?.useSandboxTest,
    });
    const cacheKey = this.buildTokenCacheKey(baseUrl, targetCompany, instance);
    const tokenToRelease = options?.token || this.cachedTokens.get(cacheKey)?.token;

    if ((!isListiniErpWriteEnabled() && !options?.token) || !tokenToRelease || !baseUrl) {
      this.cachedTokens.delete(cacheKey);
      return;
    }

    try {
      await fetchWithRetry(`${baseUrl}/api/releaseToken`, {
        method: 'POST',
        headers: {
          authorization: tokenToRelease,
        },
      });
    } catch (err) {
      logger.warn({ error: err, company: targetCompany }, '[ZucchettiBoV36] Errore non bloccante in releaseToken');
    } finally {
      this.cachedTokens.delete(cacheKey);
    }
  }

  /**
   * Metodo core di invio POST verso `/ahrweb/api/<applicationId>/<BO>` (o `/ahrweb_test/api/<applicationId>/<BO>`).
   *
   * SICUREZZA CRITICA (`AGENTS.md` Regola 3 + Isolamento Switch V1->V2):
   * Verifica SEMPRE `isListiniErpWriteEnabled()` (`ENABLE_GLOBAL_WRITES && ENABLE_LISTINI_ERP_WRITES`).
   * Se non sono ENTRAMBE `true`, NON effettua alcuna chiamata di rete, logga `[DRY-RUN ZUCCHETTI V3.6]`
   * e restituisce `{ ok: true, dryRun: true, boName, xmlPayload, simulatedAt, ... }`.
   */
  async postBusinessObject(
    boName: ZucchettiBoName | string,
    xmlPayload: string,
    options?: ZucchettiBoCallOptions
  ): Promise<ZucchettiBoCallResult> {
    const normalizedBo = String(boName || '').trim().toUpperCase();
    if (!normalizedBo) {
      throw new Error('[ZucchettiBoV36] Nome Business Object mancante');
    }
    if (!xmlPayload || !xmlPayload.trim()) {
      throw new Error(`[ZucchettiBoV36] Payload XML vuoto per ${normalizedBo}`);
    }

    // 1. Blocco HARD anti-ADHOC_SALDI su magazzino fiscale PR (anche in Dry-Run!)
    if (normalizedBo === 'ADHOC_SALDI') {
      assertAdhocSaldiPayloadSafe(xmlPayload);
    }

    const targetCompany = (
      options?.company ||
      process.env.ZUCCHETTI_SP_COMPANY ||
      env.ZUCCHETTI_SP_COMPANY ||
      'A0002'
    ).trim();
    const applicationId = resolveZucchettiApplicationId(targetCompany, options?.applicationId);
    const baseUrl = resolveZucchettiBaseUrl({
      baseUrl: options?.baseUrl,
      useSandboxTest: options?.useSandboxTest,
    });
    const endpointUrl = `${baseUrl || 'https://infinity.immobiliareizzo.com/ahrweb'}/api/${applicationId}/${normalizedBo}`;

    // 2. DOPPIA GUARDIA FERREA (!env.ENABLE_GLOBAL_WRITES || !env.ENABLE_LISTINI_ERP_WRITES)
    if (!isListiniErpWriteEnabled()) {
      const simulatedAt = new Date().toISOString();
      const globalWritesState =
        process.env.ENABLE_GLOBAL_WRITES !== undefined
          ? process.env.ENABLE_GLOBAL_WRITES
          : String(Boolean(env.ENABLE_GLOBAL_WRITES));
      const listiniWritesState =
        process.env.ENABLE_LISTINI_ERP_WRITES !== undefined
          ? process.env.ENABLE_LISTINI_ERP_WRITES
          : String(Boolean(env.ENABLE_LISTINI_ERP_WRITES));

      logger.info(
        {
          category: 'worker-zucchetti-listini',
          boName: normalizedBo,
          company: targetCompany,
          applicationId,
          useSandboxTest: Boolean(options?.useSandboxTest),
          endpointUrl,
          simulatedAt,
          enableGlobalWrites: globalWritesState,
          enableListiniErpWrites: listiniWritesState,
          xmlPayload,
        },
        `[DRY-RUN ZUCCHETTI V3.6] POST ${normalizedBo} (${targetCompany}/${applicationId}) intercettato: ENABLE_GLOBAL_WRITES=${globalWritesState}, ENABLE_LISTINI_ERP_WRITES=${listiniWritesState} (richiesti entrambi true)`
      );

      return {
        ok: true,
        dryRun: true,
        boName: normalizedBo,
        xmlPayload,
        simulatedAt,
        company: targetCompany,
        applicationId,
        endpointUrl,
        decodedLog: `[DRY-RUN ZUCCHETTI V3.6] Scrittura simulata il ${simulatedAt} (ENABLE_GLOBAL_WRITES=${globalWritesState}, ENABLE_LISTINI_ERP_WRITES=${listiniWritesState})`,
        errorsCount: 0,
      };
    }

    // 3. Esecuzione reale (solo quando ENTRAMBE ENABLE_GLOBAL_WRITES && ENABLE_LISTINI_ERP_WRITES sono true)
    const instance = options?.instance || 'SERVLET';
    let token =
      options?.token ||
      (await this.getToken({
        company: targetCompany,
        useSandboxTest: options?.useSandboxTest,
        baseUrl: options?.baseUrl,
        instance,
      }));

    try {
      const formData = new URLSearchParams();
      formData.set('data', xmlPayload);

      let response = await fetchWithRetry(endpointUrl, {
        method: 'POST',
        headers: {
          authorization: token,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: formData.toString(),
      });

      // Se il token cachato fosse scaduto lato Zucchetti (401/403) e non era fornito dall'esterno, rinnova 1 volta
      if ((response.status === 401 || response.status === 403) && !options?.token) {
        logger.warn(
          { status: response.status, boName: normalizedBo, company: targetCompany },
          '[ZucchettiBoV36] Token rifiutato (401/403), rinnovo token e riprovo...'
        );
        token = await this.getToken({
          company: targetCompany,
          useSandboxTest: options?.useSandboxTest,
          baseUrl: options?.baseUrl,
          instance,
          forceRefresh: true,
        });
        response = await fetchWithRetry(endpointUrl, {
          method: 'POST',
          headers: {
            authorization: token,
            'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          },
          body: formData.toString(),
        });
      }

      const rawText = await response.text();
      let parsedRaw: unknown = rawText;
      try {
        parsedRaw = JSON.parse(rawText);
      } catch {
        parsedRaw = rawText;
      }

      if (!response.ok) {
        const failResult: ZucchettiBoCallResult = {
          ok: false,
          dryRun: false,
          boName: normalizedBo,
          xmlPayload,
          company: targetCompany,
          applicationId,
          endpointUrl,
          httpStatus: response.status,
          rawResponse: parsedRaw,
          errorMessage: `HTTP ${response.status} da Zucchetti ${normalizedBo}: ${rawText.substring(0, 500)}`,
        };
        logger.error(
          { boName: normalizedBo, status: response.status, body: rawText },
          `[ZucchettiBoV36] Errore HTTP su ${normalizedBo}`
        );
        if (options?.throwOnError) {
          throw new ZucchettiBoError(failResult.errorMessage!, normalizedBo, failResult);
        }
        return failResult;
      }

      const decoded = decodeZucchettiBoResponse(
        typeof parsedRaw === 'object' && parsedRaw !== null
          ? (parsedRaw as Record<string, unknown>)
          : rawText
      );

      const callResult: ZucchettiBoCallResult = {
        ok: decoded.ok,
        dryRun: false,
        boName: normalizedBo,
        xmlPayload,
        company: targetCompany,
        applicationId,
        endpointUrl,
        httpStatus: response.status,
        rawResponse: parsedRaw,
        decodedLog: decoded.decodedLog,
        genericResult: decoded.genericResult,
        errorsCount: decoded.errorsCount,
        entitiesProcessed: decoded.entitiesProcessed,
        errorMessage: decoded.errorMessage,
      };

      if (!decoded.ok) {
        logger.error(
          {
            boName: normalizedBo,
            company: targetCompany,
            genericResult: decoded.genericResult,
            errorsCount: decoded.errorsCount,
            errorMessage: decoded.errorMessage,
            decodedLog: decoded.decodedLog,
          },
          `[ZucchettiBoV36] Errore logico/silenzioso restituito da ${normalizedBo}`
        );
        if (options?.throwOnError) {
          throw new ZucchettiBoError(
            decoded.errorMessage || `Errore Zucchetti ${normalizedBo}`,
            normalizedBo,
            callResult
          );
        }
      } else {
        logger.info(
          {
            boName: normalizedBo,
            company: targetCompany,
            applicationId,
            entitiesProcessed: decoded.entitiesProcessed,
          },
          `[ZucchettiBoV36] ${normalizedBo} completato con successo`
        );
      }

      return callResult;
    } finally {
      if (options?.releaseTokenAfter && !options?.token) {
        await this.releaseToken({
          company: targetCompany,
          useSandboxTest: options?.useSandboxTest,
          baseUrl: options?.baseUrl,
          instance,
        });
      }
    }
  }

  /** Invio tipizzato per `ADHOC_PREZZI` (Novità V3.6 sez. 1.2.8) */
  async postAdhocPrezzi(
    xmlPayload: string,
    options?: ZucchettiBoCallOptions
  ): Promise<ZucchettiBoCallResult> {
    return this.postBusinessObject('ADHOC_PREZZI', xmlPayload, options);
  }

  /** Invio tipizzato per `ADHOC_DOCUMENTI_LOGISTICA` (Movimenti manuali CAR / CRELM sez. 1.2.7) */
  async postAdhocDocumentiLogistica(
    xmlPayload: string,
    options?: ZucchettiBoCallOptions
  ): Promise<ZucchettiBoCallResult> {
    return this.postBusinessObject('ADHOC_DOCUMENTI_LOGISTICA', xmlPayload, options);
  }

  /** Invio tipizzato per `ADHOC_ARTICOLI` (es. allineamento ARCODRIC / anagrafica sez. 1.2.3) */
  async postAdhocArticoli(
    xmlPayload: string,
    options?: ZucchettiBoCallOptions
  ): Promise<ZucchettiBoCallResult> {
    return this.postBusinessObject('ADHOC_ARTICOLI', xmlPayload, options);
  }

  /**
   * Invio tipizzato per `ADHOC_SALDI` (SOLO magazzini non fiscali dropshipping es. EK).
   * Lancia immediatamente Error se `warehouse === 'PR'` o se l'XML contiene `SLCODMAG_K="PR"`.
   */
  async postAdhocSaldi(
    xmlPayload: string,
    warehouse: string,
    options?: ZucchettiBoCallOptions
  ): Promise<ZucchettiBoCallResult> {
    assertAdhocSaldiPayloadSafe(xmlPayload, warehouse);
    return this.postBusinessObject('ADHOC_SALDI', xmlPayload, options);
  }
}

export const zucchettiBoClientV36 = new ZucchettiBoClientV36();
