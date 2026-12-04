import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import jwt from 'jsonwebtoken';
import { env } from '@archelia/core';
import { authRoutes } from '../routes/auth.js';
import { adminSettingsRoutes } from '../routes/admin/settings.js';
import infinityRoutes from '../routes/admin/infinity.js';
import { marketingRoutes } from '../routes/admin/marketing.js';
import { adminDesktopRoutes } from '../routes/admin/desktop.js';

describe('P0-07 / P0-09 api-gateway admin auth', () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  after(async () => {
    await app.close();
  });

  it('rimuove /api/auth/debug-db e protegge i moduli admin legacy con requireAdmin', async () => {
    await app.register(authRoutes);
    await app.register(adminSettingsRoutes, { prefix: '/api/admin' });
    await app.register(infinityRoutes, { prefix: '/api/admin/infinity' });
    await app.register(marketingRoutes);
    await app.register(adminDesktopRoutes);
    await app.ready();

    const debugDb = await app.inject({ method: 'GET', url: '/api/auth/debug-db' });
    assert.equal(debugDb.statusCode, 404);

    const protectedCalls: Array<{ method: 'GET' | 'POST'; url: string }> = [
      { method: 'GET', url: '/api/admin/settings' },
      { method: 'POST', url: '/api/admin/settings' },
      { method: 'GET', url: '/api/admin/infinity/status' },
      { method: 'POST', url: '/api/admin/infinity/sync-now' },
      { method: 'GET', url: '/api/v1/admin/marketing/jobs' },
      { method: 'GET', url: '/api/v1/admin/marketing/config' },
      { method: 'POST', url: '/api/admin/desktop/upload' },
    ];

    for (const call of protectedCalls) {
      const noToken = await app.inject({ method: call.method, url: call.url });
      assert.equal(noToken.statusCode, 401, `${call.method} ${call.url} senza token deve dare 401`);
    }

    const viewerToken = jwt.sign({ userId: 'u1', username: 'viewer', role: 'VIEWER' }, env.JWT_SECRET || 'secret-key-super-sicura-1234');
    for (const call of protectedCalls) {
      const res = await app.inject({ method: call.method, url: call.url, headers: { authorization: `Bearer ${viewerToken}` } });
      assert.equal(res.statusCode, 403, `${call.method} ${call.url} con ruolo non admin deve dare 403`);
    }

    const forged = jwt.sign({ userId: 'x', username: 'x', role: 'MASTER' }, 'wrong-secret');
    const forgedRes = await app.inject({ method: 'GET', url: '/api/admin/settings', headers: { authorization: `Bearer ${forged}` } });
    assert.equal(forgedRes.statusCode, 401);
  });
});
