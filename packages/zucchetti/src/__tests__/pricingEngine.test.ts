import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ZUCCHETTI_SALES_PRICE_LISTS,
  BUILT_IN_OFFICIAL_MARKUP_RULES,
  SKIP_HIGHER_EXISTING_REASON,
  resolveMarkupRule,
  applyCascadeDiscounts,
  allocateFreightProRata,
  normalizeUnitMultiplier,
  computeNetInvoiceUnitCost,
  computeMinSafeB2bListPrice,
  roundPriceForList,
  evaluateSingleListPrice,
  evaluateArticlePricing,
  ricaricoPercentToMultiplier,
  multiplierToRicaricoPercent,
  type MarkupRuleRecord,
  type SkuPriceLockRecord,
} from '../pricingEngine.js';

describe('pricingEngine — 1. Risolutore Gerarchico a 5 Livelli & 19 Decisioni Ufficiali Salvatore', () => {
  it('verifica tutte le categorie approvate al rincaro B2B = 3.50 (SÌ — Classe 250)', () => {
    // 1. CA (Canaline Passacavi)
    const ca = resolveMarkupRule({
      sku: 'E806.5621616LB',
      groupCode: 'EL',
      familyCode: 'CT',
      categoryCode: 'CA',
    });
    assert.equal(ca.matchedLevel, 3);
    assert.equal(ca.scopeType, 'CATEGORY_CODE');
    assert.equal(ca.kB2b, 3.5);
    assert.equal(ca.kLve, 3.5);
    assert.equal(ca.kArc, 4.27);
    assert.equal(ca.kSrap, 1.75);
    assert.equal(ca.zucchettiClassCode, '250');

    // Distinzione critica: Gruppo merceologico CA (Casa/Bagno) NON è categoria CA (Canaline)!
    const gruppoCasa = resolveMarkupRule({
      sku: 'CA100.RUB01',
      groupCode: 'CA',
      familyCode: 'BAG',
      categoryCode: 'RUB',
    });
    assert.equal(gruppoCasa.matchedLevel, 5);
    assert.equal(gruppoCasa.scopeType, 'GROUP');
    assert.equal(gruppoCasa.kB2b, 3.0);
    assert.equal(gruppoCasa.kLve, 3.0);
    assert.equal(gruppoCasa.kSrap, 1.35);

    // 2. CTAC (Accessori Canalizzazione sparpagliati su 15 percorsi diversi)
    for (const [grp, fam] of [
      ['EL', 'CT'],
      ['EL', 'PAS'],
      ['EL', 'VNT'],
      ['IL', 'ACC-I'],
      ['EL', 'EFI'],
    ]) {
      const ctac = resolveMarkupRule({
        sku: `CTAC-${grp}-${fam}`,
        groupCode: grp,
        familyCode: fam,
        categoryCode: 'CTAC',
      });
      assert.equal(ctac.kB2b, 3.5, `CTAC sotto ${grp}>${fam} deve avere kB2b = 3.50`);
      assert.equal(ctac.kLve, 3.5);
      assert.equal(ctac.kSrap, 1.75);
    }

    // 3. COR (Tubi Corrugati -> 3.50) vs GU (Guaina Spiralata -> 3.00)
    const cor = resolveMarkupRule({
      sku: 'COR-25',
      groupCode: 'EL',
      familyCode: 'CGP',
      categoryCode: 'COR',
    });
    assert.equal(cor.kB2b, 3.5);
    assert.equal(cor.kLve, 3.5);
    assert.equal(cor.kSrap, 2.0);

    const gu = resolveMarkupRule({
      sku: 'GU-25',
      groupCode: 'EL',
      familyCode: 'CGP',
      categoryCode: 'GU',
    });
    assert.equal(gu.kB2b, 3.0);
    assert.equal(gu.kLve, 3.0);
    assert.equal(gu.kSrap, 2.0);

    // 4. Raccordi/Manicotti/Curve/Clip RK -> 3.50 mentre il Tubo RK resta a 3.00!
    for (const rkFittingCat of ['RSI', 'MRK', 'MRKS', 'CL9', 'CL9S', 'CP9', 'GRS', 'TR', 'CLI']) {
      const fitting = resolveMarkupRule({
        sku: `FIT-${rkFittingCat}`,
        groupCode: 'EL',
        familyCode: 'CT',
        categoryCode: rkFittingCat,
      });
      assert.equal(fitting.kB2b, 3.5, `Raccordo RK ${rkFittingCat} deve avere kB2b = 3.50`);
      assert.equal(fitting.kLve, 3.5);
      assert.equal(fitting.kSrap, 2.0);
    }

    const tuboRk = resolveMarkupRule({
      sku: 'TUBO-RK-20',
      groupCode: 'EL',
      familyCode: 'CT',
      categoryCode: 'RK',
      arcodric: '200',
    });
    assert.equal(tuboRk.kB2b, 3.0);
    assert.equal(tuboRk.kLve, 3.0);

    // 5. GTER (Guaine Termorestringenti -> B2B 3.50, LVE 4.00, SRAP 2.00)
    for (const fam of ['CGP', 'EFI']) {
      const gter = resolveMarkupRule({
        sku: `GTER-${fam}`,
        groupCode: 'EL',
        familyCode: fam,
        categoryCode: 'GTER',
      });
      assert.equal(gter.kB2b, 3.5);
      assert.equal(gter.kLve, 4.0);
      assert.equal(gter.kArc, 4.88);
      assert.equal(gter.kSrap, 2.0);
    }

    // 6. TL (Tubi LED 120-150cm -> B2B 3.50, LVE 4.00, SRAP 1.35) vs ET > TL (Famiglia Telefonia -> B2B 3.00)
    const tuboLed = resolveMarkupRule({
      sku: 'TL-T8-150',
      groupCode: 'IL',
      familyCode: 'LA',
      categoryCode: 'TL',
    });
    assert.equal(tuboLed.kB2b, 3.5);
    assert.equal(tuboLed.kLve, 4.0);
    assert.equal(tuboLed.kSrap, 1.35);

    const telecomandoEt = resolveMarkupRule({
      sku: 'ET-TEL-01',
      groupCode: 'ET',
      familyCode: 'TL',
      categoryCode: 'TEL',
    });
    assert.equal(telecomandoEt.kB2b, 3.0);
    assert.equal(telecomandoEt.kLve, 3.0);

    // 7. MTER, PANO, ARAC -> B2B 3.50, LVE 3.50, SRAP 2.00
    for (const code of ['MTER', 'PANO', 'ARAC']) {
      const res = resolveMarkupRule({
        sku: `SKU-${code}`,
        groupCode: 'EL',
        familyCode: 'QU',
        categoryCode: code,
      });
      assert.equal(res.kB2b, 3.5, `${code} deve avere kB2b = 3.50`);
      assert.equal(res.kLve, 3.5);
      assert.equal(res.kSrap, 2.0);
    }
  });

  it('verifica le categorie approvate a B2B = 3.20 (IL > ILI > PLA vs IL > ILLU > PLA, e PL)', () => {
    // Plafoniere Stagne Industriali (EXACT_PATH Livello 2)
    const stagnaInd = resolveMarkupRule({
      sku: 'PLA-STAGNA-150',
      groupCode: 'IL',
      familyCode: 'ILI',
      categoryCode: 'PLA',
    });
    assert.equal(stagnaInd.matchedLevel, 2);
    assert.equal(stagnaInd.scopeType, 'EXACT_PATH');
    assert.equal(stagnaInd.kB2b, 3.2);
    assert.equal(stagnaInd.kLve, 3.75);
    assert.equal(stagnaInd.kArc, 4.58);
    assert.equal(stagnaInd.kSrap, 1.35);
    assert.equal(stagnaInd.zucchettiClassCode, '220');

    // Plafoniere Civili (IL > ILLU > PLA e IL > ILE > PLA -> B2B 3.00, LVE 4.00)
    for (const civFam of ['ILLU', 'ILE']) {
      const plafCivile = resolveMarkupRule({
        sku: `PLA-CIV-${civFam}`,
        groupCode: 'IL',
        familyCode: civFam,
        categoryCode: 'PLA',
      });
      assert.equal(plafCivile.matchedLevel, 5);
      assert.equal(plafCivile.kB2b, 3.0);
      assert.equal(plafCivile.kLve, 4.0);
      assert.equal(plafCivile.kArc, 4.88);
    }

    // Pannelli LED trasversali (PL -> B2B 3.20, LVE 4.00)
    for (const fam of ['ILLU', 'ILC']) {
      const pannelloLed = resolveMarkupRule({
        sku: `PL-6060-${fam}`,
        groupCode: 'IL',
        familyCode: fam,
        categoryCode: 'PL',
      });
      assert.equal(pannelloLed.matchedLevel, 3);
      assert.equal(pannelloLed.kB2b, 3.2);
      assert.equal(pannelloLed.kLve, 4.0);
      assert.equal(pannelloLed.kSrap, 1.35);
    }
  });

  it('verifica tutte le categorie escluse dal rincaro B2B (NO -> restano rigorosamente a B2B = 3.00)', () => {
    // Fascette FAE unificate sotto UT ed EL: B2B = 3.00, LVE = 4.00, SRAP = 1.50
    for (const [grp, fam] of [
      ['UT', 'FAS'],
      ['EL', 'FAS'],
      ['EL', 'EFI'],
    ]) {
      const fae = resolveMarkupRule({
        sku: `FAE-${grp}-${fam}`,
        groupCode: grp,
        familyCode: fam,
        categoryCode: 'FAE',
        arcodric: '300', // Anche se su Zucchetti UT>FAS>FAE aveva LVE Cl.300, B2B resta 3.00!
      });
      assert.equal(fae.matchedLevel, 3);
      assert.equal(fae.kB2b, 3.0);
      assert.equal(fae.kLve, 4.0);
      assert.equal(fae.kSrap, 1.5);
    }

    // PAS, RK, GU, PF, PROFI, BI, ABM, PALI, VITI, TAS, MORSE, PU, MARC, FE, PR, CAVU, CAVM, CTRI, MA, DI, DM, MCCB
    const excludedCases: Array<{ grp: string; fam: string; cat: string; expectedLve: number }> = [
      { grp: 'EL', fam: 'PAS', cat: 'PAS', expectedLve: 3.0 },
      { grp: 'EL', fam: 'CT', cat: 'RK', expectedLve: 3.0 },
      { grp: 'EL', fam: 'CGP', cat: 'GU', expectedLve: 3.0 },
      { grp: 'IL', fam: 'STR', cat: 'PF', expectedLve: 4.0 },
      { grp: 'IL', fam: 'STR', cat: 'PROFI', expectedLve: 4.0 },
      { grp: 'IL', fam: 'BI', cat: 'BI', expectedLve: 4.0 },
      { grp: 'IL', fam: 'ABM', cat: 'ABM', expectedLve: 4.0 },
      { grp: 'IL', fam: 'ILE', cat: 'PALI', expectedLve: 4.0 },
      { grp: 'UT', fam: 'EFI', cat: 'VITI', expectedLve: 3.0 },
      { grp: 'UT', fam: 'EFI', cat: 'TAS', expectedLve: 3.0 },
      { grp: 'EL', fam: 'MOR', cat: 'MORSE', expectedLve: 3.0 },
      { grp: 'EL', fam: 'MOR', cat: 'PU', expectedLve: 3.0 },
      { grp: 'EL', fam: 'MOR', cat: 'MARC', expectedLve: 3.0 },
      { grp: 'EL', fam: 'EFI', cat: 'FE', expectedLve: 3.0 },
      { grp: 'EL', fam: 'EFI', cat: 'PR', expectedLve: 3.0 },
      { grp: 'EL', fam: 'CAV', cat: 'CAVU', expectedLve: 3.0 },
      { grp: 'EL', fam: 'CAV', cat: 'CAVM', expectedLve: 3.0 },
      { grp: 'EL', fam: 'CAV', cat: 'CTRI', expectedLve: 3.0 },
      { grp: 'EL', fam: 'MGT', cat: 'MA', expectedLve: 3.0 },
      { grp: 'EL', fam: 'MGT', cat: 'DI', expectedLve: 3.0 },
      { grp: 'EL', fam: 'MGT', cat: 'DM', expectedLve: 3.0 },
      { grp: 'EL', fam: 'MGT', cat: 'MCCB', expectedLve: 3.0 },
    ];

    for (const c of excludedCases) {
      const res = resolveMarkupRule({
        sku: `NO-${c.cat}`,
        groupCode: c.grp,
        familyCode: c.fam,
        categoryCode: c.cat,
      });
      assert.equal(res.kB2b, 3.0, `Categoria esclusa ${c.cat} deve restare a B2B = 3.00`);
      assert.equal(res.kLve, c.expectedLve, `Categoria ${c.cat} LVE atteso ${c.expectedLve}`);
    }
  });

  it('verifica Livello 1 (SKU Lock), filtro brand/fornitore Livello 2, Livello 4 (arcodric) e Livello 5 fallback DB vuoto', () => {
    // Livello 1: SKU Price Lock
    const locks: SkuPriceLockRecord[] = [
      { sku: 'CIVETTA-01', lockedLists: ['B2B', 'ARC'], reason: 'Articolo civetta volantino', isActive: true },
    ];
    const lockedRes = resolveMarkupRule(
      { sku: 'civetta-01', groupCode: 'EL', familyCode: 'CT', categoryCode: 'CA' },
      [], // array DB vuoto -> fallback built-in automatico!
      locks
    );
    assert.equal(lockedRes.matchedLevel, 1);
    assert.equal(lockedRes.scopeType, 'SKU_LOCK');
    assert.equal(lockedRes.isSkuLocked, true);
    assert.deepEqual(lockedRes.lockedLists, ['B2B', 'ARC']);
    // Anche se bloccato, espone comunque i moltiplicatori sottostanti (CA -> 3.50) per simulazione e per i listini non bloccati!
    assert.equal(lockedRes.underlyingLevel, 3);
    assert.equal(lockedRes.kB2b, 3.5);

    // Livello 2 con specificità brandCode / supplierCode
    const customRules: MarkupRuleRecord[] = [
      ...BUILT_IN_OFFICIAL_MARKUP_RULES,
      {
        id: 'custom-brand-pla',
        name: 'Plafoniere Stagne Brand Speciale',
        scopeType: 'EXACT_PATH',
        groupCode: 'IL',
        familyCode: 'ILI',
        categoryCode: 'PLA',
        brandCode: 'SPECIALBRAND',
        kB2b: 3.6,
        kLve: 4.1,
        priority: 500,
        isActive: true,
      },
    ];
    const matchedBrand = resolveMarkupRule(
      { sku: 'SP-1', groupCode: 'IL', familyCode: 'ILI', categoryCode: 'PLA', brandCode: 'SpecialBrand' },
      customRules
    );
    assert.equal(matchedBrand.kB2b, 3.6);

    const unmatchedBrand = resolveMarkupRule(
      { sku: 'ELM-1', groupCode: 'IL', familyCode: 'ILI', categoryCode: 'PLA', brandCode: 'ELMARK' },
      customRules
    );
    assert.equal(unmatchedBrand.kB2b, 3.2);

    // Livello 4: arcodric Zucchetti > default ("250" -> 3.50, mentre "150" su ED2.500352 non abbassa B2B sotto 3.00!)
    const arc250 = resolveMarkupRule({
      sku: 'CUSTOM-ARC-250',
      groupCode: 'IL',
      familyCode: 'ILLU',
      categoryCode: 'LA',
      arcodric: '250',
    });
    assert.equal(arc250.matchedLevel, 4);
    assert.equal(arc250.scopeType, 'ZUCCHETTI_ARCODRIC');
    assert.equal(arc250.kB2b, 3.5);
    assert.equal(arc250.kLve, 4.0); // preserva LVE 4.00 di IL > 3.50!

    const arc150 = resolveMarkupRule({
      sku: 'ED2. 500352',
      groupCode: 'ED',
      familyCode: 'CAS',
      categoryCode: 'STE',
      arcodric: '150',
    });
    assert.equal(arc150.matchedLevel, 5);
    assert.equal(arc150.kB2b, 3.0);
    assert.equal(arc150.kLve, 2.44);

    // Livello 5c: GLOBAL_DEFAULT per categoria sconosciuta
    const globalDef = resolveMarkupRule({
      sku: 'NEW-UNKNOWN-001',
      groupCode: 'ZZ',
      familyCode: 'ZZZ',
      categoryCode: 'NEWCAT',
    });
    assert.equal(globalDef.matchedLevel, 5);
    assert.equal(globalDef.scopeType, 'GLOBAL_DEFAULT');
    assert.deepEqual(globalDef.multipliers, {
      B2B: 3.0,
      LVE: 3.0,
      ARC: 3.66,
      SRAP: 1.5,
      VAELK: 3.5,
      isi: 1.2,
      nous: 3.3,
      LISPR: 5.0,
    });

    assert.equal(ricaricoPercentToMultiplier('250'), 3.5);
    assert.equal(multiplierToRicaricoPercent(3.5), 250);
  });
});

