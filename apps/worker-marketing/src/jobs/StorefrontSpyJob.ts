import { Job } from 'bullmq';
import { isDatabaseSafeToWrite, log } from '@archelia/core';
import { prisma } from '@archelia/database';
import { shopifyPromoService } from '@archelia/shopify';

const PROMO_METAOBJECT_TYPES = new Set([
  'archelia_promozione',
  'archelia_giornaliero',
  'archelia_orario',
]);

type PushSequenceType =
  | 'ABANDONED_CART_PUSH'
  | 'BROWSE_PUSH'
  | 'WINBACK_PUSH'
  | 'PROMO_PUSH';

interface NormalizedSequenceStep {
  delayHours: number;
  delayDays: number;
  templateId: string | null;
}

/**
 * Memoria lock in-process per prevenire race condition su chiamate concorrenti per la stessa email.
 */
const marketingSyncLocks = new Set<string>();

/**
 * Normalizza il payload grezzo di Shopify `/cart.js` prima di salvarlo nel DB.
 * Rimuove campi verbosi (`product_description`, `discount_allocations`, ecc.)
 * e converte eventuali prezzi float in centesimi interi per uniformità con il formato APP.
 */
export function normalizeWebCartPayload(raw: any): {
  token: string | undefined;
  item_count: number;
  total_price: number;
  currency: string;
  items: Array<{
    id: any;
    variant_id: any;
    product_id: any;
    sku: string;
    title: string;
    image: string;
    price: number;
    line_price: number;
    quantity: number;
    vendor: string;
  }>;
} {
  const normalizePrice = (p: any): number => {
    if (p === undefined || p === null) return 0;
    if (typeof p === 'string' && p.includes('.')) return Math.round(parseFloat(p) * 100);
    if (typeof p === 'number' && !Number.isInteger(p)) return Math.round(p * 100);
    const num = Number(p);
    return Number.isFinite(num) ? num : 0;
  };

  const rawObj = raw && typeof raw === 'object' ? raw : {};
  const items = Array.isArray(rawObj.items)
    ? rawObj.items.map((item: any) => ({
        id: item?.id,
        variant_id: item?.variant_id,
        product_id: item?.product_id,
        sku: item?.sku || '',
        title: item?.product_title || item?.title || '',
        image: item?.featured_image?.url || item?.image || '',
        price: normalizePrice(item?.price), // centesimi
        line_price: normalizePrice(item?.final_line_price ?? item?.line_price),
        quantity: item?.quantity || 1,
        vendor: item?.vendor || '',
      }))
    : [];

  return {
    token: rawObj.token,
    item_count: rawObj.item_count ?? items.length,
    total_price:
      typeof rawObj.total_price === 'number'
        ? rawObj.total_price
        : typeof rawObj.total_price === 'string'
          ? normalizePrice(rawObj.total_price)
          : 0,
    currency: rawObj.currency || 'EUR',
    items,
  };
}

function parseJsonObjectSafe(value: unknown): any {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value === 'object') {
    return value;
  }
  return null;
}

/**
 * Normalizza step di sequenza supportando sia il formato V1 (`{ delayHours, delayDays, templateId }`)
 * sia il formato V2 UI (`{ delay, template }`).
 */
export function parseSequenceSteps(rawSequence: unknown): NormalizedSequenceStep[] {
  let arr: unknown[] = [];
  if (Array.isArray(rawSequence)) {
    arr = rawSequence;
  } else if (typeof rawSequence === 'string' && rawSequence.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawSequence);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      arr = [];
    }
  }

  return arr
    .filter((item): item is Record<string, any> => Boolean(item && typeof item === 'object'))
    .map((step) => {
      const delayHoursRaw = step.delayHours ?? step.delay ?? 0;
      const delayDaysRaw = step.delayDays ?? step.delay ?? 0;
      const delayHours = Number.isFinite(Number(delayHoursRaw)) ? Number(delayHoursRaw) : 0;
      const delayDays = Number.isFinite(Number(delayDaysRaw)) ? Number(delayDaysRaw) : 0;

      const rawTemplate = step.templateId ?? step.template ?? null;
      const templateId =
        typeof rawTemplate === 'string' && rawTemplate.trim().length > 0
          ? rawTemplate.trim()
          : null;

      return { delayHours, delayDays, templateId };
    });
}

function normalizeShopifyNumericCustomerId(rawId: unknown): string | null {
  if (rawId === undefined || rawId === null) return null;
  const str = String(rawId).trim();
  if (!str) return null;
  if (str.includes('gid://shopify/Customer/')) {
    return str.split('/').pop() || str;
  }
  if (str.startsWith('gid://')) {
    return str.split('/').pop() || str;
  }
  return str;
}

export function classifyDeviceCategory(userAgent: string): 'Tablet' | 'Mobile' | 'Desktop' {
  if (/tablet|ipad|playbook|silk/i.test(userAgent)) {
    return 'Tablet';
  }
  if (/mobile|iphone|ipod|android|windows phone/i.test(userAgent)) {
    return 'Mobile';
  }
  return 'Desktop';
}

async function tryLookupGeoIp(
  ip: string
): Promise<{ city: string | null; country: string | null }> {
  const cleanIp = (ip || '').split(',')[0]?.trim() || '';
  if (!cleanIp) {
    return { city: null, country: null };
  }
  try {
    const modName = 'geoip-lite';
    const geoModule: any = await import(modName);
    const geoip = geoModule?.default ?? geoModule;
    if (geoip && typeof geoip.lookup === 'function') {
      const geo = geoip.lookup(cleanIp);
      if (geo) {
        return {
          city: geo.city || null,
          country: geo.country || null,
        };
      }
    }
  } catch {
    // Modulo geoip-lite opzionale non installato nel workspace: fallback sicuro a null
  }
  return { city: null, country: null };
}

