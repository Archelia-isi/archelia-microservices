import '@archelia/core';
import { prisma } from '@archelia/database';

export const WAREHOUSE_PR_LOCATION_ID = '117697904904';
export const WAREHOUSE_EK_LOCATION_ID = '119021371656';

export type WarehouseCode = 'PR' | 'EK';

export interface SingleWarehouseBundleResult {
  warehouse: WarehouseCode;
  locationId: string;
  skus: string[];
}

export interface PromoGuardDeps {
  prisma?: any;
}

const OMNIBUS_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Guardie operative per promozioni e bundle (Fase 4):
 * - Guardia Mono-Deposito per Kit/Bundle: Piano Cappelle (PR) XOR Elmark (EK).
 * - Storico Prezzi 30gg conforme alla Direttiva Omnibus (Art. 17-bis D.Lgs. 26/2023).
 */
export class PromoGuardService {
  private readonly db: any;

  constructor(deps: PromoGuardDeps = {}) {
    this.db = deps.prisma ?? prisma;
  }

  /**
   * Verifica su Neon che tutti gli SKU di un Kit/Bundle abbiano stock esclusivamente
   * su Piano Cappelle (`PR`, location `117697904904`) XOR Elmark (`EK`, location `119021371656`).
   * Lancia un errore dettagliato se mancano SKU, se non c'è stock, se uno SKU ha stock su entrambi
   * i depositi o se il bundle mescola SKU di depositi diversi.
   */
  async assertSingleWarehouseBundle(skus: string[]): Promise<SingleWarehouseBundleResult> {
    const normalizedSkus = Array.from(
      new Set((skus || []).map((s) => String(s ?? '').trim()).filter((s) => s.length > 0))
    );

    if (normalizedSkus.length === 0) {
      throw new Error('[PromoGuardService] assertSingleWarehouseBundle richiede almeno uno SKU valido.');
    }

    const products: Array<{
      id: string;
      sku: string;
      stock: number | null;
      stockEk: number | null;
    }> = await this.db.product.findMany({
      where: { sku: { in: normalizedSkus } },
      select: { id: true, sku: true, stock: true, stockEk: true },
    });

    const bySku = new Map(products.map((p) => [p.sku, p]));
    const missingSkus = normalizedSkus.filter((sku) => !bySku.has(sku));
    if (missingSkus.length > 0) {
      throw new Error(
        `[PromoGuardService] Bundle mono-deposito non validabile: SKU non trovati su Neon: ${missingSkus.join(', ')}.`
      );
    }

    const prSkus: string[] = [];
    const ekSkus: string[] = [];
    const dualWarehouseSkus: string[] = [];
    const outOfStockSkus: string[] = [];

    for (const sku of normalizedSkus) {
      const p = bySku.get(sku)!;
      const stockPr = Number(p.stock ?? 0);
      const stockEk = Number(p.stockEk ?? 0);
      const hasPr = Number.isFinite(stockPr) && stockPr > 0;
      const hasEk = Number.isFinite(stockEk) && stockEk > 0;

      if (hasPr && hasEk) {
        dualWarehouseSkus.push(`${sku} (PR=${stockPr}, EK=${stockEk})`);
      } else if (hasPr) {
        prSkus.push(sku);
      } else if (hasEk) {
        ekSkus.push(sku);
      } else {
        outOfStockSkus.push(`${sku} (PR=${stockPr}, EK=${stockEk})`);
      }
    }

    if (dualWarehouseSkus.length > 0) {
      throw new Error(
        `[PromoGuardService] Violazione guardia mono-deposito (PR XOR EK): SKU con stock simultaneo su Piano Cappelle (PR, ${WAREHOUSE_PR_LOCATION_ID}) ed Elmark (EK, ${WAREHOUSE_EK_LOCATION_ID}): ${dualWarehouseSkus.join(', ')}.`
      );
    }

    if (outOfStockSkus.length > 0) {
      throw new Error(
        `[PromoGuardService] Bundle mono-deposito non validabile: SKU senza stock disponibile né su PR (${WAREHOUSE_PR_LOCATION_ID}) né su EK (${WAREHOUSE_EK_LOCATION_ID}): ${outOfStockSkus.join(', ')}.`
      );
    }

    if (prSkus.length > 0 && ekSkus.length > 0) {
      throw new Error(
        `[PromoGuardService] Violazione guardia mono-deposito: il bundle mescola depositi diversi. Piano Cappelle PR (${WAREHOUSE_PR_LOCATION_ID}): [${prSkus.join(', ')}] vs Elmark EK (${WAREHOUSE_EK_LOCATION_ID}): [${ekSkus.join(', ')}].`
      );
    }

    const warehouse: WarehouseCode = prSkus.length > 0 ? 'PR' : 'EK';
    const locationId = warehouse === 'PR' ? WAREHOUSE_PR_LOCATION_ID : WAREHOUSE_EK_LOCATION_ID;

    return {
      warehouse,
      locationId,
      skus: normalizedSkus,
    };
  }

