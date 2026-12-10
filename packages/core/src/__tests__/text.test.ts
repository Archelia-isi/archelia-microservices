import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeHtmlEntities, sanitizeProductTitle } from '../text.js';

describe('text sanitization for Shopify & Google Merchant', () => {
  it('decodes numeric and named HTML entities preserving accents and symbols', () => {
    assert.equal(
      decodeHtmlEntities('Capocorda Elmark 25mm&#178; foro 6mm in rame alta conducibilit&#224; &amp; sicurezza'),
      'Capocorda Elmark 25mm² foro 6mm in rame alta conducibilità & sicurezza'
    );
    assert.equal(
      decodeHtmlEntities('Lampada &agrave; &egrave; &eacute; &igrave; &ograve; &ugrave; &deg;C &euro;10'),
      'Lampada à è é ì ò ù °C €10'
    );
  });

  it('truncates long titles cleanly at word boundary within 150 chars', () => {
    const longTitle =
      'ELMARK Centralino da Incasso IP40 36 Moduli DIN con Sportello Fume Trasparente Completo di Morsettiere Neutro e Terra per Impianti Civili e Industriali Alta Resistenza';
    const result = sanitizeProductTitle(longTitle, 150);
    assert.ok(result.length <= 150, `Expected length <= 150, got ${result.length}`);
    assert.ok(!result.endsWith(' '), 'Should not end with trailing space');
    assert.equal(
      result,
      'ELMARK Centralino da Incasso IP40 36 Moduli DIN con Sportello Fume Trasparente Completo di Morsettiere Neutro e Terra per Impianti Civili'
    );
  });

  it('strips dangling Italian conjunctions and prepositions after word-boundary truncation', () => {
    const titleWithPrep =
      'ELMARK Proiettore LED da Esterno 100W IP65 Luce Fredda 6000K Corpo in Alluminio Pressofuso ad Alta Dissipazione per Illuminazione Industriale e Commerciale';
    assert.equal(
      sanitizeProductTitle(titleWithPrep, 145),
      'ELMARK Proiettore LED da Esterno 100W IP65 Luce Fredda 6000K Corpo in Alluminio Pressofuso ad Alta Dissipazione per Illuminazione Industriale'
    );
    assert.equal(
      sanitizeProductTitle('Interruttore Automatico Magnetotermico Differenziale da Quadro Elettrico con Fusibile', 78),
      'Interruttore Automatico Magnetotermico Differenziale da Quadro Elettrico'
    );
  });
});