export class StorefrontSpyJob {
  static async process(job: Job) {
    switch (job.name) {
      case 'custom-cart-spy':
        return await this.processCustomCartSpy(job.data);
      case 'custom-browse-spy':
        return await this.processCustomBrowseSpy(job.data);
      case 'analytics-spy':
        return await this.processAnalyticsSpy(job.data);
      case 'metaobject-update':
        return await this.processMetaobjectUpdate(job.data);
      case 'cart-update':
        return await this.processNativeCartUpdate(job.data);
      case 'checkout-update':
        return await this.processNativeCheckoutUpdate(job.data);
      case 'order-completed':
        return await this.processOrderCompleted(job.data);
      case 'checkout-create':
        log.info(
          '[StorefrontSpyJob] Webhook checkout-create ricevuto (in attesa di checkout-update per dati completi).',
          { module: 'worker-marketing' }
        );
        return { received: true, skipped: true };
      default:
        log.warn(`[StorefrontSpyJob] Job non riconosciuto: ${job.name}`, {
          module: 'worker-marketing',
        });
        return { received: false, ignored: true };
    }
  }

  /**
   * Porting V1 `PushWorker.safePlantPushJob`:
   * Schedula in `PushJob` i reminder Web Push per carrello/browse/winback/promo resettando i pending precedenti.
   */
  static async safePlantPushJob(
    deviceId: string,
    type: PushSequenceType,
    payload: any
  ): Promise<boolean> {
    try {
      const cleanDeviceId = String(deviceId || '').trim();
      if (!cleanDeviceId) return false;

      const config = await prisma.marketingSettings.findUnique({
        where: { id: 'marketing_config' },
      });
      if (!config) return false;

      let steps: NormalizedSequenceStep[] = [];
      let enabled = false;
      let isDays = false;

      if (type === 'ABANDONED_CART_PUSH') {
        enabled = Boolean(config.pushCartEnabled);
        steps = parseSequenceSteps(config.pushCartSequence);
      } else if (type === 'BROWSE_PUSH') {
        enabled = Boolean(config.pushBrowseEnabled);
        steps = parseSequenceSteps(config.pushBrowseSequence);
      } else if (type === 'WINBACK_PUSH') {
        enabled = Boolean(config.pushWinbackEnabled);
        steps = parseSequenceSteps(config.pushWinbackSequence);
        isDays = true;
      } else if (type === 'PROMO_PUSH') {
        enabled = Boolean(config.pushPromoEnabled);
        steps = [{ delayHours: 0, delayDays: 0, templateId: null }];
      }

      if (!enabled) return false;

      await prisma.pushJob.deleteMany({
        where: { deviceId: cleanDeviceId, jobType: type, status: 'PENDING' },
      });

      const jobsToCreate = steps.map((step) => {
        const delayVal = isDays ? step.delayDays : step.delayHours;
        const unitMs = isDays ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
        const scheduledFor = new Date(Date.now() + Math.max(0, delayVal) * unitMs);
        return {
          deviceId: cleanDeviceId,
          jobType: type,
          payload: payload as any,
          status: 'PENDING',
          scheduledFor,
        };
      });

      if (jobsToCreate.length > 0) {
        await prisma.pushJob.createMany({ data: jobsToCreate });
      }

      return true;
    } catch (e: any) {
      log.error(`[StorefrontSpyJob] Fallita piantatura seed web push (${type}): ${e.message}`, {
        error: e,
        module: 'worker-marketing',
      });
      return false;
    }
  }

  /**
   * Porting V1 `safePlantEvergreen`:
   * Se non esistono job PENDING per l'email e il loop Evergreen è abilitato, pianta il primo seme a `+loopStartDays`.
   */
  static async safePlantEvergreen(email: string, eventId: string): Promise<void> {
    try {
      const config = await prisma.marketingSettings.findUnique({
        where: { id: 'marketing_config' },
      });
      if (config && config.loopEnabled && config.loopTemplateId && config.loopStartDays > 0) {
        const pending = await prisma.marketingJob.count({
          where: { status: 'PENDING', event: { customerEmail: email } },
        });
        if (pending === 0) {
          const scheduledFor = new Date();
          scheduledFor.setDate(scheduledFor.getDate() + config.loopStartDays);
          await prisma.marketingJob.create({
            data: {
              jobType: 'EVERGREEN_EMAIL',
              status: 'PENDING',
              scheduledFor,
              eventId,
              templateId: config.loopTemplateId,
            },
          });
          log.info(
            `[StorefrontSpyJob] Primo innesto Evergreen a +${config.loopStartDays}g per ${email}`,
            { module: 'worker-marketing' }
          );
        }
      }
    } catch {
      // Non bloccante come in V1
    }
  }

