import { createHash } from 'node:crypto';

export interface TruncateArdescatOptions {
  /**
   * Se true, restituisce direttamente la stringa con tutti i code point > 127
   * convertiti in entità numeriche `&#codePoint;`.
   * Default: false (restituisce UTF-8 pulito garantendo comunque che la lunghezza
   * post-encoding `encodeNonAsciiHtml(result).length` sia <= maxChars).
   */
  encodeNonAscii?: boolean;
}

const VOID_TAGS = new Set<string>([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const BLOCK_TAGS = new Set<string>([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'ul',
  'ol',
  'li',
  'div',
  'blockquote',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'dl',
  'dt',
  'dd',
  'section',
  'article',
]);

const HEADING_TAGS = new Set<string>(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

const P_AUTO_CLOSE_TRIGGERS = new Set<string>([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'div',
  'blockquote',
  'table',
  'section',
  'article',
]);

const ALLOWED_BALANCED_TAGS = new Set<string>([
  ...BLOCK_TAGS,
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'sub',
  'sup',
  'span',
  'a',
  'code',
  'pre',
  'small',
  'mark',
]);

const REMOVABLE_EMPTY_TAGS = new Set<string>([
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'sub',
  'sup',
  'span',
  'a',
  'code',
  'small',
  'mark',
  'p',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'div',
  'blockquote',
]);

const DANGLING_ITALIAN_TAIL_WORDS = new Set<string>([
  'e',
  'ed',
  'o',
  'od',
  'ma',
  'che',
  'non',
  'di',
  'a',
  'ad',
  'da',
  'in',
  'con',
  'su',
  'per',
  'tra',
  'fra',
  'il',
  'lo',
  'la',
  'i',
  'gli',
  'le',
  'un',
  'uno',
  'una',
  'del',
  'dello',
  'della',
  'dei',
  'degli',
  'delle',
  'al',
  'allo',
  'alla',
  'ai',
  'agli',
  'alle',
  'dal',
  'dallo',
  'dalla',
  'dai',
  'dagli',
  'dalle',
  'nel',
  'nello',
  'nella',
  'nei',
  'negli',
  'nelle',
  'col',
  'coi',
  'sul',
  'sullo',
  'sulla',
  'sui',
  'sugli',
  'sulle',
  'più',
  'piu',
  'molto',
  'anche',
  'come',
  'fino',
  'verso',
  'senza',
  'ogni',
  'questo',
  'questa',
  'questi',
  'queste',
  'suo',
  'sua',
  'suoi',
  'sue',
]);

const NON_SENTENCE_ABBREVIATIONS = new Set<string>([
  'es',
  'ca',
  'vs',
  'art',
  'cod',
  'mod',
  'max',
  'min',
  'rif',
  'nr',
  'vol',
  'cap',
  'fig',
  'pag',
  'ecc',
  'dim',
  'conf',
]);

interface HtmlToken {
  type: 'text' | 'open' | 'close' | 'void';
  raw: string;
  tag?: string;
  attrs?: string;
}

/**
 * Converte tutti i caratteri non-ASCII (codePoint > 127) in entità numeriche `&#codePoint;`,
 * esattamente come richiesto dal mapper XML `ADHOC_ARTICOLI` (`ARDESCAT`) di Zucchetti.
 * Idempotente sulle entità già codificate.
 */
export function encodeNonAsciiHtml(str: string | null | undefined): string {
  if (!str) return '';
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp > 127) {
      out += `&#${cp};`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Misura la lunghezza reale che la stringa occuperà nel campo `ARDESCAT` di Zucchetti
 * dopo l'espansione dei caratteri non-ASCII (accenti, simboli, emoji) in `&#codePoint;`.
 */
export function measureZucchettiArdescatLength(str: string | null | undefined): number {
  return encodeNonAsciiHtml(str).length;
}

/**
 * Decodifica le entità HTML comuni e numeriche al solo scopo di ispezionare
 * punteggiatura e testo visibile senza alterare le entità nel markup originale.
 */
function decodeHtmlEntitiesForInspection(text: string): string {
  if (!text) return '';
  return text
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&([a-zA-Z])(?:grave|acute|circ|uml|tilde|ring|cedil);/g, '$1')
    .replace(/&euro;/gi, '€')
    .replace(/&deg;/gi, '°')
    .replace(/&hellip;/gi, '…');
}

/**
 * Sanitizza gli attributi di un tag HTML rimuovendo handler inline `on*` e protocolli `javascript:`.
 */
function sanitizeTagAttributes(rawAttrs: string): string {
  if (!rawAttrs || !rawAttrs.trim()) return '';
  const cleaned = rawAttrs
    .replace(/\/\s*$/, '')
    .replace(/\bon[a-zA-Z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\b(href|src|xlink:href|formaction|action)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*'|(?:\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]*))/gi,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned ? ` ${cleaned}` : '';
}

/**
 * Rimuove i tag documento/pericolosi (`<html>`, `<head>`, `<body>`, `<script>`, `<style>`, ecc.)
 * preservando il contenuto interno sicuro dei wrapper `<html>`/`<head>`/`<body>`.
 */
function stripProhibitedElements(input: string): string {
  return (
    input
      .replace(/\r\n?/g, '\n')
      // Commenti HTML (inclusi commenti troncati in coda)
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      // Doctype e dichiarazioni XML
      .replace(/<!DOCTYPE[^>]*>/gi, '')
      .replace(/<\?xml[^>]*\?>/gi, '')
      // Contenuto eseguibile / fogli stile / metadati non visibili (inclusi blocchi troncati senza chiusura)
      .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi, '')
      .replace(/<noscript\b[^>]*>[\s\S]*?(?:<\/noscript\s*>|$)/gi, '')
      .replace(/<iframe\b[^>]*>[\s\S]*?(?:<\/iframe\s*>|$)/gi, '')
      .replace(/<object\b[^>]*>[\s\S]*?(?:<\/object\s*>|$)/gi, '')
      .replace(/<title\b[^>]*>[\s\S]*?(?:<\/title\s*>|$)/gi, '')
      .replace(/<(?:meta|link|base|embed)\b[^>]*\/?>/gi, '')
      // Rimozione tag wrapper proibiti mantenendo intatto il contenuto interno sicuro
      .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '')
  );
}

/**
 * Rimuove in coda eventuali tag spezzati (es. `<strong`, `</li`) ed entità HTML numeriche/nominali
 * spezzate senza `;` (es. `&#1281`, `&#x1F4`, `&egrav`, `&`) prodotti dal taglio `.substring(0, 3000)`
 * o dal limite VARCHAR di Zucchetti `ARDESCAT`.
 */
function stripTrailingBrokenArtifacts(input: string): { cleaned: string; hadBrokenTail: boolean } {
  let s = input.trimEnd();
  let hadBrokenTail = false;

  while (s.length > 0) {
    // 1. Tag HTML aperto o di chiusura rimasto spezzato senza `>` finale
    const brokenTagMatch = s.match(/<[a-zA-Z/!][^>]*$/);
    if (brokenTagMatch && brokenTagMatch.index !== undefined) {
      s = s.slice(0, brokenTagMatch.index).trimEnd();
      hadBrokenTail = true;
      continue;
    }
    // `<` solitario proprio in ultima posizione
    if (s.endsWith('<')) {
      s = s.slice(0, -1).trimEnd();
      hadBrokenTail = true;
      continue;
    }

    // 2. Entità HTML numerica decimale/esadecimale o nominale spezzata in coda (priva di `;`)
    const brokenEntityMatch = s.match(/&(?:#[0-9]*|#x[0-9a-fA-F]*|[a-zA-Z][a-zA-Z0-9]{0,31})?$/);
    if (brokenEntityMatch && brokenEntityMatch.index !== undefined) {
      s = s.slice(0, brokenEntityMatch.index).trimEnd();
      hadBrokenTail = true;
      continue;
    }

    break;
  }

  return { cleaned: s, hadBrokenTail };
}

/**
 * Tokenizza l'HTML in nodi testuali e tag normalizzati (ignorando tag sconosciuti non standard).
 */
function tokenizeHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const tagRegex = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(html)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({
        type: 'text',
        raw: html.slice(lastIndex, match.index),
      });
    }

    const isClosing = match[1] === '/';
    const tagName = match[2].toLowerCase();
    const rawAttrs = match[3] || '';

    if (VOID_TAGS.has(tagName)) {
      // Ignora chiusure orfane di void tag (es. </br>, </img>)
      if (!isClosing) {
        const cleanAttrs = sanitizeTagAttributes(rawAttrs);
        tokens.push({
          type: 'void',
          tag: tagName,
          attrs: cleanAttrs,
          raw: `<${tagName}${cleanAttrs}>`,
        });
      }
    } else if (ALLOWED_BALANCED_TAGS.has(tagName)) {
      if (isClosing) {
        tokens.push({
          type: 'close',
          tag: tagName,
          raw: `</${tagName}>`,
        });
      } else {
        const cleanAttrs = sanitizeTagAttributes(rawAttrs);
        tokens.push({
          type: 'open',
          tag: tagName,
          attrs: cleanAttrs,
          raw: `<${tagName}${cleanAttrs}>`,
        });
      }
    }

    lastIndex = tagRegex.lastIndex;
  }

  if (lastIndex < html.length) {
    tokens.push({
      type: 'text',
      raw: html.slice(lastIndex),
    });
  }

  return tokens;
}

/**
 * Simula e applica il bilanciamento rigoroso LIFO sui token:
 * - Gestisce auto-chiusura implicita tra fratelli `<li>...<li>` e `<p>...<block>`
 * - Scarta i tag di chiusura orfani non presenti nello stack
 * - Risolve i tag incrociati (`<p><strong>Testo</p></strong>` -> `<p><strong>Testo</strong></p>`)
 * - Chiude in ordine LIFO tutti i tag rimasti aperti a fine stream
 */
function balanceTokensLifo(tokens: HtmlToken[]): {
  html: string;
  unclosedAtEndCount: number;
} {
  const stack: string[] = [];
  const out: string[] = [];

  const popUntil = (targetIndex: number) => {
    while (stack.length > targetIndex) {
      const top = stack.pop()!;
      out.push(`</${top}>`);
    }
  };

  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'void') {
      out.push(token.raw);
      continue;
    }

    const tag = token.tag!;

    if (token.type === 'open') {
      // Auto-chiusura implicita `<li>` fratello nella stessa lista (`<ul>` o `<ol>`)
      if (tag === 'li') {
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i] === 'ul' || stack[i] === 'ol') break;
          if (stack[i] === 'li') {
            popUntil(i);
            break;
          }
        }
        // Se un `<li>` appare fuori da qualsiasi `<ul>`/`<ol>`, apriamo implicitamente `<ul>`
        if (!stack.includes('ul') && !stack.includes('ol')) {
          stack.push('ul');
          out.push('<ul>');
        }
      } else if (P_AUTO_CLOSE_TRIGGERS.has(tag)) {
        // `<p>` non può contenere altri `<p>` né blocchi strutturali (`<ul>`, `<h3>`, `<div>`, ecc.)
        const pIdx = stack.lastIndexOf('p');
        if (pIdx !== -1) {
          popUntil(pIdx);
        }
      }

      stack.push(tag);
      out.push(token.raw);
    } else if (token.type === 'close') {
      const matchIdx = stack.lastIndexOf(tag);
      if (matchIdx === -1) {
        // Tag di chiusura orfano: scartato silenziosamente
        continue;
      }
      // Chiude in LIFO eventuali tag annidati rimasti aperti sopra `tag`, poi chiude `tag`
      popUntil(matchIdx);
    }
  }

  const unclosedAtEndCount = stack.length;
  popUntil(0);

  return {
    html: out.join(''),
    unclosedAtEndCount,
  };
}

