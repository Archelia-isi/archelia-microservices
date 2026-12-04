import fs from 'node:fs';
import path from 'node:path';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { env, isDatabaseSafeToWrite, log } from '@archelia/core';
import { prisma } from '@archelia/database';
import { requireAdmin } from './auth.js';

/**
 * Fallback embedded del Service Worker Archelia Web Push.
 * Garantisce SEMPRE HTTP 200 OK (mai 404) anche nei container Docker multi-stage
 * compilati in `dist/` qualora la cartella `public/` non sia presente sul filesystem.
 */
export const ARCHELIA_SW_JS_FALLBACK = `self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", function (event) {
  if (event.data) {
    try {
      const data = event.data.json();
      const options = {
        body: data.body,
        icon: data.icon || "https://cdn.shopify.com/s/files/1/0815/9985/6966/files/archelia-logo.png",
        image: data.image,
        data: {
          url: data.url || "/"
        },
        requireInteraction: true
      };

      event.waitUntil(
        self.registration.showNotification(data.title || "Archelia", options)
      );
    } catch (e) {
      console.error("Errore parse Push Payload:", e);
    }
  }
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();

  const targetUrl = event.notification.data && event.notification.data.url
    ? event.notification.data.url
    : "/";

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (clientList) {
      for (let i = 0; i < clientList.length; i++) {
        let client = clientList[i];
        if (client.url.includes(targetUrl) && "focus" in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
`;

let cachedServiceWorkerSource: string | null = null;

export function getServiceWorkerSource(): string {
  if (cachedServiceWorkerSource) {
    return cachedServiceWorkerSource;
  }

  const candidatePaths = [
    path.resolve(__dirname, '../../public/archelia-sw.js'),
    path.resolve(__dirname, '../public/archelia-sw.js'),
    path.resolve(process.cwd(), 'public/archelia-sw.js'),
    path.resolve(process.cwd(), 'apps/api-gateway/public/archelia-sw.js'),
  ];

  for (const candidate of candidatePaths) {
    try {
      if (fs.existsSync(candidate)) {
        const content = fs.readFileSync(candidate, 'utf8');
        if (content && content.trim().length > 0) {
          cachedServiceWorkerSource = content;
          return cachedServiceWorkerSource;
        }
      }
    } catch {
      // Fallback silenzioso ai candidati successivi o costante embedded
    }
  }

  cachedServiceWorkerSource = ARCHELIA_SW_JS_FALLBACK;
  return cachedServiceWorkerSource;
}

interface WebPushSubscribeBody {
  deviceId?: string;
  subscription?: {
    endpoint?: string;
    keys?: {
      auth?: string;
      p256dh?: string;
      [key: string]: unknown;
    };
    expirationTime?: number | null;
  };
  customerEmail?: string | null;
}

function parseJsonBodySafe(raw: unknown): WebPushSubscribeBody {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as WebPushSubscribeBody) : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object') {
    return raw as WebPushSubscribeBody;
  }
  return {};
}

const SW_ROUTES = [
  '/archelia-sw.js',
  '/apps/archelia/archelia-sw.js',
  '/apps/:subpath/archelia-sw.js',
  '/a/:subpath/archelia-sw.js',
  '/api/push/archelia-sw.js',
  '/community/:subpath/archelia-sw.js',
  '/tools/:subpath/archelia-sw.js',
] as const;

const SUBSCRIBE_ROUTES = [
  '/api/push/subscribe',
  '/apps/archelia/api/push/subscribe',
  '/apps/:subpath/api/push/subscribe',
  '/a/:subpath/api/push/subscribe',
  '/community/:subpath/api/push/subscribe',
  '/tools/:subpath/api/push/subscribe',
] as const;

const VAPID_PUBLIC_KEY_ROUTES = [
  '/api/push/vapid-public-key',
  '/apps/archelia/api/push/vapid-public-key',
  '/apps/:subpath/api/push/vapid-public-key',
  '/a/:subpath/api/push/vapid-public-key',
  '/community/:subpath/api/push/vapid-public-key',
  '/tools/:subpath/api/push/vapid-public-key',
] as const;

