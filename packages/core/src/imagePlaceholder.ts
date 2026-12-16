import crypto from 'node:crypto';

/**
 * Hash MD5 noti delle immagini finte "NO IMAGE AVAILABLE" restituite con HTTP 200 dai server Elmark.
 */
export const PLACEHOLDER_IMAGE_MD5_SET = new Set<string>([
  '5cf7b9074389bd3d5c97d5bd5f3102cb', // PNG 400x400, 7.133 byte (elmarkstore.eu)
  '3a4d9d8178a1f81249a364e0624621d6', // WebP 400x400, 7.191 byte (elmarkstore.eu convertita)
  '1343a8803d113e298f810b95e006c1d8', // PNG 101.361 byte (elmarkholding.eu/images/no_image.png)
]);

export function isPlaceholderImageHash(md5Hex: string | null | undefined): boolean {
  if (!md5Hex) return false;
  return PLACEHOLDER_IMAGE_MD5_SET.has(String(md5Hex).trim().toLowerCase());
}

export function isPlaceholderImageUrlPattern(url: string | null | undefined): boolean {
  if (!url) return true;
  const clean = String(url).trim().toLowerCase();
  if (!clean) return true;
  return clean.includes('/images/no_image.png') || clean.includes('no_image_available');
}

/**
 * Scarica l'immagine (con cache opzionale e timeout 8s) e verifica se il suo hash MD5
 * corrisponde a un placeholder noto "NO IMAGE AVAILABLE".
 */
export async function isPlaceholderImageUrl(
  url: string,
  cache?: Map<string, boolean>
): Promise<boolean> {
  const clean = String(url || '').trim();
  if (!clean || isPlaceholderImageUrlPattern(clean)) return true;
  if (cache?.has(clean)) return cache.get(clean) as boolean;

  // Le immagini Cloudinary /prodotti/ non sono i placeholder remoti Elmark; saltiamo il fetch su quelle
  if (clean.includes('res.cloudinary.com') && clean.includes('/prodotti/')) {
    cache?.set(clean, false);
    return false;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(clean, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) {
      // Marca come placeholder SOLO se il server risponde HTTP 200 con i byte dell'immagine finta
      cache?.set(clean, false);
      return false;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const md5 = crypto.createHash('md5').update(buf).digest('hex');
    const isPh = isPlaceholderImageHash(md5);
    cache?.set(clean, isPh);
    return isPh;
  } catch {
    return false;
  }
}

export async function filterOutPlaceholderImageUrls(
  urls: string[],
  cache?: Map<string, boolean>
): Promise<{ validUrls: string[]; removedPlaceholderUrls: string[] }> {
  const validUrls: string[] = [];
  const removedPlaceholderUrls: string[] = [];
  for (const url of urls) {
    const isPh = await isPlaceholderImageUrl(url, cache);
    if (isPh) removedPlaceholderUrls.push(url);
    else validUrls.push(url);
  }
  return { validUrls, removedPlaceholderUrls };
}