describe('pricingEngine — 2. Regola Tassativa "Solo al Rialzo" (Sezione 2.3)', () => {
  it('protegge sempre i listini esistenti più alti o uguali (SKIP_HIGHER_EXISTING) su tutti gli 8 listini', () => {
    // Caso reale Canalina E100.5623016 (costo 0.7008€, B2B esistente 2.5535€ = x3.64 > x3.50 = 2.45€)
    const evalCanalinaStorica = evaluateArticlePricing({
      article: { sku: 'E100.5623016', groupCode: 'EL', familyCode: 'CT', categoryCode: 'CA' },
      netCost: 0.7008,
      existingPrices: {
        B2B: 2.5535,
        LVE: 2.5535,
        ARC: 3.12,
        SRAP: 1.40,
        VAELK: 2.50,
        ISI: 0.90, // verifica anche case-insensitivity 'ISI' -> 'isi'
        NOUS: 2.40,
        LISPR: 4.00,
      },
    });

    for (const listCode of ZUCCHETTI_SALES_PRICE_LISTS) {
      assert.equal(
        evalCanalinaStorica.priceActions[listCode],
        'SKIP_HIGHER_EXISTING',
        `Listino ${listCode} più alto non deve essere toccato`
      );
      assert.equal(evalCanalinaStorica.evaluations[listCode].shouldWriteErp, false);
      assert.equal(evalCanalinaStorica.evaluations[listCode].reason, SKIP_HIGHER_EXISTING_REASON);
    }
    assert.equal(evalCanalinaStorica.finalPrices.B2B, 2.5535);
    assert.equal(evalCanalinaStorica.hasAnyErpWrite, false);
    assert.equal(evalCanalinaStorica.listsToWriteErp.length, 0);

    // Caso prezzo uguale esatto -> SKIP_HIGHER_EXISTING
    const equalEval = evaluateSingleListPrice({
      listCode: 'B2B',
      calculatedPrice: 15.0,
      existingActivePrice: 15.0,
      netCost: 5.0,
    });
    assert.equal(equalEval.action, 'SKIP_HIGHER_EXISTING');
    assert.equal(equalEval.finalPrice, 15.0);
    assert.equal(equalEval.shouldWriteErp, false);
  });

  it('aggiorna (UPDATE) quando esistente < calcolato, inserisce (INSERT) quando mancante, e permette ribasso solo con forceManualDowngrade', () => {
    // Caso reale Canalina E806.5621616LB penalizzata a x3.00 (4.62€ -> 5.40€ = +16.88%)
    const evalRialzo = evaluateArticlePricing({
      article: { sku: 'E806.5621616LB', groupCode: 'EL', familyCode: 'CT', categoryCode: 'CA' },
      netCost: 1.5415,
      existingPrices: {
        B2B: 4.6245, // < 5.40 -> UPDATE (+16.77% <= 20%)
        LVE: null,   // mancante -> INSERT
      },
    });
    assert.equal(evalRialzo.calculatedPrices.B2B, 5.4);
    assert.equal(evalRialzo.priceActions.B2B, 'UPDATE');
    assert.equal(evalRialzo.finalPrices.B2B, 5.4);
    assert.equal(evalRialzo.evaluations.B2B.shouldWriteErp, true);

    assert.equal(evalRialzo.priceActions.LVE, 'INSERT');
    assert.equal(evalRialzo.finalPrices.LVE, 5.4);
    assert.equal(evalRialzo.evaluations.LVE.shouldWriteErp, true);

    // Eccezione manuale operatore: forceManualDowngrade = true (entro 20% o con approveQuarantine)
    const manualDrop = evaluateSingleListPrice({
      listCode: 'B2B',
      calculatedPrice: 14.0,
      existingActivePrice: 15.0,
      netCost: 4.0,
      forceManualDowngrade: true,
    });
    assert.equal(manualDrop.action, 'UPDATE');
    assert.equal(manualDrop.finalPrice, 14.0);
    assert.equal(manualDrop.shouldWriteErp, true);
  });
});

