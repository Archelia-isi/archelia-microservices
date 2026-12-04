import { env, isDatabaseSafeToWrite, log as logger } from '@archelia/core';
import { prisma } from '@archelia/database';
import { GoogleGenerativeAI } from '@google/generative-ai';

const LOG_MODULE = 'ai-gemini-supervisor';

export interface GeminiSupervisorResult {
  success: boolean;
  prioritySkus?: string[];
  message?: string;
  error?: string;
}

export interface GeminiSupervisorDeps {
  db?: any;
  isDbSafeToWrite?: () => boolean;
  generateText?: (prompt: string) => Promise<string>;
  now?: () => Date;
}

async function defaultGenerateSupervisorText(prompt: string): Promise<string> {
  const apiKey = env.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '';
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
  const result = await model.generateContent(prompt);
  return result.response.text();
}

/**
 * GeminiMarketingSupervisor: Cronjob di mezzanotte (00:00 Europe/Rome) o trigger manuale.
 * Interroga il tracciamento In-House (`MarketingEvent`) degli ultimi 7 giorni
 * (`PRODUCT_VIEWED`, `PRODUCT_VIEWED_GHOST`, `SEARCH`) e popola `aiPrioritySkus`
 * su `autoPromoSettings` (`singleton`) quando `aiAutopilotEnabled === true`.
 */
export async function runGeminiSupervisor(
  deps: GeminiSupervisorDeps = {}
): Promise<GeminiSupervisorResult> {
  const db = deps.db ?? prisma;
  const canWriteDb = deps.isDbSafeToWrite ?? isDatabaseSafeToWrite;
  const generateText = deps.generateText ?? defaultGenerateSupervisorText;
  const currentNow = deps.now ? deps.now() : new Date();

  logger.info('🤖 Avvio Gemini Marketing Supervisor (AI Autopilot)...', { module: LOG_MODULE });

  try {
    const settings = await db.autoPromoSettings.findUnique({ where: { id: 'singleton' } });

    if (!settings?.aiAutopilotEnabled) {
      logger.info('⛔ AI Autopilot è SPENTO nelle impostazioni. Uscita sicura.', { module: LOG_MODULE });
      return { success: true, message: 'Autopilot disabilitato', prioritySkus: [] };
    }

    // 1. Estrazione KPI Analytics degli ultimi 7 giorni
    const dateLimit = new Date(currentNow.getTime());
    dateLimit.setDate(dateLimit.getDate() - 7);

    const recentEvents = await db.marketingEvent.findMany({
      where: {
        createdAt: { gte: dateLimit },
        eventType: { in: ['PRODUCT_VIEWED', 'PRODUCT_VIEWED_GHOST', 'SEARCH'] },
      },
      select: { eventType: true, payload: true },
    });

    if (!Array.isArray(recentEvents) || recentEvents.length === 0) {
      logger.info('🤖 Dati insufficienti per Gemini Supervisor.', { module: LOG_MODULE });
      return { success: true, message: 'Dati insufficienti', prioritySkus: [] };
    }

    // Costruzione mappa frequenza SKU/Titoli visualizzati e Ricerche
    const skuViews: Record<string, number> = {};
    const searches: string[] = [];

    for (const ev of recentEvents) {
      const p = (ev?.payload ?? {}) as any;
      if (ev.eventType === 'SEARCH') {
        if (typeof p?.term === 'string' && p.term.trim().length > 0) {
          searches.push(p.term.trim());
        }
      } else {
        const viewedArray = Array.isArray(p)
          ? p
          : Array.isArray(p?.viewedProducts)
            ? p.viewedProducts
            : [p];

        for (const item of viewedArray) {
          if (!item || typeof item !== 'object') continue;
          const identifier = item.sku || item.title || item.handle || item.id;
          if (identifier) {
            const key = String(identifier).trim();
            if (key.length > 0) {
              skuViews[key] = (skuViews[key] || 0) + 1;
            }
          }
        }
      }
    }

    // Top 30 identifier più visualizzati
    const topViews = Object.entries(skuViews)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([sku, views]) => ({ sku, views }));

    // Top 10 termini di ricerca
    const searchCounts: Record<string, number> = {};
    for (const term of searches) {
      searchCounts[term] = (searchCounts[term] || 0) + 1;
    }
    const topSearches = Object.entries(searchCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10);

    const statSummary = {
      topViewedSkusOrTitles: topViews,
      topSearches,
      totalEventsAnalyzed: recentEvents.length,
    };

    logger.info(`🤖 Preparazione Prompt Gemini con ${recentEvents.length} eventi recenti.`, {
      module: LOG_MODULE,
    });

    // 2. Chiamata a Gemini per analisi Retention/Priorità
    const prompt = `
Sei il Direttore Marketing Autonomo dell'e-commerce ferramenta "Archelia".
Analizza questi dati proprietari riassuntivi dell'ultima settimana:

JSON ANALYTICS = ${JSON.stringify(statSummary)}

Identifica i prodotti "Missed Revenue" (molto visualizzati o molto cercati) che secondo te necessitano *urgentemente* di essere inseriti nel motore promozionale flash o daily.

Rispondi SOLO ed ESCLUSIVAMENTE con un array JSON di stringhe contenente esattamente e solamente le "sku" (o "title" se lo sku non è chiaramente visibile nella chiave) dei prodotti (massimo 10). Se non ci sono dati rilevanti, rispondi []. Niente markdown, solo array nativo.
`;

    const text = await generateText(prompt);

    let prioritySkus: string[] = [];
    try {
      const match = String(text || '').match(/\[[\s\S]*\]/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (Array.isArray(parsed)) {
          prioritySkus = parsed;
        }
      }
    } catch (e: any) {
      logger.error(`🤖 Errore parsing risposta Gemini: ${e.message}. Raw Text: ${text}`, {
        module: LOG_MODULE,
      });
    }

    prioritySkus = prioritySkus
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 2)
      .map((s) => s.trim())
      .slice(0, 10);

    logger.info(
      `🤖 Gemini ha selezionato ${prioritySkus.length} SKU prioritari da raccomandare alla Regia Automazioni.`,
      { module: LOG_MODULE }
    );

    // 3. Iniezione nel Database (protetto da isDatabaseSafeToWrite)
    if (canWriteDb()) {
      await db.autoPromoSettings.update({
        where: { id: 'singleton' },
        data: {
          aiPrioritySkus: prioritySkus,
        },
      });
    } else {
      logger.info(
        `🛡️ [DRY-RUN] Simulato aggiornamento autoPromoSettings.aiPrioritySkus (${prioritySkus.length} SKU).`,
        { module: LOG_MODULE }
      );
    }

    return {
      success: true,
      prioritySkus,
      message: 'Operazione completata con successo',
    };
  } catch (error: any) {
    logger.error(`❌ Errore in GeminiMarketingSupervisor: ${error?.message || String(error)}`, {
      module: LOG_MODULE,
    });
    return { success: false, error: error?.message || String(error) };
  }
}
