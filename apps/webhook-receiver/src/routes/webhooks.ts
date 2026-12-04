import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import { env, log } from '@archelia/core';
import {
  shopifyProductsQueue,
  shopifyOrdersQueue,
  shopifyCustomersQueue,
  shopifyTrackingQueue,
  shopifyPromoQueue,
} from '@archelia/core';

/**
 * Accoda un job `SYNC_AUTO_PROMO_STATE` con debounce a bucket di 5 secondi (`delay: 5000`),
 * replicando in chiave distribuita BullMQ il comportamento `scheduleAutoPromoSync()` (5s) di V1:
 * - Eventi multipli nello stesso bucket di 5s condividono lo stesso `jobId` (coalescenza automatica);
 * - Un ordine che arriva mentre un sync precedente è già `active` cade in un nuovo bucket e schedula un follow-up 5s dopo.
 */
export async function enqueueDebouncedAutoPromoSync(trigger: string): Promise<void> {
  const bucket = Math.floor(Date.now() / 5000);
  const jobId = `auto-promo-sync-${bucket}`;
  try {
    await shopifyPromoQueue.add(
      'SYNC_AUTO_PROMO_STATE',
      { trigger, requestedAt: new Date().toISOString() },
      {
        delay: 5000,
        jobId,
        removeOnComplete: true,
        removeOnFail: 100,
      }
    );
  } catch (err: any) {
    log.warn(
      `Impossibile accodare SYNC_AUTO_PROMO_STATE (${trigger}): ${err?.message || String(err)}`,
      { module: 'webhook-receiver' }
    );
  }
}

const BROWSER_SPY_NAMES = ['custom_cart_spy', 'custom_browse_spy', 'analytics_spy'] as const;
type BrowserSpyName = (typeof BROWSER_SPY_NAMES)[number];

const BROWSER_SPY_PATH_REGEX =
  /^(?:\/(?:apps|a|community|tools)\/[^/]+)?(?:\/api\/webhooks\/shopify)?\/(custom_cart_spy|custom_browse_spy|analytics_spy)$/i;

export function getCleanPathname(rawUrl: string): string {
  const withoutQuery = (rawUrl || '').split('?')[0] || '';
  const trimmed = withoutQuery.replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : '/';
}

/**
 * P0-06: decodifica percent-encoding del pathname (es. `/api/webhooks/%73hopify/...`) come fa il router Fastify.
 * Restituisce `null` se la sequenza è malformata (URIError) → la richiesta va rifiutata con 400.
 */
export function decodePathnameStrict(rawUrl: string): string | null {
  try {
    return getCleanPathname(decodeURIComponent(getCleanPathname(rawUrl)));
  } catch {
    return null;
  }
}

/**
 * P0-06: decide (fail-closed) se una richiesta del plugin webhook è esente da HMAC.
 * Sono esenti SOLO i 3 browser spy. Se Fastify espone il pattern della rotta risolta (`routeOptions.url`,
 * non controllabile dal client) si usa quello; altrimenti si usa il pathname decodificato.
 */
export function isHmacExemptRequest(routeUrl: string | undefined | null, rawUrl: string): boolean {
  const decoded = decodePathnameStrict(rawUrl);
  if (decoded === null) return false;
  if (routeUrl) return isBrowserSpyPath(routeUrl);
  return isBrowserSpyPath(decoded);
}

/**
 * Riconosce i 3 endpoint browser spy (chiamati via fetch/sendBeacon dal tema Shopify senza HMAC),
 * inclusi eventuali prefissi App Proxy (/apps/:subpath/..., /a/:subpath/..., ecc.) e query string.
 */
export function isBrowserSpyPath(rawUrl: string): boolean {
  const pathname = getCleanPathname(rawUrl);
  if (
    pathname === '/custom_cart_spy' ||
    pathname === '/custom_browse_spy' ||
    pathname === '/analytics_spy'
  ) {
    return false;
  }
  return BROWSER_SPY_PATH_REGEX.test(pathname);
}

function getHeaderString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || '';
  return typeof value === 'string' ? value : '';
}

function parseSpyBody(request: FastifyRequest): Record<string, any> {
  const candidates = [request.body, (request as any).rawBody];
  for (const raw of candidates) {
    if (!raw) continue;
    if (typeof raw === 'object' && !Buffer.isBuffer(raw)) {
      return raw as Record<string, any>;
    }
    const str = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : '';
    if (str.trim().length > 0) {
      try {
        const parsed = JSON.parse(str);
        if (parsed && typeof parsed === 'object') {
          return parsed as Record<string, any>;
        }
      } catch {
        // Ignora e prova candidato successivo
      }
    }
  }
  return {};
}

