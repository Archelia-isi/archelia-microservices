import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCollectionSeoContent, formatItalianTitleCase } from '../catalog/collectionSeo.js';

describe('collectionSeo generator', () => {
  it('formats uppercase collection titles into clean Italian Title Case preserving tech tokens', () => {
    assert.equal(
      formatItalianTitleCase('LAMPADE LED E PLAFONIERE IP65 PER ESTERNO'),
      'Lampade LED e Plafoniere IP65 per Esterno'
    );
    assert.equal(formatItalianTitleCase('ARMADI RACK E ACCESSORI'), 'Armadi Rack e Accessori');
  });

  it('generates valid seoTitle, seoDescription (<=155 chars) and descriptionHtml with real brands', () => {
    const out = buildCollectionSeoContent({
      handle: 'elettricita-interruttori-magnetotermici',
      rawTitle: 'INTERRUTTORI MAGNETOTERMICI',
      productCount: 42,
      topBrands: ['ELMARK', 'BTICINO', 'VIMAR'],
    });
    assert.ok(out.seoTitle.length <= 65);
    assert.ok(out.seoDescription.length <= 155);
    assert.ok(out.descriptionHtml.includes('Interruttori Magnetotermici'));
    assert.ok(out.descriptionHtml.includes('ELMARK, BTICINO, VIMAR'));
    assert.ok(out.descriptionHtml.includes('42 prodotti disponibili'));
  });
});