  /**
   * 1. `custom-cart-spy` (Parità V1 `webhooks.ts` righe 946-1178)
   */
  static async processCustomCartSpy(rawJobData: any) {
    try {
      const body =
        rawJobData && typeof rawJobData === 'object' && !rawJobData.cartData && rawJobData.body
          ? parseJsonObjectSafe(rawJobData.body) || {}
          : parseJsonObjectSafe(rawJobData) || {};

      const email =
        typeof body.customerEmail === 'string' && body.customerEmail.trim().length > 0
          ? body.customerEmail.trim()
          : null;
      const deviceId =
        typeof body.deviceId === 'string' && body.deviceId.trim().length > 0
          ? body.deviceId.trim()
          : null;
      const shopifyCustomerIdFromBody = normalizeShopifyNumericCustomerId(
        body.customerId ?? body.shopifyCustomerId
      );
      const rawCartData = parseJsonObjectSafe(body.cartData);

      if ((!email && !deviceId && !shopifyCustomerIdFromBody) || !rawCartData) {
        return { success: false, message: 'Mancano campi obbligatori' };
      }

      if (!isDatabaseSafeToWrite()) {
        log.info('[StorefrontSpyJob][DRY-RUN] custom-cart-spy ignorato su DB non-dev', {
          module: 'worker-marketing',
        });
        return { success: true, dryRun: true };
      }

      if (deviceId) {
        await this.safePlantPushJob(deviceId, 'ABANDONED_CART_PUSH', rawCartData);
      }

      const cartItemCount =
        rawCartData.item_count ?? (Array.isArray(rawCartData.items) ? rawCartData.items.length : 0);

      log.info(
        `🔍 [CART SPY IN] email=${email || 'GHOST'} | shopifyId=${shopifyCustomerIdFromBody || 'N/A'} | item_count=${cartItemCount} | token=${rawCartData.token || 'N/A'}`,
        { module: 'worker-marketing' }
      );

      let eventId: string | undefined;
      let actualSessionId: string | null = null;
      if (typeof body.sessionId === 'string' && body.sessionId.trim().length > 0) {
        const ts = await prisma.trackingSession.findUnique({
          where: { deviceId: body.sessionId.trim() },
        });
        if (ts) actualSessionId = ts.id;
      }

      // Utente Ghost puro (né email né customerId): registra evento analytics Ghost e termina
      if (!email && !shopifyCustomerIdFromBody) {
        if (actualSessionId) {
          const ghostEvent = await prisma.marketingEvent.create({
            data: {
              eventType: 'CHECKOUT_STARTED_GHOST',
              payload: rawCartData,
              sessionId: actualSessionId,
            },
          });
          eventId = ghostEvent.id;
        }
        return {
          success: true,
          message: 'Ghost cart event registrato per Analytics',
          eventId,
        };
      }

      // --- HYBRID CART SYNC: Sincronizzazione Carrello su CartSyncQueue ---
      let resolvedEmail: string | null = email;
      try {
        let targetCustomerId: string | null = null;

        if (shopifyCustomerIdFromBody) {
          const shopifyCustomer = await prisma.zelShopifyCustomer.findUnique({
            where: { shopifyId: shopifyCustomerIdFromBody },
          });
          if (shopifyCustomer) {
            targetCustomerId = shopifyCustomer.shopifyId;
            if (!resolvedEmail && shopifyCustomer.email) {
              resolvedEmail = shopifyCustomer.email;
            }
          } else {
            // Permette l'upsert in CartSyncQueue anche se il cliente Shopify si è appena registrato
            // e il job customer-create è ancora in coda, usando l'ID numerico normalizzato
            targetCustomerId = shopifyCustomerIdFromBody;
          }
        } else if (resolvedEmail) {
          const shopifyCustomer = await prisma.zelShopifyCustomer.findFirst({
            where: { email: resolvedEmail },
          });
          if (shopifyCustomer) {
            targetCustomerId = shopifyCustomer.shopifyId;
          }
        }

        if (!targetCustomerId && rawCartData.token) {
          const existingQueueItem = await prisma.cartSyncQueue.findFirst({
            where: {
              cartPayload: {
                path: ['token'],
                equals: rawCartData.token,
              },
            },
          });
          if (existingQueueItem) {
            targetCustomerId = existingQueueItem.customerId;
            if (!resolvedEmail) {
              const shopifyCustomer = await prisma.zelShopifyCustomer.findUnique({
                where: { shopifyId: targetCustomerId },
              });
              if (shopifyCustomer?.email) {
                resolvedEmail = shopifyCustomer.email;
              }
            }
          }
        }

        if (!targetCustomerId && resolvedEmail) {
          log.warn(
            `[CART SPY] Cliente non trovato: shopifyId=${shopifyCustomerIdFromBody || 'N/A'} email=${resolvedEmail} — cart sync saltato`,
            { module: 'worker-marketing' }
          );
        }

        if (targetCustomerId) {
          const payload = normalizeWebCartPayload(rawCartData);
          const incomingItemCount = payload.item_count ?? (payload.items?.length ?? 0);
          const isEmptyCart = incomingItemCount === 0;
          let shouldUpsert = true;

          log.info(
            `🔍 [CART SPY SYNC] customerId=${targetCustomerId} | incomingItemCount=${incomingItemCount} | isEmptyCart=${isEmptyCart}`,
            { module: 'worker-marketing' }
          );

          if (isEmptyCart) {
            const existing = await prisma.cartSyncQueue.findUnique({
              where: { customerId: targetCustomerId },
            });
            if (!existing) {
              log.info(
                `🔍 [CART SPY] Payload vuoto per ${targetCustomerId}: nessun record in DB, skip.`,
                { module: 'worker-marketing' }
              );
              shouldUpsert = false;
            }
          }

          if (shouldUpsert) {
            await prisma.cartSyncQueue.upsert({
              where: { customerId: targetCustomerId },
              update: {
                cartPayload: payload as any,
                source: 'WEB',
                status: 'PENDING',
                updatedAt: new Date(),
                attempts: 0,
              },
              create: {
                customerId: targetCustomerId,
                cartPayload: payload as any,
                source: 'WEB',
                status: 'PENDING',
                attempts: 0,
              },
            });
            log.info(
              `🔄 CartSyncQueue aggiornato da Custom Script Spy per cliente ${resolvedEmail || targetCustomerId}`,
              { module: 'worker-marketing' }
            );
          }
        }
      } catch (syncErr: any) {
        log.error(
          `[CART SPY] Errore durante upsert in CartSyncQueue per ${resolvedEmail || shopifyCustomerIdFromBody}: ${syncErr.message}`,
          { error: syncErr, module: 'worker-marketing' }
        );
      }

      if (!resolvedEmail) {
        if (actualSessionId) {
          const ghostEvent = await prisma.marketingEvent.create({
            data: {
              eventType: 'CHECKOUT_STARTED_GHOST',
              payload: rawCartData,
              sessionId: actualSessionId,
            },
          });
          eventId = ghostEvent.id;
        }
        return { received: true, success: true, eventId };
      }

      // --- LOGICA E-MAIL ABANDONED CART PER UTENTI IDENTIFICATI ---
      if (!marketingSyncLocks.has(resolvedEmail)) {
        marketingSyncLocks.add(resolvedEmail);
        try {
          const checkoutTotal = rawCartData.total_price ? Number(rawCartData.total_price) / 100 : 0;

          const existingEvent = await prisma.marketingEvent.findFirst({
            where: {
              eventType: 'CHECKOUT_STARTED',
              customerEmail: resolvedEmail,
              resolved: false,
            },
            orderBy: { createdAt: 'desc' },
          });

          if (existingEvent) {
            await prisma.marketingEvent.update({
              where: { id: existingEvent.id },
              data: {
                payload: rawCartData,
                sessionId: actualSessionId || existingEvent.sessionId,
              },
            });
            eventId = existingEvent.id;
          } else {
            const newEvent = await prisma.marketingEvent.create({
              data: {
                eventType: 'CHECKOUT_STARTED',
                customerEmail: resolvedEmail,
                customerId: shopifyCustomerIdFromBody || null,
                payload: rawCartData,
                sessionId: actualSessionId || null,
              },
            });
            eventId = newEvent.id;
          }

          // Reset globale di eventuali job ABANDONED_CART_EMAIL pendenti sugli eventi aperti
          const allOpenEvents = await prisma.marketingEvent.findMany({
            where: {
              customerEmail: resolvedEmail,
              eventType: 'CHECKOUT_STARTED',
              resolved: false,
            },
            select: { id: true },
          });
          const allOpenEventIds = allOpenEvents.map((e) => e.id);

          if (allOpenEventIds.length > 0) {
            await prisma.marketingJob.deleteMany({
              where: {
                jobType: 'ABANDONED_CART_EMAIL',
                status: 'PENDING',
                eventId: { in: allOpenEventIds },
              },
            });
          }

          // Soppressione BROWSE_ABANDONMENT_EMAIL
          const openBrowseEvents = await prisma.marketingEvent.findMany({
            where: {
              customerEmail: resolvedEmail,
              eventType: 'PRODUCT_VIEWED',
              resolved: false,
            },
            select: { id: true },
          });
          if (openBrowseEvents.length > 0) {
            await prisma.marketingJob.deleteMany({
              where: {
                jobType: 'BROWSE_ABANDONMENT_EMAIL',
                status: 'PENDING',
                eventId: { in: openBrowseEvents.map((e) => e.id) },
              },
            });
          }

          // Soppressione EVERGREEN_EMAIL pendenti
          await prisma.marketingJob.deleteMany({
            where: {
              jobType: 'EVERGREEN_EMAIL',
              status: 'PENDING',
              event: { customerEmail: resolvedEmail },
            },
          });

          const mktConfig =
            (await prisma.marketingSettings.findUnique({
              where: { id: 'marketing_config' },
            })) || ({} as any);

          if (mktConfig.cartEnabled !== false) {
            const cartSteps = parseSequenceSteps(mktConfig.cartSequence);
            const jobsToCreate = cartSteps
              .filter((s) => s.delayHours > 0)
              .map((step) => ({
                jobType: 'ABANDONED_CART_EMAIL',
                status: 'PENDING' as const,
                scheduledFor: new Date(Date.now() + step.delayHours * 60 * 60 * 1000),
                eventId: eventId!,
                templateId: step.templateId,
              }));

            if (jobsToCreate.length > 0) {
              await prisma.marketingJob.createMany({ data: jobsToCreate });
            }
          }

          if (eventId) {
            await this.safePlantEvergreen(resolvedEmail, eventId);
          }

          log.info(
            `🕵️ Custom Cart Spy: Tracciato carrello di ${resolvedEmail} (€${checkoutTotal}). Timer riavviati.`,
            { module: 'worker-marketing' }
          );
        } finally {
          setTimeout(() => marketingSyncLocks.delete(resolvedEmail!), 500);
        }
      } else {
        log.debug(
          `[CART SPY] Lock marketing attivo per ${resolvedEmail} — cart sync eseguito, skip scheduling`,
          { module: 'worker-marketing' }
        );
      }

      return { received: true, success: true, eventId };
    } catch (e: any) {
      log.error(`❌ Errore in Custom Cart Spy: ${e.message}`, {
        error: e,
        module: 'worker-marketing',
      });
      throw e;
    }
  }