function extractClientIp(request: FastifyRequest): string {
  const forwarded = getHeaderString(request.headers['x-forwarded-for']);
  if (forwarded) {
    const firstIp = forwarded.split(',')[0]?.trim();
    if (firstIp) return firstIp;
  }
  const realIp = getHeaderString(request.headers['x-real-ip']).trim();
  if (realIp) return realIp;
  return request.ip || request.socket?.remoteAddress || '';
}

/**
 * Utility Dual-Secret per validare HMAC di Shopify:
 * - Webhook Admin UI (Settings -> Notifications): firmati con `SHOPIFY_WEBHOOK_SECRET`
 * - Webhook OAuth App (`carts/update`, `carts/create`): firmati con `SHOPIFY_CLIENT_SECRET`
 * Accetta la richiesta se combacia in tempo costante (`crypto.timingSafeEqual`) con almeno uno dei due.
 */
export function verifyShopifyWebhook(request: FastifyRequest): boolean {
  const hmacHeader = getHeaderString(request.headers['x-shopify-hmac-sha256']).trim();
  const rawBody = (request as any).rawBody; // Aggiunto da fastify-raw-body

  const secrets = Array.from(
    new Set(
      [
        env.SHOPIFY_WEBHOOK_SECRET,
        env.SHOPIFY_CLIENT_SECRET,
        process.env.SHOPIFY_WEBHOOK_SECRET,
        process.env.SHOPIFY_CLIENT_SECRET,
      ]
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter((s) => s.length > 0)
    )
  );

  const hasRawBody = typeof rawBody === 'string' || Buffer.isBuffer(rawBody);

  if (!hmacHeader || !hasRawBody || secrets.length === 0) {
    log.warn('HMAC header, rawBody, or secret missing', { module: 'webhook-receiver' });
    return false;
  }

  const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const providedHmacBuf = Buffer.from(hmacHeader, 'utf8');

  for (const secret of secrets) {
    const generatedHash = crypto.createHmac('sha256', secret).update(bodyBuffer).digest('base64');
    const expectedHmacBuf = Buffer.from(generatedHash, 'utf8');

    if (
      expectedHmacBuf.length === providedHmacBuf.length &&
      crypto.timingSafeEqual(expectedHmacBuf, providedHmacBuf)
    ) {
      return true;
    }
  }

  return false;
}

function buildBrowserSpyRoutes(spyName: BrowserSpyName): string[] {
  return [
    `/api/webhooks/shopify/${spyName}`,
    `/apps/archelia/api/webhooks/shopify/${spyName}`,
    `/apps/:subpath/api/webhooks/shopify/${spyName}`,
    `/a/:subpath/api/webhooks/shopify/${spyName}`,
    `/community/:subpath/api/webhooks/shopify/${spyName}`,
    `/tools/:subpath/api/webhooks/shopify/${spyName}`,
    `/apps/archelia/${spyName}`,
    `/apps/:subpath/${spyName}`,
    `/a/:subpath/${spyName}`,
    `/community/:subpath/${spyName}`,
    `/tools/:subpath/${spyName}`,
  ];
}

