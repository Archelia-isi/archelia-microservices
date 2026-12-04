import Fastify from 'fastify';
import rawBody from 'fastify-raw-body';
import { env, log } from '@archelia/core';
import { shopifyWebhooksRoutes } from './routes/webhooks.js';
import { webPushProxyRoutes } from './routes/webPushProxy.js';

export async function buildApp() {
  const app = Fastify({
    logger: false, // Usiamo Pino da @archelia/core
  });

  // CORS zero-dependency per chiamate browser/tema Shopify (dirette o via App Proxy)
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin || '*';
    reply.header('Access-Control-Allow-Origin', origin);
    reply.header('Vary', 'Origin');
    reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    reply.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Requested-With, X-Shopify-Hmac-Sha256'
    );

    if (request.method === 'OPTIONS') {
      return reply.status(204).send();
    }
  });

  // Questo plugin è fondamentale per validare l'HMAC di Shopify, 
  // perché ci serve il body grezzo prima che venga parsato come JSON
  await app.register(rawBody as any, {
    field: 'rawBody',
    global: true,
    encoding: 'utf8',
    runFirst: true,
  });

  // Service Worker /archelia-sw.js (Service-Worker-Allowed: /) + Sottoscrizioni Web Push V1->V2
  await app.register(webPushProxyRoutes);

  // Registrazione rotte webhooks
  await app.register(shopifyWebhooksRoutes);
  
  // Registrazione rotte app proxy (cart sync in tempo reale + tutti gli alias App Proxy Shopify)
  const { cartSyncRoutes } = await import('./routes/cartSync.js');
  await app.register(cartSyncRoutes);
  await app.register(cartSyncRoutes, { prefix: '/apps/archelia' });
  await app.register(cartSyncRoutes, { prefix: '/apps/:subpath' });
  await app.register(cartSyncRoutes, { prefix: '/a/:subpath' });
  await app.register(cartSyncRoutes, { prefix: '/community/:subpath' });
  await app.register(cartSyncRoutes, { prefix: '/tools/:subpath' });

  // Health check endpoint
  app.get('/health', async () => {
    return { status: 'ok', service: 'webhook-receiver' };
  });

  return app;
}

async function start() {
  try {
    const app = await buildApp();
    const port = env.PORT ? Number(env.PORT) : 3001; // Usiamo 3001 o la var d'ambiente

    await app.listen({
      port,
      host: '0.0.0.0',
    });

    log.info(`🚀 Webhook Receiver avviato su porta ${port}`, { module: 'webhook-receiver' });
  } catch (error) {
    log.fatal('Errore fatale durante avvio Webhook Receiver', { error, module: 'webhook-receiver' });
    process.exit(1);
  }
}

if (process.env.ARCHELIA_SKIP_AUTO_LISTEN !== 'true' && process.env.VITEST !== 'true') {
  start();
}