  /**
   * 2. `custom-browse-spy` (Parità V1 `webhooks.ts` righe 1183-1356)
   */
  static async processCustomBrowseSpy(rawJobData: any) {
    try {
      const body =
        rawJobData && typeof rawJobData === 'object' && !rawJobData.productData && rawJobData.body
          ? parseJsonObjectSafe(rawJobData.body) || {}
          : parseJsonObjectSafe(rawJobData) || {};

      const email =
        typeof body.customerEmail === 'string' && body.customerEmail.trim().length > 0
          ? body.customerEmail.trim()
          : null;
      const deviceId =
        typeof body.deviceId === 'string' && body.deviceId.trim().length > 0
          ? body.deviceId.trim()
          : null;
      const newProduct = parseJsonObjectSafe(body.productData);

      if ((!email && !deviceId) || !newProduct) {
        return { success: false, message: 'Mancano campi obbligatori' };
      }

      if (!isDatabaseSafeToWrite()) {
        log.info('[StorefrontSpyJob][DRY-RUN] custom-browse-spy ignorato su DB non-dev', {
          module: 'worker-marketing',
        });
        return { success: true, dryRun: true };
      }

      if (deviceId) {
        await this.safePlantPushJob(deviceId, 'BROWSE_PUSH', newProduct);
      }

      let eventId: string | undefined;
      let browseActualSessionId: string | null = null;
      if (typeof body.sessionId === 'string' && body.sessionId.trim().length > 0) {
        const ts = await prisma.trackingSession.findUnique({
          where: { deviceId: body.sessionId.trim() },
        });
        if (ts) browseActualSessionId = ts.id;
      }

      if (!email) {
        if (browseActualSessionId) {
          const ghostEvent = await prisma.marketingEvent.create({
            data: {
              eventType: 'PRODUCT_VIEWED_GHOST',
              payload: newProduct,
              sessionId: browseActualSessionId,
            },
          });
          eventId = ghostEvent.id;
        }
        return {
          success: true,
          message: 'Ghost push ritardato generato (Browse) e loggato',
          eventId,
        };
      }

      // --- LOGICA E-MAIL BROWSE ABANDONMENT (Heat-Tracking Top 10) ---
      const existingEvent = await prisma.marketingEvent.findFirst({
        where: { eventType: 'PRODUCT_VIEWED', customerEmail: email, resolved: false },
        orderBy: { createdAt: 'desc' },
      });

      const incomingDuration = Number(newProduct.viewDurationMs) || 1000;

      if (existingEvent) {
        let viewedProducts: any[] = [];
        const oldPayload = existingEvent.payload as any;

        if (Array.isArray(oldPayload)) {
          viewedProducts = oldPayload.map((p) => ({ ...p }));
        } else if (oldPayload?.viewedProducts && Array.isArray(oldPayload.viewedProducts)) {
          viewedProducts = oldPayload.viewedProducts.map((p: any) => ({ ...p }));
        } else if (oldPayload?.id !== undefined) {
          viewedProducts = [{ ...oldPayload }];
        }

        const existingIdx = viewedProducts.findIndex(
          (p: any) => String(p?.id) === String(newProduct.id)
        );
        if (existingIdx >= 0) {
          const accumulated = (Number(viewedProducts[existingIdx].viewDurationMs) || 0) + incomingDuration;
          viewedProducts[existingIdx] = {
            ...viewedProducts[existingIdx],
            ...newProduct,
            viewDurationMs: accumulated,
          };
        } else {
          viewedProducts.push({
            ...newProduct,
            viewDurationMs: incomingDuration,
          });
        }

        viewedProducts.sort(
          (a: any, b: any) => (Number(b.viewDurationMs) || 0) - (Number(a.viewDurationMs) || 0)
        );
        viewedProducts = viewedProducts.slice(0, 10);

        await prisma.marketingEvent.update({
          where: { id: existingEvent.id },
          data: {
            payload: { viewedProducts },
            sessionId: browseActualSessionId || existingEvent.sessionId,
          },
        });
        eventId = existingEvent.id;
      } else {
        const created = await prisma.marketingEvent.create({
          data: {
            eventType: 'PRODUCT_VIEWED',
            customerEmail: email,
            payload: {
              viewedProducts: [
                {
                  ...newProduct,
                  viewDurationMs: incomingDuration,
                },
              ],
            },
            sessionId: browseActualSessionId || null,
          },
        });
        eventId = created.id;
      }

      // Reset timer globale BROWSE_ABANDONMENT_EMAIL
      const allOpenEvents = await prisma.marketingEvent.findMany({
        where: { customerEmail: email, eventType: 'PRODUCT_VIEWED', resolved: false },
        select: { id: true },
      });
      const allOpenEventIds = allOpenEvents.map((e) => e.id);

      if (allOpenEventIds.length > 0) {
        await prisma.marketingJob.deleteMany({
          where: {
            jobType: 'BROWSE_ABANDONMENT_EMAIL',
            status: 'PENDING',
            eventId: { in: allOpenEventIds },
          },
        });
      }

      // Soppressione globale EVERGREEN_EMAIL
      await prisma.marketingJob.deleteMany({
        where: {
          jobType: 'EVERGREEN_EMAIL',
          status: 'PENDING',
          event: { customerEmail: email },
        },
      });

      const mktConfig =
        (await prisma.marketingSettings.findUnique({
          where: { id: 'marketing_config' },
        })) || ({} as any);

      if (mktConfig.browseEnabled !== false) {
        const cooldownDays = Number(mktConfig.browseCooldownDays) || 10;
        const cooldownLimitDate = new Date(Date.now() - cooldownDays * 24 * 60 * 60 * 1000);

        const lastSentBrowse = await prisma.marketingJob.findFirst({
          where: {
            jobType: 'BROWSE_ABANDONMENT_EMAIL',
            status: 'COMPLETED',
            event: { customerEmail: email },
            updatedAt: { gte: cooldownLimitDate },
          },
        });

        if (lastSentBrowse) {
          log.info(
            `🕵️ Custom Browse Spy: Utente ${email} in Cooldown (${cooldownDays}g). Prodotti memorizzati, skip email.`,
            { module: 'worker-marketing' }
          );
          await this.safePlantEvergreen(email, eventId);
          return { received: true, success: true, cooldownActive: true, eventId };
        }

        const browseSteps = parseSequenceSteps(mktConfig.browseSequence);
        const jobsToCreate = browseSteps
          .filter((s) => s.delayHours > 0)
          .map((step) => ({
            jobType: 'BROWSE_ABANDONMENT_EMAIL',
            status: 'PENDING' as const,
            scheduledFor: new Date(Date.now() + step.delayHours * 60 * 60 * 1000),
            eventId: eventId!,
            templateId: step.templateId,
          }));

        if (jobsToCreate.length > 0) {
          await prisma.marketingJob.createMany({ data: jobsToCreate });
        }
      }

      await this.safePlantEvergreen(email, eventId);

      log.info(
        `👁️ Browse Spy: Tracciata vetrina di ${email} (Prodotto: ${newProduct.title || ''}). Timer riavviati.`,
        { module: 'worker-marketing' }
      );
      return { received: true, success: true, eventId };
    } catch (e: any) {
      log.error(`❌ Errore in Custom Browse Spy: ${e.message}`, {
        error: e,
        module: 'worker-marketing',
      });
      throw e;
    }
  }

