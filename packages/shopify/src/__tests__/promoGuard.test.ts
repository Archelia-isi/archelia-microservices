import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { logger, redis } from '@archelia/core';
import {
  PromoGuardService,
  WAREHOUSE_EK_LOCATION_ID,
  WAREHOUSE_PR_LOCATION_ID,
  assertSingleWarehouseBundle,
  getOmnibusLowestPrice30d,
} from '../promo/PromoGuardService.js';

const originalRedisPublish = redis.publish.bind(redis);
(redis as any).publish = async () => 0;

after(async () => {
  (redis as any).publish = originalRedisPublish;
  if (typeof (logger as any).flush === 'function') {
    (logger as any).flush();
  }
  setImmediate(() => {
    const handles: any[] = (process as any)._getActiveHandles?.() ?? [];
    for (const h of handles) {
      if (h && typeof h.unref === 'function') {
        h.unref();
      }
    }
  }).unref();
});

function createPrismaMock(options: {
  products?: Array<{ id: string; sku: string; price?: number; stock?: number; stockEk?: number }>;
  priceHistory?: Array<{ productId: string; oldPrice: number; newPrice: number; changedAt: Date }>;
}) {
  const products = options.products ?? [];
  const priceHistory = options.priceHistory ?? [];
  let lastPriceHistoryQuery: any = null;

  return {
    getLastPriceHistoryQuery: () => lastPriceHistoryQuery,
    product: {
      async findMany({ where }: any) {
        const inSkus: string[] = where?.sku?.in ?? [];
        return products.filter((p) => inSkus.includes(p.sku));
      },
      async findUnique({ where }: any) {
        return products.find((p) => p.id === where?.id) ?? null;
      },
    },
    priceHistory: {
      async findMany(args: any) {
        lastPriceHistoryQuery = args;
        const pid = args?.where?.productId;
        const gte: Date | undefined = args?.where?.changedAt?.gte;
        return priceHistory
          .filter((row) => row.productId === pid && (!gte || row.changedAt >= gte))
          .sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime());
      },
    },
  };
}

describe('PromoGuardService — Fase 4: Guardia Mono-Deposito (PR XOR EK)', () => {
  it('accetta bundle con tutti gli SKU esclusivamente su Piano Cappelle (PR, 117697904904)', async () => {
    const db = createPrismaMock({
      products: [
        { id: 'p1', sku: 'SKU-A', stock: 12, stockEk: 0 },
        { id: 'p2', sku: 'SKU-B', stock: 4, stockEk: 0 },
      ],
    });

    const result = await assertSingleWarehouseBundle(['SKU-A', 'SKU-B', 'SKU-A'], { prisma: db });
    assert.deepEqual(result, {
      warehouse: 'PR',
      locationId: WAREHOUSE_PR_LOCATION_ID,
      skus: ['SKU-A', 'SKU-B'],
    });
  });

  it('accetta bundle con tutti gli SKU esclusivamente su Elmark (EK, 119021371656)', async () => {
    const db = createPrismaMock({
      products: [
        { id: 'p1', sku: 'ELK-1', stock: 0, stockEk: 8 },
        { id: 'p2', sku: 'ELK-2', stock: 0, stockEk: 15 },
      ],
    });

    const guard = new PromoGuardService({ prisma: db });
    const result = await guard.assertSingleWarehouseBundle(['ELK-1', 'ELK-2']);
    assert.deepEqual(result, {
      warehouse: 'EK',
      locationId: WAREHOUSE_EK_LOCATION_ID,
      skus: ['ELK-1', 'ELK-2'],
    });
  });

  it('lancia errore dettagliato se il bundle mescola SKU su PR ed EK', async () => {
    const db = createPrismaMock({
      products: [
        { id: 'p1', sku: 'SKU-PR', stock: 5, stockEk: 0 },
        { id: 'p2', sku: 'SKU-EK', stock: 0, stockEk: 7 },
      ],
    });

    await assert.rejects(
      () => assertSingleWarehouseBundle(['SKU-PR', 'SKU-EK'], { prisma: db }),
      (err: Error) => {
        assert.match(err.message, /mescola depositi diversi/);
        assert.match(err.message, /SKU-PR/);
        assert.match(err.message, /SKU-EK/);
        assert.match(err.message, /117697904904/);
        assert.match(err.message, /119021371656/);
        return true;
      }
    );
  });

  it('lancia errore dettagliato se uno SKU ha stock contemporaneamente su PR ed EK (violazione XOR)', async () => {
    const db = createPrismaMock({
      products: [{ id: 'p1', sku: 'SKU-BOTH', stock: 3, stockEk: 2 }],
    });

    await assert.rejects(
      () => assertSingleWarehouseBundle(['SKU-BOTH'], { prisma: db }),
      /PR XOR EK.*SKU-BOTH/
    );
  });

  it('lancia errore dettagliato per SKU mancanti, out-of-stock o lista vuota', async () => {
    const db = createPrismaMock({
      products: [{ id: 'p1', sku: 'SKU-ZERO', stock: 0, stockEk: 0 }],
    });

    await assert.rejects(() => assertSingleWarehouseBundle([], { prisma: db }), /almeno uno SKU/);
    await assert.rejects(
      () => assertSingleWarehouseBundle(['SKU-MISSING'], { prisma: db }),
      /SKU non trovati su Neon: SKU-MISSING/
    );
    await assert.rejects(
      () => assertSingleWarehouseBundle(['SKU-ZERO'], { prisma: db }),
      /senza stock disponibile.*SKU-ZERO/
    );
  });
});

