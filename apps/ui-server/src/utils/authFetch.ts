/**
 * P0-09 — Interceptor globale `fetch` per Archelia OS.
 *
 * Diverse app legacy (Infinity, Immagini, Marketing, Ordini/Settings, Equalizzatore, Typesense) chiamano
 * l'api-gateway con `fetch()` senza header `Authorization`. Ora che i relativi moduli admin richiedono
 * JWT ADMIN/MASTER (`requireAdmin`), questo interceptor aggiunge automaticamente `Bearer <token>`
 * SOLO alle richieste dirette all'origin dell'api-gateway (o relative `/api/...`), e solo se la chiamata
 * non ha già un proprio header `Authorization`. Il token non viene mai inviato a domini terzi.
 */
const API_URL: string =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD ? 'https://api-gateway-production-2ec6.up.railway.app' : 'http://localhost:3000');

function resolveOrigin(url: string): string | null {
  try {
    return new URL(url, window.location.origin).origin;
  } catch {
    return null;
  }
}

const API_ORIGIN = resolveOrigin(API_URL);

export function shouldAttachArcheliaToken(requestUrl: string): boolean {
  if (!requestUrl) return false;
  if (requestUrl.startsWith('/api/')) return true;
  const origin = resolveOrigin(requestUrl);
  return Boolean(origin && API_ORIGIN && origin === API_ORIGIN);
}

let installed = false;

export function installArcheliaAuthFetch(): void {
  if (installed || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  installed = true;
  const nativeFetch = window.fetch.bind(window);

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    try {
      const requestUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const token = localStorage.getItem('token');
      if (token && shouldAttachArcheliaToken(requestUrl)) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (!headers.has('Authorization')) {
          headers.set('Authorization', `Bearer ${token}`);
          return nativeFetch(input, { ...(init || {}), headers });
        }
      }
    } catch {
      // In caso di errore inatteso si ricade sulla fetch nativa senza modifiche
    }
    return nativeFetch(input, init);
  };
}
