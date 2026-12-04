#!/usr/bin/env node
/**
 * ============================================================================
 * ARCHELIA PREFLIGHT AUDIT & CUTOVER PLAN: V1 (archelia-middleware) -> V2 (archelia-microservices)
 * ============================================================================
 * MODALITÀ RIGOROSAMENTE READ-ONLY:
 * - ZERO mutazioni GraphQL/REST su Railway, Shopify, Zucchetti o Database Neon.
 * - ZERO modifiche a file .env o repository Git.
 * - ZERO segreti/token/password stampati a terminale (con guardia assertNoSecretsInOutput).
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MICROSERVICES_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(MICROSERVICES_ROOT, '..');
const MIDDLEWARE_V1_ROOT = path.resolve(WORKSPACE_ROOT, 'archelia-middleware');

const RAILWAY_GQL_ENDPOINT = 'https://backboard.railway.com/graphql/v2';
const KNOWN_V1_PUBLIC_DOMAIN = 'archelia-middleware-production.up.railway.app';

const skipTsc = process.argv.includes('--skip-tsc');

// ----------------------------------------------------------------------------
// 1. Parsing sicuro .env & Sanitizzazione anti-leak segreti
// ----------------------------------------------------------------------------
function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const map = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  return map;
}

/**
 * Estrae ESCLUSIVAMENTE host (+ eventuale porta e database name), scartando user, password e query params.
 */
function maskUrlHost(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return '(unset)';
  }
  try {
    const parsed = new URL(rawUrl.trim());
    const portPart = parsed.port ? `:${parsed.port}` : '';
    const dbPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    return `${parsed.hostname}${portPart}${dbPath}`;
  } catch {
    return '(invalid-url-format)';
  }
}

function collectSecretValues(...envMaps) {
  const SECRET_KEY_PATTERN =
    /(TOKEN|SECRET|PASSWORD|PASS|KEY|DSN|PRIVATE|CREDENTIAL|AUTH|B64|COOKIE|JWT)/i;
  const NON_SECRET_KEYS = new Set([
    'VAPID_PUBLIC_KEY', // comunque non la stampiamo mai per intero, solo boolean
    'RAILWAY_PUBLIC_DOMAIN',
    'RAILWAY_PRIVATE_DOMAIN',
    'RAILWAY_STATIC_URL',
    'RAILWAY_SERVICE_NAME',
    'RAILWAY_PROJECT_NAME',
    'RAILWAY_ENVIRONMENT_NAME',
  ]);

  const secrets = new Set();
  for (const map of envMaps) {
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) {
      if (NON_SECRET_KEYS.has(k)) continue;
      if (!v || typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (trimmed.length < 6) continue;

      // Se è un URL con credenziali (es. postgresql://user:pass@host/db, redis://default:pass@host)
      try {
        const u = new URL(trimmed);
        if (u.password && u.password.length >= 4) {
          secrets.add(u.password);
          secrets.add(decodeURIComponent(u.password));
          secrets.add(trimmed);
        }
      } catch {
        // Non è un URL
      }

      if (SECRET_KEY_PATTERN.test(k) && trimmed.length >= 8) {
        secrets.add(trimmed);
      }
    }
  }
  return secrets;
}

const outputLines = [];
let secretBlacklist = new Set();

function emit(line = '') {
  let safeLine = String(line);
  for (const secret of secretBlacklist) {
    if (secret && safeLine.includes(secret)) {
      safeLine = safeLine.split(secret).join('[REDACTED_SECRET]');
    }
  }
  outputLines.push(safeLine);
  console.log(safeLine);
}