describe('PromoGuardService — Fase 4: Storico Prezzi 30gg Omnibus Art. 17-bis', () => {
  it('restituisce il prezzo minimo tra Product.price e priceHistory (oldPrice/newPrice) negli ultimi 30gg', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const db = createPrismaMock({
      products: [{ id: 'prod-1', sku: 'SKU-1', price: 99.9 }],
      priceHistory: [
        // Fuori finestra (> 30gg fa): 45.00 NON deve essere considerato
        {
          productId: 'prod-1',
          oldPrice: 45.0,
          newPrice: 95.0,
          changedAt: new Date('2026-11-01T10:00:00Z'),
        },
        // Dentro finestra 30gg: minimo 74.50 (oldPrice)
        {
          productId: 'prod-1',
          oldPrice: 74.5,
          newPrice: 89.0,
          changedAt: new Date('2026-11-20T10:00:00Z'),
        },
        {
          productId: 'prod-1',
          oldPrice: 89.0,
          newPrice: 99.9,
          changedAt: new Date('2026-12-05T10:00:00Z'),
        },
      ],
    });

    const lowest = await getOmnibusLowestPrice30d('prod-1', now, { prisma: db });
    assert.equal(lowest, 74.5);

    const query = db.getLastPriceHistoryQuery();
    assert.equal(query.where.productId, 'prod-1');
    assert.equal(
      query.where.changedAt.gte.toISOString(),
      new Date('2026-11-10T10:00:00Z').toISOString()
    );
  });

  it('usa Product.price attuale se non ci sono variazioni negli ultimi 30gg', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const db = createPrismaMock({
      products: [{ id: 'prod-2', sku: 'SKU-2', price: 120.45 }],
      priceHistory: [],
    });

    const lowest = await getOmnibusLowestPrice30d('prod-2', now, { prisma: db });
    assert.equal(lowest, 120.45);
  });

  it('lancia errore se il prodotto non esiste o non ha prezzi validi (> 0)', async () => {
    const db = createPrismaMock({
      products: [{ id: 'prod-zero', sku: 'SKU-Z', price: 0 }],
      priceHistory: [],
    });

    await assert.rejects(
      () => getOmnibusLowestPrice30d('prod-missing', new Date(), { prisma: db }),
      /Prodotto non trovato/
    );
    await assert.rejects(
      () => getOmnibusLowestPrice30d('prod-zero', new Date(), { prisma: db }),
      /Nessun prezzo valido/
    );
  });
});
