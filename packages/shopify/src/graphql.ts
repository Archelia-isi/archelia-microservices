import { getShopifyClient } from './client.js';
import { env, log } from '@archelia/core';

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message: string; extensions?: any }>;
  extensions?: {
    cost?: {
      requestedQueryCost?: number;
      actualQueryCost?: number;
      throttleStatus?: {
        maximumAvailable?: number;
        currentlyAvailable?: number;
        restoreRate?: number;
      };
    };
  };
}

/**
 * Configurazione retry per risposte transitorie/non-JSON (HTML 429/5xx/manutenzione Shopify o proxy).
 * Esportata per consentire ai test di azzerare i tempi di attesa.
 */
export const shopifyGraphQLRetryConfig = {
  maxAttempts: 5,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
};

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
// Per le mutation si ritenta solo quando Shopify non può aver applicato la scrittura (429/503).
const SAFE_MUTATION_RETRY_STATUSES = new Set([429, 503]);

function computeTransientDelayMs(retryAfterHeader: string | null, transientAttempt: number): number {
  const { baseDelayMs, maxDelayMs } = shopifyGraphQLRetryConfig;
  const retryAfterSec = retryAfterHeader ? parseFloat(retryAfterHeader) : NaN;
  if (Number.isFinite(retryAfterSec) && retryAfterSec >= 0) {
    return Math.min(maxDelayMs, Math.max(baseDelayMs, Math.ceil(retryAfterSec * 1000)));
  }
  const exp = baseDelayMs * Math.pow(2, transientAttempt - 1);
  const jitter = Math.floor(Math.random() * Math.max(1, baseDelayMs / 2));
  return Math.min(maxDelayMs, exp + jitter);
}

export async function shopifyGraphQL<T>(
  query: string,
  variables?: Record<string, unknown>,
  storeType: string = 'RETAIL',
  attempt: number = 1,
  transientAttempt: number = 1
): Promise<T> {
  const isMutation = query.trim().toLowerCase().startsWith('mutation');
  if (isMutation && !env.ENABLE_GLOBAL_WRITES) {
    log.warn('🛡️ [SHOPIFY SDK] Mutation bloccata da regola di sicurezza globale (ENABLE_GLOBAL_WRITES=false).', { module: 'shopify-sdk' });
    // Ritorniamo un mock o solleviamo un errore. Meglio simulare successo per non far crashare i worker.
    return {} as T;
  }

  const client = getShopifyClient(storeType);
  const response = await client.fetch('/graphql.json', {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
  });

  // Leggiamo sempre il testo: Shopify/proxy possono rispondere HTML (429/5xx/manutenzione) invece di JSON.
  const rawBody = await response.text();
  let parsed: GraphQLResponse<T> | undefined;
  try {
    parsed = JSON.parse(rawBody) as GraphQLResponse<T>;
  } catch {
    parsed = undefined;
  }

  // Query: ritenta su status transitori o corpo non-JSON. Mutation: solo 429/503 (scrittura certamente non applicata).
  const shouldRetry = isMutation
    ? SAFE_MUTATION_RETRY_STATUSES.has(response.status)
    : TRANSIENT_STATUSES.has(response.status) || parsed === undefined;
  if (shouldRetry) {
    if (transientAttempt < shopifyGraphQLRetryConfig.maxAttempts) {
      const waitMs = computeTransientDelayMs(response.headers.get('Retry-After'), transientAttempt);
      log.warn(
        `Shopify GraphQL risposta transitoria/non-JSON (HTTP ${response.status}, tentativo ${transientAttempt}/${shopifyGraphQLRetryConfig.maxAttempts}). Nuovo tentativo tra ${waitMs}ms...`,
        { module: 'shopify-sdk' }
      );
      await shopifyGraphQLRetryConfig.sleep(waitMs);
      return shopifyGraphQL<T>(query, variables, storeType, attempt, transientAttempt + 1);
    }
  }

  if (parsed === undefined) {
    const snippet = rawBody.replace(/\s+/g, ' ').slice(0, 200);
    throw new Error(
      `Shopify GraphQL: risposta non-JSON (HTTP ${response.status}) dopo ${transientAttempt} tentativi: ${snippet || '<corpo vuoto>'}`
    );
  }

  const json = parsed;
  const throttle = json.extensions?.cost?.throttleStatus;

  if (json.errors && json.errors.length > 0) {
    const isThrottled = json.errors.some(e => e.message === 'Throttled' || e.extensions?.code === 'THROTTLED');
    if (isThrottled && attempt <= 10) {
      const restoreRate = throttle?.restoreRate && throttle.restoreRate > 0 ? throttle.restoreRate : 50;
      const needed = Math.max(300 - (throttle?.currentlyAvailable ?? 0), 150);
      const waitMs = Math.min(15000, Math.max(2000, Math.ceil((needed / restoreRate) * 1000) + 500));
      log.warn(`Shopify GraphQL Rate Limit (Throttled, tentativo ${attempt}/10). Attesa di ${waitMs}ms...`, { module: 'shopify-sdk' });
      await new Promise(resolve => setTimeout(resolve, waitMs));
      return shopifyGraphQL<T>(query, variables, storeType, attempt + 1);
    }
    throw new Error(`Shopify GraphQL Error: ${json.errors.map(e => e.message).join(', ')}`);
  }

  if (!json.data) {
    throw new Error('Shopify GraphQL response missing data field');
  }

  // Pacing proattivo se il bucket scende sotto 280 punti per evitare errori THROTTLED nei batch massivi
  if (throttle && typeof throttle.currentlyAvailable === 'number' && throttle.currentlyAvailable < 280) {
    const restoreRate = throttle.restoreRate && throttle.restoreRate > 0 ? throttle.restoreRate : 50;
    const deficit = 320 - throttle.currentlyAvailable;
    const paceMs = Math.min(6000, Math.max(250, Math.ceil((deficit / restoreRate) * 1000)));
    await new Promise(resolve => setTimeout(resolve, paceMs));
  }

  return json.data;
}
