import { log } from '@archelia/core';
import { prisma } from '@archelia/database';
import { shopifyGraphQL } from '@archelia/shopify';

const isGlobalWritesEnabled = () => process.env.ENABLE_GLOBAL_WRITES === 'true';
import { loadMasterCatalogDirectives } from '../catalog/masterCatalogPolicy.js';
import {
  buildMasterDiscountBasicInput,
  MASTER_KIT_DISCOUNT_SPECS,
} from '../promo/boxDiscountSync.js';
import { ProductSyncService } from '../sync.js';

const SMART_COLLECTION_GROUPS = [
  {
    handle: 'kit-master-mapam-mix',
    title: 'Kit Master Mix&Match Reparto / Mapam',
    tags: ['master_fascia:1_MAPAM_SERIE_CIVILE', 'master_fascia:1B_SINGOLO_SOTTO_10_MIX_REPARTO'],
    specKeys: ['KIT_MAPAM_MIX_5', 'KIT_MAPAM_MIX_10', 'KIT_MAPAM_MIX_15'],
  },
  {
    handle: 'kit-master-lampadine-ibride',
    title: 'Kit Master Lampadine Ibride',
    tags: ['master_fascia:2L_LAMPADINE_KIT10_PIU_SINGOLA'],
    specKeys: ['KIT_LAMPADINE_20', 'KIT_LAMPADINE_40'],
  },
  {
    handle: 'kit-master-box-singoli-10-20',
    title: 'Kit Master Box & Singoli 10-20€',
    tags: ['master_fascia:2_BOX_10_20', 'master_fascia:2B_SINGOLO_10_20'],
    specKeys: ['KIT_BOX_10_20_2', 'KIT_BOX_10_20_4'],
  },
  {
    handle: 'kit-master-medi-20-40',
    title: 'Kit Master Prodotti Medi 20-40€',
    tags: ['master_fascia:3_MEDI_20_40'],
    specKeys: ['KIT_MEDI_20_40_2', 'KIT_MEDI_20_40_4'],
  },
  {
    handle: 'kit-master-tecnico-40-100',
    title: 'Kit Master Tecnico / Arredo 40-100€',
    tags: ['master_fascia:4_TECNICO_ARREDO_40_100'],
    specKeys: ['KIT_TECNICO_40_100_2', 'KIT_TECNICO_40_100_4'],
  },
] as const;

async function ensureHiddenSmartCollection(group: (typeof SMART_COLLECTION_GROUPS)[number]): Promise<string> {
  const existingRes = await shopifyGraphQL<any>(
    `query FindCol($q: String!) {
      collections(first: 5, query: $q) {
        edges { node { id handle title } }
      }
    }`,
    { q: `handle:${group.handle}` }
  );
  const existing = existingRes?.collections?.edges?.[0]?.node;
  if (existing?.id) return existing.id;

  if (!isGlobalWritesEnabled()) {
    return `gid://shopify/Collection/DRY_RUN_${group.handle}`;
  }

  const createRes = await shopifyGraphQL<any>(
    `mutation CreateMasterCol($input: CollectionInput!) {
      collectionCreate(input: $input) {
        collection { id handle }
        userErrors { field message }
      }
    }`,
    {
      input: {
        title: group.title,
        handle: group.handle,
        ruleSet: {
          appliedDisjunctively: true,
          rules: group.tags.map((tag) => ({
            column: 'TAG',
            relation: 'EQUALS',
            condition: tag,
          })),
        },
        metafields: [
          {
            namespace: 'archelia',
            key: 'nascondi_menu',
            type: 'boolean',
            value: 'true',
          },
        ],
      },
    }
  );
  const errs = createRes?.collectionCreate?.userErrors || [];
  if (errs.length > 0) {
    throw new Error(`Errore creazione collection ${group.handle}: ${JSON.stringify(errs)}`);
  }
  return createRes.collectionCreate.collection.id;
}

async function runDiscountsSwitch() {
  const writes = isGlobalWritesEnabled();
  log.info(`🎯 Switch Sconti Master (writes=${writes ? 'LIVE' : 'DRY-RUN'})`);

  const listRes = await shopifyGraphQL<any>(`{
    discountNodes(first: 50) {
      edges {
        node {
          id
          discount {
            ... on DiscountAutomaticBasic { title status }
          }
        }
      }
    }
  }`);

  const existingNodes = listRes?.discountNodes?.edges || [];
  const legacyKitIds = existingNodes
    .filter((e: any) => String(e?.node?.discount?.title || '').startsWith('Kit Risparmio'))
    .map((e: any) => e.node.id);

  log.info(`   -> Legacy "Kit Risparmio" da rimuovere: ${legacyKitIds.length}`);
  if (writes) {
    for (const id of legacyKitIds) {
      await shopifyGraphQL(
        `mutation DelDisc($id: ID!) {
          discountAutomaticDelete(id: $id) { deletedAutomaticDiscountId userErrors { message } }
        }`,
        { id }
      );
    }
  }

  for (const group of SMART_COLLECTION_GROUPS) {
    const collectionId = await ensureHiddenSmartCollection(group);
    for (const specKey of group.specKeys) {
      const spec = MASTER_KIT_DISCOUNT_SPECS.find((s) => s.key === specKey);
      if (!spec) continue;
      const input = buildMasterDiscountBasicInput(spec, collectionId);
      if (!writes) {
        log.info(`   -> [DRY-RUN] Creerebbe sconto "${spec.title}" su ${collectionId}`);
        continue;
      }
      const res = await shopifyGraphQL<any>(
        `mutation CreateMasterDisc($automaticBasicDiscount: DiscountAutomaticBasicInput!) {
          discountAutomaticBasicCreate(automaticBasicDiscount: $automaticBasicDiscount) {
            automaticDiscountNode { id }
            userErrors { field message }
          }
        }`,
        { automaticBasicDiscount: input }
      );
      const errs = res?.discountAutomaticBasicCreate?.userErrors || [];
      if (errs.length > 0) {
        throw new Error(`Errore sconto ${spec.title}: ${JSON.stringify(errs)}`);
      }
      log.info(`   -> ✅ Creato sconto "${spec.title}": ${res.discountAutomaticBasicCreate.automaticDiscountNode.id}`);
    }
  }
}

async function main() {
  const stepArg = process.argv.find((a) => a.startsWith('--step='))?.split('=')[1] || 'dry-run-check';
  const masterMap = loadMasterCatalogDirectives();
  log.info(`📦 Master Catalog loaded: ${masterMap.size} SKU`);

  if (stepArg === 'discounts' || stepArg === 'all') {
    await runDiscountsSwitch();
  }

  if (stepArg === 'push' || stepArg === 'all') {
    const syncService = new ProductSyncService('RETAIL');
    const skus = Array.from(masterMap.keys());
    log.info(`🚀 Avvio syncProducts su ${skus.length} SKU (writes=${isGlobalWritesEnabled() ? 'LIVE' : 'DRY-RUN'})...`);
    const res = await syncService.syncProducts({ skus });
    log.info(`✅ syncProducts completato: ${JSON.stringify(res)}`);
  }

  await prisma.$disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
