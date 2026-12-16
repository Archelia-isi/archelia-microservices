import { env, imageService as coreImageService, isPlaceholderImageUrl, logger } from '@archelia/core';
import { prisma, Prisma } from '@archelia/database';

function sameStringArray(a: unknown, b: string[]): boolean {
  if (!Array.isArray(a)) return b.length === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (String(a[i] || '') !== b[i]) return false;
  }
  return true;
}

class ZucchettiImageSyncService {
  async loadImageMap() {
    return coreImageService.loadImageMap();
  }

  async reloadImageMap() {
    return coreImageService.reloadImageMap();
  }

  extractShortCode(sku: string): string {
    return coreImageService.extractShortCode(sku);
  }

  buildImageUrl(publicId: string): string {
    return coreImageService.buildImageUrl(publicId);
  }

  async getImagesForSku(sku: string): Promise<string[]> {
    return coreImageService.getImagesForSku(sku);
  }

  /**
   * Sincronizzazione differenziale sicura delle immagini Cloudinary sui prodotti DB:
   * - Usa le credenziali centralizzate di `@archelia/core`.
   * - Se la mappa Cloudinary è vuota (errore rete/API), interrompe con errore SENZA mai azzerare `imageUrl` sul DB.
   * - Preserva eventuali immagini non-Cloudinary (es. URL Elmark) se uno SKU non è presente su `mappa_immagini.json`.
   * - Aggiorna in batch solo i prodotti le cui immagini sono effettivamente cambiate.
   */
  async syncImages() {
    logger.info('📸 Inizio sync differenziale immagini da Cloudinary...');

    if (!env.ENABLE_GLOBAL_WRITES) {
      logger.warn('⚠️ ENABLE_GLOBAL_WRITES è false. Bypass sync immagini su Neon per sicurezza.');
      return { total: 0, withImages: 0, withoutImages: 0, updated: 0, skipped: 0, errors: 0 };
    }

    const loadedMap = await coreImageService.reloadImageMap();
    const mapKeysCount = Object.keys(loadedMap || {}).length;
    if (mapKeysCount === 0) {
      throw new Error(
        'Mappa immagini Cloudinary vuota o non raggiungibile: sync interrotto per proteggere le immagini esistenti sul DB.'
      );
    }

    const products = await prisma.product.findMany({
      select: { id: true, sku: true, imageUrl: true, imageUrls: true },
    });

    let withImages = 0;
    let withoutImages = 0;
    let updated = 0;
    let skipped = 0;
    let errors = 0;

    const pendingUpdates: Array<{
      id: string;
      imageUrl: string | null;
      imageUrls: string[] | typeof Prisma.DbNull;
    }> = [];
    const placeholderCache = new Map<string, boolean>();

    for (const product of products) {
      const urls = await coreImageService.getImagesForSku(product.sku);

      if (urls.length > 0) {
        withImages++;
        const nextPrimary = urls[0];
        const unchanged =
          product.imageUrl === nextPrimary && sameStringArray(product.imageUrls, urls);

        if (unchanged) {
          skipped++;
        } else {
          pendingUpdates.push({
            id: product.id,
            imageUrl: nextPrimary,
            imageUrls: urls,
          });
        }
      } else {
        withoutImages++;
        const currentUrl = typeof product.imageUrl === 'string' ? product.imageUrl.trim() : '';
        const isExistingCloudinaryProdotti =
          currentUrl.includes('res.cloudinary.com') && currentUrl.includes('/prodotti/');

        // Azzera se prima puntava a Cloudinary `/prodotti/` rimossa oppure se l'URL esterno è un placeholder "NO IMAGE AVAILABLE"
        const isPlaceholderExternal = currentUrl
          ? await isPlaceholderImageUrl(currentUrl, placeholderCache)
          : false;
        if (isExistingCloudinaryProdotti || isPlaceholderExternal) {
          pendingUpdates.push({
            id: product.id,
            imageUrl: null,
            imageUrls: Prisma.DbNull,
          });
        } else {
          skipped++;
        }
      }
    }

    const CONCURRENCY = 20;
    for (let i = 0; i < pendingUpdates.length; i += CONCURRENCY) {
      const batch = pendingUpdates.slice(i, i + CONCURRENCY);
      const settled = await Promise.allSettled(
        batch.map((u) =>
          prisma.product.update({
            where: { id: u.id },
            data: {
              imageUrl: u.imageUrl,
              imageUrls: u.imageUrls,
            },
          })
        )
      );
      for (const s of settled) {
        if (s.status === 'fulfilled') updated++;
        else errors++;
      }
    }

    const result = {
      total: products.length,
      withImages,
      withoutImages,
      updated,
      skipped,
      errors,
    };
    logger.info(`📸 Sync immagini completato! Risultato: ${JSON.stringify(result)}`);
    return result;
  }
}

export const imageService = new ZucchettiImageSyncService();