  /**
   * 3. `analytics-spy` (Parità V1 `webhooks.ts` righe 1361-1440)
   */
  static async processAnalyticsSpy(rawJobData: any) {
    try {
      const unwrapped = parseJsonObjectSafe(rawJobData) || {};
      const hasEnvelope =
        unwrapped &&
        typeof unwrapped === 'object' &&
        'body' in unwrapped &&
        unwrapped.body !== undefined;

      const body = hasEnvelope ? parseJsonObjectSafe(unwrapped.body) || {} : unwrapped;
      const ip = hasEnvelope && typeof unwrapped.ip === 'string' ? unwrapped.ip : '';
      const userAgent =
        hasEnvelope && typeof unwrapped.userAgent === 'string' ? unwrapped.userAgent : '';
      const headerCountry =
        hasEnvelope && typeof unwrapped.country === 'string' && unwrapped.country.trim()
          ? unwrapped.country.trim()
          : null;
      const headerCity =
        hasEnvelope && typeof unwrapped.city === 'string' && unwrapped.city.trim()
          ? unwrapped.city.trim()
          : null;

      if (!body?.events || !Array.isArray(body.events)) {
        return { success: false, message: 'Mancano eventi validi' };
      }

      if (!isDatabaseSafeToWrite()) {
        log.info('[StorefrontSpyJob][DRY-RUN] analytics-spy ignorato su DB non-dev', {
          module: 'worker-marketing',
        });
        return { success: true, dryRun: true, ingested: 0 };
      }

      const rawDeviceId = body.sessionId || body.deviceId || 'anonymous';
      const deviceId = String(rawDeviceId).trim() || 'anonymous';
      let actualSessionId: string | null = null;

      if (deviceId !== 'anonymous') {
        const deviceCategory = classifyDeviceCategory(userAgent);
        let city: string | null = headerCity;
        let country: string | null = headerCountry;

        if ((!city || !country) && ip) {
          const geo = await tryLookupGeoIp(ip);
          city = city || geo.city;
          country = country || geo.country;
        }

        const customerEmail =
          typeof body.customerEmail === 'string' && body.customerEmail.trim().length > 0
            ? body.customerEmail.trim()
            : null;

        const trackingSession = await prisma.trackingSession.upsert({
          where: { deviceId },
          update: {
            updatedAt: new Date(),
            ...(customerEmail ? { customerEmail } : {}),
            ...(body.bounce === false ? { bounce: false } : {}),
          },
          create: {
            deviceId,
            customerEmail,
            utmSource: body.utmSource || null,
            utmCampaign: body.utmCampaign || null,
            utmMedium: body.utmMedium || null,
            referrer: body.referrer || null,
            deviceCategory,
            city,
            country,
            ...(body.bounce === false ? { bounce: false } : {}),
            startedAt: new Date(),
          },
        });
        actualSessionId = trackingSession.id;
      }

      const bodyEmail =
        typeof body.customerEmail === 'string' && body.customerEmail.trim().length > 0
          ? body.customerEmail.trim()
          : null;

      const inserts = body.events.map((ev: any) => {
        const safeEv = ev && typeof ev === 'object' ? ev : {};
        const { type, customerEmail, sessionId, ...rest } = safeEv;
        const evEmail =
          typeof customerEmail === 'string' && customerEmail.trim().length > 0
            ? customerEmail.trim()
            : null;

        return {
          eventType: typeof type === 'string' && type.trim() ? type.trim() : 'UNKNOWN_ANALYTICS',
          sessionId: actualSessionId,
          customerEmail: bodyEmail || evEmail || null,
          payload: safeEv.payload !== undefined ? safeEv.payload : rest,
        };
      });

      if (inserts.length > 0) {
        await prisma.marketingEvent.createMany({
          data: inserts,
        });
      }

      return { success: true, ingested: inserts.length, sessionId: actualSessionId };
    } catch (e: any) {
      log.error(`❌ Errore in Custom Analytics Spy: ${e.message}`, {
        error: e,
        module: 'worker-marketing',
      });
      throw e;
    }
  }

