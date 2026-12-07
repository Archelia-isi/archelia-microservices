import { prisma } from '@archelia/database';
import { env, log } from '@archelia/core';
import { shopifyGraphQL, buildCollectionSeoContent } from '@archelia/shopify';
import { loadLookups, resolveLookupName } from '../lookups.js';

const COLLECTION_UPDATE_MUTATION = `mutation($input: CollectionInput!) {
  collectionUpdate(input: $input) {
    collection { id handle }
    userErrors { field message }
  }
}`;

function toCollectionGid(raw: string): string {
  const s = raw.trim();
  return s.startsWith('gid://') ? s : `gid://shopify/Collection/${s}`;
}

async function main() {
  const args = process.argv.slice(2);
  const applyWrites = args.includes('--apply') && String(env.ENABLE_GLOBAL_WRITES) === 'true';
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? Number.parseInt(limitArg.split('=')[1], 10) : undefined;

  log.info(
    `🚀 Avvio syncCollectionsSeo (mode=${applyWrites ? 'LIVE_WRITE' : 'DRY_RUN'}, ENABLE_GLOBAL_WRITES=${env.ENABLE_GLOBAL_WRITES})`,
    { module: 'worker-shopify-push' }
  );

  const [collections, lookups] = await Promise.all([
    prisma.shopifyCollection.findMany({
      where: { toDelete: false, shopifyId: { not: null } },
      orderBy: { handle: 'asc' },
      ...(limit && Number.isFinite(limit) ? { take: limit } : {}),
    }),
    loadLookups(prisma as any),
  ]);

  let updated = 0;
  let errors = 0;

  for (const col of collections) {
    if (!col.shopifyId) continue;

    const gids = (col.productIds || []).slice(0, 100);
    const prods =
      gids.length > 0
        ? await prisma.product.findMany({
            where: { shopifyId: { in: gids } },
            select: { brand: true, category: true, family: true },
          })
        : [];

    const brandCounts = new Map<string, number>();
    const catCounts = new Map<string, number>();
    for (const p of prods) {
      if (p.brand) {
        const bName = resolveLookupName(lookups.brands, p.brand) || p.brand;
        brandCounts.set(bName, (brandCounts.get(bName) || 0) + 1);
      }
      const cCode = p.category || p.family;
      if (cCode) {
        const cName =
          resolveLookupName(lookups.categories, cCode) ||
          resolveLookupName(lookups.families, cCode) ||
          cCode;
        catCounts.set(cName, (catCounts.get(cName) || 0) + 1);
      }
    }

    const topBrands = Array.from(brandCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);
    const sampleCategories = Array.from(catCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);

    const seo = buildCollectionSeoContent({
      handle: col.handle,
      rawTitle: col.title,
      productCount: col.productIds?.length || 0,
      topBrands,
      sampleCategories,
    });

    if (!applyWrites) {
      if (updated < 5) {
        console.log(JSON.stringify({ handle: col.handle, ...seo }));
      }
      updated++;
      continue;
    }

    try {
      const res: any = await shopifyGraphQL(
        COLLECTION_UPDATE_MUTATION,
        {
          input: {
            id: toCollectionGid(col.shopifyId),
            descriptionHtml: seo.descriptionHtml,
            seo: {
              title: seo.seoTitle,
              description: seo.seoDescription,
            },
          },
        },
        'B2C'
      );
      const userErrors = res?.collectionUpdate?.userErrors || [];
      if (userErrors.length > 0) {
        errors++;
        log.warn(`⚠️ collectionUpdate error su ${col.handle}: ${JSON.stringify(userErrors)}`, {
          module: 'worker-shopify-push',
        });
      } else {
        updated++;
      }
    } catch (err: any) {
      errors++;
      log.error(`❌ Errore collectionUpdate su ${col.handle}: ${err.message}`, {
        module: 'worker-shopify-push',
      });
    }
  }

  log.info(
    `✅ syncCollectionsSeo completato: ${updated}/${collections.length} collezioni elaborate, ${errors} errori`,
    { module: 'worker-shopify-push' }
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
