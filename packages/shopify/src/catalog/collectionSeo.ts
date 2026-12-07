import { decodeHtmlEntities, truncateAtWordBoundary } from '@archelia/core';

export interface CollectionSeoInput {
  handle: string;
  rawTitle: string;
  productCount: number;
  topBrands: string[];
  sampleCategories?: string[];
}

export interface CollectionSeoOutput {
  seoTitle: string;
  seoDescription: string;
  descriptionHtml: string;
}

const ITALIAN_LOWER_WORDS = new Set([
  'e',
  'ed',
  'o',
  'a',
  'ad',
  'da',
  'di',
  'del',
  'della',
  'dello',
  'dei',
  'degli',
  'delle',
  'in',
  'nel',
  'nella',
  'con',
  'su',
  'per',
  'tra',
  'fra',
  'al',
  'allo',
  'alla',
  'ai',
  'agli',
  'alle',
]);

const UPPERCASE_TECH_TOKENS = new Set([
  'LED',
  'IP65',
  'IP66',
  'IP67',
  'IP44',
  'IP20',
  'RGB',
  'RGBW',
  'CCT',
  'USB',
  'POE',
  'WIFI',
  'KNX',
  'DIN',
  'GU10',
  'E27',
  'E14',
  'G9',
  'G13',
  'T8',
  'AC',
  'DC',
  'UPS',
  'PLC',
  'TV',
  'HDMI',
  'RJ45',
  'CAT6',
  'PVC',
]);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Converte un titolo collezione dal gestionale (spesso TUTTO MAIUSCOLO) in Title Case italiano pulito,
 * preservando gli acronimi tecnici (LED, DIN, IP65, USB, ecc.).
 */
export function formatItalianTitleCase(rawTitle: string): string {
  const cleaned = decodeHtmlEntities(rawTitle).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';

  const words = cleaned.split(' ');
  return words
    .map((word, idx) => {
      const upper = word.toUpperCase();
      if (UPPERCASE_TECH_TOKENS.has(upper)) {
        return upper;
      }
      const lower = word.toLowerCase();
      if (idx > 0 && ITALIAN_LOWER_WORDS.has(lower)) {
        return lower;
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

/**
 * Genera in modo deterministico `seoTitle`, `seoDescription` e `descriptionHtml` (40-60 parole)
 * usando esclusivamente i dati reali della collezione (marchi, categorie, numero articoli),
 * senza modificare mai `handle` né `collection.title`.
 */
export function buildCollectionSeoContent(input: CollectionSeoInput): CollectionSeoOutput {
  const cleanName = formatItalianTitleCase(input.rawTitle) || formatItalianTitleCase(input.handle.replace(/-/g, ' '));
  const isBrandCollection = input.handle.startsWith('marca-');
  const uniqueBrands = Array.from(
    new Set(
      (input.topBrands || [])
        .map((b) => decodeHtmlEntities(b).trim())
        .filter((b) => b.length > 0 && b.toLowerCase() !== 'archelia')
    )
  ).slice(0, 4);

  const uniqueCats = Array.from(
    new Set(
      (input.sampleCategories || [])
        .map((c) => formatItalianTitleCase(c))
        .filter((c) => c.length > 0 && c.toLowerCase() !== cleanName.toLowerCase())
    )
  ).slice(0, 3);

  const rawSeoTitle = isBrandCollection
    ? `${cleanName}: Catalogo e Offerte | Archelia`
    : `${cleanName}: Materiale Elettrico e Ferramenta | Archelia`;
  const seoTitle =
    rawSeoTitle.length <= 65
      ? rawSeoTitle
      : truncateAtWordBoundary(`${cleanName} | Archelia`, 65);

  const brandSnippet = uniqueBrands.length > 0 ? ` dei marchi ${uniqueBrands.join(', ')}` : '';
  const countSnippet = input.productCount > 0 ? `${input.productCount} articoli selezionati` : 'selezione professionale';
  const rawSeoDesc = isBrandCollection
    ? `Acquista online i prodotti ${cleanName} su Archelia: ${countSnippet} con spedizione rapida GLS 24/48h e prezzi netti competitivi.`
    : `Scopri ${cleanName}${brandSnippet} su Archelia: ${countSnippet} pronti per la spedizione GLS in tutta Italia.`;
  const seoDescription = truncateAtWordBoundary(rawSeoDesc, 155);

  const parts: string[] = [];
  if (isBrandCollection) {
    parts.push(
      `<p>Esplora la gamma completa <strong>${escapeHtml(cleanName)}</strong> disponibile su Archelia${input.productCount > 0 ? ` con <strong>${input.productCount} referenze a catalogo</strong>` : ''}.`
    );
    if (uniqueCats.length > 0) {
      parts.push(
        ` La selezione comprende soluzioni professionali per ${escapeHtml(uniqueCats.join(', '))}, pensate per installatori, aziende e fai-da-te.`
      );
    }
  } else {
    parts.push(
      `<p>In questa sezione trovi la nostra gamma dedicata a <strong>${escapeHtml(cleanName)}</strong>${input.productCount > 0 ? ` (${input.productCount} prodotti disponibili)` : ''}.`
    );
    if (uniqueBrands.length > 0) {
      parts.push(
        ` Selezioniamo articoli certificati dei migliori brand del settore tra cui <strong>${escapeHtml(uniqueBrands.join(', '))}</strong>.`
      );
    }
  }
  parts.push(
    ` Tutti i prodotti sono coperti da spedizione rapida con corriere GLS in tutta Italia e assistenza tecnica dedicata.</p>`
  );

  return {
    seoTitle,
    seoDescription,
    descriptionHtml: parts.join(''),
  };
}