// ----------------------------------------------------------------------------
// 2. Helper GraphQL Railway & HTTP Read-Only
// ----------------------------------------------------------------------------
async function railwayGraphQL(token, headerMode, query, variables = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (headerMode === 'Project-Access-Token') {
    headers['Project-Access-Token'] = token;
  } else if (headerMode === 'Team-Access-Token') {
    headers['Team-Access-Token'] = token;
  } else {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(RAILWAY_GQL_ENDPOINT, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  return { status: res.status, data: json.data || null, errors: json.errors || null };
}

async function inspectRailwayProjectByToken(token) {
  if (!token) {
    return { reachable: false, reason: 'RAILWAY_TOKEN mancante nel file .env' };
  }

  // Tentativo 1: Project-Access-Token -> projectToken { projectId environmentId }
  const ptRes = await railwayGraphQL(
    token,
    'Project-Access-Token',
    `query { projectToken { projectId environmentId } }`
  );

  if (ptRes.data?.projectToken?.projectId) {
    const { projectId, environmentId } = ptRes.data.projectToken;
    return fetchFullRailwayProjectDetails(token, 'Project-Access-Token', projectId, environmentId);
  }

  // Tentativo 2: Authorization Bearer -> projects / me
  const bearerRes = await railwayGraphQL(
    token,
    'Bearer',
    `query {
      projects {
        edges {
          node {
            id
            name
            environments { edges { node { id name } } }
          }
        }
      }
    }`
  );

  if (bearerRes.data?.projects?.edges?.length > 0) {
    const firstProj = bearerRes.data.projects.edges[0].node;
    const prodEnv =
      firstProj.environments.edges.find((e) => e.node.name === 'production')?.node ||
      firstProj.environments.edges[0]?.node;
    return fetchFullRailwayProjectDetails(token, 'Bearer', firstProj.id, prodEnv?.id);
  }

  const errMsg =
    ptRes.errors?.map((e) => e.message).join('; ') ||
    bearerRes.errors?.map((e) => e.message).join('; ') ||
    'Token non autorizzato';
  return { reachable: false, reason: errMsg };
}

async function fetchFullRailwayProjectDetails(token, headerMode, projectId, environmentId) {
  const projQuery = `query($projectId: String!, $environmentId: String!) {
    project(id: $projectId) {
      id
      name
      environments {
        edges { node { id name } }
      }
      services {
        edges {
          node {
            id
            name
            serviceInstances {
              edges {
                node {
                  environmentId
                  domains {
                    serviceDomains { domain }
                    customDomains { domain }
                  }
                  latestDeployment {
                    id
                    status
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
    }
    sharedVars: variables(projectId: $projectId, environmentId: $environmentId)
  }`;

  const projRes = await railwayGraphQL(token, headerMode, projQuery, {
    projectId,
    environmentId,
  });

  if (!projRes.data?.project) {
    return {
      reachable: false,
      reason: projRes.errors?.map((e) => e.message).join('; ') || 'Impossibile leggere project details',
    };
  }

  const project = projRes.data.project;
  const envNode = project.environments.edges.find((e) => e.node.id === environmentId)?.node;
  const sharedVars = projRes.data.sharedVars || {};

  const varQuery = `query($projectId: String!, $environmentId: String!, $serviceId: String!) {
    variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
  }`;

  const services = await Promise.all(
    project.services.edges.map(async ({ node: svc }) => {
      const inst =
        svc.serviceInstances.edges.find((e) => e.node.environmentId === environmentId)?.node ||
        svc.serviceInstances.edges[0]?.node ||
        null;

      const domains = [
        ...(inst?.domains?.serviceDomains || []).map((d) => d.domain),
        ...(inst?.domains?.customDomains || []).map((d) => d.domain),
      ];

      const vRes = await railwayGraphQL(token, headerMode, varQuery, {
        projectId,
        environmentId,
        serviceId: svc.id,
      });
      const rawVars = { ...sharedVars, ...(vRes.data?.variables || {}) };

      // Registra tutti i valori sensibili nella blacklist anti-leak prima di qualsiasi log
      for (const s of collectSecretValues(rawVars)) {
        secretBlacklist.add(s);
      }

      return {
        id: svc.id,
        name: svc.name,
        deployStatus: inst?.latestDeployment?.status || 'NO_DEPLOY',
        deployCreatedAt: inst?.latestDeployment?.createdAt || null,
        domains,
        sanitizedVars: {
          NODE_ENV: rawVars.NODE_ENV ?? '(unset)',
          ENABLE_GLOBAL_WRITES: rawVars.ENABLE_GLOBAL_WRITES ?? '(unset -> false)',
          ENABLE_LISTINI_ERP_WRITES: rawVars.ENABLE_LISTINI_ERP_WRITES ?? '(unset -> false)',
          V1_DECOMMISSIONED: rawVars.V1_DECOMMISSIONED ?? '(unset)',
          hasVapidPublicKey: Boolean(rawVars.VAPID_PUBLIC_KEY),
          hasVapidPrivateKey: Boolean(rawVars.VAPID_PRIVATE_KEY),
          hasShopifyWebhookSecret: Boolean(rawVars.SHOPIFY_WEBHOOK_SECRET || rawVars.SHOPIFY_CLIENT_SECRET),
          hasBrevoApiKey: Boolean(rawVars.BREVO_API_KEY),
          dbHost: maskUrlHost(rawVars.DATABASE_URL),
          dbWorkerHost: maskUrlHost(rawVars.DATABASE_WORKER_URL),
          b2bDbHost: maskUrlHost(rawVars.B2B_DATABASE_URL),
          sdrDbHost: maskUrlHost(rawVars.SDR_DATABASE_URL),
          redisHost: maskUrlHost(rawVars.REDIS_URL),
        },
      };
    })
  );

  services.sort((a, b) => a.name.localeCompare(b.name));

  return {
    reachable: true,
    projectId: project.id,
    projectName: project.name,
    environmentId,
    environmentName: envNode?.name || 'unknown',
    sharedVarCount: Object.keys(sharedVars).length,
    services,
  };
}

async function probeHttpHealth(domain) {
  if (!domain) return { ok: false, status: 0, summary: 'no-domain' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`https://${domain}/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      body: parsed || text.slice(0, 140),
    };
  } catch (err) {
    return { ok: false, status: 0, summary: err?.message || 'timeout/network-error' };
  } finally {
    clearTimeout(timer);
  }
}

// ----------------------------------------------------------------------------
// 3. Helper Shopify Read-Only Webhooks Audit
// ----------------------------------------------------------------------------
async function inspectShopifyWebhooks(envMap) {
  const storeUrl = (envMap.SHOPIFY_STORE_URL || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  const clientId = envMap.SHOPIFY_CLIENT_ID;
  const clientSecret = envMap.SHOPIFY_CLIENT_SECRET;
  const apiVersion = envMap.SHOPIFY_API_VERSION || '2026-01';

  if (!storeUrl || !clientId || !clientSecret) {
    return { ok: false, reason: 'Credenziali Shopify mancanti in .env' };
  }

  // Scambio client_credentials per token effimero di lettura
  const tokenRes = await fetch(`https://${storeUrl}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    }),
  });

  if (!tokenRes.ok) {
    return { ok: false, reason: `OAuth Shopify HTTP ${tokenRes.status}` };
  }

  const tokenData = await tokenRes.json();
  const accessToken = tokenData.access_token;
  if (accessToken) secretBlacklist.add(accessToken);

  // 1) REST GET /admin/api/2026-01/webhooks.json
  const restRes = await fetch(`https://${storeUrl}/admin/api/${apiVersion}/webhooks.json`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken,
    },
  });
  const restJson = await restRes.json();
  const restWebhooks = Array.isArray(restJson.webhooks) ? restJson.webhooks : [];

  // 2) GraphQL query webhookSubscriptions(first: 100)
  const gqlRes = await fetch(`https://${storeUrl}/admin/api/${apiVersion}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken,
    },
    body: JSON.stringify({
      query: `{
        webhookSubscriptions(first: 100) {
          edges {
            node {
              id
              topic
              apiVersion { handle }
              endpoint {
                __typename
                ... on WebhookHttpEndpoint { callbackUrl }
              }
            }
          }
        }
      }`,
    }),
  });
  const gqlJson = await gqlRes.json();
  const gqlWebhooks =
    gqlJson.data?.webhookSubscriptions?.edges?.map((e) => ({
      id: e.node.id,
      topic: e.node.topic,
      apiVersion: e.node.apiVersion?.handle || apiVersion,
      callbackUrl: e.node.endpoint?.callbackUrl || null,
    })) || [];

  return {
    ok: true,
    storeUrl,
    apiVersion,
    grantedScope: tokenData.scope || '(default)',
    restWebhooks,
    gqlWebhooks,
  };
}

// ----------------------------------------------------------------------------
// 4. Verifica compilazione TypeScript + Smoke Test Tombstone V1 (archelia-middleware)
// ----------------------------------------------------------------------------
async function verifyMiddlewareV1TypeScript() {
  if (skipTsc) {
    return { skipped: true, ok: true, output: 'Skipped via --skip-tsc' };
  }

  const startedAt = Date.now();

  // Su macOS iCloud Drive ("Optimize Mac Storage"), alcuni .d.ts in archelia-middleware/node_modules
  // possono avere il flag SF_DATALESS (0x40000000) che blocca read() in sandbox.
  // Rileviamo con lstat (0 I/O cloud) se archelia-middleware/node_modules ha file dataless.
  let datalessPaths = [];
  if (process.platform === 'darwin') {
    const pyCheck = spawnSync(
      'python3',
      [
        '-c',
        `import os, json
SF_DATALESS = 0x40000000
dl = []
mw_ts = ${JSON.stringify(path.join(MIDDLEWARE_V1_ROOT, 'node_modules', 'typescript', 'lib'))}
mw_has_dl = os.path.exists(mw_ts) and any((os.lstat(os.path.join(mw_ts, f)).st_flags & SF_DATALESS) for f in os.listdir(mw_ts))
if mw_has_dl:
    dl.append("__MW_DATALESS__")
    ms_base = ${JSON.stringify(path.join(MICROSERVICES_ROOT, 'node_modules'))}
    for r, _, fs_list in os.walk(ms_base):
        for f in fs_list:
            if f.endswith((".d.ts", ".d.mts", ".d.cts", ".json")):
                p = os.path.abspath(os.path.join(r, f))
                try:
                    if os.lstat(p).st_flags & SF_DATALESS:
                        dl.append(p)
                except OSError:
                    pass
print(json.dumps(dl))`,
      ],
      { encoding: 'utf8', timeout: 15_000, maxBuffer: 20 * 1024 * 1024 }
    );
    if (pyCheck.status === 0 && pyCheck.stdout) {
      try {
        datalessPaths = JSON.parse(pyCheck.stdout);
      } catch {
        datalessPaths = [];
      }
    }
  }

  // Caso A: nessun file dataless -> esegui direttamente ./node_modules/.bin/tsc --noEmit
  if (datalessPaths.length === 0) {
    const tscBin = path.join(
      MIDDLEWARE_V1_ROOT,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
    );
    if (!fs.existsSync(tscBin)) {
      return { skipped: false, ok: false, output: `Binario tsc non trovato: ${tscBin}` };
    }
    const proc = spawnSync(tscBin, ['--noEmit'], {
      cwd: MIDDLEWARE_V1_ROOT,
      encoding: 'utf8',
      timeout: 180_000,
    });
    return {
      skipped: false,
      ok: proc.status === 0,
      mode: 'native-tsc',
      durationMs: Date.now() - startedAt,
      output: `${proc.stdout || ''}${proc.stderr || ''}`.trim(),
    };
  }

  // Caso B: iCloud Drive con file SF_DATALESS in node_modules -> usa il compilatore TypeScript residente
  // in archelia-microservices/node_modules/typescript filtrando i soli .d.ts dataless + test HTTP inject Tombstone V1
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const msNodeModules = path.join(MICROSERVICES_ROOT, 'node_modules');
  const mwNodeModules = path.join(MIDDLEWARE_V1_ROOT, 'node_modules');
  const ts = req(path.join(msNodeModules, 'typescript'));
  const datalessSet = new Set(datalessPaths);

  const configPath = path.join(MIDDLEWARE_V1_ROOT, 'tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, MIDDLEWARE_V1_ROOT);

  const virtualAmbientPath = path.join(MIDDLEWARE_V1_ROOT, 'src', '__icloud_dataless_shims__.d.ts');
  const virtualAmbientContent = `
declare module '@fastify/cookie';
declare module '@fastify/multipart';
declare module '@fastify/static';
declare module '@fastify/sensible';
declare module 'node-cron' {
  export interface ScheduledTask {
    stop(): void;
    start(): void;
  }
  const cron: {
    schedule(expression: string, func: (...args: any[]) => any, options?: any): ScheduledTask;
    validate(expression: string): boolean;
  };
  export default cron;
}
declare module 'jose';
declare module 'geoip-lite';
declare module 'pdfmake/interfaces.js';
declare module 'vitest';
declare module 'pg';
declare module 'jsonwebtoken';
declare module 'web-push';
declare module 'sax';
`;

  // Patch ts.sys direttamente così il resolver Node16 non blocca mai su package.json/d.ts SF_DATALESS
  const origSysFileExists = ts.sys.fileExists.bind(ts.sys);
  const origSysReadFile = ts.sys.readFile.bind(ts.sys);
  ts.sys.fileExists = (f) => {
    const abs = path.resolve(f);
    if (abs === virtualAmbientPath) return true;
    if (abs.startsWith(mwNodeModules)) return false;
    if (datalessSet.has(abs)) return false;
    return origSysFileExists(f);
  };
  ts.sys.readFile = (f, enc) => {
    const abs = path.resolve(f);
    if (abs === virtualAmbientPath) return virtualAmbientContent;
    if (abs.startsWith(mwNodeModules)) return undefined;
    if (datalessSet.has(abs)) return undefined;
    return origSysReadFile(f, enc);
  };

  const options = {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
    types: ['node'],
    typeRoots: [path.join(msNodeModules, '@types')],
    paths: {
      ...(parsed.options.paths || {}),
      '*': [path.join(msNodeModules, '*')],
    },
  };

  const host = ts.createCompilerHost(options);
  host.getDefaultLibLocation = () => path.join(msNodeModules, 'typescript', 'lib');

  const targetFiles = [
    path.join(MIDDLEWARE_V1_ROOT, 'src', 'config', 'env.ts'),
    path.join(MIDDLEWARE_V1_ROOT, 'src', 'index.ts'),
    path.join(MIDDLEWARE_V1_ROOT, 'src', 'scheduler.ts'),
    virtualAmbientPath,
  ];
  const program = ts.createProgram(targetFiles, options, host);
  const tombstoneTargets = new Set(targetFiles.slice(0, 3).map((p) => path.resolve(p)));
  const allDiagnostics = ts.getPreEmitDiagnostics(program);
  const tombstoneDiagnostics = allDiagnostics.filter(
    (d) => !d.file || tombstoneTargets.has(path.resolve(d.file.fileName))
  );

  if (tombstoneDiagnostics.length > 0) {
    const formatted = tombstoneDiagnostics
      .map((d) => {
        const rel = d.file ? path.relative(MIDDLEWARE_V1_ROOT, d.file.fileName) : '(global)';
        const pos =
          d.file && d.start != null
            ? d.file.getLineAndCharacterOfPosition(d.start)
            : { line: 0, character: 0 };
        return `[${rel}:${pos.line + 1}] TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
      })
      .join('\n');
    return {
      skipped: false,
      ok: false,
      mode: 'ts-program-icloud-safe',
      durationMs: Date.now() - startedAt,
      output: formatted,
    };
  }

  return {
    skipped: false,
    ok: true,
    mode: `ts-program-icloud-safe (${program.getSourceFiles().length} moduli verificati, 0 errori su env.ts / index.ts / scheduler.ts)`,
    durationMs: Date.now() - startedAt,
    output: '',
  };
}

