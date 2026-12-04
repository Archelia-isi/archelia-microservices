/**
 * P0-04 — Strategia di backoff `custom` per la coda `shopify-orders` (attempts: 6).
 * - Interlock cliente non ancora SYNCED / ordine già in lavorazione da un altro job: 10s, 20s, 30s, ... (lineare)
 * - Errori ERP/rete: 10s, 20s, 40s, 80s, 160s (esponenziale, max 5 minuti)
 * Il tipo errore è riconosciuto per `name` (robusto anche se l'istanza non è la stessa classe).
 */
export function orderBackoffStrategy(attemptsMade: number, _type?: string, err?: Error): number {
  const name = err?.name || '';
  if (name === 'ZucchettiCustomerNotReadyError' || name === 'OrderSyncInProgressError') {
    return Math.max(1, attemptsMade) * 10_000;
  }
  return Math.min(5 * 60_000, Math.pow(2, Math.max(0, attemptsMade - 1)) * 10_000);
}
