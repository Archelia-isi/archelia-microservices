import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  validateShcatToken,
  JwksUnavailableError,
  SHOPIFY_TOKEN_ISSUER,
  normalizeCustomerId,
} from '../routes/cartSync.js';

function b64url(obj: any) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function signRs256(payload: any, privateKey: crypto.KeyObject, kid = 'k1') {
  const head = b64url({ alg: 'RS256', kid, typ: 'JWT' });
  const body = b64url(payload);
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
  return `shcat_${head}.${body}.${sig}`;
}

function signEs256(payload: any, privateKey: crypto.KeyObject, kid = 'e1') {
  const head = b64url({ alg: 'ES256', kid, typ: 'JWT' });
  const body = b64url(payload);
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `shcat_${head}.${body}.${sig}`;
}

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwks = [
  { ...(rsa.publicKey.export({ format: 'jwk' }) as any), kid: 'k1', alg: 'RS256' },
  { ...(ec.publicKey.export({ format: 'jwk' }) as any), kid: 'e1', alg: 'ES256' },
];
const getKeys = async () => jwks;
const exp = Math.floor(Date.now() / 1000) + 600;

describe('P1-08 cartSync shcat_ JWKS validation', () => {
  it('accetta token shcat_ firmati RS256/ES256 con iss/exp/sub validi e normalizza il GID', async () => {
    const t1 = signRs256({ iss: SHOPIFY_TOKEN_ISSUER, sub: 'gid://shopify/Customer/13298587828488', exp }, rsa.privateKey);
    assert.equal(await validateShcatToken(t1, { getKeys }), '13298587828488');
    const t2 = signEs256({ iss: SHOPIFY_TOKEN_ISSUER, sub: 42, exp }, ec.privateKey);
    assert.equal(await validateShcatToken(t2, { getKeys }), '42');
  });

  it('rifiuta firma falsa, issuer errato, token scaduto o senza sub', async () => {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    assert.equal(await validateShcatToken(signRs256({ iss: SHOPIFY_TOKEN_ISSUER, sub: '1', exp }, other.privateKey), { getKeys }), null);
    assert.equal(await validateShcatToken(signRs256({ iss: 'https://evil.myshopify.com/admin', sub: '1', exp }, rsa.privateKey), { getKeys }), null);
    assert.equal(await validateShcatToken(signRs256({ iss: SHOPIFY_TOKEN_ISSUER, sub: '1', exp: 10 }, rsa.privateKey), { getKeys }), null);
    assert.equal(await validateShcatToken(signRs256({ iss: SHOPIFY_TOKEN_ISSUER, exp }, rsa.privateKey), { getKeys }), null);
  });

  it('fallback decode SOLO se JWKS irraggiungibile, sempre con claim obbligatori', async () => {
    const down = async () => {
      throw new JwksUnavailableError('down');
    };
    const unsigned = `shcat_${b64url({ alg: 'RS256' })}.${b64url({ iss: SHOPIFY_TOKEN_ISSUER, sub: '7', exp })}.xxx`;
    assert.equal(await validateShcatToken(unsigned, { getKeys: down }), '7');
    const badIss = `shcat_${b64url({ alg: 'RS256' })}.${b64url({ iss: 'x', sub: '7', exp })}.xxx`;
    assert.equal(await validateShcatToken(badIss, { getKeys: down }), null);
    // con JWKS disponibile, un token non firmato è rifiutato
    assert.equal(await validateShcatToken(unsigned, { getKeys }), null);
  });

  it('normalizeCustomerId gestisce GID e numerici', () => {
    assert.equal(normalizeCustomerId('gid://shopify/Customer/123'), '123');
    assert.equal(normalizeCustomerId(456), '456');
  });
});
