import { log, env } from '@archelia/core';
import { shopifyGraphQL } from '@archelia/shopify';

/**
 * Configurazione definitiva Kit Risparmio Quantità per Fasce Prezzo su 3 Smart Collections Shopify
 * (immuni dal sync prodotti del Middleware V2; niente collezione manuale `sconto-scatola-quantita`
 * né popolamento massivo di `custom.sconto_box`, che resta solo come override manuale puntuale).
 */
export interface KitDiscountTierConfig {
  title: string;
  collectionId: string;
  minQuantity: number;
  percentage: number;
}

export const KIT_SMART_COLLECTIONS = {
  UP_TO_5: 'gid://shopify/Collection/596515225864',
  FROM_5_TO_10: 'gid://shopify/Collection/596515258632',
  FROM_10_TO_20: 'gid://shopify/Collection/596515291400',
} as const;

export const KIT_DISCOUNT_TIERS: readonly KitDiscountTierConfig[] = [
  {
    title: 'Kit Risparmio <=5€ (5+ pz -8%)',
    collectionId: KIT_SMART_COLLECTIONS.UP_TO_5,
    minQuantity: 5,
    percentage: 0.08,
  },
  {
    title: 'Kit Risparmio <=5€ (10+ pz -14%)',
    collectionId: KIT_SMART_COLLECTIONS.UP_TO_5,
    minQuantity: 10,
    percentage: 0.14,
  },
  {
    title: 'Kit Risparmio <=5€ (15+ pz -20%)',
    collectionId: KIT_SMART_COLLECTIONS.UP_TO_5,
    minQuantity: 15,
    percentage: 0.20,
  },
  {
    title: 'Kit Risparmio 5-10€ (5+ pz -10%)',
    collectionId: KIT_SMART_COLLECTIONS.FROM_5_TO_10,
    minQuantity: 5,
    percentage: 0.10,
  },
  {
    title: 'Kit Risparmio 5-10€ (10+ pz -16%)',
    collectionId: KIT_SMART_COLLECTIONS.FROM_5_TO_10,
    minQuantity: 10,
    percentage: 0.16,
  },
  {
    title: 'Kit Risparmio 10-20€ (3+ pz -8%)',
    collectionId: KIT_SMART_COLLECTIONS.FROM_10_TO_20,
    minQuantity: 3,
    percentage: 0.08,
  },
  {
    title: 'Kit Risparmio 10-20€ (5+ pz -14%)',
    collectionId: KIT_SMART_COLLECTIONS.FROM_10_TO_20,
    minQuantity: 5,
    percentage: 0.14,
  },
];

export const KIT_COMBINES_WITH = {
  productDiscounts: false,
  orderDiscounts: false,
  shippingDiscounts: true,
} as const;

export interface KitDiscountSyncDeps {
  graphql: typeof shopifyGraphQL;
  isWritesEnabled: () => boolean;
}

export interface KitDiscountSyncResult {
  tiers: Array<{
    title: string;
    collectionId: string;
    discountId: string | null;
    action: 'created' | 'already_aligned' | 'dry-run';
  }>;
  dryRun: boolean;
}

const LIST_DISCOUNTS_QUERY = `{
  discountNodes(first: 50) {
    edges {
      node {
        id
        discount {
          ... on DiscountAutomaticBasic {
            title
            status
            combinesWith {
              productDiscounts
              orderDiscounts
              shippingDiscounts
            }
          }
        }
      }
    }
  }
}`;

const CREATE_KIT_DISCOUNT_MUTATION = `
  mutation discountAutomaticBasicCreate($automaticBasicDiscount: DiscountAutomaticBasicInput!) {
    discountAutomaticBasicCreate(automaticBasicDiscount: $automaticBasicDiscount) {
      automaticDiscountNode {
        id
        automaticDiscount {
          ... on DiscountAutomaticBasic {
            title
            status
          }
        }
      }
      userErrors { field message }
    }
  }
`;

/**
 * Verifica/crea su Shopify i 7 `DiscountAutomaticBasic` Kit Risparmio sulle 3 Smart Collections
 * con `combinesWith` anti-cumulo (`P=false, O=false, S=true`).
 */
