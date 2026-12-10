import fs from 'node:fs';
import { prisma } from '@archelia/database';
import { env, log } from '@archelia/core';
import { shopifyGraphQL } from '@archelia/shopify';

const URL_REDIRECT_CREATE = `mutation($urlRedirect: UrlRedirectInput!) {
  urlRedirectCreate(urlRedirect: $urlRedirect) {
    urlRedirect { id path target }
    userErrors { field message }
  }
}`;

function normalizePath(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const p = new URL(trimmed).pathname.replace(/\/+$/, '');
      return p || '/';
    }
  } catch {
    // fallback to raw
  }
  const withoutQuery = trimmed.split('?')[0].split('#')[0].replace(/\/+$/, '');
  return withoutQuery || '/';
}

function extractCleanSlug(pathname: string, prefix: string): string {
  const rest = pathname
    .slice(prefix.length)
    .replace(/\/(?:feed|page\/\d+)$/i, '')
    .replace(/\/+$/, '');
  const parts = rest.split('/').filter(Boolean);
  return (parts[0] || '').toLowerCase();
}

function parseCsvRow(line: string): string[] {
  const cols: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cols.push(current.trim());
  return cols;
}

function extractUrlsFromCsv(filePath: string): string[] {
  const lines = fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return [];

  const firstCols = parseCsvRow(lines[0]).map((c) => c.toLowerCase());
  const urlColIdx = firstCols.findIndex(
    (c) => c === 'url_originale_gsc' || c === 'url' || c === 'path_pulito_per_redirect_301'
  );
  const hasHeader = urlColIdx !== -1 || firstCols[0] === 'tipo_percorso';
  const targetCol = urlColIdx !== -1 ? urlColIdx : 0;
  const startIdx = hasHeader ? 1 : 0;

  const urls: string[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = parseCsvRow(lines[i]);
    const val = cols[targetCol];
    if (val) urls.push(val);
  }
  return urls;
}

async function main() {
  const args = process.argv.slice(2);
  const fileArgs = args.filter((a) => a.startsWith('--file=')).map((a) => a.slice('--file='.length));
  if (fileArgs.length === 0) {
    console.error('Uso: node importWordpressRedirects.js --file=/percorso/urls_404.csv [--file=...] [--apply]');
    process.exit(1);
  }
  const applyWrites = args.includes('--apply') && String(env.ENABLE_GLOBAL_WRITES) === 'true';

  const rawLines = fileArgs.flatMap((fp) => extractUrlsFromCsv(fp));

  const [products, collections] = await Promise.all([
    prisma.product.findMany({
      where: { shopifyHandle: { not: null }, shopifyStatus: 'ACTIVE' },
      select: { sku: true, shopifyHandle: true },
    }),
    prisma.shopifyCollection.findMany({
      where: { toDelete: false, shopifyId: { not: null } },
      select: { handle: true },
    }),
  ]);

  const prodHandles = new Set(products.map((p) => p.shopifyHandle!).filter(Boolean));
  const collHandles = new Set(collections.map((c) => c.handle).filter(Boolean));
  const skuToHandle = new Map<string, string>();
  for (const p of products) {
    if (p.shopifyHandle) {
      skuToHandle.set(p.sku.toLowerCase(), p.shopifyHandle);
      const afterDot = p.sku.includes('.') ? p.sku.split('.')[1].toLowerCase() : p.sku.toLowerCase();
      skuToHandle.set(afterDot, p.shopifyHandle);
    }
  }

  const matched: Array<{ path: string; target: string }> = [];
  const unmatched: string[] = [];
  const seenPaths = new Set<string>();
  let ignoredProducts = 0;
  let duplicatesSkipped = 0;

  for (const raw of rawLines) {
    const pathname = normalizePath(raw);
    if (!pathname || pathname === '/') continue;

    if (pathname === '/products' || pathname.startsWith('/products/')) {
      ignoredProducts++;
      continue;
    }

    if (seenPaths.has(pathname)) {
      duplicatesSkipped++;
      continue;
    }
    seenPaths.add(pathname);

    if (pathname.startsWith('/categoria-prodotto/')) {
      const slug = extractCleanSlug(pathname, '/categoria-prodotto/');
      if (!slug) {
        unmatched.push(pathname);
        continue;
      }
      if (collHandles.has(slug)) {
        matched.push({ path: pathname, target: `/collections/${slug}` });
      } else {
        const fuzzy = Array.from(collHandles).find((h) => h.endsWith(`-${slug}`) || h.includes(slug));
        if (fuzzy) matched.push({ path: pathname, target: `/collections/${fuzzy}` });
        else unmatched.push(pathname);
      }
      continue;
    }

    if (pathname.startsWith('/prodotto/')) {
      const slug = extractCleanSlug(pathname, '/prodotto/');
      if (!slug) {
        unmatched.push(pathname);
        continue;
      }
      if (prodHandles.has(slug)) {
        matched.push({ path: pathname, target: `/products/${slug}` });
      } else {
        const bySku = skuToHandle.get(slug);
        if (bySku) {
          matched.push({ path: pathname, target: `/products/${bySku}` });
        } else {
          unmatched.push(pathname);
        }
      }
      continue;
    }

    if (pathname.startsWith('/marchio/')) {
      const brand = extractCleanSlug(pathname, '/marchio/');
      if (!brand) {
        unmatched.push(pathname);
        continue;
      }
      const marcaHandle = `marca-${brand}`;
      if (collHandles.has(marcaHandle)) {
        matched.push({ path: pathname, target: `/collections/${marcaHandle}` });
      } else if (collHandles.has(brand)) {
        matched.push({ path: pathname, target: `/collections/${brand}` });
      } else {
        unmatched.push(pathname);
      }
      continue;
    }

    unmatched.push(pathname);
  }

  console.log(
    JSON.stringify(
      {
        mode: applyWrites ? 'LIVE_WRITE' : 'DRY_RUN',
        inputUrls: rawLines.length,
        ignoredProducts,
        duplicatesSkipped,
        matchedCount: matched.length,
        unmatchedCount: unmatched.length,
        matched,
        unmatched,
      },
      null,
      2
    )
  );

  if (applyWrites) {
    let created = 0;
    let alreadyExists = 0;
    let errors = 0;
    for (const item of matched) {
      try {
        const res: any = await shopifyGraphQL(
          URL_REDIRECT_CREATE,
          { urlRedirect: { path: item.path, target: item.target } },
          'B2C'
        );
        const userErrors = res?.urlRedirectCreate?.userErrors || [];
        if (userErrors.length > 0) {
          const msg = JSON.stringify(userErrors);
          if (msg.toLowerCase().includes('already') || msg.toLowerCase().includes('taken')) {
            alreadyExists++;
          } else {
            errors++;
            log.warn(`⚠️ urlRedirectCreate error su ${item.path}: ${msg}`, {
              module: 'worker-shopify-push',
            });
          }
        } else {
          created++;
        }
      } catch (err: any) {
        errors++;
        log.error(`❌ Errore urlRedirectCreate su ${item.path}: ${err.message}`, {
          module: 'worker-shopify-push',
        });
      }
    }
    log.info(
      `✅ importWordpressRedirects completato: ${created} creati, ${alreadyExists} già esistenti, ${errors} errori`,
      { module: 'worker-shopify-push' }
    );
  }

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
