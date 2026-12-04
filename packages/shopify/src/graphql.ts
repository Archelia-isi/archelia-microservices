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

export async function shopifyGraphQL<T>(
  query: string,
  variables?: Record<string, unknown>,
  storeType: string = 'RETAIL',
  attempt: number = 1
): Promise<T> {
  if (query.trim().toLowerCase().startsWith('mutation') && !env.ENABLE_GLOBAL_WRITES) {
    log.warn('🛡️ [SHOPIFY SDK] Mutation bloccata da regola di sicurezza globale (ENABLE_GLOBAL_WRITES=false).', { module: 'shopify-sdk' });
    // Ritorniamo un mock o solleviamo un errore. Meglio simulare successo per non far crashare i worker.
    return {} as T;
  }

  const client = getShopifyClient(storeType);
  const response = await client.fetch('/graphql.json', {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
  });

  const json = (await response.json()) as GraphQLResponse<T>;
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