export async function syncKitQuantityDiscounts(options?: {
  storeType?: string;
  deps?: Partial<KitDiscountSyncDeps>;
}): Promise<KitDiscountSyncResult> {
  const storeType = options?.storeType ?? 'RETAIL';
  const deps: KitDiscountSyncDeps = {
    graphql: shopifyGraphQL,
    isWritesEnabled: () => Boolean(env.ENABLE_GLOBAL_WRITES),
    ...options?.deps,
  };

  if (!deps.isWritesEnabled()) {
    log.warn('⚠️ [KitDiscount] ENABLE_GLOBAL_WRITES è false. Sync 7 Kit Risparmio in DRY-RUN.', {
      module: 'worker-shopify-push',
    });
    return {
      dryRun: true,
      tiers: KIT_DISCOUNT_TIERS.map((tier) => ({
        title: tier.title,
        collectionId: tier.collectionId,
        discountId: null,
        action: 'dry-run',
      })),
    };
  }

  const listData: any = await deps.graphql(LIST_DISCOUNTS_QUERY, {}, storeType);
  const existingByTitle = new Map<string, string>();
  for (const edge of listData?.discountNodes?.edges || []) {
    const id = edge?.node?.id;
    const title = edge?.node?.discount?.title;
    if (id && title) existingByTitle.set(title, id);
  }

  const startsAt = new Date().toISOString();
  const tiers: KitDiscountSyncResult['tiers'] = [];

  for (const tier of KIT_DISCOUNT_TIERS) {
    const existingId = existingByTitle.get(tier.title);
    if (existingId) {
      tiers.push({
        title: tier.title,
        collectionId: tier.collectionId,
        discountId: existingId,
        action: 'already_aligned',
      });
      continue;
    }

    const res: any = await deps.graphql(
      CREATE_KIT_DISCOUNT_MUTATION,
      {
        automaticBasicDiscount: {
          title: tier.title,
          startsAt,
          combinesWith: KIT_COMBINES_WITH,
          minimumRequirement: {
            quantity: {
              greaterThanOrEqualToQuantity: String(tier.minQuantity),
            },
          },
          customerGets: {
            value: { percentage: tier.percentage },
            items: { collections: { add: [tier.collectionId] } },
          },
        },
      },
      storeType
    );

    const errs = res?.discountAutomaticBasicCreate?.userErrors || [];
    if (errs.length > 0) {
      throw new Error(`[KitDiscount] Errore creazione "${tier.title}": ${JSON.stringify(errs)}`);
    }

    tiers.push({
      title: tier.title,
      collectionId: tier.collectionId,
      discountId: res?.discountAutomaticBasicCreate?.automaticDiscountNode?.id ?? null,
      action: 'created',
    });
  }

  return { dryRun: false, tiers };
}

/**
 * Specifiche Master Catalogo (Piano Operativo Definitivo 14/12/2026):
 * - 4 regole Kit a quantità fino a 100€ + 2 soglie valore sulle 368 Lampadine ibride.
 * - Tutte con `combinesWith` anti-cumulo (`productDiscounts: false, orderDiscounts: false, shippingDiscounts: true`).
 */
export interface MasterKitDiscountSpec {
  key: string;
  title: string;
  percentage: number;
  minQuantity?: number;
  minSubtotalEur?: string;
}

export const MASTER_KIT_DISCOUNT_SPECS: readonly MasterKitDiscountSpec[] = [
  { key: 'KIT_MAPAM_MIX_5', title: 'Kit Mix&Match Reparto / Mapam (5+ pz -6%)', minQuantity: 5, percentage: 0.06 },
  { key: 'KIT_MAPAM_MIX_10', title: 'Kit Mix&Match Reparto / Mapam (10+ pz -12%)', minQuantity: 10, percentage: 0.12 },
  { key: 'KIT_MAPAM_MIX_15', title: 'Kit Mix&Match Reparto / Mapam (15+ pz -18%)', minQuantity: 15, percentage: 0.18 },
  { key: 'KIT_LAMPADINE_20', title: 'Kit Lampadine Ibride (>=20€ -8%)', minSubtotalEur: '20.00', percentage: 0.08 },
  { key: 'KIT_LAMPADINE_40', title: 'Kit Lampadine Ibride (>=40€ -15%)', minSubtotalEur: '40.00', percentage: 0.15 },
  { key: 'KIT_BOX_10_20_2', title: 'Kit Box & Singoli 10-20€ (2+ pz -8%)', minQuantity: 2, percentage: 0.08 },
  { key: 'KIT_BOX_10_20_4', title: 'Kit Box & Singoli 10-20€ (4+ pz -15%)', minQuantity: 4, percentage: 0.15 },
  { key: 'KIT_MEDI_20_40_2', title: 'Kit Prodotti Medi 20-40€ (2+ pz -6%)', minQuantity: 2, percentage: 0.06 },
  { key: 'KIT_MEDI_20_40_4', title: 'Kit Prodotti Medi 20-40€ (4+ pz -12%)', minQuantity: 4, percentage: 0.12 },
  { key: 'KIT_TECNICO_40_100_2', title: 'Kit Tecnico / Arredo 40-100€ (2+ pz -5%)', minQuantity: 2, percentage: 0.05 },
  { key: 'KIT_TECNICO_40_100_4', title: 'Kit Tecnico / Arredo 40-100€ (4+ pz -10%)', minQuantity: 4, percentage: 0.10 },
];

export function buildMasterDiscountBasicInput(
  spec: MasterKitDiscountSpec,
  collectionId: string,
  startsAtIso: string = new Date().toISOString()
) {
  const minimumRequirement = spec.minSubtotalEur
    ? { subtotal: { greaterThanOrEqualToSubtotal: spec.minSubtotalEur } }
    : { quantity: { greaterThanOrEqualToQuantity: String(spec.minQuantity ?? 2) } };

  return {
    title: spec.title,
    startsAt: startsAtIso,
    combinesWith: { ...KIT_COMBINES_WITH },
    minimumRequirement,
    customerGets: {
      value: { percentage: spec.percentage },
      items: { collections: { add: [collectionId] } },
    },
  };
}