  /**
   * 4. `metaobject-update` (Parità V1 `webhooks.ts` righe 362-375 + V2 `shopifyPromoService.deletePromo`)
   */
  static async processMetaobjectUpdate(rawJobData: any) {
    const unwrapped = parseJsonObjectSafe(rawJobData) || {};
    const hasEnvelope =
      unwrapped &&
      typeof unwrapped === 'object' &&
      ('payload' in unwrapped || 'topic' in unwrapped);

    const topic = String(hasEnvelope ? unwrapped.topic || '' : '')
      .trim()
      .toLowerCase();
    const body = hasEnvelope
      ? parseJsonObjectSafe(unwrapped.payload) || {}
      : unwrapped;

    const metaobjectType = String(body?.type || 'unknown').trim();
    const rawId = body?.id ?? body?.admin_graphql_api_id ?? '';
    const moId = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';

    log.info(
      `📬 [StorefrontSpyJob] Metaobject webhook: topic=${topic || 'unknown'}, type=${metaobjectType}, id=${moId || 'N/A'}`,
      { module: 'worker-marketing' }
    );

    if (topic === 'metaobjects/delete' && PROMO_METAOBJECT_TYPES.has(metaobjectType)) {
      if (!moId) {
        log.warn(
          `[StorefrontSpyJob] metaobjects/delete ricevuto per ${metaobjectType} senza ID metaobject.`,
          { module: 'worker-marketing' }
        );
        return { received: true, skipped: true, reason: 'MISSING_METAOBJECT_ID' };
      }

      const normalizedMetaId = moId.startsWith('gid://')
        ? moId
        : `gid://shopify/Metaobject/${moId}`;

      log.info(
        `🗑️ [StorefrontSpyJob] Eliminazione metaobject promo rilevata (${normalizedMetaId}). Esecuzione shopifyPromoService.deletePromo...`,
        { module: 'worker-marketing' }
      );

      try {
        const result = await shopifyPromoService.deletePromo(moId);
        return {
          received: true,
          deletedPromo: true,
          metaobjectId: result.metaobjectId,
          deletedDiscountId: result.deletedDiscountId,
          variantLocks: result.variantLocks,
        };
      } catch (err: any) {
        const msg = String(err?.message || '');
        const isAlreadyGoneError = /does not exist|not found|non trovat|404/i.test(msg);

        if (isAlreadyGoneError) {
          log.info(
            `ℹ️ [StorefrontSpyJob] Metaobject ${normalizedMetaId} già rimosso su Shopify (${msg}). Completo marcatura DELETED su registry...`,
            { module: 'worker-marketing' }
          );
          if (isDatabaseSafeToWrite()) {
            await prisma.shopifyPromotionRegistry.updateMany({
              where: {
                metaobjectId: normalizedMetaId,
                status: { not: 'DELETED' },
              },
              data: {
                status: 'DELETED',
                shopifyDiscountId: null,
              },
            });
          }
          return {
            received: true,
            deletedPromo: true,
            metaobjectId: normalizedMetaId,
            alreadyDeletedOnShopify: true,
          };
        }

        log.error(
          `❌ [StorefrontSpyJob] Errore deletePromo su metaobject ${normalizedMetaId}: ${msg}`,
          { error: err, module: 'worker-marketing' }
        );
        throw err;
      }
    }

    return { received: true, topic: topic || 'unknown', type: metaobjectType };
  }