/**
 * Estrae il testo visibile decodificato da una stringa HTML.
 */
function extractVisibleText(html: string): string {
  return decodeHtmlEntitiesForInspection(html.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Verifica se il testo visibile termina già con punteggiatura conclusiva valida.
 */
function endsWithNaturalTerminalPunctuation(visibleText: string): boolean {
  const trimmed = visibleText.trim();
  if (!trimmed) return true;
  return /[.!?:)»”"…]$/.test(trimmed);
}

/**
 * Trova l'indice (nel frammento HTML grezzo di un singolo blocco) subito dopo l'ultima
 * frase completa terminata da `.`, `!` o `?`, evitando falsi positivi su numeri decimali/migliaia
 * (es. `30.000`, `1.5`) e su abbreviazioni comuni (`es.`, `art.`, `cod.`, `max.`, ecc.).
 */
function findLastCompleteSentenceEndInHtmlFragment(fragmentHtml: string): number {
  let lastValidCut = -1;
  let insideTag = false;

  for (let i = 0; i < fragmentHtml.length; i++) {
    const ch = fragmentHtml[i];
    if (ch === '<') {
      insideTag = true;
      continue;
    }
    if (ch === '>') {
      insideTag = false;
      continue;
    }
    if (insideTag) continue;

    if (ch === '.' || ch === '!' || ch === '?') {
      if (ch === '.') {
        const prevChar = i > 0 ? fragmentHtml[i - 1] : '';
        const nextChar = i + 1 < fragmentHtml.length ? fragmentHtml[i + 1] : '';
        // Ignora punti tra cifre (`30.000`, `1.5`)
        if (/\d/.test(prevChar) && /\d/.test(nextChar)) {
          continue;
        }
        // Ignora abbreviazioni tecniche brevi (`es.`, `art.`, `cod.`, `max.`, ecc.)
        const beforeSlice = fragmentHtml.slice(Math.max(0, i - 10), i);
        const wordMatch = beforeSlice.match(/([a-zA-ZÀ-ÿ]+)$/);
        if (wordMatch && NON_SENTENCE_ABBREVIATIONS.has(wordMatch[1].toLowerCase())) {
          continue;
        }
      }

      // Deve essere seguito da spazio, entità (es. &nbsp; / emoji &#...;), inizio/fine tag o fine stringa
      let endIdx = i + 1;
      while (endIdx < fragmentHtml.length && /[)»”"']/.test(fragmentHtml[endIdx])) {
        endIdx++;
      }
      if (endIdx === fragmentHtml.length || /[\s<&]/.test(fragmentHtml[endIdx])) {
        lastValidCut = endIdx;
      }
    }
  }

  return lastValidCut;
}

/**
 * Estrae il testo visibile del corpo escludendo i tag titolo `<h1>`–`<h6>`.
 */
function extractVisibleBodyTextExcludingHeadings(html: string): string {
  if (!html) return '';
  const withoutHeadings = html.replace(/<h[1-6]\b[^>]*>[\s\S]*?(?:<\/h[1-6]\s*>|$)/gi, ' ');
  return extractVisibleText(withoutHeadings);
}

/**
 * Ripulisce un singolo blocco/frase troncato a metà parola quando non esiste alcun blocco
 * o frase precedente a cui arretrare: elimina la parola tagliata a metà, rimuove eventuali
 * preposizioni/congiunzioni/articoli pendenti (anche codificati con entità HTML) e chiude con `.`.
 */
function cleanSingleTruncatedFragment(
  fragmentHtml: string,
  dropLastPartialToken: boolean
): string {
  // Trova l'ultimo spazio fuori dai tag HTML per eliminare la parola tagliata a metà
  let working = fragmentHtml.trimEnd();

  if (dropLastPartialToken) {
    let lastSpaceOutsideTag = -1;
    let inTag = false;
    for (let i = 0; i < working.length; i++) {
      if (working[i] === '<') inTag = true;
      else if (working[i] === '>') inTag = false;
      else if (!inTag && /\s/.test(working[i])) {
        lastSpaceOutsideTag = i;
      }
    }
    if (lastSpaceOutsideTag > 0) {
      working = working.slice(0, lastSpaceOutsideTag).trimEnd();
    }
  }

  // Rimuove iterativamente spazi non-breaking, punteggiatura debole finale e connettori/preposizioni pendenti
  let changed = true;
  while (changed && working.length > 0) {
    changed = false;

    const strippedNbsp = working.replace(/(?:&nbsp;|&#160;|&#xa0;)+\s*$/gi, '').trimEnd();
    if (strippedNbsp !== working) {
      working = strippedNbsp;
      changed = true;
      continue;
    }

    // Rimuove eventuali tag inline aperti in coda rimasti senza testo dopo il taglio parola
    const strippedEmptyOpen = working.replace(/<(?:strong|b|em|i|u|s|span|a)\b[^>]*>\s*$/i, '').trimEnd();
    if (strippedEmptyOpen !== working) {
      working = strippedEmptyOpen;
      changed = true;
      continue;
    }

    // Rimuove punteggiatura debole finale (virgole, trattini, slash) senza MAI toccare il `;` di un'entità HTML valida!
    const strippedWeakPunct = working.replace(/[,\-–—/\\]+\s*$/, '').trimEnd();
    if (strippedWeakPunct !== working) {
      working = strippedWeakPunct;
      changed = true;
      continue;
    }

    // Rimuove `;` finale SOLO se NON chiude un'entità HTML valida (`&#224;`, `&#xE0;`, `&egrave;`, ecc.)
    if (
      working.endsWith(';') &&
      !/&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});$/i.test(working)
    ) {
      working = working.slice(0, -1).trimEnd();
      changed = true;
      continue;
    }

    // Riconosce l'ultima parola anche quando contiene entità HTML (es. `pi&#249;` / `pi&ugrave;` -> `più`)
    const tailWordMatch = working.match(
      /(^|[\s>])((?:[a-zA-ZÀ-ÿ']|&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});)+)\s*$/
    );
    if (tailWordMatch) {
      const decodedWord = decodeHtmlEntitiesForInspection(tailWordMatch[2]).trim().toLowerCase();
      if (DANGLING_ITALIAN_TAIL_WORDS.has(decodedWord)) {
        const cutPos = (tailWordMatch.index ?? 0) + tailWordMatch[1].length;
        if (cutPos >= 0) {
          working = working.slice(0, cutPos).trimEnd();
          changed = true;
        }
      }
    }
  }

  const visible = extractVisibleText(working);
  if (!visible) return '';

  // Bilancia subito eventuali tag inline interni (es. `<strong>alluminio` -> `<strong>alluminio</strong>`) prima del `.`
  const balancedInner = balanceTokensLifo(tokenizeHtml(working)).html;
  if (!endsWithNaturalTerminalPunctuation(visible)) {
    return `${balancedInner}.`;
  }

  return balancedInner;
}

/**
 * Rimuove tag di formattazione/contenitori rimasti vuoti (es. `<strong></strong>`, `<p></p>`, `<ul></ul>`)
 * ed eventuali titoli `<h1>`–`<h6>` rimasti appesi a fine HTML senza alcun contenuto sottostante.
 */
function pruneEmptyTagsAndOrphanHeadings(html: string, removeTrailingOrphanHeading: boolean): string {
  let current = html;
  let prev = '';

  while (current !== prev) {
    prev = current;
    current = current.replace(
      /<([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>\s*<\/\1>/g,
      (full, tagName: string) => (REMOVABLE_EMPTY_TAGS.has(tagName.toLowerCase()) ? '' : full)
    );
  }

  if (removeTrailingOrphanHeading) {
    // Rimuove qualsiasi titolo finale rimasto privo di paragrafo/lista sottostante
    // (anche quando rimaneva solo un `<h3>...</h3>` orfano all'inizio senza alcun corpo!)
    let strippedHeading = current;
    while (true) {
      const match = strippedHeading.match(/^([\s\S]*?)(\s*<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>\s*)$/i);
      if (!match) break;
      strippedHeading = match[1];
    }
    current = strippedHeading;
  }

  return current.trim();
}

/**
 * Sanitizza e bilancia rigorosamente `descriptionHtml` prima dell'invio a Shopify / Typesense:
 * 1. Rimuove `<html>`, `<head>`, `<body>`, `<script>`, `<style>` mantenendo il contenuto interno sicuro;
 * 2. Rimuove entità HTML spezzate (`&#1281`, `&egrav`) e tag spezzati (`<strong`, `</li`) in coda;
 * 3. Ripara frasi/blocchi troncati a metà parola/frase (preservando intatto l'HTML con chiusura naturale);
 * 4. Bilancia in ordine rigoroso LIFO tutti i tag block/inline scartando chiusure orfane e ignorando i void tag.
 */
export function sanitizeAndBalanceDescriptionHtml(rawHtml: string | null | undefined): string {
  if (!rawHtml || typeof rawHtml !== 'string') return '';

  const afterProhibited = stripProhibitedElements(rawHtml);
  if (!afterProhibited.trim()) return '';

  const { cleaned: afterTailArtifacts, hadBrokenTail } = stripTrailingBrokenArtifacts(afterProhibited);
  if (!afterTailArtifacts.trim()) return '';

  const initialTokens = tokenizeHtml(afterTailArtifacts);
  const initialBalance = balanceTokensLifo(initialTokens);

  const hasAnyHtmlTags = initialTokens.some((t) => t.type !== 'text');
  const hasTrailingLooseTextAfterBlocks =
    hasAnyHtmlTags &&
    initialTokens.some((t) => t.type === 'close' && BLOCK_TAGS.has(t.tag!)) &&
    initialTokens[initialTokens.length - 1]?.type === 'text' &&
    initialTokens[initialTokens.length - 1]!.raw.trim().length > 0;

  const visibleEndText = extractVisibleText(afterTailArtifacts);
  const plainTextLooksTruncated =
    !hasAnyHtmlTags &&
    (afterTailArtifacts.length >= 2500 ||
      /(?:[,;]\s*$|\s+(?:per|di|da|in|con|su|tra|fra|del|dello|della|dei|degli|delle|al|allo|alla|ai|agli|alle|nel|nello|nella|e|ed|o|od|che|il|lo|la|i|gli|le|un|uno|una)\s*$)/i.test(
        visibleEndText
      ));

  const wasTruncated =
    hadBrokenTail ||
    initialBalance.unclosedAtEndCount > 0 ||
    hasTrailingLooseTextAfterBlocks ||
    plainTextLooksTruncated;

  if (!wasTruncated || endsWithNaturalTerminalPunctuation(visibleEndText)) {
    const cleanedBalanced = pruneEmptyTagsAndOrphanHeadings(initialBalance.html, false);
    return cleanedBalanced;
  }

  // L'HTML/testo è stato troncato e NON termina con punteggiatura conclusiva naturale.
  // Individuiamo l'ultimo blocco strutturale aperto (`p`, `li`, `h1`-`h6`, `div`, `blockquote`) nella stringa `afterTailArtifacts`.
  let workingHtml = afterTailArtifacts;

  // Troviamo l'inizio dell'ultimo blocco foglia rimasto non chiuso e la fine dell'ultimo blocco già chiuso
  const blockOpenRegex = /<(p|li|h[1-6]|blockquote|div)\b[^>]*>/gi;
  let lastUnclosedBlockStart = -1;
  let lastUnclosedBlockContentStart = -1;
  let lastUnclosedBlockTag = '';

  let match: RegExpExecArray | null;
  while ((match = blockOpenRegex.exec(workingHtml)) !== null) {
    const bTag = match[1].toLowerCase();
    const afterOpen = workingHtml.slice(match.index + match[0].length);
    const closeRegex = new RegExp(`</${bTag}\\s*>`, 'i');
    if (!closeRegex.test(afterOpen)) {
      lastUnclosedBlockStart = match.index;
      lastUnclosedBlockContentStart = match.index + match[0].length;
      lastUnclosedBlockTag = bTag;
    }
  }

  const blockCloseRegex = /<\/(?:p|ul|ol|li|h[1-6]|blockquote|div|table)\s*>/gi;
  let lastClosedBlockEnd = -1;
  while ((match = blockCloseRegex.exec(workingHtml)) !== null) {
    lastClosedBlockEnd = match.index + match[0].length;
  }

  if (lastUnclosedBlockStart !== -1 && lastUnclosedBlockStart >= lastClosedBlockEnd) {
    const prefixBeforeBlock = workingHtml.slice(0, lastUnclosedBlockStart);
    const openTagMarkup = workingHtml.slice(lastUnclosedBlockStart, lastUnclosedBlockContentStart);
    const tailInsideBlock = workingHtml.slice(lastUnclosedBlockContentStart);

    // Esclude i soli titoli `<h1>`–`<h6>` dal conteggio del corpo precedente:
    // se prima dell'unico `<p>`/`<li>` c'è solo un `<h3>`, ripulisce il blocco anziché scartarlo lasciando un `<h3>` orfano!
    const hasPriorBodyContent = extractVisibleBodyTextExcludingHeadings(prefixBeforeBlock).length > 0;
    const isHeadingBlock = HEADING_TAGS.has(lastUnclosedBlockTag);
    const lastSentenceEnd = isHeadingBlock
      ? -1
      : findLastCompleteSentenceEndInHtmlFragment(tailInsideBlock);

    if (lastSentenceEnd !== -1) {
      // Caso A: il blocco aperto contiene almeno una frase completa prima del taglio -> mantiene fino al punto fermo
      workingHtml = prefixBeforeBlock + openTagMarkup + tailInsideBlock.slice(0, lastSentenceEnd);
    } else if (hasPriorBodyContent) {
      // Caso B: esistono già blocchi di corpo completi prima di questo ultimo blocco monco -> scarta il blocco monco
      workingHtml = prefixBeforeBlock;
    } else {
      // Caso C: non c'è corpo precedente (eventualmente solo un titolo `<h3>`) -> pulisce la parola tagliata a metà e chiude
      const cleanedInner = cleanSingleTruncatedFragment(tailInsideBlock, true);
      workingHtml = cleanedInner ? prefixBeforeBlock + openTagMarkup + cleanedInner : prefixBeforeBlock;
    }
  } else if (lastClosedBlockEnd > 0) {
    // Esistono blocchi HTML già chiusi seguiti da testo libero troncato in coda
    const prefixClosedBlocks = workingHtml.slice(0, lastClosedBlockEnd);
    const looseTail = workingHtml.slice(lastClosedBlockEnd);
    const hasPriorBodyContent = extractVisibleBodyTextExcludingHeadings(prefixClosedBlocks).length > 0;
    const lastSentenceEnd = findLastCompleteSentenceEndInHtmlFragment(looseTail);
    if (lastSentenceEnd !== -1 && extractVisibleText(looseTail.slice(0, lastSentenceEnd)).length > 0) {
      workingHtml = prefixClosedBlocks + looseTail.slice(0, lastSentenceEnd);
    } else if (hasPriorBodyContent) {
      workingHtml = prefixClosedBlocks;
    } else {
      const cleanedLoose = cleanSingleTruncatedFragment(looseTail, true);
      workingHtml = cleanedLoose ? `${prefixClosedBlocks}<p>${cleanedLoose}</p>` : prefixClosedBlocks;
    }
  } else {
    // Testo libero / inline fuori da blocchi: verifica se esiste una frase precedente completa
    const lastSentenceEnd = findLastCompleteSentenceEndInHtmlFragment(workingHtml);
    if (lastSentenceEnd !== -1 && extractVisibleText(workingHtml.slice(0, lastSentenceEnd)).length > 0) {
      workingHtml = workingHtml.slice(0, lastSentenceEnd);
    } else {
      workingHtml = cleanSingleTruncatedFragment(workingHtml, true);
    }
  }

  if (!workingHtml.trim()) return '';

  const finalTokens = tokenizeHtml(workingHtml);
  const finalBalanced = balanceTokensLifo(finalTokens);

  return pruneEmptyTagsAndOrphanHeadings(finalBalanced.html, true);
}

/**
 * Tronca in modo sicuro l'HTML destinato al campo `ARDESCAT` di Zucchetti (default `maxChars = 3000`),
 * tenendo conto dell'espansione in entità numeriche `&#codePoint;` dei caratteri non-ASCII (emoji, accenti)
 * e tagliando esclusivamente al confine di un blocco chiuso (`</p>`, `</ul>`, `</ol>`, o `</li>` + chiusura lista),
 * senza mai lasciare tag aperti, entità spezzate o titoli `<h3>` orfani in coda.
 */
export function truncateHtmlSafelyForZucchettiArdescat(
  html: string | null | undefined,
  maxChars: number = 3000,
  options?: TruncateArdescatOptions
): string {
  if (!html || maxChars <= 0) return '';

  const encodeOut = options?.encodeNonAscii === true;
  const formatOutput = (val: string): string => (encodeOut ? encodeNonAsciiHtml(val) : val);

  const sanitized = sanitizeAndBalanceDescriptionHtml(html);
  if (!sanitized) return '';

  if (measureZucchettiArdescatLength(sanitized) <= maxChars) {
    return formatOutput(sanitized);
  }

  const tokens = tokenizeHtml(sanitized);
  const stack: string[] = [];
  let accumulated = '';
  let bestSafeHtml = '';

  const buildClosingSuffix = (currentStack: string[]): string => {
    let suffix = '';
    for (let i = currentStack.length - 1; i >= 0; i--) {
      suffix += `</${currentStack[i]}>`;
    }
    return suffix;
  };

  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'void') {
      accumulated += token.raw;
      continue;
    }

    const tag = token.tag!;

    if (token.type === 'open') {
      stack.push(tag);
      accumulated += token.raw;
      continue;
    }

    if (token.type === 'close') {
      const idx = stack.lastIndexOf(tag);
      if (idx !== -1) {
        while (stack.length > idx) {
          const popped = stack.pop()!;
          accumulated += `</${popped}>`;
        }
      }

      // Checkpoint sicuro: fine `</p>`, `</ul>`, `</ol>`, `</blockquote>`, `</div>` oppure `</li>` (chiudendo la lista aperta)
      const isSafeBlockBoundary =
        tag === 'p' ||
        tag === 'ul' ||
        tag === 'ol' ||
        tag === 'li' ||
        tag === 'blockquote' ||
        tag === 'table' ||
        (tag === 'div' && stack.length === 0);

      if (isSafeBlockBoundary) {
        const candidate = pruneEmptyTagsAndOrphanHeadings(
          accumulated + buildClosingSuffix(stack),
          true
        );
        if (candidate && measureZucchettiArdescatLength(candidate) <= maxChars) {
          bestSafeHtml = candidate;
        } else if (measureZucchettiArdescatLength(accumulated) > maxChars) {
          break;
        }
      }
    }
  }

  if (bestSafeHtml) {
    return formatOutput(bestSafeHtml);
  }

  // Fallback per singolo paragrafo/blocco gigante superiore a `maxChars`:
  // costruiamo prefissi decrescenti su confini di frase o parola finché rientra in `maxChars` post-encoding.
  let low = 1;
  let high = sanitized.length;
  let bestFallback = '';

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const rawSlice = sanitized.slice(0, mid);
    const balancedCandidate = sanitizeAndBalanceDescriptionHtml(rawSlice);
    const encodedLen = measureZucchettiArdescatLength(balancedCandidate);

    if (encodedLen <= maxChars) {
      if (balancedCandidate) {
        bestFallback = balancedCandidate;
      }
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (bestFallback) {
    return formatOutput(bestFallback);
  }

  // Ultima rete di sicurezza per `maxChars` piccolissimi (es. < 15 char in test limite)
  let plain = extractVisibleText(sanitized);
  while (plain.length > 0 && measureZucchettiArdescatLength(plain) > maxChars) {
    plain = plain.slice(0, -1).trimEnd();
  }
  return formatOutput(plain);
}

/**
 * Riconosce se un `altText` esistente su Shopify è un vecchio URL grezzo (es. Cloudinary / HTTP)
 * usato in precedenza come chiave di idempotenza immagini.
 */
export function isRawUrlAltText(altText: string | null | undefined): boolean {
  if (!altText) return false;
  const trimmed = altText.trim();
  return /^(?:https?:\/\/|\/\/|res\.cloudinary\.com\/)/i.test(trimmed);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanMediaTextSegment(input: string | null | undefined): string {
  if (!input || typeof input !== 'string') return '';
  return decodeHtmlEntitiesForInspection(input)
    .replace(/<[^>]*>/g, ' ')
    // Rimuove URL grezzi http/https o domini Cloudinary eventualmente finiti nel testo
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .replace(/\bres\.cloudinary\.com\/\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-|:–—]+|[\s\-|:–—]+$/g, '')
    .trim();
}

function truncateAtWordBoundary(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  const sliced = text.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(' ');
  const candidate = lastSpace >= Math.floor(maxLen * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return candidate.replace(/[\s\-|:–—,;]+$/g, '').trim();
}

/**
 * Genera l'attributo `alt` SEO descrittivo per i media Shopify:
 * - Formato `"{Titolo Prodotto} - {Brand}"`
 * - Usa solo `"{Titolo Prodotto}"` se `brandName` è assente, uguale ad `'Archelia'` (case-insensitive),
 *   oppure già presente come parola intera nel titolo.
 * - Ripulisce URL grezzi, tag HTML, spazi doppi e rispetta rigorosamente il limite di 255 caratteri.
 */
export function buildDescriptiveMediaAlt(
  title: string | null | undefined,
  brandName?: string | null
): string {
  const MAX_ALT_LENGTH = 255;
  const cleanTitle = cleanMediaTextSegment(title);
  const cleanBrand = cleanMediaTextSegment(brandName);

  const isBrandArchelia = cleanBrand.toLowerCase() === 'archelia';
  const hasValidBrand = cleanBrand.length > 0 && !isBrandArchelia;

  if (!cleanTitle) {
    return hasValidBrand ? truncateAtWordBoundary(cleanBrand, MAX_ALT_LENGTH) : '';
  }

  if (!hasValidBrand) {
    return truncateAtWordBoundary(cleanTitle, MAX_ALT_LENGTH);
  }

  // Controllo word-boundary case-insensitive per evitare falsi positivi (es. brand "GE" in "Generale")
  const brandAlreadyInTitle = new RegExp(
    `(?:^|[^a-zA-Z0-9À-ÿ])${escapeRegExp(cleanBrand)}(?=$|[^a-zA-Z0-9À-ÿ])`,
    'i'
  ).test(cleanTitle);

  if (brandAlreadyInTitle) {
    return truncateAtWordBoundary(cleanTitle, MAX_ALT_LENGTH);
  }

  const suffix = ` - ${cleanBrand}`;
  if (cleanTitle.length + suffix.length <= MAX_ALT_LENGTH) {
    return `${cleanTitle}${suffix}`;
  }

  if (suffix.length < MAX_ALT_LENGTH - 10) {
    const truncatedTitle = truncateAtWordBoundary(cleanTitle, MAX_ALT_LENGTH - suffix.length);
    return `${truncatedTitle}${suffix}`;
  }

  return truncateAtWordBoundary(`${cleanTitle}${suffix}`, MAX_ALT_LENGTH);
}

/**
 * Calcola un hash MD5 esadecimale deterministico su `{ urls, altText }` (preservando l'ordine
 * delle immagini di prodotto) da salvare in `ProductMapping.lastSyncedImageHash` per deduplica senza URL in `alt`.
 */
export function computeMediaSyncHash(urls: string[], altText: string): string {
  const normalizedUrls = Array.isArray(urls)
    ? urls.map((u) => (typeof u === 'string' ? u.trim() : '')).filter((u) => u.length > 0)
    : [];
  const normalizedAlt = typeof altText === 'string' ? altText.trim() : '';

  const canonicalPayload = JSON.stringify({
    urls: normalizedUrls,
    altText: normalizedAlt,
  });

  return createHash('md5').update(canonicalPayload, 'utf8').digest('hex');
}