export async function shopifyWebhooksRoutes(app: FastifyInstance) {
  // Hook FAIL-CLOSED per TUTTE le rotte di questo plugin (incapsulato): HMAC obbligatorio salvo i 3 browser spy.
  // P0-06: il router Fastify decodifica il percent-encoding (`%73hopify` -> `shopify`) mentre `request.url` resta grezzo,
  // quindi non si usa più un controllo `startsWith('/api/webhooks/shopify')` (fail-open) sull'URL raw.
  app.addHook('preHandler', async (request, reply) => {
    const decodedPathname = decodePathnameStrict(request.url);
    if (decodedPathname === null) {
      return reply.status(400).send({ error: 'Malformed URL' });
    }

    const routeUrl = (request as any).routeOptions?.url ?? (request as any).routerPath;
    if (isHmacExemptRequest(routeUrl, request.url)) {
      return;
    }

    if (!verifyShopifyWebhook(request)) {
      log.warn('Unauthorized Shopify Webhook request', {
        url: request.url,
        module: 'webhook-receiver',
      });
      return reply.status(401).send({ error: 'Unauthorized HMAC' });
    }
  });

  // --- Customers ---
  app.post('/api/webhooks/shopify/customers/create', async (request, reply) => {
    await shopifyCustomersQueue.add('customer-create', request.body);
    return reply.status(200).send({ success: true });
  });

  app.post('/api/webhooks/shopify/customers/update', async (request, reply) => {
    await shopifyCustomersQueue.add('customer-update', request.body);
    return reply.status(200).send({ success: true });
  });

  // --- Metaobjects (General purpose updates + Hard Delete sconti/lock) ---
  app.post('/api/webhooks/shopify/metaobject-update', async (request, reply) => {
    const topic = getHeaderString(request.headers['x-shopify-topic']);
    await Promise.all([
      shopifyTrackingQueue.add('metaobject-update', {
        topic,
        payload: request.body,
      }),
      enqueueDebouncedAutoPromoSync(`metaobject-update:${topic || 'unknown'}`),
    ]);
    return reply.status(200).send({ success: true });
  });

  // --- Orders (create + paid alias con deduplica su shopifyOrderId nel worker + chiusura Flash Deal istantanea + risoluzione carrelli marketing) ---
  app.post('/api/webhooks/shopify/orders/create', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, any>;
    const orderId = body?.id ? String(body.id) : undefined;
    await Promise.all([
      shopifyOrdersQueue.add('order-create', request.body),
      shopifyTrackingQueue.add('order-completed', request.body, {
        ...(orderId ? { jobId: `order-completed-${orderId}` } : {}),
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
      enqueueDebouncedAutoPromoSync('orders/create'),
    ]);
    return reply.status(200).send({ success: true });
  });

  app.post('/api/webhooks/shopify/orders/paid', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, any>;
    const orderId = body?.id ? String(body.id) : undefined;
    await Promise.all([
      shopifyOrdersQueue.add('order-paid', request.body),
      shopifyTrackingQueue.add('order-completed', request.body, {
        ...(orderId ? { jobId: `order-completed-${orderId}` } : {}),
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
      enqueueDebouncedAutoPromoSync('orders/paid'),
    ]);
    return reply.status(200).send({ success: true });
  });

  // --- Products ---
  app.post('/api/webhooks/shopify/products/create', async (request, reply) => {
    await shopifyProductsQueue.add('product-create', request.body);
    return reply.status(200).send({ success: true });
  });

  app.post('/api/webhooks/shopify/products/update', async (request, reply) => {
    await shopifyProductsQueue.add('product-update', request.body);
    return reply.status(200).send({ success: true });
  });

  app.post('/api/webhooks/shopify/products/delete', async (request, reply) => {
    await shopifyProductsQueue.add('product-delete', request.body);
    return reply.status(200).send({ success: true });
  });

  // --- Checkouts ---
  app.post('/api/webhooks/shopify/checkouts/create', async (request, reply) => {
    await shopifyTrackingQueue.add('checkout-create', request.body);
    return reply.status(200).send({ success: true });
  });

  app.post('/api/webhooks/shopify/checkouts/update', async (request, reply) => {
    await shopifyTrackingQueue.add('checkout-update', request.body);
    return reply.status(200).send({ success: true });
  });

  // --- Carts (OAuth webhooks carts/update e carts/create registrati su archelia-2.myshopify.com) ---
  const handleNativeCartWebhook = async (request: FastifyRequest, reply: FastifyReply) => {
    await shopifyTrackingQueue.add('cart-update', request.body);
    return reply.status(200).send({ success: true });
  };

  app.post('/api/webhooks/shopify/carts/update', handleNativeCartWebhook);
  app.post('/api/webhooks/shopify/carts/create', handleNativeCartWebhook);

  // --- Spies (Custom browser/theme events — esenti da HMAC + alias App Proxy) ---
  const handleCustomCartSpy = async (request: FastifyRequest, reply: FastifyReply) => {
    const body = parseSpyBody(request);
    await shopifyTrackingQueue.add('custom-cart-spy', body);
    return reply.status(200).send({ success: true });
  };

  const handleCustomBrowseSpy = async (request: FastifyRequest, reply: FastifyReply) => {
    const body = parseSpyBody(request);
    await shopifyTrackingQueue.add('custom-browse-spy', body);
    return reply.status(200).send({ success: true });
  };

  const handleAnalyticsSpy = async (request: FastifyRequest, reply: FastifyReply) => {
    const body = parseSpyBody(request);
    const ip = extractClientIp(request);
    const userAgent = getHeaderString(request.headers['user-agent']);
    const country =
      getHeaderString(request.headers['cf-ipcountry']) ||
      getHeaderString(request.headers['x-country-code']) ||
      getHeaderString(request.headers['x-vercel-ip-country']) ||
      null;
    const city =
      getHeaderString(request.headers['cf-ipcity']) ||
      getHeaderString(request.headers['x-vercel-ip-city']) ||
      null;

    await shopifyTrackingQueue.add('analytics-spy', {
      body,
      ip,
      userAgent,
      country,
      city,
    });
    return reply.status(200).send({ success: true });
  };

  for (const routePath of buildBrowserSpyRoutes('custom_cart_spy')) {
    app.post(routePath, handleCustomCartSpy);
  }
  for (const routePath of buildBrowserSpyRoutes('custom_browse_spy')) {
    app.post(routePath, handleCustomBrowseSpy);
  }
  for (const routePath of buildBrowserSpyRoutes('analytics_spy')) {
    app.post(routePath, handleAnalyticsSpy);
  }
}
