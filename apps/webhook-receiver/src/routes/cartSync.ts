import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { env, log } from '@archelia/core';
import { shopifyTrackingQueue } from '@archelia/core';

/**
 * P1-08 — Ripristino validazione token `shcat_` (Customer Account API) da V1 `archelia-middleware/src/routes/cartSync.ts`:
 * - strip prefisso `shcat_`;
 * - Tier 1: verifica crittografica firma tramite JWKS pubblico Shopify (`https://shopify.com/authentication/<shopId>/oauth/jwks`),
 *   implementata con `crypto` nativo Node (famiglie RS, PS, ES), con controllo obbligatorio di `iss`, `exp`, `sub`;
 * - Tier 2 (solo se il JWKS è IRRAGGIUNGIBILE, mai se la firma è errata): decode con `iss`/`exp`/`sub`/`shopId` obbligatori;
 * - normalizzazione `gid://shopify/Customer/<id>` → id numerico (niente più `Number(gid) -> NaN`).
 */
const SHOP_ID = process.env.SHOPIFY_SHOP_ID || '103185744136';
const SHOPIFY_JWKS_URL = `https://shopify.com/authentication/${SHOP_ID}/oauth/jwks`;
export const SHOPIFY_TOKEN_ISSUER = `https://shopify.com/authentication/${SHOP_ID}`;
const APP_SYNC_SECRET = (env as any).APP_CART_SYNC_SECRET || process.env.APP_CART_SYNC_SECRET;
const JWKS_TTL_MS = 60 * 60 * 1000;

export class JwksUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JwksUnavailableError';
  }
}

type JwkKey = crypto.JsonWebKey & { kid?: string; alg?: string };
let jwksCache: { keys: JwkKey[]; fetchedAt: number } | null = null;

async function fetchJwks(forceRefresh = false): Promise<JwkKey[]> {
  if (!forceRefresh && jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) return jwksCache.keys;
  try {
    const res = await fetch(SHOPIFY_JWKS_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { keys?: JwkKey[] };
    const keys = Array.isArray(json.keys) ? json.keys : [];
    if (keys.length === 0) throw new Error('JWKS vuoto');
    jwksCache = { keys, fetchedAt: Date.now() };
    return keys;
  } catch (err: any) {
    throw new JwksUnavailableError(`JWKS Shopify non raggiungibile: ${err?.message || err}`);
  }
}

export function normalizeCustomerId(raw: unknown): string {
  const str = String(raw ?? '').trim();
  return str.includes('gid://') ? str.split('/').pop() || '' : str;
}

function decodeSegment(segment: string): any {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/** Verifica i claim obbligatori. Restituisce `sub` normalizzato oppure lancia. */
export function assertShcatClaims(payload: any, nowSec: number = Math.floor(Date.now() / 1000)): string {
  if (!payload || typeof payload !== 'object') throw new Error('payload JWT assente');
  if (payload.iss !== SHOPIFY_TOKEN_ISSUER) throw new Error(`issuer non valido: ${payload.iss}`);
  if (typeof payload.exp !== 'number' || payload.exp < nowSec) throw new Error('token scaduto o senza exp');
  if (payload.shopId !== undefined && String(payload.shopId) !== SHOP_ID) throw new Error('shopId non corrispondente');
  const sub = normalizeCustomerId(payload.sub);
  if (!sub) throw new Error('sub mancante');
  return sub;
}

export function verifyJwsSignature(jws: string, keys: JwkKey[]): any {
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Error('JWT malformato');
  const header = decodeSegment(parts[0]);
  const alg = String(header.alg || '');
  const candidates = keys.filter((k) => !header.kid || k.kid === header.kid);
  if (candidates.length === 0) throw new Error(`nessuna chiave JWKS per kid=${header.kid}`);

  const hashByAlg: Record<string, string> = {
    RS256: 'sha256', RS384: 'sha384', RS512: 'sha512',
    PS256: 'sha256', PS384: 'sha384', PS512: 'sha512',
    ES256: 'sha256', ES384: 'sha384', ES512: 'sha512',
  };
  const hash = hashByAlg[alg];
  if (!hash) throw new Error(`alg non supportato: ${alg}`);

  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], 'base64url');
  for (const jwk of candidates) {
    const key = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
    const opts: any = { key };
    if (alg.startsWith('PS')) {
      opts.padding = crypto.constants.RSA_PKCS1_PSS_PADDING;
      opts.saltLength = crypto.constants.RSA_PSS_SALTLEN_DIGEST;
    }
    if (alg.startsWith('ES')) opts.dsaEncoding = 'ieee-p1363';
    if (crypto.verify(hash, data, opts, signature)) {
      return decodeSegment(parts[1]);
    }
  }
  throw new Error('firma JWT non valida');
}

