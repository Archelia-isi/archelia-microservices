import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import rawBody from 'fastify-raw-body';
import {
  decodePathnameStrict,
  isHmacExemptRequest,
  isBrowserSpyPath,
  shopifyWebhooksRoutes,
} from '../routes/webhooks.js';

process.env.SHOPIFY_WEBHOOK_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || 'test-secret';

describe('P0-06 webhook-receiver HMAC fail-closed', () => {
  it('decodifica il percent-encoding come il router e rifiuta sequenze malformate', () => {
    assert.equal(decodePathnameStrict('/api/webhooks/%73hopify/orders/create?x=1'), '/api/webhooks/shopify/orders/create');
    assert.equal(decodePathnameStrict('/api/webhooks/shopify/orders/%E0%A4%A'), null);
  });

  it('esenta solo i 3 browser spy (anche con route pattern App Proxy) e nient altro', () => {
    assert.equal(isHmacExemptRequest('/apps/:subpath/custom_cart_spy', '/apps/archelia/custom_cart_spy'), true);
    assert.equal(isHmacExemptRequest('/api/webhooks/shopify/analytics_spy', '/api/webhooks/shopify/analytics_spy'), true);
    assert.equal(isHmacExemptRequest('/api/webhooks/shopify/orders/create', '/api/webhooks/%73hopify/orders/create'), false);
    assert.equal(isHmacExemptRequest(undefined, '/api/webhooks/%73hopify/orders/create'), false);
    assert.equal(isHmacExemptRequest('/api/webhooks/shopify/custom_cart_spy', '/x/%E0%A4%A'), false);
    assert.equal(isBrowserSpyPath('/custom_cart_spy'), false);
  });

  const app = Fastify();
  after(async () => {
    await app.close();
  });

  it('POST /api/webhooks/%73hopify/orders/create senza HMAC -> 401 (prima era 200)', async () => {
    await app.register(rawBody as any, { field: 'rawBody', global: true, encoding: 'utf8', runFirst: true });
    await app.register(shopifyWebhooksRoutes);
    await app.ready();

    const encoded = await app.inject({
      method: 'POST',
      url: '/api/webhooks/%73hopify/orders/create',
      payload: { id: 1 },
    });
    assert.equal(encoded.statusCode, 401);

    const plain = await app.inject({ method: 'POST', url: '/api/webhooks/shopify/customers/create', payload: { id: 1 } });
    assert.equal(plain.statusCode, 401);

    const wrongHmac = await app.inject({
      method: 'POST',
      url: '/api/webhooks/shopify/products/delete',
      payload: { id: 1 },
      headers: { 'x-shopify-hmac-sha256': crypto.createHmac('sha256', 'wrong').update('{"id":1}').digest('base64') },
    });
    assert.equal(wrongHmac.statusCode, 401);

    const malformed = await app.inject({ method: 'POST', url: '/api/webhooks/shopify/orders/%E0%A4%A', payload: {} });
    assert.ok([400, 404].includes(malformed.statusCode), `status ${malformed.statusCode}`);
  });
});