  /**
   * Interroga `prisma.priceHistory` negli ultimi 30 giorni + `Product.price` attuale
   * restituendo il prezzo minimo applicato negli ultimi 30 giorni (Omnibus Art. 17-bis).
   */
  async getOmnibusLowestPrice30d(productId: string, referenceDate: Date = new Date()): Promise<number> {
    const cleanId = String(productId ?? '').trim();
    if (!cleanId) {
      throw new Error('[PromoGuardService] getOmnibusLowestPrice30d richiede un productId valido.');
    }

    const product: { id: string; sku: string; price: number | null } | null =
      await this.db.product.findUnique({
        where: { id: cleanId },
        select: { id: true, sku: true, price: true },
      });

    if (!product) {
      throw new Error(`[PromoGuardService] Prodotto non trovato su Neon per productId=${cleanId}.`);
    }

    const since = new Date(referenceDate.getTime() - OMNIBUS_WINDOW_MS);
    const historyRows: Array<{
      oldPrice: number | null;
      newPrice: number | null;
      changedAt: Date;
    }> = await this.db.priceHistory.findMany({
      where: {
        productId: cleanId,
        changedAt: { gte: since },
      },
      select: { oldPrice: true, newPrice: true, changedAt: true },
      orderBy: { changedAt: 'asc' },
    });

    const candidatePrices: number[] = [];
    if (typeof product.price === 'number' && Number.isFinite(product.price) && product.price > 0) {
      candidatePrices.push(product.price);
    }

    for (const row of historyRows) {
      if (typeof row.oldPrice === 'number' && Number.isFinite(row.oldPrice) && row.oldPrice > 0) {
        candidatePrices.push(row.oldPrice);
      }
      if (typeof row.newPrice === 'number' && Number.isFinite(row.newPrice) && row.newPrice > 0) {
        candidatePrices.push(row.newPrice);
      }
    }

    if (candidatePrices.length === 0) {
      throw new Error(
        `[PromoGuardService] Nessun prezzo valido (> 0) disponibile negli ultimi 30gg per productId=${cleanId} (SKU=${product.sku}).`
      );
    }

    return round2(Math.min(...candidatePrices));
  }
}

export const promoGuardService = new PromoGuardService();

export async function assertSingleWarehouseBundle(
  skus: string[],
  deps?: PromoGuardDeps
): Promise<SingleWarehouseBundleResult> {
  const svc = deps ? new PromoGuardService(deps) : promoGuardService;
  return svc.assertSingleWarehouseBundle(skus);
}

export async function getOmnibusLowestPrice30d(
  productId: string,
  referenceDate?: Date,
  deps?: PromoGuardDeps
): Promise<number> {
  const svc = deps ? new PromoGuardService(deps) : promoGuardService;
  return svc.getOmnibusLowestPrice30d(productId, referenceDate);
}
