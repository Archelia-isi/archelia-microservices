import { shopifyClient } from '../client.js';
import { env, log as logger } from '@archelia/core';

export interface DiscountCombinesWith {
  productDiscounts: boolean;
  orderDiscounts: boolean;
  shippingDiscounts: boolean;
}

export interface DiscountCombinesWithInput {
  productDiscounts?: boolean;
  orderDiscounts?: boolean;
  shippingDiscounts?: boolean;
}

export interface FreeShippingCombinesWith {
  productDiscounts: boolean;
  orderDiscounts: boolean;
}

export interface FreeShippingCombinesWithInput {
  productDiscounts?: boolean;
  orderDiscounts?: boolean;
}

export interface DiscountFixedAmountInput {
  amount: number | string;
  appliesOnEachItem?: boolean;
}

export interface CreateAutomaticBasicDiscountParams {
  title: string;
  metaobjectId: string;
  startsAt: string;
  endsAt?: string | null;
  percentage?: number;
  fixedAmount?: number | string;
  discountAmount?: DiscountFixedAmountInput | number | string;
  appliesOnEachItem?: boolean;
  collectionGids?: string[];
  productGids?: string[];
  combinesWith?: DiscountCombinesWithInput;
  nonCombinable?: boolean;
}

export interface UpdateAutomaticBasicDiscountParams {
  title?: string;
  metaobjectId?: string;
  startsAt?: string;
  endsAt?: string | null;
  percentage?: number;
  fixedAmount?: number | string;
  discountAmount?: DiscountFixedAmountInput | number | string;
  appliesOnEachItem?: boolean;
  collectionGids?: string[];
  removeCollectionGids?: string[];
  productGids?: string[];
  removeProductGids?: string[];
  allItems?: boolean;
  combinesWith?: DiscountCombinesWithInput;
  nonCombinable?: boolean;
}

export interface CreateAutomaticBxgyDiscountParams {
  title: string;
  metaobjectId: string;
  startsAt: string;
  endsAt?: string | null;
  buyCollectionGids?: string[];
  buyProductGids?: string[];
  buyMinQuantity?: string | number;
  getFreeProductGids: string[];
  getQuantity?: string | number;
  percentage?: number;
  usesPerOrderLimit?: string | number | null;
  combinesWith?: DiscountCombinesWithInput;
  nonCombinable?: boolean;
}

export interface UpdateAutomaticBxgyDiscountParams {
  title?: string;
  metaobjectId?: string;
  startsAt?: string;
  endsAt?: string | null;
  buyCollectionGids?: string[];
  removeBuyCollectionGids?: string[];
  buyProductGids?: string[];
  removeBuyProductGids?: string[];
  buyMinQuantity?: string | number;
  getFreeProductGids?: string[];
  removeGetFreeProductGids?: string[];
  getQuantity?: string | number;
  percentage?: number;
  usesPerOrderLimit?: string | number | null;
  combinesWith?: DiscountCombinesWithInput;
  nonCombinable?: boolean;
}

export interface CreateCodeBasicDiscountParams {
  title: string;
  metaobjectId: string;
  code: string;
  percentage?: number;
  fixedAmount?: number | string;
  discountAmount?: DiscountFixedAmountInput | number | string;
  appliesOnEachItem?: boolean;
  collectionGids?: string[];
  productGids?: string[];
  startsAt: string;
  endsAt?: string | null;
  usageLimit?: number | null;
  appliesOncePerCustomer?: boolean;
  minimumSubtotal?: number | string | null;
  combinesWith?: DiscountCombinesWithInput;
  nonCombinable?: boolean;
}

export interface UpdateCodeBasicDiscountParams {
  title?: string;
  metaobjectId?: string;
  code?: string;
  percentage?: number;
  fixedAmount?: number | string;
  discountAmount?: DiscountFixedAmountInput | number | string;
  appliesOnEachItem?: boolean;
  collectionGids?: string[];
  removeCollectionGids?: string[];
  productGids?: string[];
  removeProductGids?: string[];
  allItems?: boolean;
  startsAt?: string;
  endsAt?: string | null;
  usageLimit?: number | null;
  appliesOncePerCustomer?: boolean;
  minimumSubtotal?: number | string | null;
  combinesWith?: DiscountCombinesWithInput;
  nonCombinable?: boolean;
}

export interface CreateAutomaticFreeShippingParams {
  title: string;
  metaobjectId: string;
  startsAt: string;
  endsAt?: string | null;
  combinesWith?: FreeShippingCombinesWithInput;
  nonCombinable?: boolean;
}

export interface UpdateAutomaticFreeShippingParams {
  title?: string;
  metaobjectId?: string;
  startsAt?: string;
  endsAt?: string | null;
  combinesWith?: FreeShippingCombinesWithInput;
  nonCombinable?: boolean;
}

export interface AlignActiveDiscountsOptions {
  onlyArcheliaTagged?: boolean;
  includeScheduled?: boolean;
}

export interface AlignActiveDiscountsResult {
  scanned: number;
  updated: number;
  alreadyAligned: number;
  skipped: number;
  errors: string[];
  dryRun: boolean;
}

export interface ShopifyGraphQLPoster {
  post<T = unknown>(path: string, data: unknown): Promise<T>;
}

function cleanGids(gids?: string[]): string[] {
  if (!Array.isArray(gids)) return [];
  return gids.map((g) => String(g ?? '').trim()).filter((g) => g.length > 0);
}

