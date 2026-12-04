import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { env, log } from '@archelia/core';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './routes/auth.js';
import { adminPreferencesRoutes } from './routes/admin/preferences.js';
import { adminLogsRoutes } from './routes/admin/logs.js';
import { adminStatsRoutes } from './routes/admin/stats.js';
import { adminSyncRoutes } from './routes/admin/sync.js';
import { adminSuppliersRoutes } from './routes/admin/suppliers.js';
import { adminProductsRoutes } from './routes/admin/products.js';
import { adminOrdersRoutes } from './routes/admin/orders.js';
import { adminCustomersRoutes } from './routes/admin/customers.js';
import { adminSchedulerRoutes, initScheduler } from './routes/admin/scheduler.js';
import { adminSearchRoutes } from './routes/admin/search.js';
import { adminDatabaseRoutes } from './routes/admin/database.js';
import adminPromoRoutes from './routes/admin/promo.js';
import { adminB2BUsersRoutes } from './routes/admin/b2bUsers.js';
import { adminEqualizzatoreRoutes } from './routes/admin/equalizzatore.js';
import { marketingRoutes } from './routes/admin/marketing.js';
import { adminSettingsRoutes } from './routes/admin/settings.js';
import infinityRoutes from './routes/admin/infinity.js';
import imagesRoutes from './routes/admin/images.js';
import { analyticsRoutes } from './routes/admin/analytics.js';
import { adminDesktopRoutes } from './routes/admin/desktop.js';
import { adminCalendarRoutes } from './routes/admin/calendar.js';
import { adminNotesRoutes } from './routes/admin/notes.js';
import { adminAiWidgetsRoutes } from './routes/admin/ai_widgets.js';
import { adminFinanceRoutes } from './routes/admin/finance.js';
import { adminGlobalSearchRoutes } from './routes/admin/globalSearch.js';
import { adminB2BSdrRoutes } from './routes/admin/b2bSdr.js';
import { adminZucchettiListiniRoutes } from './routes/admin/zucchettiListini.js';
import { publicSdrOfferRoutes } from './routes/publicSdrOffer.js';
import { publicWebPushRoutes } from './routes/publicWebPush.js';
export async function buildApp() {
  const app = Fastify({
    logger: false, // We use Pino from @archelia/core
  });

  // Add Zod type provider compilers
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  });

  await app.register(cookie);

  await app.register(multipart, {
    limits: { fileSize: 1024 * 1024 * 1024 }, // 1GB per le app desktop
  });

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(publicSdrOfferRoutes);
  await app.register(publicWebPushRoutes);
  
  // Admin Routes
  await app.register(adminPreferencesRoutes);
  await app.register(adminLogsRoutes);
  await app.register(adminStatsRoutes);
  await app.register(adminSyncRoutes);
  await app.register(adminSuppliersRoutes);
  await app.register(adminProductsRoutes);
  await app.register(adminOrdersRoutes);
  await app.register(adminCustomersRoutes);
  await app.register(adminSchedulerRoutes);
  await app.register(adminSearchRoutes);
  await app.register(adminDatabaseRoutes);
  await app.register(adminPromoRoutes);
  await app.register(adminB2BUsersRoutes, { prefix: '/api/admin' });
  await app.register(adminEqualizzatoreRoutes);
  await app.register(marketingRoutes);
  await app.register(adminSettingsRoutes, { prefix: '/api/admin' });
  await app.register(infinityRoutes, { prefix: '/api/admin/infinity' });
  await app.register(imagesRoutes, { prefix: '/api/admin' });
  await app.register(analyticsRoutes);
  await app.register(adminDesktopRoutes);
  await app.register(adminCalendarRoutes);
  await app.register(adminNotesRoutes);
  await app.register(adminAiWidgetsRoutes);
  await app.register(adminFinanceRoutes);
  await app.register(adminGlobalSearchRoutes);
  await app.register(adminB2BSdrRoutes);
  await app.register(adminZucchettiListiniRoutes);

  return app;
}

async function start() {
  try {
    const app = await buildApp();
    const port = env.PORT ? Number(env.PORT) : 3000;

    await app.listen({
      port,
      host: '0.0.0.0',
    });

    log.info(`🚀 API Gateway avviato su porta ${port}`, { module: 'api-gateway' });

    // Sincronizza i cron jobs dal database a BullMQ (Redis) all'avvio
    await initScheduler();
  } catch (error) {
    log.fatal('Errore fatale durante avvio API Gateway', { error, module: 'api-gateway' });
    process.exit(1);
  }
}

if (process.env.ARCHELIA_SKIP_AUTO_LISTEN !== 'true' && process.env.VITEST !== 'true') {
  start();
}
// force deploy
