import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  sanitizeAndBalanceDescriptionHtml,
  truncateHtmlSafelyForZucchettiArdescat,
  encodeNonAsciiHtml,
  measureZucchettiArdescatLength,
  buildDescriptiveMediaAlt,
  computeMediaSyncHash,
  isRawUrlAltText,
} from '../catalog/htmlSanitizer.js';

/**
 * Helper indipendente nei test per verificare matematicamente che ogni tag non-void
 * in una stringa HTML sia perfettamente bilanciato in ordine LIFO e che non ci siano
 * entità o tag spezzati.
 */
function assertStrictlyValidLifoHtml(html: string): void {
  const voidSet = new Set([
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

  // Nessun tag spezzato in coda
  assert.equal(/<[a-zA-Z/!][^>]*$/.test(html), false, `Trovato tag spezzato in coda: ${html.slice(-40)}`);
  // Nessuna entità spezzata in coda
  assert.equal(
    /&(?:#[0-9]*|#x[0-9a-fA-F]*|[a-zA-Z][a-zA-Z0-9]{0,31})?$/.test(html),
    false,
    `Trovata entità spezzata in coda: ${html.slice(-40)}`
  );
  // Nessuna entità numerica/esadecimale privata del `;` in alcun punto della stringa (es. `qualit&#224.`)
  assert.equal(
    /&#(?:\d+(?![0-9;])|x[0-9a-fA-F]+(?![0-9a-fA-F;]))/.test(html),
    false,
    `Trovata entità numerica corrotta senza ';' in: ${html}`
  );

  const stack: string[] = [];
  const tagRegex = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRegex.exec(html)) !== null) {
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    if (voidSet.has(name)) {
      assert.equal(closing, false, `Trovato tag di chiusura void illegale </${name}>`);
      continue;
    }
    if (!closing) {
      stack.push(name);
    } else {
      const top = stack.pop();
      assert.equal(
        top,
        name,
        `Violazione LIFO: atteso </${top}> ma trovato </${name}> in:\n${html}`
      );
    }
  }
  assert.deepEqual(stack, [], `Tag rimasti non chiusi nello stack: ${stack.join(', ')}`);
}

describe('htmlSanitizer — 1. Rimozione tag proibiti & XSS preservando il contenuto sicuro', () => {
  it('gestisce input null, undefined o vuoti restituendo stringa vuota', () => {
    assert.equal(sanitizeAndBalanceDescriptionHtml(null), '');
    assert.equal(sanitizeAndBalanceDescriptionHtml(undefined), '');
    assert.equal(sanitizeAndBalanceDescriptionHtml('   \n\t  '), '');
  });

  it('rimuove <html>, <head>, <body>, <script>, <style> mantenendo intatto il contenuto interno sicuro', () => {
    const dirty = `<!DOCTYPE html>
<html lang="it">
  <head>
    <meta charset="UTF-8">
    <title>Titolo Documento Ignorato</title>
    <style>.promo { color: red; font-weight: bold; }</style>
  </head>
  <body class="shopify-body" onload="evilInit()">
    <h3>💡 Illuminazione Professionale</h3>
    <p onclick="stealCookies()">Proiettore LED ad alta efficienza per esterni.</p>
    <script type="text/javascript">window.location='https://evil.example';</script>
    <a href="javascript:alert(1)" class="link">Scheda</a>
  </body>
</html>`;

    const cleaned = sanitizeAndBalanceDescriptionHtml(dirty);

    assert.equal(cleaned.includes('<html'), false);
    assert.equal(cleaned.includes('</html>'), false);
    assert.equal(cleaned.includes('<head'), false);
    assert.equal(cleaned.includes('<body'), false);
    assert.equal(cleaned.includes('<script'), false);
    assert.equal(cleaned.includes('evil.example'), false);
    assert.equal(cleaned.includes('<style'), false);
    assert.equal(cleaned.includes('color: red'), false);
    assert.equal(cleaned.includes('onclick'), false);
    assert.equal(cleaned.includes('onload'), false);
    assert.equal(cleaned.includes('javascript:'), false);

    assert.equal(cleaned.includes('<h3>💡 Illuminazione Professionale</h3>'), true);
    assert.equal(cleaned.includes('<p>Proiettore LED ad alta efficienza per esterni.</p>'), true);
    assert.equal(cleaned.includes('<a class="link">Scheda</a>'), true);
    assertStrictlyValidLifoHtml(cleaned);
  });

  it('preserva eventuale markup sicuro annidato erroneamente in <head> scartando solo script/style/meta/title', () => {
    const raw = '<html><head><p>Nota tecnica importante.</p></head><body><p>Corpo descrizione.</p></body></html>';
    const cleaned = sanitizeAndBalanceDescriptionHtml(raw);
    assert.equal(cleaned, '<p>Nota tecnica importante.</p><p>Corpo descrizione.</p>');
    assertStrictlyValidLifoHtml(cleaned);
  });
});

describe('htmlSanitizer — 2. Trappola 6: Riparazione troncamenti Zucchetti ARDESCAT (3.000 char + entità/tag spezzati)', () => {
  it('rimuove entità numeriche/esadecimali/nominali spezzate in coda (&#1281, &#x1F4, &egrav) e chiude LIFO', () => {
    const cutNumericEntity =
      '<h3>Vantaggi</h3><ul><li><strong>Efficienza luminosa:</strong> garantisce risparmio immediato. &#1281';
    const res1 = sanitizeAndBalanceDescriptionHtml(cutNumericEntity);
    assert.equal(res1.includes('&#1281'), false);
    assert.equal(
      res1,
      '<h3>Vantaggi</h3><ul><li><strong>Efficienza luminosa:</strong> garantisce risparmio immediato.</li></ul>'
    );
    assertStrictlyValidLifoHtml(res1);

    const cutNamedEntity =
      '<p>Lampada stagna certificata per ambienti industriali. Elevata qualit&egrav';
    const res2 = sanitizeAndBalanceDescriptionHtml(cutNamedEntity);
    assert.equal(res2.includes('&egrav'), false);
    assert.equal(res2, '<p>Lampada stagna certificata per ambienti industriali.</p>');
    assertStrictlyValidLifoHtml(res2);

    const cutHexEntity = '<p>Design moderno ed elegante per interni residenziali. &#x1F4A';
    const res3 = sanitizeAndBalanceDescriptionHtml(cutHexEntity);
    assert.equal(res3.includes('&#x1F4A'), false);
    assert.equal(res3, '<p>Design moderno ed elegante per interni residenziali.</p>');
    assertStrictlyValidLifoHtml(res3);
  });

  it('rimuove tag aperti o di chiusura spezzati in coda (<strong, </li) senza lasciare artefatti', () => {
    const cutOpenTag =
      '<h3>Caratteristiche</h3><ul><li><strong>Potenza:</strong> 50W reali.</li><li><strong';
    const res1 = sanitizeAndBalanceDescriptionHtml(cutOpenTag);
    assert.equal(res1, '<h3>Caratteristiche</h3><ul><li><strong>Potenza:</strong> 50W reali.</li></ul>');
    assertStrictlyValidLifoHtml(res1);

    const cutCloseTag =
      '<ul><li><strong>Grado IP:</strong> IP65 totale contro pioggia e polveri.</li';
    const res2 = sanitizeAndBalanceDescriptionHtml(cutCloseTag);
    assert.equal(
      res2,
      '<ul><li><strong>Grado IP:</strong> IP65 totale contro pioggia e polveri.</li></ul>'
    );
    assertStrictlyValidLifoHtml(res2);
  });

  it('non viene ingannato dai punti nei numeri (30.000, 1.5) quando scarta un <li> finale monco', () => {
    const cutInsideSpecLi = `<h3>Specifiche Tecniche</h3>
<ul>
  <li><strong>Potenza nominale:</strong> 100W</li>
  <li><strong>Vita utile:</strong> oltre 30.000 ore di funzionamento contin`;

    const res = sanitizeAndBalanceDescriptionHtml(cutInsideSpecLi);
    assert.equal(res.includes('30.'), false, 'Non deve troncare sul punto delle migliaia 30.000!');
    assert.equal(res.includes('<li><strong>Potenza nominale:</strong> 100W</li>'), true);
    assert.equal(res.endsWith('</ul>'), true);
    assertStrictlyValidLifoHtml(res);
  });

  it('mantiene la prima frase completa dentro un <p> o <li> troncato sulla seconda frase', () => {
    const raw =
      '<p>Struttura interamente realizzata in alluminio pressofuso verniciato a polvere. Progettata per resistere alle intempe';
    const res = sanitizeAndBalanceDescriptionHtml(raw);
    assert.equal(
      res,
      '<p>Struttura interamente realizzata in alluminio pressofuso verniciato a polvere.</p>'
    );
    assertStrictlyValidLifoHtml(res);
  });

  it('chiude in modo pulito senza parole a metà né preposizioni pendenti quando esiste una sola frase troncata', () => {
    const singleParagraphTruncated =
      '<p>Proiettore LED professionale progettato per installazioni in <strong>alluminio pressofus';
    const res = sanitizeAndBalanceDescriptionHtml(singleParagraphTruncated);
    assert.equal(
      res,
      '<p>Proiettore LED professionale progettato per installazioni in <strong>alluminio</strong>.</p>'
    );
    assertStrictlyValidLifoHtml(res);

    const danglingPreposition =
      '<p>Lampada da parete ideale per illuminare giardini con <strong>tecnolog';
    const res2 = sanitizeAndBalanceDescriptionHtml(danglingPreposition);
    assert.equal(res2, '<p>Lampada da parete ideale per illuminare giardini.</p>');
    assertStrictlyValidLifoHtml(res2);
  });

  it('non corrompe MAI il ";" di entità HTML valide finali (&#224;, &agrave;, &#xE0;) e rimuove parole pendenti codificate (pi&#249; / pi&ugrave;)', () => {
    // Regressione Bug #1 QA (#297): il `;` di `qualit&#224;` deve restare intatto prima del `.`
    assert.equal(
      sanitizeAndBalanceDescriptionHtml('<p>Proiettore ad alta qualit&#224; progettato'),
      '<p>Proiettore ad alta qualit&#224;.</p>'
    );
    assert.equal(
      sanitizeAndBalanceDescriptionHtml('<p>Proiettore ad alta qualit&agrave; progettato'),
      '<p>Proiettore ad alta qualit&agrave;.</p>'
    );
    assert.equal(
      sanitizeAndBalanceDescriptionHtml('<p>Proiettore ad alta qualit&#xE0; progettato'),
      '<p>Proiettore ad alta qualit&#xE0;.</p>'
    );

    // Parola pendente finale codificata con entità HTML (`pi&#249;` / `pi&ugrave;` = `più`)
    const resPiuNum = sanitizeAndBalanceDescriptionHtml(
      '<p>Illuminazione uniforme ancora pi&#249; efficien'
    );
    assert.equal(resPiuNum, '<p>Illuminazione uniforme ancora.</p>');
    assertStrictlyValidLifoHtml(resPiuNum);

    const resPiuNamed = sanitizeAndBalanceDescriptionHtml(
      '<p>Illuminazione uniforme ancora pi&ugrave; efficien'
    );
    assert.equal(resPiuNamed, '<p>Illuminazione uniforme ancora.</p>');
    assertStrictlyValidLifoHtml(resPiuNamed);

    // Vero punto e virgola di punteggiatura (NON entità) viene invece sostituito da punto fermo
    assert.equal(
      sanitizeAndBalanceDescriptionHtml('<p>Potenza nominale 50W; tensione'),
      '<p>Potenza nominale 50W.</p>'
    );
  });

  it('non scarta l’unico <li>/<p> preceduto solo da un titolo <h3> e non lascia mai <h3> orfani vuoti', () => {
    // Regressione Bug #2 QA (#297): `<h3>` iniziale seguito da un unico `<li>` troncato deve ripulire il `<li>`!
    const resHeadingPlusSingleLi = sanitizeAndBalanceDescriptionHtml(
      '<h3>Specifiche</h3><ul><li><strong>Potenza:</strong> 50W e struttura in allumin&#1281'
    );
    assert.equal(
      resHeadingPlusSingleLi,
      '<h3>Specifiche</h3><ul><li><strong>Potenza:</strong> 50W e struttura.</li></ul>'
    );
    assertStrictlyValidLifoHtml(resHeadingPlusSingleLi);

    // Se il blocco sotto l'unico `<h3>` è completamente vuoto/irrecuperabile, non resta un `<h3>` orfano vuoto
    const resOnlyOrphanHeading = sanitizeAndBalanceDescriptionHtml(
      '<h3>Specifiche</h3><ul><li><strong'
    );
    assert.equal(resOnlyOrphanHeading, '');

    const resTruncatedHeadingOnly = sanitizeAndBalanceDescriptionHtml(
      '<h3>Specifiche Tecniche Complete'
    );
    assert.equal(resTruncatedHeadingOnly, '');
  });

  it('preserva al 100% HTML sano con chiusura naturale (es. elenchi puntati tecnici senza punto finale)', () => {
    const healthySpecHtml = `<h3>Specifiche Tecniche</h3>
<ul>
  <li><strong>Potenza:</strong> 24W</li>
  <li><strong>Temperatura colore:</strong> 4000K Luce Naturale</li>
  <li><strong>Grado di protezione:</strong> IP65</li>
</ul>`;
    const res = sanitizeAndBalanceDescriptionHtml(healthySpecHtml);
    assert.equal(res, healthySpecHtml);
    assertStrictlyValidLifoHtml(res);

    // Descrizione tecnica breve plain-text senza tag e senza punto finale (es. articolo Zucchetti standard)
    const shortTech = 'Interruttore magnetotermico 16A 2P curva C';
    assert.equal(sanitizeAndBalanceDescriptionHtml(shortTech), shortTech);
  });

  it('simula fedelmente il doppio taglio reale di productMapper.ts (substring 3000 + encodeNonAsciiHTML + VARCHAR 3000)', () => {
    const longClaudeHtml = [
      '<h3>💡 Proiettore LED Industriale Elmark Serie Sirius</h3>',
      '<p> Scopri la potenza luminosa superiore per capannoni, piazzali, facciate architettoniche e impianti sportivi. Costruito con materiali di altissima qualità per garantire affidabilità estrema in ogni stagione dell’anno.</p>',
      '<p>⚡ Grazie ai chip LED SMD ad altissima resa cromatica, riduce drasticamente i costi in bolletta assicurando un’illuminazione uniforme, priva di sfarfallii e confortevole per la vista.</p>',
      '<h3>✨ Vantaggi Principali</h3>',
      '<ul>',
      ...Array.from(
        { length: 18 },
        (_, idx) =>
          `<li><strong>🛡️ Vantaggio Tecnico #${idx + 1}:</strong> dissipazione termica avanzata in alluminio pressofuso anticorrosione con grado di protezione certificato IP65 per utilizzo intensivo all’esterno anche sotto pioggia battente e polvere.</li>`
      ),
      '</ul>',
      '<h3>🔧 Specifiche Tecniche</h3>',
      '<ul>',
      ...Array.from(
        { length: 12 },
        (_, idx) =>
          `<li><strong>⚡ Parametro Elettrico #${idx + 1}:</strong> alimentatore integrato ad alto fattore di potenza cosφ > 0.95 con protezione contro sovratensioni fino a 4kV.</li>`
      ),
      '</ul>',
    ].join('\n');

    assert.equal(longClaudeHtml.length > 4000, true);

    // Riproduzione esatta del bug storico in productMapper.ts riga 59 + taglio colonna VARCHAR(3000) Zucchetti
    const legacyBrokenArdescat = encodeNonAsciiHtml(longClaudeHtml.substring(0, 3000)).substring(0, 3000);

    const recovered = sanitizeAndBalanceDescriptionHtml(legacyBrokenArdescat);
    assert.equal(recovered.length > 500, true);
    assertStrictlyValidLifoHtml(recovered);
    // Verifica che non restino `<h3>` orfani senza contenuto in coda
    assert.equal(/<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>\s*$/i.test(recovered), false);
  });
});

describe('htmlSanitizer — 3. Bilanciamento rigoroso LIFO, chiusure orfane e void tag', () => {
  it('scarta tag di chiusura orfani e risolve tag incrociati mantenendo void tag (<br>, <hr>, <img>)', () => {
    const messy =
      '</div></li><p>Prima riga<br/>Seconda riga<hr><strong>Testo importante <em>corsivo</strong></em></p></span></ul><img src="https://res.cloudinary.com/demo/image/upload/f_webp/sample.webp" alt="Demo"></img></br>';

    const balanced = sanitizeAndBalanceDescriptionHtml(messy);

    assert.equal(
      balanced,
      '<p>Prima riga<br>Seconda riga<hr><strong>Testo importante <em>corsivo</em></strong></p><img src="https://res.cloudinary.com/demo/image/upload/f_webp/sample.webp" alt="Demo">'
    );
    assertStrictlyValidLifoHtml(balanced);
  });

  it('auto-chiude correttamente elementi <li> fratelli non chiusi dentro <ul>/<ol>', () => {
    const unclosedSiblings = '<ul><li>Voce uno<li>Voce due<li>Voce tre.</ul>';
    const balanced = sanitizeAndBalanceDescriptionHtml(unclosedSiblings);
    assert.equal(balanced, '<ul><li>Voce uno</li><li>Voce due</li><li>Voce tre.</li></ul>');
    assertStrictlyValidLifoHtml(balanced);
  });
});

describe('htmlSanitizer — 4. truncateHtmlSafelyForZucchettiArdescat (budget post-encoding &#...; <= 3000)', () => {
  it('tronca esattamente al confine di un blocco chiuso rispettando il limite post-encoding con emoji e accenti', () => {
    const richHtml = [
      '<h3>💡 Illuminazione Professionale ad Alta Efficienza</h3>',
      '<p>È la soluzione più affidabile per l’illuminazione esterna ed industriale con risparmio energetico garantito 💡⚡✨.</p>',
      '<h3>🛡️ Vantaggi Principali</h3>',
      '<ul>',
      ...Array.from(
        { length: 20 },
        (_, idx) =>
          `<li><strong>✨ Caratteristica #${idx + 1}:</strong> qualità costruttiva superiore con più di 50.000 ore di continuità luminosa e protezione totale contro umidità, salsedine e sbalzi termici 💡⚡.</li>`
      ),
      '</ul>',
      '<h3>📐 Specifiche Costruttive</h3>',
      '<p>Corpo verniciato a forno con staffa orientabile a 180°.</p>',
    ].join('');

    // Verifica che l'HTML completo superi ampiamente i 3.000 caratteri post-encoding
    assert.equal(measureZucchettiArdescatLength(richHtml) > 4000, true);

    const safeTruncated = truncateHtmlSafelyForZucchettiArdescat(richHtml, 3000);
    const encodedForZucchetti = encodeNonAsciiHtml(safeTruncated);

    assert.equal(
      encodedForZucchetti.length <= 3000,
      true,
      `Lunghezza post-encoding (${encodedForZucchetti.length}) eccede 3000`
    );
    assert.equal(encodedForZucchetti.length > 2000, true);
    assert.equal(
      safeTruncated.endsWith('</ul>') || safeTruncated.endsWith('</p>'),
      true,
      `Deve terminare su un blocco chiuso, trovato: ${safeTruncated.slice(-30)}`
    );
    // Nessun titolo <h3> appeso in fondo senza lista/paragrafo sotto
    assert.equal(/<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>\s*$/i.test(safeTruncated), false);
    assertStrictlyValidLifoHtml(safeTruncated);
    assertStrictlyValidLifoHtml(encodedForZucchetti);
  });

  it('evita di lasciare un <h3> orfano quando il titolo entra nei 3000 char ma il blocco successivo sfora', () => {
    const p1 = `<p>${'A'.repeat(180)}.</p>`;
    const h3 = '<h3>Specifiche Tecniche</h3>';
    const p2 = `<p>${'B'.repeat(200)}.</p>`;
    const html = `${p1}${h3}${p2}`;

    // Budget sufficiente per p1 + h3 (187 + 28 = 215) ma NON per p2 (totale ~422)
    const truncated = truncateHtmlSafelyForZucchettiArdescat(html, 250);
    assert.equal(truncated, p1);
    assert.equal(truncated.includes('<h3>'), false);
    assertStrictlyValidLifoHtml(truncated);
  });

  it('supporta opzione encodeNonAscii: true e fallback su singolo paragrafo gigante > maxChars', () => {
    const singleHugeParagraph = `<p>${Array.from(
      { length: 80 },
      (_, i) => `Frase numero ${i + 1} con accenti qualità è più luminosa 💡.`
    ).join(' ')}</p>`;

    const encodedOut = truncateHtmlSafelyForZucchettiArdescat(singleHugeParagraph, 1200, {
      encodeNonAscii: true,
    });

    assert.equal(encodedOut.length <= 1200, true);
    assert.equal(encodedOut.includes('&#128161;'), true);
    assert.equal(encodedOut.endsWith('</p>'), true);
    assertStrictlyValidLifoHtml(encodedOut);
  });
});

describe('htmlSanitizer — 5. buildDescriptiveMediaAlt & computeMediaSyncHash (Trappola 5)', () => {
  it('genera "{Titolo Prodotto} - {Brand}" e gestisce Archelia, brand assente o brand già nel titolo', () => {
    assert.equal(
      buildDescriptiveMediaAlt('Proiettore LED Esterno 50W IP65', 'Elmark'),
      'Proiettore LED Esterno 50W IP65 - Elmark'
    );

    // Brand assente / vuoto / Archelia -> solo titolo
    assert.equal(buildDescriptiveMediaAlt('Proiettore LED Esterno 50W', null), 'Proiettore LED Esterno 50W');
    assert.equal(buildDescriptiveMediaAlt('Proiettore LED Esterno 50W', ''), 'Proiettore LED Esterno 50W');
    assert.equal(
      buildDescriptiveMediaAlt('Proiettore LED Esterno 50W', 'Archelia'),
      'Proiettore LED Esterno 50W'
    );
    assert.equal(
      buildDescriptiveMediaAlt('Proiettore LED Esterno 50W', 'ARCHELIA'),
      'Proiettore LED Esterno 50W'
    );

    // Brand già presente nel titolo (case-insensitive) -> non duplicato
    assert.equal(
      buildDescriptiveMediaAlt('Trapano Avvitatore Bosch Professional 18V', 'Bosch'),
      'Trapano Avvitatore Bosch Professional 18V'
    );

    // Anti falso-positivo sottostringa: brand "GE" NON è incluso in "Generale"
    assert.equal(
      buildDescriptiveMediaAlt('Interruttore Generale Quadro 32A', 'GE'),
      'Interruttore Generale Quadro 32A - GE'
    );
  });

  it('pulisce spazi doppi, tag HTML, URL Cloudinary grezzi e tronca entro 255 caratteri preservando il brand', () => {
    const dirtyTitle =
      '  Plafoniera   LED  Stagna   https://res.cloudinary.com/demo/image/upload/v1/foto.webp   <b>IP65</b> ';
    assert.equal(
      buildDescriptiveMediaAlt(dirtyTitle, '  Vimar  '),
      'Plafoniera LED Stagna IP65 - Vimar'
    );

    const veryLongTitle = `Proiettore LED Industriale Alta Efficienza ${'Serie Professionale Alluminio Pressofuso '.repeat(
      8
    )}`;
    const alt255 = buildDescriptiveMediaAlt(veryLongTitle, 'Elmark');
    assert.equal(alt255.length <= 255, true, `Lunghezza alt (${alt255.length}) supera 255 char`);
    assert.equal(alt255.endsWith(' - Elmark'), true);
  });

  it('calcola un hash MD5 deterministico a 32 char sensibile a URL, ordine immagini e altText', () => {
    const urlsA = [
      'https://res.cloudinary.com/demo/image/upload/f_webp,q_auto/img1.webp',
      'https://res.cloudinary.com/demo/image/upload/f_webp,q_auto/img2.webp',
    ];
    const alt = 'Proiettore LED 50W - Elmark';

    const h1 = computeMediaSyncHash(urlsA, alt);
    const h2 = computeMediaSyncHash([...urlsA], `  ${alt}  `);

    assert.match(h1, /^[a-f0-9]{32}$/);
    assert.equal(h1, h2);

    // Ordine invertito -> hash diverso
    const hReversed = computeMediaSyncHash([urlsA[1], urlsA[0]], alt);
    assert.notEqual(h1, hReversed);

    // Alt diverso -> hash diverso
    const hDiffAlt = computeMediaSyncHash(urlsA, 'Proiettore LED 50W - Bosch');
    assert.notEqual(h1, hDiffAlt);

    // Riconoscimento alt legacy URL
    assert.equal(
      isRawUrlAltText('https://res.cloudinary.com/archelia/image/upload/f_webp,q_auto/E123.webp'),
      true
    );
    assert.equal(isRawUrlAltText('Proiettore LED 50W - Elmark'), false);
  });
});