function normalizePercentageFraction(raw: number, fieldLabel: string = 'percentage'): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`[DiscountService] Valore ${fieldLabel} non valido (${raw}): deve essere > 0.`);
  }
  const fraction = num > 1 ? num / 100 : num;
  if (fraction <= 0 || fraction > 1) {
    throw new Error(`[DiscountService] Valore ${fieldLabel} fuori range (${raw}): atteso tra 0 e 1 (o 1..100).`);
  }
  return fraction;
}

function normalizePositiveQuantityString(raw: string | number | undefined, fallback: string = '1', fieldLabel: string = 'quantity'): string {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const parsed = typeof raw === 'number' ? Math.trunc(raw) : parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`[DiscountService] Valore ${fieldLabel} non valido (${raw}): deve essere un intero >= 1.`);
  }
  return String(parsed);
}

export class ShopifyDiscountService {
  private readonly client: ShopifyGraphQLPoster;
  private readonly isWritesEnabledFn: () => boolean;

  constructor(client: ShopifyGraphQLPoster = shopifyClient, isWritesEnabledFn?: () => boolean) {
    this.client = client;
    this.isWritesEnabledFn = isWritesEnabledFn ?? (() => Boolean(env.ENABLE_GLOBAL_WRITES));
  }

  /**
   * Helper generico per chiamate GraphQL verso Shopify (protetto da ENABLE_GLOBAL_WRITES tramite shopifyClient.post)
   */
  private async gql(query: string, variables: Record<string, any> = {}): Promise<any> {
    const res = await this.client.post<{ data?: any; errors?: any }>('/graphql.json', { query, variables });
    if (res?.errors) {
      throw new Error(`Shopify GraphQL Error: ${JSON.stringify(res.errors)}`);
    }
    return res?.data;
  }

  /**
   * Risolve l'oggetto combinesWith per sconti Basic, BXGY e Code
   * (default anti-cumulo: productDiscounts=false, orderDiscounts=false, shippingDiscounts=true;
   * se nonCombinable === true tutti false).
   */
  resolveCombinesWith(options?: {
    combinesWith?: DiscountCombinesWithInput;
    nonCombinable?: boolean;
  }): DiscountCombinesWith {
    if (options?.nonCombinable === true) {
      return {
        productDiscounts: false,
        orderDiscounts: false,
        shippingDiscounts: false,
      };
    }
    return {
      productDiscounts: options?.combinesWith?.productDiscounts ?? false,
      orderDiscounts: options?.combinesWith?.orderDiscounts ?? false,
      shippingDiscounts: options?.combinesWith?.shippingDiscounts ?? true,
    };
  }

  /**
   * Risolve l'oggetto combinesWith per sconti FreeShipping (default productDiscounts: true, orderDiscounts: true; senza shippingDiscounts).
   */
  resolveFreeShippingCombinesWith(options?: {
    combinesWith?: FreeShippingCombinesWithInput;
    nonCombinable?: boolean;
  }): FreeShippingCombinesWith {
    if (options?.nonCombinable === true) {
      return {
        productDiscounts: false,
        orderDiscounts: false,
      };
    }
    return {
      productDiscounts: options?.combinesWith?.productDiscounts ?? true,
      orderDiscounts: options?.combinesWith?.orderDiscounts ?? true,
    };
  }

  /**
   * Genera un identificativo "sicuro" da usare nel titolo dello sconto per poterlo poi ritrovare.
   * Aggiunge [ID:xxxx] alla fine del titolo senza mai troncare il tag [ID:xxxx] né duplicarlo.
   */
  private formatTitle(baseTitle: string, metaobjectId?: string): string {
    const cleanBase = String(baseTitle ?? '').trim();
    if (!metaobjectId) {
      return cleanBase.substring(0, 255);
    }
    const idHash = metaobjectId.split('/').pop() || metaobjectId;
    const suffix = `[ID:${idHash}]`;
    if (cleanBase.includes(suffix)) {
      return cleanBase.substring(0, 255);
    }
    const maxBaseLength = Math.max(0, 255 - suffix.length - 1);
    return `${cleanBase.substring(0, maxBaseLength)} ${suffix}`;
  }

  /**
   * Costruisce customerGets.value supportando sia sconto percentuale sia sconto fisso (Decimal a 2 cifre).
   */
  private buildCustomerGetsValue(params: {
    percentage?: number;
    fixedAmount?: number | string;
    discountAmount?: DiscountFixedAmountInput | number | string;
    appliesOnEachItem?: boolean;
  }): { percentage: number } | { discountAmount: { amount: string; appliesOnEachItem: boolean } } | undefined {
    const hasDiscountAmount = params.discountAmount !== undefined && params.discountAmount !== null;
    const hasFixedAmount = params.fixedAmount !== undefined && params.fixedAmount !== null;

    if (hasDiscountAmount || hasFixedAmount) {
      let rawAmount: number | string;
      let appliesOnEachItem: boolean;

      if (hasDiscountAmount && typeof params.discountAmount === 'object') {
        rawAmount = params.discountAmount.amount;
        appliesOnEachItem = params.discountAmount.appliesOnEachItem ?? params.appliesOnEachItem ?? true;
      } else if (hasDiscountAmount) {
        rawAmount = params.discountAmount as number | string;
        appliesOnEachItem = params.appliesOnEachItem ?? true;
      } else {
        rawAmount = params.fixedAmount as number | string;
        appliesOnEachItem = params.appliesOnEachItem ?? true;
      }

      const parsedAmount =
        typeof rawAmount === 'number'
          ? rawAmount
          : parseFloat(String(rawAmount).trim().replace(',', '.'));

      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        throw new Error(`[DiscountService] Importo sconto fisso non valido (${rawAmount}): deve essere > 0.`);
      }

      return {
        discountAmount: {
          amount: parsedAmount.toFixed(2),
          appliesOnEachItem: Boolean(appliesOnEachItem),
        },
      };
    }