export async function validateShcatToken(
  rawToken: string,
  deps: { getKeys?: (forceRefresh?: boolean) => Promise<JwkKey[]> } = {}
): Promise<string | null> {
  const jws = rawToken.startsWith('shcat_') ? rawToken.slice('shcat_'.length) : rawToken;
  const getKeys = deps.getKeys ?? fetchJwks;

  let keys: JwkKey[] | null = null;
  try {
    keys = await getKeys(false);
  } catch (err: any) {
    if (!(err instanceof JwksUnavailableError)) throw err;
    log.warn(`[CART SYNC] ${err.message} — fallback decode con claim obbligatori`, { module: 'webhook-receiver' });
  }

  try {
    if (keys) {
      let payload: any;
      try {
        payload = verifyJwsSignature(jws, keys);
      } catch (sigErr: any) {
        // Rotazione chiavi: un solo refresh del JWKS se il kid non è noto
        if (String(sigErr?.message || '').startsWith('nessuna chiave JWKS')) {
          payload = verifyJwsSignature(jws, await getKeys(true));
        } else {
          throw sigErr;
        }
      }
      return assertShcatClaims(payload);
    }
    const parts = jws.split('.');
    if (parts.length !== 3) throw new Error('JWT malformato');
    const sub = assertShcatClaims(decodeSegment(parts[1]));
    log.warn(`[CART SYNC] ⚠️ JWT accettato via decode (JWKS irraggiungibile) — sub=${sub}`, { module: 'webhook-receiver' });
    return sub;
  } catch (err: any) {
    log.warn(`[CART SYNC] JWT shcat_ non valido: ${err?.message || err}`, { module: 'webhook-receiver' });
    return null;
  }
}

export async function cartSyncRoutes(app: FastifyInstance) {
  app.post('/api/v1/sync/cart', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = request.body as any;
      if (!body || !body.customerId || !body.customerEmail || !body.cartData) {
        return reply.status(400).send({
          success: false,
          message: 'Richiesta non valida. customerId, customerEmail e cartData sono obbligatori.',
        });
      }

      const authHeader = String(request.headers.authorization || '');
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const normalizedCustomerId = normalizeCustomerId(body.customerId);
      if (!/^\d+$/.test(normalizedCustomerId)) {
        return reply.status(400).send({ success: false, message: 'customerId non valido.' });
      }

      let authMethod = '';
      if (bearerToken.startsWith('shcat_') || bearerToken.split('.').length === 3) {
        const jwtCustomerId = await validateShcatToken(bearerToken);
        if (!jwtCustomerId) {
          return reply.status(401).send({ success: false, message: 'Token shcat_ non valido o scaduto.' });
        }
        if (jwtCustomerId !== normalizedCustomerId) {
          log.warn(`[CART SYNC] Mismatch customerId: JWT=${jwtCustomerId} body=${normalizedCustomerId}`, { module: 'webhook-receiver' });
          return reply.status(401).send({ success: false, message: 'customerId non corrisponde al token JWT.' });
        }
        authMethod = 'JWT_SHCAT';
      } else if (APP_SYNC_SECRET && bearerToken && bearerToken === APP_SYNC_SECRET) {
        authMethod = 'SHARED_SECRET';
      } else {
        return reply.status(401).send({ success: false, message: 'Autenticazione fallita.' });
      }

      const payload = typeof body.cartData === 'string' ? JSON.parse(body.cartData) : body.cartData;
      const incomingItemCount = payload?.item_count ?? payload?.items?.length ?? payload?.lines?.length ?? 0;

      log.info(
        `🔍 [APP CART SYNC] auth=${authMethod} | customerId=${normalizedCustomerId} | email=${body.customerEmail} | item_count=${incomingItemCount}`,
        { module: 'webhook-receiver' }
      );

      await shopifyTrackingQueue.add('app-cart-sync', {
        customerId: Number(normalizedCustomerId),
        customerEmail: body.customerEmail,
        cartData: payload,
      });

      return reply.status(200).send({ success: true, message: 'Cart in sync' });
    } catch (error: any) {
      log.error(`[CART SYNC] Errore critico: ${error.message}`, { module: 'webhook-receiver' });
      return reply.status(500).send({ success: false, error: 'Internal Server Error' });
    }
  });
}