export async function publicWebPushRoutes(app: FastifyInstance) {
  // ─── 1. Service Worker Pubblico (esente da JWT, zero redirect, sempre 200 OK) ───
  const serveServiceWorker = async (_request: FastifyRequest, reply: FastifyReply) => {
    const swContent = getServiceWorkerSource();
    return reply
      .status(200)
      .header('Service-Worker-Allowed', '/')
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Cache-Control', 'no-cache, no-store, must-revalidate')
      .send(swContent);
  };

  for (const routePath of SW_ROUTES) {
    app.get(routePath, serveServiceWorker);
  }

  // ─── 2. Sottoscrizione Web Push Pubblica (Parità 1:1 con V1 pushRoutes.ts) ───
  const handleSubscribe = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const data = parseJsonBodySafe(request.body);
      const deviceId = typeof data.deviceId === 'string' ? data.deviceId.trim() : '';
      const endpoint =
        data.subscription && typeof data.subscription.endpoint === 'string'
          ? data.subscription.endpoint.trim()
          : '';

      if (!deviceId || !data.subscription || !endpoint) {
        return reply.status(400).send({
          success: false,
          error: 'Dati incompleti per la sottoscrizione.',
        });
      }

      const normalizedEmail =
        typeof data.customerEmail === 'string' && data.customerEmail.trim().length > 0
          ? data.customerEmail.trim()
          : null;

      if (!isDatabaseSafeToWrite()) {
        log.info(
          `[PublicWebPush][DRY-RUN] Upsert sottoscrizione push bloccato su DB non-dev (deviceId=${deviceId})`,
          { module: 'api-gateway' }
        );
        return reply.status(200).send({ success: true, dryRun: true });
      }

      await prisma.webPushSubscription.upsert({
        where: { deviceId },
        update: {
          endpoint,
          keys: (data.subscription.keys ?? {}) as any,
          customerEmail: normalizedEmail,
        },
        create: {
          deviceId,
          endpoint,
          keys: (data.subscription.keys ?? {}) as any,
          customerEmail: normalizedEmail,
        },
      });

      return reply.status(200).send({ success: true });
    } catch (err: any) {
      log.error(`[PublicWebPush] Errore Sottoscrizione WebPush: ${err.message}`, {
        error: err,
        module: 'api-gateway',
      });
      return reply.status(500).send({
        success: false,
        error: err.message || 'Errore interno sottoscrizione push',
      });
    }
  };

  for (const routePath of SUBSCRIBE_ROUTES) {
    app.post(routePath, handleSubscribe);
  }

  // ─── 3. VAPID Public Key Pubblica (per PushManager.subscribe nel tema Shopify) ───
  const handleVapidPublicKey = async (_request: FastifyRequest, reply: FastifyReply) => {
    const vapidPublicKey = String(env.VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY || '').trim();
    return reply
      .status(200)
      .header('Cache-Control', 'no-cache, no-store, must-revalidate')
      .send({
        success: true,
        configured: vapidPublicKey.length > 0,
        publicKey: vapidPublicKey,
        vapidPublicKey,
      });
  };

  for (const routePath of VAPID_PUBLIC_KEY_ROUTES) {
    app.get(routePath, handleVapidPublicKey);
  }

  // ─── 4. Diagnostica & Visibilità Admin Web Push (Parità V1 -> V2 protetta da JWT Admin) ───
  app.get(
    '/api/admin/push/diagnostics',
    { preHandler: [requireAdmin] },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const vapidPublicKey = String(env.VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY || '').trim();
      const vapidPrivateKey = String(env.VAPID_PRIVATE_KEY || process.env.VAPID_PRIVATE_KEY || '').trim();
      const vapidOk = vapidPublicKey.length > 0 && vapidPrivateKey.length > 0;
      const geminiOk = Boolean((env.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '').trim());
      const subCount = await prisma.webPushSubscription.count().catch(() => -1);
      const pendingJobs = await prisma.pushJob.count({ where: { status: 'PENDING' } }).catch(() => -1);

      return reply.status(200).send({
        vapidConfigured: vapidOk,
        vapidPublicKey: vapidPublicKey ? `${vapidPublicKey.slice(0, 20)}...` : 'MANCANTE',
        geminiConfigured: geminiOk,
        totalSubscribers: subCount,
        pendingJobs,
        swReady: true,
        status: vapidOk ? '✅ Pronto' : '❌ VAPID Keys mancanti su Railway',
      });
    }
  );

  app.get(
    '/api/admin/push/subscribers',
    { preHandler: [requireAdmin] },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const subs = await prisma.webPushSubscription.findMany({
          orderBy: { createdAt: 'desc' },
          take: 200,
          select: {
            id: true,
            deviceId: true,
            customerEmail: true,
            endpoint: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        return reply.status(200).send({ success: true, count: subs.length, subscribers: subs });
      } catch (e: any) {
        return reply.status(500).send({ success: false, error: e.message });
      }
    }
  );

  app.get(
    '/api/admin/push/jobs/pending',
    { preHandler: [requireAdmin] },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const jobs = await prisma.pushJob.findMany({
          where: { status: 'PENDING' },
          orderBy: { scheduledFor: 'asc' },
          take: 500,
        });
        return reply.status(200).send({ success: true, jobs });
      } catch (e: any) {
        return reply.status(500).send({ success: false, error: e.message });
      }
    }
  );
}