describe('pricingEngine — 3. Formule Costo Bolla, Sconti Cascata, Multipli & Arrotondamenti', () => {
  it('calcola esattamente sconti in cascata [40, 10, 3] su 10€ = 5.238€ e maggiorazioni MG', () => {
    assert.equal(applyCascadeDiscounts(10, [40, 10, 3]), 5.238);
    assert.equal(
      applyCascadeDiscounts(10, [
        { type: 'SC', percent: 40 },
        { type: 'SC', percent: 10 },
        { type: 'SC', percent: 3 },
      ]),
      5.238
    );
    // Maggiorazione 5% su 100€ -> 105€
    assert.equal(applyCascadeDiscounts(100, [{ type: 'MG', percent: 5 }]), 105);
  });

  it('ripartisce spese trasporto pro-quota, converte packMultiplier/armoltip e gestisce LAST_COST vs WEIGHTED_AVG', () => {
    const freightRows = allocateFreightProRata(
      [
        { rowId: 1, quantityRaw: 10, netUnitCost: 6, packMultiplier: 1 }, // 60€ (60%)
        { rowId: 2, quantityRaw: 2, netUnitCost: 20, packMultiplier: 10 }, // 40€ (40%, 20 pz totali)
        { rowId: 3, quantityRaw: 1, netUnitCost: 15, isFreightOrAccessoryLine: true }, // esclusa
      ],
      10 // 10€ di trasporto -> 6€ su riga 1 (0.60€/pz), 4€ su riga 2 (2€/box = 0.20€/pz norm.)
    );
    assert.equal(freightRows[0].allocatedFreightTotal, 6);
    assert.equal(freightRows[0].allocatedFreightPerNormalizedUnit, 0.6);
    assert.equal(freightRows[1].allocatedFreightTotal, 4);
    assert.equal(freightRows[1].allocatedFreightPerRawUnit, 2);
    assert.equal(freightRows[1].allocatedFreightPerNormalizedUnit, 0.2);
    assert.equal(freightRows[2].allocatedFreightTotal, 0);

    // Calcolo costo riga fattura con scatola da 20 pz + trasporto + media ponderata su PR
    const costLast = computeNetInvoiceUnitCost({
      unitPriceGross: 100, // 100€ a scatola lordi
      discounts: [40],     // -> 60€ a scatola netti
      quantityRaw: 5,      // 5 scatole = 100 pezzi
      packMultiplier: 20,  // -> 3.00€/pz prima del trasporto
      allocatedFreightPerRawUnit: 4, // 4€/scatola = 0.20€/pz -> 3.20€/pz ultimo costo
      costBasisMode: 'LAST_COST',
      currentStockPr: 100,
      previousUnitCost: 2.8,
    });
    assert.equal(costLast.quantityNormalized, 100);
    assert.equal(costLast.netUnitCostBeforeFreight, 3.0);
    assert.equal(costLast.lastInvoiceUnitCost, 3.2);
    assert.equal(costLast.weightedAvgUnitCost, 3.0); // (100*2.80 + 100*3.20) / 200 = 3.00
    assert.equal(costLast.effectiveUnitCost, 3.2);

    const costWeighted = computeNetInvoiceUnitCost({
      unitPriceGross: 100,
      discounts: [40],
      quantityRaw: 5,
      packMultiplier: 20,
      allocatedFreightPerRawUnit: 4,
      costBasisMode: 'WEIGHTED_AVG',
      currentStockPr: 100,
      previousUnitCost: 2.8,
    });
    assert.equal(costWeighted.effectiveUnitCost, 3.0);

    // Conversione matassa armoltip (1 matassa = 100 MT: 45€ matassa -> 0.45€/MT base Zucchetti)
    const normMatassa = normalizeUnitMultiplier({
      priceOrCost: 45,
      armoltip: 100,
      arunmis1: 'MT',
      arunmis2: 'RT',
      inputBasis: 'UM2_PACK',
    });
    assert.equal(normMatassa.baseUm1UnitValue, 0.45);
    assert.equal(normMatassa.packUm2Value, 45);
  });

  it('verifica preserveHistoricalMargin, computeMinSafeB2bListPrice e arrotondamenti distinti per canale', () => {
    // preserveHistoricalMargin: vecchio costo 1.00€, vecchio B2B 3.80€ (> 3.00€), nuovo costo +6% (1.06€) -> 3.80 * 1.06 = 4.03€
    const preserved = evaluateArticlePricing({
      article: { sku: 'HIST-01', groupCode: 'EL', familyCode: 'CT', categoryCode: 'RK' },
      netCost: 1.06,
      previousUnitCost: 1.0,
      existingPrices: { B2B: 3.8 },
      preserveHistoricalMargin: true,
    });
    assert.equal(preserved.calculatedPrices.B2B, 4.03);
    assert.equal(preserved.priceActions.B2B, 'UPDATE');
    assert.equal(preserved.finalPrices.B2B, 4.03);

    // computeMinSafeB2bListPrice: 10€ con 10% margine netto post 50%+10% (0.45) -> ceil(10 / (0.9 * 0.45)) = 24.70€
    const minSafe = computeMinSafeB2bListPrice(10, 0.1);
    assert.equal(minSafe, 24.7);
    assert.ok(minSafe * 0.45 > 10 * 1.1);

    // Arrotondamenti distinti
    assert.equal(roundPriceForList(14.526, 'B2B'), 14.53); // >= 1.00€ -> 2 decimali
    assert.equal(roundPriceForList(0.42244, 'B2B'), 0.4224); // < 1.00€ -> 4 decimali
    assert.equal(roundPriceForList(2.34561, 'B2B', { unit: 'MT' }), 2.3456); // unità MT -> 4 decimali
    assert.equal(roundPriceForList(14.23, 'ARC', { commercialEnding: '.90' }), 14.9);
    assert.equal(roundPriceForList(14.23, 'ARC', { commercialEnding: '.99' }), 14.99);
    assert.equal(roundPriceForList(14.23, 'VAELK', { commercialEnding: '.50' }), 14.5);
    assert.equal(roundPriceForList(14.72, 'VAELK', { commercialEnding: '.50' }), 15.5);
  });
});