    if (params.percentage !== undefined && params.percentage !== null) {
      return {
        percentage: normalizePercentageFraction(params.percentage, 'percentage'),
      };
    }

    return undefined;
  }

  private buildCreateItemsInput(params: { collectionGids?: string[]; productGids?: string[] }): Record<string, any> {
    const collections = cleanGids(params.collectionGids);
    const products = cleanGids(params.productGids);

    if (collections.length > 0) {
      return { collections: { add: collections } };
    }
    if (products.length > 0) {
      return { products: { productsToAdd: products } };
    }
    return { all: true };
  }

  private buildUpdateItemsInput(params: {
    collectionGids?: string[];
    removeCollectionGids?: string[];
    productGids?: string[];
    removeProductGids?: string[];
    allItems?: boolean;
  }): Record<string, any> | undefined {
    const addCollections = cleanGids(params.collectionGids);
    const removeCollections = cleanGids(params.removeCollectionGids);
    const addProducts = cleanGids(params.productGids);
    const removeProducts = cleanGids(params.removeProductGids);

    if (addCollections.length > 0 || removeCollections.length > 0) {
      return {
        collections: {
          ...(addCollections.length > 0 ? { add: addCollections } : {}),
          ...(removeCollections.length > 0 ? { remove: removeCollections } : {}),
        },
      };
    }

    if (addProducts.length > 0 || removeProducts.length > 0) {
      return {
        products: {
          ...(addProducts.length > 0 ? { productsToAdd: addProducts } : {}),
          ...(removeProducts.length > 0 ? { productsToRemove: removeProducts } : {}),
        },
      };
    }

    if (params.allItems === true) {
      return { all: true };
    }

    return undefined;
  }

  // ==========================================
  // CASO 1 & 5 & 6: Sconto Automatico Base (Prodotti o Collezioni, % o Fisso)
  // ==========================================
  async createAutomaticBasicDiscount(params: CreateAutomaticBasicDiscountParams): Promise<string> {
    const mutation = `
      mutation discountAutomaticBasicCreate($automaticBasicDiscount: DiscountAutomaticBasicInput!) {
        discountAutomaticBasicCreate(automaticBasicDiscount: $automaticBasicDiscount) {
          automaticDiscountNode { id automaticDiscount { ... on DiscountAutomaticBasic { title } } }
          userErrors { field message }
        }
      }
    `;

    const value = this.buildCustomerGetsValue(params);
    if (!value) {
      throw new Error('[DiscountService] createAutomaticBasicDiscount richiede percentage oppure discountAmount/fixedAmount.');
    }

    const items = this.buildCreateItemsInput(params);
    const combinesWith = this.resolveCombinesWith(params);

    const payload = {
      automaticBasicDiscount: {
        title: this.formatTitle(params.title, params.metaobjectId),
        startsAt: params.startsAt,
        ...(params.endsAt ? { endsAt: params.endsAt } : {}),
        combinesWith,
        customerGets: {
          value,
          items,
        },
      },
    };

    logger.info(`[DiscountService] Creazione AutomaticBasicDiscount: ${payload.automaticBasicDiscount.title}`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      const dryRunId = `gid://shopify/DiscountAutomaticNode/dryrun-basic-${Date.now()}`;
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato AutomaticBasicDiscount -> ${dryRunId}`, { module: 'shopify-promo' });
      return dryRunId;
    }

    const errors = data?.discountAutomaticBasicCreate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore creazione Automatic Discount: ${JSON.stringify(errors)}`);
    }
    const createdId = data?.discountAutomaticBasicCreate?.automaticDiscountNode?.id;
    if (!createdId) {
      throw new Error('Errore creazione Automatic Discount: risposta Shopify priva di automaticDiscountNode.id');
    }
    return createdId;
  }

  async updateAutomaticBasicDiscount(
    discountId: string,
    params: UpdateAutomaticBasicDiscountParams = {}
  ): Promise<string> {
    if (!discountId || !discountId.trim()) {
      throw new Error('[DiscountService] updateAutomaticBasicDiscount richiede discountId valido.');
    }

    const mutation = `
      mutation discountAutomaticBasicUpdate($id: ID!, $automaticBasicDiscount: DiscountAutomaticBasicInput!) {
        discountAutomaticBasicUpdate(id: $id, automaticBasicDiscount: $automaticBasicDiscount) {
          automaticDiscountNode { id automaticDiscount { ... on DiscountAutomaticBasic { title } } }
          userErrors { field message }
        }
      }
    `;

    const value = this.buildCustomerGetsValue(params);
    const items = this.buildUpdateItemsInput(params);
    const combinesWith = this.resolveCombinesWith(params);

    const automaticBasicDiscount: Record<string, any> = {
      combinesWith,
    };

    if (params.title !== undefined) {
      automaticBasicDiscount.title = this.formatTitle(params.title, params.metaobjectId);
    }
    if (params.startsAt !== undefined) {
      automaticBasicDiscount.startsAt = params.startsAt;
    }
    if (params.endsAt !== undefined) {
      automaticBasicDiscount.endsAt = params.endsAt;
    }
    if (value !== undefined || items !== undefined) {
      automaticBasicDiscount.customerGets = {
        ...(value !== undefined ? { value } : {}),
        ...(items !== undefined ? { items } : {}),
      };
    }

    const payload = {
      id: discountId,
      automaticBasicDiscount,
    };

    logger.info(`[DiscountService] Update AutomaticBasicDiscount: ${discountId}`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato updateAutomaticBasicDiscount -> ${discountId}`, { module: 'shopify-promo' });
      return discountId;
    }

    const errors = data?.discountAutomaticBasicUpdate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore aggiornamento Automatic Discount (${discountId}): ${JSON.stringify(errors)}`);
    }
    return data?.discountAutomaticBasicUpdate?.automaticDiscountNode?.id || discountId;
  }

  // ==========================================
  // CASO 2: BXGY (Sconto Automatico NATIVO - Compra X Ottieni Y)
  // ==========================================
  async createAutomaticBxgyDiscount(params: CreateAutomaticBxgyDiscountParams): Promise<string> {
    const mutation = `
      mutation discountAutomaticBxgyCreate($automaticBxgyDiscount: DiscountAutomaticBxgyInput!) {
        discountAutomaticBxgyCreate(automaticBxgyDiscount: $automaticBxgyDiscount) {
          automaticDiscountNode { id }
          userErrors { field message }
        }
      }
    `;

    const buyProducts = cleanGids(params.buyProductGids);
    const buyCollections = cleanGids(params.buyCollectionGids);
    const getFreeProducts = cleanGids(params.getFreeProductGids);

    if (buyProducts.length === 0 && buyCollections.length === 0) {
      throw new Error('[DiscountService] createAutomaticBxgyDiscount richiede almeno un target in buyProductGids o buyCollectionGids.');
    }
    if (getFreeProducts.length === 0) {
      throw new Error('[DiscountService] createAutomaticBxgyDiscount richiede almeno un prodotto omaggio/scontato in getFreeProductGids.');
    }

    const percentage =
      params.percentage !== undefined && params.percentage !== null
        ? normalizePercentageFraction(params.percentage, 'percentage')
        : 1.0;

    const buyMinQuantity = normalizePositiveQuantityString(params.buyMinQuantity, '1', 'buyMinQuantity');
    const getQuantity = normalizePositiveQuantityString(params.getQuantity, '1', 'getQuantity');
    const usesPerOrderLimit =
      params.usesPerOrderLimit === null
        ? null
        : normalizePositiveQuantityString(params.usesPerOrderLimit, '1', 'usesPerOrderLimit');

    const combinesWith = this.resolveCombinesWith(params);

    const payload = {
      automaticBxgyDiscount: {
        title: this.formatTitle(params.title, params.metaobjectId),
        startsAt: params.startsAt,
        ...(params.endsAt ? { endsAt: params.endsAt } : {}),
        combinesWith,
        customerBuys: {
          value: { quantity: buyMinQuantity },
          items:
            buyProducts.length > 0
              ? { products: { productsToAdd: buyProducts } }
              : { collections: { add: buyCollections } },
        },
        customerGets: {
          value: {
            discountOnQuantity: {
              quantity: getQuantity,
              effect: { percentage },
            },
          },
          items: {
            products: { productsToAdd: getFreeProducts },
          },
        },
        usesPerOrderLimit,
      },
    };

    logger.info(`[DiscountService] Creazione BXGY Automatico (Title: ${payload.automaticBxgyDiscount.title})`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      const dryRunId = `gid://shopify/DiscountAutomaticNode/dryrun-bxgy-${Date.now()}`;
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato AutomaticBxgyDiscount -> ${dryRunId}`, { module: 'shopify-promo' });
      return dryRunId;
    }

    const errors = data?.discountAutomaticBxgyCreate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore creazione Automatic BXGY: ${JSON.stringify(errors)}`);
    }
    const createdId = data?.discountAutomaticBxgyCreate?.automaticDiscountNode?.id;
    if (!createdId) {
      throw new Error('Errore creazione Automatic BXGY: risposta Shopify priva di automaticDiscountNode.id');
    }
    return createdId;
  }

  async updateAutomaticBxgyDiscount(
    discountId: string,
    params: UpdateAutomaticBxgyDiscountParams = {}
  ): Promise<string> {
    if (!discountId || !discountId.trim()) {
      throw new Error('[DiscountService] updateAutomaticBxgyDiscount richiede discountId valido.');
    }

    const mutation = `
      mutation discountAutomaticBxgyUpdate($id: ID!, $automaticBxgyDiscount: DiscountAutomaticBxgyInput!) {
        discountAutomaticBxgyUpdate(id: $id, automaticBxgyDiscount: $automaticBxgyDiscount) {
          automaticDiscountNode { id }
          userErrors { field message }
        }
      }
    `;

    const combinesWith = this.resolveCombinesWith(params);
    const automaticBxgyDiscount: Record<string, any> = {
      combinesWith,
    };

    if (params.title !== undefined) {
      automaticBxgyDiscount.title = this.formatTitle(params.title, params.metaobjectId);
    }
    if (params.startsAt !== undefined) {
      automaticBxgyDiscount.startsAt = params.startsAt;
    }
    if (params.endsAt !== undefined) {
      automaticBxgyDiscount.endsAt = params.endsAt;
    }
    if (params.usesPerOrderLimit !== undefined) {
      automaticBxgyDiscount.usesPerOrderLimit =
        params.usesPerOrderLimit === null
          ? null
          : normalizePositiveQuantityString(params.usesPerOrderLimit, '1', 'usesPerOrderLimit');
    }

    const buyProducts = cleanGids(params.buyProductGids);
    const removeBuyProducts = cleanGids(params.removeBuyProductGids);
    const buyCollections = cleanGids(params.buyCollectionGids);
    const removeBuyCollections = cleanGids(params.removeBuyCollectionGids);
    const hasBuyItems =
      buyProducts.length > 0 ||
      removeBuyProducts.length > 0 ||
      buyCollections.length > 0 ||
      removeBuyCollections.length > 0;

    if (params.buyMinQuantity !== undefined || hasBuyItems) {
      const customerBuys: Record<string, any> = {};
      if (params.buyMinQuantity !== undefined || hasBuyItems) {
        customerBuys.value = {
          quantity: normalizePositiveQuantityString(params.buyMinQuantity, '1', 'buyMinQuantity'),
        };
      }
      if (buyProducts.length > 0 || removeBuyProducts.length > 0) {
        customerBuys.items = {
          products: {
            ...(buyProducts.length > 0 ? { productsToAdd: buyProducts } : {}),
            ...(removeBuyProducts.length > 0 ? { productsToRemove: removeBuyProducts } : {}),
          },
        };
      } else if (buyCollections.length > 0 || removeBuyCollections.length > 0) {
        customerBuys.items = {
          collections: {
            ...(buyCollections.length > 0 ? { add: buyCollections } : {}),
            ...(removeBuyCollections.length > 0 ? { remove: removeBuyCollections } : {}),
          },
        };
      }
      automaticBxgyDiscount.customerBuys = customerBuys;
    }

    const getFreeProducts = cleanGids(params.getFreeProductGids);
    const removeGetFreeProducts = cleanGids(params.removeGetFreeProductGids);
    const hasGetItems = getFreeProducts.length > 0 || removeGetFreeProducts.length > 0;
    const hasGetValue = params.percentage !== undefined || params.getQuantity !== undefined;

    if (hasGetValue || hasGetItems) {
      const customerGets: Record<string, any> = {};
      if (hasGetValue) {
        const percentage =
          params.percentage !== undefined && params.percentage !== null
            ? normalizePercentageFraction(params.percentage, 'percentage')
            : 1.0;
        const getQuantity = normalizePositiveQuantityString(params.getQuantity, '1', 'getQuantity');
        customerGets.value = {
          discountOnQuantity: {
            quantity: getQuantity,
            effect: { percentage },
          },
        };
      }
      if (hasGetItems) {
        customerGets.items = {
          products: {
            ...(getFreeProducts.length > 0 ? { productsToAdd: getFreeProducts } : {}),
            ...(removeGetFreeProducts.length > 0 ? { productsToRemove: removeGetFreeProducts } : {}),
          },
        };
      }
      automaticBxgyDiscount.customerGets = customerGets;
    }

    const payload = {
      id: discountId,
      automaticBxgyDiscount,
    };

    logger.info(`[DiscountService] Update BXGY Automatico: ${discountId}`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato updateAutomaticBxgyDiscount -> ${discountId}`, { module: 'shopify-promo' });
      return discountId;
    }

    const errors = data?.discountAutomaticBxgyUpdate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore aggiornamento Automatic BXGY (${discountId}): ${JSON.stringify(errors)}`);
    }
    return data?.discountAutomaticBxgyUpdate?.automaticDiscountNode?.id || discountId;
  }

  // ==========================================
  // CASO 3: Sconto a Codice (Globale o su Prodotti/Collezioni, % o Fisso)
  // ==========================================
  async createCodeBasicDiscount(params: CreateCodeBasicDiscountParams): Promise<string> {
    const mutation = `
      mutation discountCodeBasicCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
        discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
          codeDiscountNode { id }
          userErrors { field message }
        }
      }
    `;

    const value = this.buildCustomerGetsValue(params);
    if (!value) {
      throw new Error('[DiscountService] createCodeBasicDiscount richiede percentage oppure discountAmount/fixedAmount.');
    }

    const items = this.buildCreateItemsInput(params);
    const combinesWith = this.resolveCombinesWith(params);

    const payload = {
      basicCodeDiscount: {
        title: this.formatTitle(params.title, params.metaobjectId),
        startsAt: params.startsAt,
        ...(params.endsAt ? { endsAt: params.endsAt } : {}),
        code: params.code,
        combinesWith,
        customerGets: {
          value,
          items,
        },
        customerSelection: { all: true },
        usageLimit: params.usageLimit ?? null,
        ...(params.appliesOncePerCustomer !== undefined
          ? { appliesOncePerCustomer: params.appliesOncePerCustomer }
          : {}),
        ...(params.minimumSubtotal !== undefined && params.minimumSubtotal !== null
          ? {
              minimumRequirement: {
                subtotal: {
                  greaterThanOrEqualToSubtotal: Number(params.minimumSubtotal).toFixed(2),
                },
              },
            }
          : {}),
      },
    };

    logger.info(`[DiscountService] Creazione CodeBasicDiscount: ${params.code}`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      const dryRunId = `gid://shopify/DiscountCodeNode/dryrun-code-${Date.now()}`;
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato CodeBasicDiscount (${params.code}) -> ${dryRunId}`, { module: 'shopify-promo' });
      return dryRunId;
    }

    const errors = data?.discountCodeBasicCreate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore creazione CodeBasic Discount: ${JSON.stringify(errors)}`);
    }
    const createdId = data?.discountCodeBasicCreate?.codeDiscountNode?.id;
    if (!createdId) {
      throw new Error('Errore creazione CodeBasic Discount: risposta Shopify priva di codeDiscountNode.id');
    }
    return createdId;
  }

  async updateCodeBasicDiscount(
    discountId: string,
    params: UpdateCodeBasicDiscountParams = {}
  ): Promise<string> {
    if (!discountId || !discountId.trim()) {
      throw new Error('[DiscountService] updateCodeBasicDiscount richiede discountId valido.');
    }

    const mutation = `
      mutation discountCodeBasicUpdate($id: ID!, $basicCodeDiscount: DiscountCodeBasicInput!) {
        discountCodeBasicUpdate(id: $id, basicCodeDiscount: $basicCodeDiscount) {
          codeDiscountNode { id }
          userErrors { field message }
        }
      }
    `;

    const value = this.buildCustomerGetsValue(params);
    const items = this.buildUpdateItemsInput(params);
    const combinesWith = this.resolveCombinesWith(params);

    const basicCodeDiscount: Record<string, any> = {
      combinesWith,
    };

    if (params.title !== undefined) {
      basicCodeDiscount.title = this.formatTitle(params.title, params.metaobjectId);
    }
    if (params.code !== undefined) {
      basicCodeDiscount.code = params.code;
    }
    if (params.startsAt !== undefined) {
      basicCodeDiscount.startsAt = params.startsAt;
    }
    if (params.endsAt !== undefined) {
      basicCodeDiscount.endsAt = params.endsAt;
    }
    if (params.usageLimit !== undefined) {
      basicCodeDiscount.usageLimit = params.usageLimit;
    }
    if (params.appliesOncePerCustomer !== undefined) {
      basicCodeDiscount.appliesOncePerCustomer = params.appliesOncePerCustomer;
    }
    if (params.minimumSubtotal !== undefined) {
      basicCodeDiscount.minimumRequirement =
        params.minimumSubtotal === null
          ? null
          : {
              subtotal: {
                greaterThanOrEqualToSubtotal: Number(params.minimumSubtotal).toFixed(2),
              },
            };
    }
    if (value !== undefined || items !== undefined) {
      basicCodeDiscount.customerGets = {
        ...(value !== undefined ? { value } : {}),
        ...(items !== undefined ? { items } : {}),
      };
    }

    const payload = {
      id: discountId,
      basicCodeDiscount,
    };

    logger.info(`[DiscountService] Update CodeBasicDiscount: ${discountId}`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato updateCodeBasicDiscount -> ${discountId}`, { module: 'shopify-promo' });
      return discountId;
    }

    const errors = data?.discountCodeBasicUpdate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore aggiornamento CodeBasic Discount (${discountId}): ${JSON.stringify(errors)}`);
    }
    return data?.discountCodeBasicUpdate?.codeDiscountNode?.id || discountId;
  }

  // ==========================================
  // CASO 4: Spedizione Gratuita Automatica
  // ==========================================
  async createAutomaticFreeShipping(params: CreateAutomaticFreeShippingParams): Promise<string> {
    const mutation = `
      mutation discountAutomaticFreeShippingCreate($freeShippingAutomaticDiscount: DiscountAutomaticFreeShippingInput!) {
        discountAutomaticFreeShippingCreate(freeShippingAutomaticDiscount: $freeShippingAutomaticDiscount) {
          automaticDiscountNode { id }
          userErrors { field message }
        }
      }
    `;

    const combinesWith = this.resolveFreeShippingCombinesWith(params);

    const payload = {
      freeShippingAutomaticDiscount: {
        title: this.formatTitle(params.title, params.metaobjectId),
        startsAt: params.startsAt,
        ...(params.endsAt ? { endsAt: params.endsAt } : {}),
        combinesWith,
        destination: { all: true },
        minimumRequirement: { quantity: { greaterThanOrEqualToQuantity: '1' } },
      },
    };

    logger.info(`[DiscountService] Creazione FreeShippingDiscount Automatico`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      const dryRunId = `gid://shopify/DiscountAutomaticNode/dryrun-shipping-${Date.now()}`;
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato FreeShippingDiscount -> ${dryRunId}`, { module: 'shopify-promo' });
      return dryRunId;
    }

    const errors = data?.discountAutomaticFreeShippingCreate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore creazione FreeShipping Discount: ${JSON.stringify(errors)}`);
    }
    const createdId = data?.discountAutomaticFreeShippingCreate?.automaticDiscountNode?.id;
    if (!createdId) {
      throw new Error('Errore creazione FreeShipping Discount: risposta Shopify priva di automaticDiscountNode.id');
    }
    return createdId;
  }

  async updateAutomaticFreeShipping(
    discountId: string,
    params: UpdateAutomaticFreeShippingParams = {}
  ): Promise<string> {
    if (!discountId || !discountId.trim()) {
      throw new Error('[DiscountService] updateAutomaticFreeShipping richiede discountId valido.');
    }

    const mutation = `
      mutation discountAutomaticFreeShippingUpdate($id: ID!, $freeShippingAutomaticDiscount: DiscountAutomaticFreeShippingInput!) {
        discountAutomaticFreeShippingUpdate(id: $id, freeShippingAutomaticDiscount: $freeShippingAutomaticDiscount) {
          automaticDiscountNode { id }
          userErrors { field message }
        }
      }
    `;

    const combinesWith = this.resolveFreeShippingCombinesWith(params);
    const freeShippingAutomaticDiscount: Record<string, any> = {
      combinesWith,
    };

    if (params.title !== undefined) {
      freeShippingAutomaticDiscount.title = this.formatTitle(params.title, params.metaobjectId);
    }
    if (params.startsAt !== undefined) {
      freeShippingAutomaticDiscount.startsAt = params.startsAt;
    }
    if (params.endsAt !== undefined) {
      freeShippingAutomaticDiscount.endsAt = params.endsAt;
    }

    const payload = {
      id: discountId,
      freeShippingAutomaticDiscount,
    };

    logger.info(`[DiscountService] Update FreeShippingDiscount Automatico: ${discountId}`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, payload);

    if (!data && !this.isWritesEnabledFn()) {
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato updateAutomaticFreeShipping -> ${discountId}`, { module: 'shopify-promo' });
      return discountId;
    }

    const errors = data?.discountAutomaticFreeShippingUpdate?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore aggiornamento FreeShipping Discount (${discountId}): ${JSON.stringify(errors)}`);
    }
    return data?.discountAutomaticFreeShippingUpdate?.automaticDiscountNode?.id || discountId;
  }

  // ==========================================
  // ALLINEAMENTO MASSIVO COMBINES_WITH SUGLI SCONTI ATTIVI
  // ==========================================
  async alignActiveDiscountsCombinesWith(
    options: AlignActiveDiscountsOptions = {}
  ): Promise<AlignActiveDiscountsResult> {
    const onlyArcheliaTagged = options.onlyArcheliaTagged ?? false;
    const includeScheduled = options.includeScheduled ?? true;
    const searchQuery = includeScheduled ? 'status:active OR status:scheduled' : 'status:active';

    const QUERY = `
      query ListActiveAutomaticDiscounts($cursor: String, $query: String!) {
        discountNodes(first: 100, after: $cursor, query: $query) {
          pageInfo {
            hasNextPage
            endCursor
          }
          edges {
            node {
              id
              discount {
                __typename
                ... on DiscountAutomaticBasic {
                  title
                  status
                  combinesWith {
                    productDiscounts
                    orderDiscounts
                    shippingDiscounts
                  }
                }
                ... on DiscountAutomaticBxgy {
                  title
                  status
                  combinesWith {
                    productDiscounts
                    orderDiscounts
                    shippingDiscounts
                  }
                }
                ... on DiscountAutomaticFreeShipping {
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
      }
    `;

    let scanned = 0;
    let updated = 0;
    let alreadyAligned = 0;
    let skipped = 0;
    const errors: string[] = [];

    let hasNextPage = true;
    let cursor: string | null = null;
    let pageCount = 0;

    logger.info(
      `[DiscountService] Avvio alignActiveDiscountsCombinesWith (query="${searchQuery}", onlyArcheliaTagged=${onlyArcheliaTagged})`,
      { module: 'shopify-promo' }
    );

    while (hasNextPage && pageCount < 50) {
      pageCount++;
      const data = await this.gql(QUERY, { cursor, query: searchQuery });

      if (!data && !this.isWritesEnabledFn()) {
        logger.info(
          '🛡️ [DRY-RUN DiscountService] alignActiveDiscountsCombinesWith bloccato da ENABLE_GLOBAL_WRITES=false.',
          { module: 'shopify-promo' }
        );
        return {
          scanned: 0,
          updated: 0,
          alreadyAligned: 0,
          skipped: 0,
          errors: [],
          dryRun: true,
        };
      }

      const connection = data?.discountNodes;
      const edges = connection?.edges || [];

      if (edges.length === 0) {
        break;
      }

      for (const edge of edges) {
        const node = edge?.node;
        if (!node?.id || !node?.discount) continue;

        scanned++;
        const discount = node.discount;
        const typename: string | undefined = discount.__typename;
        const title: string = discount.title || '';

        if (
          typename !== 'DiscountAutomaticBasic' &&
          typename !== 'DiscountAutomaticBxgy' &&
          typename !== 'DiscountAutomaticFreeShipping'
        ) {
          skipped++;
          continue;
        }

        if (onlyArcheliaTagged && !title.includes('[ID:')) {
          skipped++;
          continue;
        }

        const cw = discount.combinesWith;

        try {
          if (typename === 'DiscountAutomaticBasic') {
            if (
              cw?.productDiscounts === false &&
              cw?.orderDiscounts === false &&
              cw?.shippingDiscounts === true
            ) {
              alreadyAligned++;
              continue;
            }
            await this.updateAutomaticBasicDiscount(node.id, {
              combinesWith: {
                productDiscounts: false,
                orderDiscounts: false,
                shippingDiscounts: true,
              },
            });
            updated++;
          } else if (typename === 'DiscountAutomaticBxgy') {
            if (
              cw?.productDiscounts === false &&
              cw?.orderDiscounts === false &&
              cw?.shippingDiscounts === true
            ) {
              alreadyAligned++;
              continue;
            }
            await this.updateAutomaticBxgyDiscount(node.id, {
              combinesWith: {
                productDiscounts: false,
                orderDiscounts: false,
                shippingDiscounts: true,
              },
            });
            updated++;
          } else if (typename === 'DiscountAutomaticFreeShipping') {
            if (cw?.productDiscounts === true && cw?.orderDiscounts === true) {
              alreadyAligned++;
              continue;
            }
            await this.updateAutomaticFreeShipping(node.id, {
              combinesWith: {
                productDiscounts: true,
                orderDiscounts: true,
              },
            });
            updated++;
          }
        } catch (err: any) {
          const msg = `Errore allineamento combinesWith su ${node.id} (${typename}): ${err.message}`;
          logger.error(msg, { module: 'shopify-promo' });
          errors.push(msg);
        }
      }

      hasNextPage = Boolean(connection?.pageInfo?.hasNextPage);
      cursor = connection?.pageInfo?.endCursor ?? null;
    }

    logger.info(
      `[DiscountService] alignActiveDiscountsCombinesWith completato: scanned=${scanned}, updated=${updated}, alreadyAligned=${alreadyAligned}, skipped=${skipped}, errors=${errors.length}`,
      { module: 'shopify-promo' }
    );

    return {
      scanned,
      updated,
      alreadyAligned,
      skipped,
      errors,
      dryRun: false,
    };
  }

  // ==========================================
  // METODI DI CANCELLAZIONE
  // ==========================================

  /**
   * Elimina uno sconto conoscendo già l'ID esatto (Automatic o Code)
   */
  async deleteDiscountById(gid: string, isCode: boolean): Promise<void> {
    const mutation = isCode
      ? `mutation discountCodeDelete($id: ID!) { discountCodeDelete(id: $id) { deletedCodeDiscountId userErrors { field message } } }`
      : `mutation discountAutomaticDelete($id: ID!) { discountAutomaticDelete(id: $id) { deletedAutomaticDiscountId userErrors { field message } } }`;

    logger.info(`[DiscountService] Esecuzione Hard Delete per sconto: ${gid}`, { module: 'shopify-promo' });
    const data = await this.gql(mutation, { id: gid });

    if (!data && !this.isWritesEnabledFn()) {
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato deleteDiscountById (${gid}, isCode=${isCode})`, { module: 'shopify-promo' });
      return;
    }

    const errors = data?.discountCodeDelete?.userErrors || data?.discountAutomaticDelete?.userErrors;
    if (errors && errors.length > 0) {
      throw new Error(`Errore delete discount ${gid}: ${JSON.stringify(errors)}`);
    }
  }

  /**
   * Interroga Shopify via filter title per trovare lo sconto nativo legato all'ID metaobject
   */
  async deleteDiscountsLinkedToMetaobject(metaobjectId: string): Promise<number> {
    const idHash = metaobjectId.split('/').pop() || metaobjectId;
    const filterTerm = `[ID:${idHash}]`;

    logger.info(`[DiscountService] Ricerca sconti attivi con tag: ${filterTerm}`, { module: 'shopify-promo' });

    const QUERY = `
      query searchDiscounts($query: String!) {
        discountNodes(first: 10, query: $query) {
          edges {
            node {
              id
              discount {
                ... on DiscountAutomaticApp { title }
                ... on DiscountAutomaticBasic { title }
                ... on DiscountAutomaticBxgy { title }
                ... on DiscountAutomaticFreeShipping { title }
                ... on DiscountCodeApp { title }
                ... on DiscountCodeBasic { title }
                ... on DiscountCodeBxgy { title }
                ... on DiscountCodeFreeShipping { title }
              }
            }
          }
        }
      }
    `;

    const data = await this.gql(QUERY, { query: `title:*${filterTerm}*` });
    if (!data && !this.isWritesEnabledFn()) {
      logger.info(`🛡️ [DRY-RUN DiscountService] Simulato deleteDiscountsLinkedToMetaobject (${metaobjectId})`, { module: 'shopify-promo' });
      return 0;
    }

    const nodes = data?.discountNodes?.edges || [];

    let deleted = 0;
    for (const edge of nodes) {
      const gid = edge.node.id;
      try {
        await this.deleteDiscountById(gid, false);
        deleted++;
      } catch (e1: any) {
        try {
          await this.deleteDiscountById(gid, true);
          deleted++;
        } catch (e2: any) {
          logger.warn(
            `Impossibile eliminare lo sconto GID ${gid}. Errore Auto: ${e1.message}. Errore Code: ${e2.message}`,
            { module: 'shopify-promo' }
          );
        }
      }
    }

    return deleted;
  }

  // ==========================================
  // GENERAZIONE SCONTI VOLATILI (Marketing Winback)
  // ==========================================

  /**
   * Genera uno sconto univoco a codice per i recuperi carrello / winback.
   */
  async generateWinbackDiscount(): Promise<string> {
    const code = `WINBACK-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
    const startsAt = new Date().toISOString();
    const endsAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

    await this.createCodeBasicDiscount({
      title: `Winback Sconto (${code})`,
      metaobjectId: 'winback-auto-generated',
      code,
      percentage: 0.1,
      startsAt,
      endsAt,
    });

    return code;
  }
}

export const shopifyDiscountService = new ShopifyDiscountService();
