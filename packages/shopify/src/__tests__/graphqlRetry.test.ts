import { after, describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { logger, redis } from '@archelia/core';
import { shopifyGraphQL, shopifyGraphQLRetryConfig } from '../graphql.js';

// Evita connessioni Redis live dal logger durante gli unit test
const originalRedisPublish = redis.publish.bind(redis);
(redis as any).publish = async () => 0;

process.env.SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN || 'test-token';

const originalFetch = globalThis.fetch;
const sleeps: number[] = [];
shopifyGraphQLRetryConfig.sleep = async (ms: number) => { sleeps.push(ms); };

after(async () => {
  globalThis.fetch = originalFetch;
  (redis as any).publish = originalRedisPublish;
  if (typeof (logger as any).flush === 'function') (logger as any).flush();
  setImmediate(() => {
    const handles: any[] = (process as any)._getActiveHandles?.() ?? [];
    for (const h of handles) if (h && typeof h.unref === 'function') h.unref();
  }).unref();
});

function stubFetch(responses: Array<{ status: number; body: string; headers?: Record<string, string> }>) {
  let calls = 0;
  globalThis.fetch = (async () => {
    const r = responses[Math.min(calls, responses.length - 1)];
    calls++;
    return new Response(r.body, { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return () => calls;
}

const OK = JSON.stringify({ data: { shop: { name: 'x' } } });
const HTML = '<html><head><title>502 Bad Gateway</title></head><body>oops</body></html>';

describe('shopifyGraphQL robustezza risposte non-JSON / transitorie', () => {
  beforeEach(() => { sleeps.length = 0; });

  it('ritenta una query dopo risposta HTML 200 e poi riesce', async () => {
    const calls = stubFetch([{ status: 200, body: HTML }, { status: 200, body: OK }]);
    const data = await shopifyGraphQL<any>('query { shop { name } }');
    assert.equal(data.shop.name, 'x');
    assert.equal(calls(), 2);
    assert.equal(sleeps.length, 1);
  });

  it('ritenta su 503 rispettando Retry-After', async () => {
    const calls = stubFetch([{ status: 503, body: HTML, headers: { 'Retry-After': '4' } }, { status: 200, body: OK }]);
    await shopifyGraphQL<any>('query { shop { name } }');
    assert.equal(calls(), 2);
    assert.equal(sleeps[0], 4000);
  });

  it('dopo il massimo dei tentativi lancia un errore chiaro (non SyntaxError)', async () => {
    const calls = stubFetch([{ status: 502, body: HTML }]);
    await assert.rejects(
      () => shopifyGraphQL<any>('query { shop { name } }'),
      (err: Error) => /risposta non-JSON \(HTTP 502\)/.test(err.message) && !/Unexpected token/.test(err.message)
    );
    assert.equal(calls(), shopifyGraphQLRetryConfig.maxAttempts);
    assert.equal(sleeps.length, shopifyGraphQLRetryConfig.maxAttempts - 1);
  });

  it('backoff esponenziale crescente', async () => {
    stubFetch([{ status: 500, body: HTML }]);
    await assert.rejects(() => shopifyGraphQL<any>('query { a }'));
    assert.ok(sleeps[1] >= sleeps[0] && sleeps[3] > sleeps[0]);
  });

  it('JSON valido con errori GraphQL non viene ritentato come transitorio', async () => {
    const calls = stubFetch([{ status: 200, body: JSON.stringify({ errors: [{ message: 'Field x missing' }] }) }]);
    await assert.rejects(() => shopifyGraphQL<any>('query { x }'), /Shopify GraphQL Error: Field x missing/);
    assert.equal(calls(), 1);
  });
});