describe('pricingEngine — 4. I 5 Guardrail Salvavita (Sezione 3.4)', () => {
  it('Guardrail #1 (Filtro Anti-Rumore): salta |delta| < 0.05€ o < 0.5%, ma non blocca primo inserimento né >= 0.05€ & >= 0.5%', () => {
    // |delta| = 0.03€ < 0.05€ -> NOISE_SKIP
    const smallAbs = evaluateSingleListPrice({
      listCode: 'B2B',
      existingActivePrice: 3.0,
      calculatedPrice: 3.03,
      netCost: 1.01,
    });
    assert.equal(smallAbs.action, 'NOISE_SKIP');
    assert.equal(smallAbs.shouldWriteErp, false);
    assert.ok(smallAbs.guardrailsTriggered.includes('NOISE_FILTER'));

    // |delta| = 0.40€ >= 0.05€, ma 0.40 / 100 = 0.4% < 0.5% -> NOISE_SKIP
    const smallPct = evaluateSingleListPrice({
      listCode: 'B2B',
      existingActivePrice: 100.0,
      calculatedPrice: 100.4,
      netCost: 33.46,
    });
    assert.equal(smallPct.action, 'NOISE_SKIP');
    assert.equal(smallPct.shouldWriteErp, false);

    // Verifica precisione IEEE-754 esattamente sulla soglia 2.00 -> 2.05 (Δ = 0.05€ esatti, +2.5% >= 0.5%) -> UPDATE!
    const exactBoundary = evaluateSingleListPrice({
      listCode: 'B2B',
      existingActivePrice: 2.0,
      calculatedPrice: 2.05,
      netCost: 0.68,
    });
    assert.equal(exactBoundary.action, 'UPDATE');
    assert.equal(exactBoundary.shouldWriteErp, true);

    // Primo inserimento di micro-minuteria da 0.04€ -> INSERT (non bloccato dall'anti-rumore)
    const firstMicroInsert = evaluateSingleListPrice({
      listCode: 'B2B',
      existingActivePrice: null,
      calculatedPrice: 0.04,
      netCost: 0.012,
    });
    assert.equal(firstMicroInsert.action, 'INSERT');
    assert.equal(firstMicroInsert.shouldWriteErp, true);
  });

  it('Guardrail #2 (Scudo Anti-Sottocosto B2B): blocca quando finalB2b * 0.45 <= netCost * (1 + minMargin)', () => {
    // Costo netto = 10.00€, minMargin = 10% -> ricavo netto post 50%+10% deve superare 11.00€ (B2B > 24.44€)
    const undercost = evaluateSingleListPrice({
      listCode: 'B2B',
      existingActivePrice: 18.0,
      calculatedPrice: 22.0, // 22 * 0.45 = 9.90€ <= 11.00€!
      netCost: 10.0,
      minNetMarginB2b: 0.1,
    });
    assert.equal(undercost.action, 'BLOCKED_UNDERCOST');
    assert.equal(undercost.shouldWriteErp, false);
    assert.ok(undercost.guardrailsTriggered.includes('ANTI_UNDERCOST_B2B'));
  });

  it('Guardrail #3 (Tetto Sbalzo Anomalo > +20%): mette in QUARANTINE_JUMP finché approveQuarantine !== true', () => {
    // Sbalzo da 10.00€ a 13.50€ (+35% > +20%)
    const quarantined = evaluateSingleListPrice({
      listCode: 'B2B',
      existingActivePrice: 10.0,
      calculatedPrice: 13.5,
      netCost: 4.5,
    });
    assert.equal(quarantined.action, 'QUARANTINE_JUMP');
    assert.equal(quarantined.shouldWriteErp, false);
    assert.equal(quarantined.finalPrice, 10.0);
    assert.equal(quarantined.proposedPrice, 13.5);
    assert.ok(quarantined.guardrailsTriggered.includes('QUARANTINE_JUMP_20PCT'));

    // Con approvazione umana esplicita -> UPDATE a 13.50€
    const approved = evaluateSingleListPrice({
      listCode: 'B2B',
      existingActivePrice: 10.0,
      calculatedPrice: 13.5,
      netCost: 4.5,
      approveQuarantine: true,
    });
    assert.equal(approved.action, 'UPDATE');
    assert.equal(approved.shouldWriteErp, true);
    assert.equal(approved.finalPrice, 13.5);
  });

  it('Guardrail #4 (isFlashPromoLock): protegge LVE, ARC, VAELK lasciando aggiornare B2B', () => {
    const promoRes = evaluateArticlePricing({
      article: { sku: 'PROMO-FLASH-01', groupCode: 'IL', familyCode: 'LA', categoryCode: 'TL' },
      netCost: 2.0,
      existingPrices: {
        B2B: 6.2,   // -> calcolato 7.00 (+12.9% -> UPDATE)
        LVE: 6.5,   // in promo flash -> LOCKED
        ARC: 7.93,  // in promo flash -> LOCKED
        VAELK: 6.5, // in promo flash -> LOCKED
      },
      isFlashPromoLock: true,
    });
    assert.equal(promoRes.priceActions.B2B, 'UPDATE');
    assert.equal(promoRes.evaluations.B2B.shouldWriteErp, true);
    for (const retailList of ['LVE', 'ARC', 'VAELK'] as const) {
      assert.equal(promoRes.priceActions[retailList], 'LOCKED');
      assert.equal(promoRes.evaluations[retailList].shouldWriteErp, false);
      assert.ok(promoRes.evaluations[retailList].guardrailsTriggered.includes('FLASH_PROMO_LOCK'));
    }
  });

  it('Guardrail #5 (Coerenza B2B <= ARC / 1.22): segnala warning e opzionalmente blocca in quarantena', () => {
    // Manualmente forzato B2B = 40€ mentre ARC = 42.70€ (imponibile Retail = 35.00€ < 40.00€)
    const warnOnly = evaluateArticlePricing({
      article: { sku: 'COHERENCE-01', groupCode: 'EL', familyCode: 'CT', categoryCode: 'CA' },
      netCost: 10.0,
      existingPrices: { B2B: 36.0, ARC: 42.7 },
      manualOverridePrices: { B2B: 40.0 },
    });
    assert.equal(warnOnly.hasB2bAboveRetailWarning, true);
    assert.equal(warnOnly.b2bVsRetailCoherence.isCoherent, false);
    assert.equal(warnOnly.b2bVsRetailCoherence.retailNetExVat, 35.0);
    assert.ok(warnOnly.guardrailsTriggered.includes('B2B_EXCEEDS_RETAIL_NET'));

    // Con blockOnB2bExceedsRetail: true -> blocca scrittura ERP su B2B
    const hardBlocked = evaluateArticlePricing({
      article: { sku: 'COHERENCE-02', groupCode: 'EL', familyCode: 'CT', categoryCode: 'CA' },
      netCost: 10.0,
      existingPrices: { B2B: 36.0, ARC: 42.7 },
      manualOverridePrices: { B2B: 40.0 },
      blockOnB2bExceedsRetail: true,
    });
    assert.equal(hardBlocked.b2bVsRetailCoherence.blocked, true);
    assert.equal(hardBlocked.priceActions.B2B, 'QUARANTINE_JUMP');
    assert.equal(hardBlocked.evaluations.B2B.shouldWriteErp, false);
  });
});
