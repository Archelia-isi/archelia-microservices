const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  euro: '€',
  deg: '°',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  times: '×',
  divide: '÷',
  plusmn: '±',
  sup2: '²',
  sup3: '³',
  micro: 'µ',
  ohm: 'Ω',
  agrave: 'à',
  Agrave: 'À',
  aacute: 'á',
  Aacute: 'Á',
  egrave: 'è',
  Egrave: 'È',
  eacute: 'é',
  Eacute: 'É',
  igrave: 'ì',
  Igrave: 'Ì',
  iacute: 'í',
  Iacute: 'Í',
  ograve: 'ò',
  Ograve: 'Ò',
  oacute: 'ó',
  Oacute: 'Ó',
  ugrave: 'ù',
  Ugrave: 'Ù',
  uacute: 'ú',
  Uacute: 'Ú',
  uuml: 'ü',
  Uuml: 'Ü',
  ccedil: 'ç',
  Ccedil: 'Ç',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  reg: '®',
  trade: '™',
  copy: '©',
};

/**
 * Decodifica entità HTML numeriche (`&#178;`, `&#xB2;`) e nominate (`&agrave;`, `&amp;`, ecc.)
 * preservando gli accenti reali per titoli, slug e metadati SEO.
 */
export function decodeHtmlEntities(input: string | null | undefined): string {
  if (!input || typeof input !== 'string') return '';
  return input
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#39;/g, "'")
    .replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (full, name: string) => {
      if (Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, name)) {
        return NAMED_HTML_ENTITIES[name];
      }
      const lower = name.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, lower)) {
        return NAMED_HTML_ENTITIES[lower];
      }
      return full;
    });
}

/**
 * Tronca una stringa a confine di parola entro `maxLength` caratteri.
 */
export function truncateAtWordBoundary(text: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (text.length <= maxLength) return text;
  const sliced = text.slice(0, maxLength);
  const lastSpace = sliced.lastIndexOf(' ');
  const candidate = lastSpace >= Math.floor(maxLength * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return candidate
    .replace(/[\s\-|:–—,;]+$/g, '')
    .replace(/[\s,;|:\-]+(\b(e|ed|o|per|da|di|in|con|su|a|tra|fra|del|della|dei|degli))?$/i, '')
    .trim();
}

/**
 * Normalizza un titolo prodotto per Shopify / Google Merchant Center:
 * 1) decodifica eventuali entità HTML dal gestionale (`&#178;` -> `²`, `&agrave;` -> `à`);
 * 2) rimuove eventuali tag HTML residui e collassa gli spazi multipli;
 * 3) tronca a confine di parola entro `maxLength` caratteri (default 150).
 */
export function sanitizeProductTitle(rawTitle: string | null | undefined, maxLength = 150): string {
  if (!rawTitle || typeof rawTitle !== 'string') return '';
  const cleaned = decodeHtmlEntities(rawTitle)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  return truncateAtWordBoundary(cleaned, maxLength);
}
