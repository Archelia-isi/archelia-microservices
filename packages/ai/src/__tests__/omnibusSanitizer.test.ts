import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeOmnibusSlogan, sanitizeOmnibusText } from '../promo/omnibusSanitizer.js';

describe('omnibusSanitizer — Filtro deterministico Omnibus Art. 17-bis', () => {
  it('rimuove i tag interni [FLASH] e [ID:...] in qualsiasi formato', () => {
    const res = sanitizeOmnibusSlogan({
      titolo: '[FLASH] Selezione Utensili [ID:987654]',
      desc: 'Sconto attivo [id:abc-123] [flash] fino a domenica.',
    });

    assert.equal(res.titolo, 'Selezione Utensili');
    assert.equal(res.desc, 'Sconto attivo fino a domenica.');
    assert.ok(!/\[FLASH\]/i.test(res.titolo));
    assert.ok(!/\[ID:/i.test(res.titolo));
    assert.ok(!/\[ID:/i.test(res.desc));
  });

  it('sostituisce tutti i claim vietati Omnibus Art. 17-bis (case-insensitive)', () => {
    assert.equal(
      sanitizeOmnibusText('Trapano a metà prezzo oggi!'),
      'Trapano in promozione oggi!'
    );
    assert.equal(
      sanitizeOmnibusText('Offerte a meta prezzo su tutto'),
      'Offerte in promozione su tutto'
    );
    assert.equal(
      sanitizeOmnibusText('PREZZO FOLLE su elettroutensili'),
      'prezzo promozionale su elettroutensili'
    );
    assert.equal(
      sanitizeOmnibusText('Prezzo choc sulla gamma'),
      'prezzo promozionale sulla gamma'
    );
    assert.equal(
      sanitizeOmnibusText('Prezzo Shock per professionisti'),
      'prezzo promozionale per professionisti'
    );
    assert.equal(
      sanitizeOmnibusText('Consegna a costo zero e qualità'),
      'Consegna in promozione e qualità'
    );
    assert.equal(
      sanitizeOmnibusText('Scopri i 10 bestseller del momento'),
      'Scopri i selezione della settimana del momento'
    );
    assert.equal(
      sanitizeOmnibusText('10 best-seller da non perdere'),
      'selezione della settimana da non perdere'
    );
  });

  it('applica fallback sicuro se titolo o descrizione risultano vuoti dopo la sanitizzazione', () => {
    const res = sanitizeOmnibusSlogan(
      {
        titolo: '[FLASH] [ID:12345] -',
        desc: '   [ID:999]   ',
      },
      12
    );

    assert.equal(res.titolo, 'Selezione della Settimana -12%');
    assert.equal(res.desc, 'Scopri gli articoli selezionati validi per questa settimana.');
  });

  it('preserva intatti i testi promozionali conformi Omnibus', () => {
    const res = sanitizeOmnibusSlogan(
      {
        titolo: 'Selezione della Settimana -12%',
        desc: 'Utensili professionali selezionati validi fino a domenica.',
      },
      12
    );

    assert.equal(res.titolo, 'Selezione della Settimana -12%');
    assert.equal(res.desc, 'Utensili professionali selezionati validi fino a domenica.');
  });
});