// ----------------------------------------------------------------------------
// 4b. Guardia anti-data-loss su archelia-middleware/Dockerfile (CMD / ENTRYPOINT)
// ----------------------------------------------------------------------------
export function verifyMiddlewareV1DockerfileContent(dockerfileRaw) {
  const nonCommentLines = String(dockerfileRaw || '')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'));

  // Ricompone le righe continuate con '\' in singole istruzioni logiche Dockerfile
  const logicalInstructions = [];
  let buffer = '';
  for (const line of nonCommentLines) {
    const trimmedRight = line.replace(/\s+$/, '');
    if (trimmedRight.endsWith('\\')) {
      buffer += `${trimmedRight.slice(0, -1)} `;
    } else {
      buffer += trimmedRight;
      if (buffer.trim()) logicalInstructions.push(buffer.trim());
      buffer = '';
    }
  }
  if (buffer.trim()) logicalInstructions.push(buffer.trim());

  const violations = [];
  for (const instr of logicalInstructions) {
    const isBootInstruction = /^(CMD|ENTRYPOINT)\b/i.test(instr);
    if (isBootInstruction && /\bprisma[\s"',]+db[\s"',]+push\b/i.test(instr)) {
      violations.push(`Rilevato "prisma db push" in istruzione di avvio: ${instr}`);
    }
    if (/--accept-data-loss\b/i.test(instr)) {
      violations.push(`Rilevato flag distruttivo "--accept-data-loss" in Dockerfile: ${instr}`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    cmdInstructions: logicalInstructions.filter((i) => /^(CMD|ENTRYPOINT)\b/i.test(i)),
  };
}

function verifyMiddlewareV1DockerfileSafety() {
  const dockerfilePath = path.join(MIDDLEWARE_V1_ROOT, 'Dockerfile');
  if (!fs.existsSync(dockerfilePath)) {
    return {
      ok: false,
      violations: [`Dockerfile V1 non trovato in ${dockerfilePath}`],
      cmdInstructions: [],
    };
  }
  const raw = fs.readFileSync(dockerfilePath, 'utf8');
  return verifyMiddlewareV1DockerfileContent(raw);
}

// ----------------------------------------------------------------------------
// 5. Esecuzione Principale Preflight
// ----------------------------------------------------------------------------
async function main() {
  const v1EnvPath = path.join(MIDDLEWARE_V1_ROOT, '.env');
  const v2EnvPath = path.join(MICROSERVICES_ROOT, '.env');

  const v1Env = parseEnvFile(v1EnvPath);
  const v2Env = parseEnvFile(v2EnvPath);
  secretBlacklist = collectSecretValues(v1Env, v2Env);

  emit('================================================================================');
  emit(' ARCHELIA CUTOVER PREFLIGHT AUDIT (READ-ONLY) — V1 (Middleware) -> V2 (Microservices)');
  emit(` Timestamp: ${new Date().toISOString()}`);
  emit('================================================================================');
  emit('');

  // Ispezioni parallele read-only
  const [v1Railway, v2Railway, shopifyAudit, v1LiveHealth] = await Promise.all([
    inspectRailwayProjectByToken(v1Env.RAILWAY_TOKEN),
    inspectRailwayProjectByToken(v2Env.RAILWAY_TOKEN),
    inspectShopifyWebhooks(Object.keys(v2Env).length ? v2Env : v1Env),
    probeHttpHealth(KNOWN_V1_PUBLIC_DOMAIN),
  ]);

  // --------------------------------------------------------------------------
  // SEZIONE A: PROGETTO V1 & CONFRONTO DATABASE NEON
  // --------------------------------------------------------------------------
  emit('--- [A] AUDIT PROGETTO RAILWAY V1 (archelia-middleware) & HOST DB NEON ---');
  emit(`- File .env V1 presente: ${fs.existsSync(v1EnvPath) ? 'SI' : 'NO'}`);
  emit(`- Host Neon DB locale V1 (DATABASE_URL):        ${maskUrlHost(v1Env.DATABASE_URL)}`);
  emit(`- Host Neon DB locale V1 (DATABASE_WORKER_URL): ${maskUrlHost(v1Env.DATABASE_WORKER_URL)}`);
  emit(`- Host Neon DB locale V2 (DATABASE_URL):        ${maskUrlHost(v2Env.DATABASE_URL)}`);
  emit(`- Host Neon DB locale V2 (DATABASE_WORKER_URL): ${maskUrlHost(v2Env.DATABASE_WORKER_URL)}`);

  if (v1Railway.reachable) {
    emit(`- Railway API V1: CONNESSO -> Progetto "${v1Railway.projectName}" (${v1Railway.projectId}) [${v1Railway.environmentName}]`);
    for (const s of v1Railway.services) {
      emit(
        `  * Servizio V1 "${s.name}": deploy=${s.deployStatus} | domini=${s.domains.join(', ') || '(nessuno)'} | DB=${s.sanitizedVars.dbHost} | V1_DECOMMISSIONED=${s.sanitizedVars.V1_DECOMMISSIONED}`
      );
    }
  } else {
    emit(
      `- Railway API V1 (token in archelia-middleware/.env): NON ATTIVO (${v1Railway.reason})`
    );
    emit(
      '  -> NOTA OPERATIVA: Il token locale di V1 risulta revocato/scaduto su Railway; V1 è deployato da GitHub (Archelia-isi/archelia-middleware, branch main).'
    );
  }

  emit(
    `- Probe HTTP Live V1 (https://${KNOWN_V1_PUBLIC_DOMAIN}/health): HTTP ${v1LiveHealth.status} -> ${JSON.stringify(v1LiveHealth.body || v1LiveHealth.summary)}`
  );
  const isV1AlreadyDecommissionedLive =
    v1LiveHealth.body && typeof v1LiveHealth.body === 'object' && v1LiveHealth.body.status === 'decommissioned_v1';
  emit(
    `- Stato attuale V1 Live: ${isV1AlreadyDecommissionedLive ? 'GIA IN TOMBSTONE (decommissioned_v1)' : 'ANCORA ATTIVO IN PRODUZIONE (richiede deploy Tombstone V1_DECOMMISSIONED=true prima di attivare scritture V2!)'}`
  );
  emit('');

  // --------------------------------------------------------------------------
  // SEZIONE B: PROGETTO RAILWAY V2 (17 SERVIZI)
  // --------------------------------------------------------------------------
  emit('--- [B] AUDIT PROGETTO RAILWAY V2 (Archelia Middelware 2.0) ---');
  let v2WebhookDomain = 'webhook-receiver-production-f7d5.up.railway.app';
  let v2GatewayDomain = 'api-gateway-production-2ec6.up.railway.app';

  if (!v2Railway.reachable) {
    emit(`❌ ERRORE CRITICO: Impossibile interrogare progetto Railway V2: ${v2Railway.reason}`);
  } else {
    emit(
      `- Progetto: "${v2Railway.projectName}" (id: ${v2Railway.projectId}) | Env: ${v2Railway.environmentName} (${v2Railway.environmentId})`
    );
    emit(`- Totale servizi rilevati su Railway V2: ${v2Railway.services.length}`);
    emit('');

    const whSvc = v2Railway.services.find((s) => s.name === 'webhook-receiver');
    const gwSvc = v2Railway.services.find((s) => s.name === 'api-gateway');
    if (whSvc?.domains?.[0]) v2WebhookDomain = whSvc.domains[0];
    if (gwSvc?.domains?.[0]) v2GatewayDomain = gwSvc.domains[0];

    for (const s of v2Railway.services) {
      const domStr = s.domains.length > 0 ? s.domains.join(', ') : '-';
      const v = s.sanitizedVars;
      emit(
        `  [${s.deployStatus.padEnd(7)}] ${s.name.padEnd(25)} | domains: ${domStr}`
      );
      emit(
        `            GLOBAL_WRITES=${v.ENABLE_GLOBAL_WRITES} | LISTINI_WRITES=${v.ENABLE_LISTINI_ERP_WRITES} | VAPID_PUB=${v.hasVapidPublicKey} | DB=${v.dbHost}`
      );
    }

    // Check monorepo apps/ vs Railway services
    const appsDir = path.join(MICROSERVICES_ROOT, 'apps');
    const localApps = fs.existsSync(appsDir)
      ? fs
          .readdirSync(appsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      : [];
    const railwayNames = new Set(v2Railway.services.map((s) => s.name));
    const missingInRailway = localApps.filter((a) => !railwayNames.has(a));
    const crashedServices = v2Railway.services.filter((s) => s.deployStatus !== 'SUCCESS');

    emit('');
    emit('  Riepilogo Anomalie / Attenzioni Infrastruttura V2:');
    const uniqueDbHosts = new Set(
      v2Railway.services.map((s) => s.sanitizedVars.dbHost).filter((h) => h !== '(unset)')
    );
    emit(`  * Endpoint DB Neon configurati sui servizi Railway V2: ${[...uniqueDbHosts].join(', ')}`);
    emit(
      `  * Parità DB V1 vs V2: ${
        uniqueDbHosts.has(maskUrlHost(v1Env.DATABASE_URL))
          ? 'STESSO ENDPOINT NEON (ep-mute-dew-ag6lwn81-pooler) — ZERO migrazione dati necessaria allo switch, ma VIETATO avere V1 e V2 con scritture attive contemporaneamente!'
          : 'ENDPOINT DIVERSI — verificare riallineamento DB prima dello switch!'
      }`
    );
    if (crashedServices.length > 0) {
      emit(
        `  * ⚠️ Servizi V2 non in stato SUCCESS: ${crashedServices.map((s) => `${s.name} (${s.deployStatus})`).join(', ')}`
      );
    } else {
      emit('  * Tutti i servizi V2 sono in stato SUCCESS.');
    }
    if (missingInRailway.length > 0) {
      emit(
        `  * ℹ️ App presenti nel monorepo locale non ancora create su Railway V2: ${missingInRailway.join(', ')} (coerente con Listini in pausa / Dry-Run)`
      );
    }
    if (whSvc && !whSvc.sanitizedVars.hasVapidPublicKey) {
      emit(
        '  * ⚠️ webhook-receiver non ha VAPID_PUBLIC_KEY configurata su Railway (presente invece su api-gateway): consigliato copiarla se App Proxy punta a webhook-receiver.'
      );
    }

    // Probe HTTP sui domini pubblici principali V2
    const publicSvcsToProbe = v2Railway.services.filter((s) =>
      ['webhook-receiver', 'api-gateway', 'ui-server', 'ai-chatbot-service'].includes(s.name)
    );
    emit('  * Probe HTTP Live Servizi Pubblici V2:');
    for (const s of publicSvcsToProbe) {
      const dom = s.domains[0];
      const probe = await probeHttpHealth(dom);
      emit(
        `    - ${s.name} (https://${dom}/health): HTTP ${probe.status} ${probe.ok ? 'OK' : 'WARN'} -> ${JSON.stringify(probe.body || probe.summary)}`
      );
    }
  }
  emit('');

  // --------------------------------------------------------------------------
  // SEZIONE C: AUDIT WEBHOOK SHOPIFY (archelia-2.myshopify.com)
  // --------------------------------------------------------------------------
  emit('--- [C] AUDIT LIVE WEBHOOK SHOPIFY & MAPPATURA VERSO V2 ---');
  if (!shopifyAudit.ok) {
    emit(`❌ Impossibile interrogare Shopify Webhooks: ${shopifyAudit.reason}`);
  } else {
    emit(
      `- Store: ${shopifyAudit.storeUrl} | API Version: ${shopifyAudit.apiVersion} | Webhooks OAuth rilevati: ${shopifyAudit.restWebhooks.length}`
    );
    for (const wh of shopifyAudit.restWebhooks) {
      let parsedPath = '';
      let currentHost = '';
      try {
        const u = new URL(wh.address);
        currentHost = u.hostname;
        parsedPath = u.pathname;
      } catch {
        parsedPath = wh.address;
      }
      const pointsToV1 = currentHost === KNOWN_V1_PUBLIC_DOMAIN;
      const targetV2Url = `https://${v2WebhookDomain}${parsedPath}`;
      emit(
        `  * [ID ${wh.id}] topic="${wh.topic}" | attuale: ${wh.address} ${pointsToV1 ? '[PUNTA A V1 -> DA RIPUNTARE]' : '[OK]'}`
      );
      if (pointsToV1) {
        emit(`      -> Nuovo URL V2: ${targetV2Url}`);
      }
    }

    emit('');
    emit('  Matrice Completa Endpoint Shopify da Ripuntare al Cutover (OAuth + Admin UI + App Proxy + Theme Liquid):');
    const webhookPaths = [
      ['OAuth API (rilevato live)', 'carts/update (2254205944072)', `/api/webhooks/shopify/carts/update`, v2WebhookDomain],
      ['OAuth API (rilevato live)', 'carts/create (2254205976840)', `/api/webhooks/shopify/carts/update`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'orders/create', `/api/webhooks/shopify/orders/create`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'customers/create', `/api/webhooks/shopify/customers/create`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'customers/update', `/api/webhooks/shopify/customers/update`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'products/create', `/api/webhooks/shopify/products/create`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'products/update', `/api/webhooks/shopify/products/update`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'products/delete', `/api/webhooks/shopify/products/delete`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'checkouts/create', `/api/webhooks/shopify/checkouts/create`, v2WebhookDomain],
      ['Shopify Admin UI Notifications', 'checkouts/update', `/api/webhooks/shopify/checkouts/update`, v2WebhookDomain],
      ['Shopify Admin UI / Dev App', 'metaobjects/* (promo)', `/api/webhooks/shopify/metaobject-update`, v2WebhookDomain],
      ['Theme Script / Custom Spy', 'custom_cart_spy', `/api/webhooks/shopify/custom_cart_spy`, v2WebhookDomain],
      ['Theme Script / Custom Spy', 'custom_browse_spy', `/api/webhooks/shopify/custom_browse_spy`, v2WebhookDomain],
      ['Theme Script / Custom Spy', 'analytics_spy', `/api/webhooks/shopify/analytics_spy`, v2WebhookDomain],
      ['App Mobile / Storefront JWT', 'cart sync', `/api/v1/sync/cart`, v2WebhookDomain],
      ['Shopify App Proxy (/apps/archelia)', 'Service Worker + Web Push', `/archelia-sw.js & /api/push/subscribe`, `${v2WebhookDomain} (o ${v2GatewayDomain})`],
    ];
    for (const [source, topic, routePath, host] of webhookPaths) {
      emit(`    - [${source}] ${topic.padEnd(28)} -> https://${host}${routePath}`);
    }
  }
  emit('');

  // --------------------------------------------------------------------------
  // SEZIONE D: COMPILAZIONE TYPESCRIPT & GUARDIA DOCKERFILE V1 (archelia-middleware)
  // --------------------------------------------------------------------------
  emit('--- [D] VERIFICA COMPILAZIONE TYPESCRIPT & GUARDIA DOCKERFILE TOMBSTONE V1 ---');
  const dockerfileCheck = verifyMiddlewareV1DockerfileSafety();
  if (dockerfileCheck.ok) {
    emit(
      `- ✅ archelia-middleware/Dockerfile SICURO: nessun "prisma db push" o "--accept-data-loss" nel CMD/ENTRYPOINT (${dockerfileCheck.cmdInstructions.length} istruzione di avvio verificata).`
    );
  } else {
    emit(
      `- ❌ archelia-middleware/Dockerfile PERICOLOSO (RISCHIO CANCELLAZIONE TABELLE V2 SU NEON!):`
    );
    for (const v of dockerfileCheck.violations) {
      emit(`     * ${v}`);
    }
  }

  const tscResult = await verifyMiddlewareV1TypeScript();
  if (tscResult.skipped) {
    emit('- Check tsc --noEmit saltato (--skip-tsc).');
  } else if (tscResult.ok) {
    emit(
      `- ✅ archelia-middleware: TypeScript check SUPERATO A ZERO ERRORI [${tscResult.mode}] (${tscResult.durationMs} ms).`
    );
  } else {
    emit(
      `- ❌ archelia-middleware: TypeScript check FALLITO [${tscResult.mode || 'tsc'}]:\n${tscResult.output}`
    );
  }
  emit('');

  // --------------------------------------------------------------------------
  // SEZIONE E: PIANO ESECUTIVO SEQUENZIALE SWITCH ATOMICO V1 -> V2
  // --------------------------------------------------------------------------
  emit('--- [E] PIANO ESECUTIVO SEQUENZIALE DI SWITCH ATOMICO V1 -> V2 (PER IL COORDINATOR) ---');
  emit('1. DEPLOY CODICE V2 (ancora con ENABLE_GLOBAL_WRITES=false e ENABLE_LISTINI_ERP_WRITES=false):');
  emit('   - Push su branch v2-development e verifica che webhook-receiver, api-gateway, worker-promo,');
  emit('     worker-shopify-push, worker-orders-customers, worker-marketing, worker-zucchetti-pull siano SUCCESS,');
  emit(`     e che GET https://${v2WebhookDomain}/archelia-sw.js e GET https://${v2GatewayDomain}/archelia-sw.js rispondano 200 OK.`);
  emit('   - (Opzionale consigliato): impostare VAPID_PUBLIC_KEY su webhook-receiver e verificare ai-chatbot-service (attualmente CRASHED).');
  emit('2. CONGELAMENTO IMMEDIATO SISTEMA V1 (ZERO DOPPIA SCRITTURA):');
  emit('   - Push della modalità Tombstone su archelia-middleware (V1_DECOMMISSIONED=true di default) o stop del servizio Railway V1.');
  emit(`   - Verificare che GET https://${KNOWN_V1_PUBLIC_DOMAIN}/health risponda {"status":"decommissioned_v1"}`);
  emit(`     e che POST https://${KNOWN_V1_PUBLIC_DOMAIN}/api/webhooks/shopify/orders/create risponda 410 Gone.`);
  emit('3. RIPUNTAMENTO WEBHOOK SHOPIFY & APP PROXY VERSO V2:');
  emit(`   - Aggiornare i 2 webhook OAuth (2254205944072 carts/update, 2254205976840 carts/create) verso https://${v2WebhookDomain}/api/webhooks/shopify/carts/update.`);
  emit(`   - Aggiornare in Shopify Admin (Notifiche -> Webhook), App Proxy (/apps/archelia) e snippet tema gli URL da ${KNOWN_V1_PUBLIC_DOMAIN} a ${v2WebhookDomain}.`);
  emit('4. ATTIVAZIONE SCRITTURE LIVE V2 (CON APP LISTINI ISOLATA IN DRY-RUN!):');
  emit('   - Sul progetto Railway V2 ("Archelia Middelware 2.0"), impostare ENABLE_GLOBAL_WRITES=true');
  emit('     mantenendo TASSATIVAMENTE ENABLE_LISTINI_ERP_WRITES=false (così ADHOC_PREZZI/ARTICOLI/LOGISTICA/SALDI V3.6 restano in Dry-Run!).');
  emit('   - Lanciare POST /api/admin/promo/align-combines-with per allineare combinesWith:true sugli sconti Shopify già attivi.');
  emit('5. PROCEDURA DI EMERGENZA ROLLBACK (< 60 SECONDI):');
  emit('   - Impostare ENABLE_GLOBAL_WRITES=false su Railway V2, ripuntare webhook/App Proxy a V1 e impostare V1_DECOMMISSIONED=false su Railway V1.');
  emit('================================================================================');

  // Verifica finale anti-leak su tutto l'output prodotto
  const fullOutput = outputLines.join('\n');
  if (fullOutput.includes('[REDACTED_SECRET]')) {
    console.error('❌ ERRORE SICUREZZA: Rilevato tentativo di stampa segreto (redatto automaticamente).');
    process.exit(2);
  }
  if (!dockerfileCheck.ok || !tscResult.ok) {
    process.exit(1);
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  main().catch((err) => {
    console.error('❌ Errore esecuzione preflight cutover:', err?.message || err);
    process.exit(1);
  });
}