  /**
   * 5. Webhook nativo Shopify `carts/update` e `carts/create` (`cart-update` — Parità V1 righe 892-941)
   * Gestisce esclusivamente lo svuotamento carrello (`item_count === 0`) per clienti identificati.
   */
  static async processNativeCartUpdate(rawCart: any) {
    const cart = parseJsonObjectSafe(rawCart) || {};
    const email =
      (typeof cart.email === 'string' && cart.email.trim()) ||
      (typeof cart.customer?.email === 'string' && cart.customer.email.trim()) ||
      null;
    const customerId = normalizeShopifyNumericCustomerId(cart.customer?.id);

    const itemCount =
      cart.item_count ?? (Array.isArray(cart.line_items) ? cart.line_items.length : -1);

    log.info(
      `🔍 [NATIVE CART] token=${cart.token || 'N/A'} | item_count=${itemCount} | email=${email || 'GHOST'} | customerId=${customerId || 'N/A'}`,
      { module: 'worker-marketing' }
    );

    if (itemCount === 0 && (email || customerId)) {
      if (!isDatabaseSafeToWrite()) {
        return { received: true, dryRun: true };
      }

      try {
        let targetCustomerId = customerId;
        if (!targetCustomerId && email) {
          const shopifyCustomer = await prisma.zelShopifyCustomer.findFirst({
            where: { email },
          });
          if (shopifyCustomer) targetCustomerId = shopifyCustomer.shopifyId;
        }

        if (targetCustomerId) {
          const existing = await prisma.cartSyncQueue.findUnique({
            where: { customerId: targetCustomerId },
          });
          if (existing && existing.status !== 'EMPTY') {
            const emptyPayload = {
              token: cart.token || '',
              item_count: 0,
              items: [],
              total_price: 0,
              currency: 'EUR',
            };
            await prisma.cartSyncQueue.update({
              where: { customerId: targetCustomerId },
              data: {
                cartPayload: emptyPayload,
                source: 'WEB',
                status: 'PENDING',
                updatedAt: new Date(),
              },
            });
            log.info(
              `🗑️ [NATIVE CART] Carrello svuotato -> PENDING per customer ${targetCustomerId} (${email || 'no email'})`,
              { module: 'worker-marketing' }
            );
          }
        }
      } catch (e: any) {
        log.error(`[NATIVE CART] Errore durante gestione svuotamento: ${e.message}`, {
          error: e,
          module: 'worker-marketing',
        });
      }
    }

    return { received: true };
  }

  /**
   * 6. Webhook nativo Shopify `checkouts/update` (`checkout-update` — Parità V1 righe 758-878)
   */
  static async processNativeCheckoutUpdate(rawCheckout: any) {
    const checkout = parseJsonObjectSafe(rawCheckout) || {};
    const email =
      typeof checkout.email === 'string' && checkout.email.trim().length > 0
        ? checkout.email.trim()
        : null;

    if (!email) {
      return { received: true, message: 'Checkout ignorato (Email mancante per remarketing)' };
    }

    if (!isDatabaseSafeToWrite()) {
      return { received: true, dryRun: true };
    }

    if (marketingSyncLocks.has(email)) {
      return { received: true, message: 'Ignorato: Lock attivo per questa email' };
    }
    marketingSyncLocks.add(email);

    try {
      const checkoutTotal = checkout.total_price || 0;

      const existingEvent = await prisma.marketingEvent.findFirst({
        where: { eventType: 'CHECKOUT_STARTED', customerEmail: email, resolved: false },
        orderBy: { createdAt: 'desc' },
      });

      let eventId: string;
      if (existingEvent) {
        await prisma.marketingEvent.update({
          where: { id: existingEvent.id },
          data: { payload: checkout },
        });
        eventId = existingEvent.id;
      } else {
        const created = await prisma.marketingEvent.create({
          data: {
            eventType: 'CHECKOUT_STARTED',
            customerEmail: email,
            payload: checkout,
          },
        });
        eventId = created.id;
      }

      const allOpenEvents = await prisma.marketingEvent.findMany({
        where: { customerEmail: email, eventType: 'CHECKOUT_STARTED', resolved: false },
        select: { id: true },
      });
      const allOpenEventIds = allOpenEvents.map((e) => e.id);

      if (allOpenEventIds.length > 0) {
        await prisma.marketingJob.deleteMany({
          where: {
            jobType: 'ABANDONED_CART_EMAIL',
            status: 'PENDING',
            eventId: { in: allOpenEventIds },
          },
        });
      }

      const openBrowseEvents = await prisma.marketingEvent.findMany({
        where: { customerEmail: email, eventType: 'PRODUCT_VIEWED', resolved: false },
        select: { id: true },
      });
      if (openBrowseEvents.length > 0) {
        await prisma.marketingJob.deleteMany({
          where: {
            jobType: 'BROWSE_ABANDONMENT_EMAIL',
            status: 'PENDING',
            eventId: { in: openBrowseEvents.map((e) => e.id) },
          },
        });
      }

      await prisma.marketingJob.deleteMany({
        where: {
          jobType: 'EVERGREEN_EMAIL',
          status: 'PENDING',
          event: { customerEmail: email },
        },
      });

      const mktConfig =
        (await prisma.marketingSettings.findUnique({
          where: { id: 'marketing_config' },
        })) || ({} as any);

      if (mktConfig.cartEnabled !== false) {
        const cartSteps = parseSequenceSteps(mktConfig.cartSequence);
        const jobsToCreate = cartSteps
          .filter((s) => s.delayHours > 0)
          .map((step) => ({
            jobType: 'ABANDONED_CART_EMAIL',
            status: 'PENDING' as const,
            scheduledFor: new Date(Date.now() + step.delayHours * 60 * 60 * 1000),
            eventId,
            templateId: step.templateId,
          }));

        if (jobsToCreate.length > 0) {
          await prisma.marketingJob.createMany({ data: jobsToCreate });
        }
      }

      await this.safePlantEvergreen(email, eventId);

      log.info(
        `🛒 Webhook Checkout: Utente ${email} ha aggiornato il checkout (€${checkoutTotal}). Timer resettato.`,
        { module: 'worker-marketing' }
      );
      return { received: true, eventId };
    } catch (e: any) {
      log.error(`❌ Errore tracciamento checkout marketing: ${e.message}`, {
        error: e,
        module: 'worker-marketing',
      });
      throw e;
    } finally {
      setTimeout(() => marketingSyncLocks.delete(email), 5000);
    }
  }

  /**
   * 7. Webhook `orders/create` / `orders/paid` (`order-completed` — Parità V1 `webhooks.ts` righe 496-564):
   * Risolve i carrelli abbandonati pendenti, cancella i reminder email/evergreen obsoleti e innesta Winback + Evergreen.
   */
  static async processOrderCompleted(rawOrder: any) {
    const order = parseJsonObjectSafe(rawOrder) || {};
    const email =
      (typeof order.customer?.email === 'string' && order.customer.email.trim()) ||
      (typeof order.email === 'string' && order.email.trim()) ||
      null;
    const customerId = normalizeShopifyNumericCustomerId(order.customer?.id);
    const orderIdStr = order.id !== undefined && order.id !== null ? String(order.id).trim() : '';
    const orderName = String(order.name || order.order_number || orderIdStr || '').trim();
    const orderTotal = parseFloat(order.total_price || order.current_total_price || '0') || 0;

    if (!email) {
      return { received: true, skipped: true, reason: 'missing_customer_email' };
    }

    if (!isDatabaseSafeToWrite()) {
      return { received: true, dryRun: true };
    }

    try {
      // Deduplica tra orders/create e orders/paid sullo stesso orderId
      if (orderIdStr) {
        const alreadyRecorded = await prisma.marketingEvent.findFirst({
          where: {
            eventType: 'PURCHASE',
            customerEmail: email,
            payload: { path: ['orderId'], equals: orderIdStr },
          },
          select: { id: true },
        });
        if (alreadyRecorded) {
          return { received: true, deduplicated: true, eventId: alreadyRecorded.id };
        }
      }

      const [openCheckouts, openBrowse, openPurchases] = await Promise.all([
        prisma.marketingEvent.findMany({
          where: { customerEmail: email, eventType: 'CHECKOUT_STARTED', resolved: false },
          select: { id: true },
        }),
        prisma.marketingEvent.findMany({
          where: { customerEmail: email, eventType: 'PRODUCT_VIEWED', resolved: false },
          select: { id: true },
        }),
        prisma.marketingEvent.findMany({
          where: { customerEmail: email, eventType: 'PURCHASE', resolved: false },
          select: { id: true },
        }),
      ]);

      await Promise.all([
        prisma.marketingEvent.updateMany({
          where: {
            customerEmail: email,
            eventType: { in: ['CHECKOUT_STARTED', 'PRODUCT_VIEWED', 'PURCHASE'] },
            resolved: false,
          },
          data: { resolved: true },
        }),
        openCheckouts.length > 0
          ? prisma.marketingJob.deleteMany({
              where: {
                jobType: 'ABANDONED_CART_EMAIL',
                status: 'PENDING',
                eventId: { in: openCheckouts.map((e) => e.id) },
              },
            })
          : Promise.resolve(),
        openBrowse.length > 0
          ? prisma.marketingJob.deleteMany({
              where: {
                jobType: 'BROWSE_ABANDONMENT_EMAIL',
                status: 'PENDING',
                eventId: { in: openBrowse.map((e) => e.id) },
              },
            })
          : Promise.resolve(),
        openPurchases.length > 0
          ? prisma.marketingJob.deleteMany({
              where: {
                jobType: 'WINBACK_EMAIL',
                status: 'PENDING',
                eventId: { in: openPurchases.map((e) => e.id) },
              },
            })
          : Promise.resolve(),
        prisma.marketingJob.deleteMany({
          where: { jobType: 'EVERGREEN_EMAIL', status: 'PENDING', event: { customerEmail: email } },
        }),
      ]);

      const purchaseEvent = await prisma.marketingEvent.create({
        data: {
          eventType: 'PURCHASE',
          customerId: customerId || null,
          customerEmail: email,
          customerPhone: order.customer?.phone || order.billing_address?.phone || null,
          payload: { orderId: orderIdStr, orderName, amount: orderTotal },
        },
      });

      const mktConfig =
        (await prisma.marketingSettings.findUnique({ where: { id: 'marketing_config' } })) ||
        ({} as any);

      if (mktConfig.metaCapiEnabled !== false) {
        await prisma.marketingJob.create({
          data: {
            jobType: 'META_CAPI_SYNC',
            status: 'PENDING',
            scheduledFor: new Date(),
            eventId: purchaseEvent.id,
          },
        });
      }

      if (mktConfig.winbackEnabled !== false) {
        const winbackSteps = parseSequenceSteps(mktConfig.winbackSequence);
        const jobsToCreate = winbackSteps
          .filter((s) => s.delayDays > 0)
          .map((step) => ({
            jobType: 'WINBACK_EMAIL',
            status: 'PENDING' as const,
            scheduledFor: new Date(Date.now() + step.delayDays * 24 * 60 * 60 * 1000),
            eventId: purchaseEvent.id,
            templateId: step.templateId,
          }));
        if (jobsToCreate.length > 0) {
          await prisma.marketingJob.createMany({ data: jobsToCreate });
        }
      }

      await this.safePlantEvergreen(email, purchaseEvent.id);

      log.info(
        `🎯 [StorefrontSpyJob] Ordine ${orderName} completato per ${email}: carrelli pendenti risolti, Winback attivato.`,
        { module: 'worker-marketing' }
      );
      return { received: true, eventId: purchaseEvent.id };
    } catch (e: any) {
      log.error(`❌ Errore in processOrderCompleted (${email}): ${e.message}`, {
        error: e,
        module: 'worker-marketing',
      });
      throw e;
    }
  }
}
