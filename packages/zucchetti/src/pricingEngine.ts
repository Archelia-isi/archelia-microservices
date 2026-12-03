/**
 * @archelia/zucchetti — Motore Matematico delle Regole di Pricing & 5 Guardrail Salvavita
 *
 * Implementa:
 * 1. Risolutore Gerarchico a 5 Livelli (`resolveMarkupRule`):
 *    Livello 1: SKU Price Lock (`ZucchettiSkuPriceLock`)
 *    Livello 2: `EXACT_PATH` (`groupCode + familyCode + categoryCode`, + filtro `brandCode`/`supplierCode`)
 *    Livello 3: `CATEGORY_CODE` trasversale (`categoryCode` ovunque classificato)
 *    Livello 4: `arcodric` Zucchetti sull'articolo (`K = 1 + Number(arcodric)/100`) se valido e > default (`3.00`)
 *    Livello 5: `GROUP_FAMILY` -> `GROUP` -> `GLOBAL_DEFAULT` (con fallback built-in alle regole ufficiali)
 * 2. Regola Tassativa "Solo al Rialzo" (Sezione 2.3):
 *    Nessun listino esistente più alto o uguale viene mai ribassato in automatico (`SKIP_HIGHER_EXISTING`).
 * 3. Calcolo Costo Netto Fattura/DDT (sconti in cascata, spese trasporto pro-quota, `packMultiplier` & `armoltip`,
 *    `LAST_COST` vs `WEIGHTED_AVG` con giacenza `PR`, `preserveHistoricalMargin`, `computeMinSafeB2bListPrice`,
 *    arrotondamenti dedicati per canale).
 * 4. I 5 Guardrail Salvavita (Anti-Rumore, Scudo Anti-Sottocosto B2B `0.45`, Quarantena Sbalzo `>20%`,
 *    `isFlashPromoLock` sui listini Retail, Coerenza `B2B <= ARC / 1.22`).
 */

// ============================================================================
// Costanti Ufficiali Listini, Aliquote e Soglie Guardrail
// ============================================================================

export const ZUCCHETTI_SALES_PRICE_LISTS = [
  'B2B',
  'LVE',
  'ARC',
  'SRAP',
  'VAELK',
  'isi',
  'nous',
  'LISPR',
] as const;

export type ZucchettiSalesPriceListCode = (typeof ZUCCHETTI_SALES_PRICE_LISTS)[number];

/** Listini Retail B2C/Pubblico protetti da `isFlashPromoLock` (Guardrail #4). */
export const RETAIL_PROMO_PRICE_LISTS: ReadonlyArray<ZucchettiSalesPriceListCode> = [
  'LVE',
  'ARC',
  'VAELK',
] as const;

/** Moltiplicatore IVA standard Italia (22%) per la relazione `ARC = LVE * 1.22`. */
export const ITALY_VAT_MULTIPLIER = 1.22;

/** Fattore residuo netto dopo sconto massimo rivenditore B2B `50% + 10%` (`0.50 * 0.90 = 0.45`). */
export const B2B_MAX_DISCOUNT_RETENTION = 0.45;

/** Margine netto minimo garantito di default sul canale B2B dopo sconto massimo (`10%`). */
export const DEFAULT_MIN_NET_MARGIN_B2B = 0.10;

/** Moltiplicatore B2B aziendale standard (`+200%` -> `x 3.00`). */
export const DEFAULT_STANDARD_K_B2B = 3.0;

/** Guardrail #1: soglia anti-rumore assoluta (`€0,05`) e percentuale (`0,5%`). */
export const DEFAULT_NOISE_ABS_EUR = 0.05;
export const DEFAULT_NOISE_PCT = 0.005;

/** Guardrail #3: soglia sbalzo anomalo (`+20%` / `±20%` -> Quarantena). */
export const DEFAULT_QUARANTINE_JUMP_PCT = 0.20;

export type MarkupScopeType =
  | 'EXACT_PATH'
  | 'CATEGORY_CODE'
  | 'GROUP_FAMILY'
  | 'GROUP'
  | 'GLOBAL_DEFAULT';

export type ResolvedMarkupSource =
  | 'SKU_LOCK'
  | 'EXACT_PATH'
  | 'CATEGORY_CODE'
  | 'ZUCCHETTI_ARCODRIC'
  | 'GROUP_FAMILY'
  | 'GROUP'
  | 'GLOBAL_DEFAULT';

export type PriceEvaluationAction =
  | 'SKIP_HIGHER_EXISTING'
  | 'UPDATE'
  | 'INSERT'
  | 'LOCKED'
  | 'QUARANTINE_JUMP'
  | 'BLOCKED_UNDERCOST'
  | 'NOISE_SKIP';

export type GuardrailCode =
  | 'SKU_PRICE_LOCK'
  | 'NOISE_FILTER'
  | 'ANTI_UNDERCOST_B2B'
  | 'QUARANTINE_JUMP_20PCT'
  | 'FLASH_PROMO_LOCK'
  | 'B2B_EXCEEDS_RETAIL_NET';

export type CommercialRoundingEnding = 'NONE' | '.90' | '.99' | '.50';

export type CostBasisMode = 'LAST_COST' | 'WEIGHTED_AVG';

// ============================================================================
// Interfacce Strutturali (Compatibili 1:1 con Prisma `@archelia/database`)
// ============================================================================

export interface MarkupRuleRecord {
  id?: string;
  name: string;
  scopeType: MarkupScopeType | string;
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  brandCode?: string | null;
  supplierCode?: string | null;
  zucchettiClassCode?: string | null;
  kB2b: number;
  kLve: number;
  kArc?: number | null;
  kSrap?: number;
  kVaelk?: number;
  kIsi?: number;
  kNous?: number;
  kLispr?: number;
  minNetMarginB2b?: number;
  priority?: number;
  isActive?: boolean;
  notes?: string | null;
}

export interface SkuPriceLockRecord {
  id?: string;
  sku: string;
  lockedLists?: string[] | null;
  reason?: string | null;
  lockedBy?: string | null;
  isActive?: boolean;
}

export interface ArticleMarkupContext {
  sku: string;
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  brandCode?: string | null;
  supplierCode?: string | null;
  arcodric?: string | number | null;
  /** Alias opzionali compatibili con `Product` Prisma e `zzna_art_sal` VQR */
  productGroup?: string | null;
  family?: string | null;
  category?: string | null;
  brand?: string | null;
  argruppo?: string | null;
  arfamigl?: string | null;
  arcatego?: string | null;
  armarca?: string | null;
}

export interface ResolveMarkupOptions {
  /**
   * Se `true`, unisce anche `BUILT_IN_OFFICIAL_MARKUP_RULES` come rete di sicurezza
   * quando l'array `rules` passato contiene solo regole custom parziali.
   * Quando `rules` è vuoto o non fornito, le regole built-in vengono SEMPRE usate.
   */
  includeBuiltInFallbackRules?: boolean;
}

export interface ResolvedMarkupRule {
  ruleId: string | null;
  name: string;
  /** Livello gerarchico che ha determinato l'esito (1..5). */
  matchedLevel: 1 | 2 | 3 | 4 | 5;
  /** Sorgente risolutiva effettiva (include `'SKU_LOCK'` e `'ZUCCHETTI_ARCODRIC'`). */
  scopeType: ResolvedMarkupSource;
  /** Livello della regola matematica sottostante (2..5), utile anche quando `isSkuLocked = true`. */
  underlyingLevel: 2 | 3 | 4 | 5;
  underlyingScopeType: Exclude<ResolvedMarkupSource, 'SKU_LOCK'>;
  zucchettiClassCode: string;
  kB2b: number;
  kLve: number;
  kArc: number;
  kSrap: number;
  kVaelk: number;
  kIsi: number;
  kNous: number;
  kLispr: number;
  multipliers: Record<ZucchettiSalesPriceListCode, number>;
  minNetMarginB2b: number;
  isSkuLocked: boolean;
  lockedLists: ZucchettiSalesPriceListCode[];
  lockReason: string | null;
  lockedBy: string | null;
  matchedRule: MarkupRuleRecord | null;
}

// ============================================================================
// Matrice Built-In Ufficiale del "Registro dei Ricarichi" (Sez. 2.2 & Audit Sez. 5)
// Tutte le 19 decisioni ufficiali approvate da Salvatore
// ============================================================================

const BASE_FIXED_LISTS = {
  kVaelk: 3.5,
  kIsi: 1.2,
  kNous: 3.3,
  kLispr: 5.0,
  minNetMarginB2b: DEFAULT_MIN_NET_MARGIN_B2B,
} as const;

export const BUILT_IN_GLOBAL_DEFAULT_RULE: Readonly<MarkupRuleRecord> = Object.freeze({
  id: 'official-global-default',
  name: 'Default Globale Aziendale Izzo Distribuzione (GLOBAL_DEFAULT)',
  scopeType: 'GLOBAL_DEFAULT',
  zucchettiClassCode: '200',
  kB2b: 3.0,
  kLve: 3.0,
  kArc: 3.66,
  kSrap: 1.5,
  ...BASE_FIXED_LISTS,
  priority: 100,
  isActive: true,
});

export const BUILT_IN_OFFICIAL_MARKUP_RULES: ReadonlyArray<MarkupRuleRecord> = Object.freeze([
  // --------------------------------------------------------------------------
  // LIVELLO 2 — EXACT_PATH (`groupCode + familyCode + categoryCode`)
  // --------------------------------------------------------------------------
  {
    id: 'official-exact-il-ili-pla',
    name: 'Plafoniere Stagne Industriali (IL > ILI > PLA)',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'ILI',
    categoryCode: 'PLA',
    zucchettiClassCode: '220',
    kB2b: 3.2,
    kLve: 3.75,
    kArc: 4.58,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 500,
    isActive: true,
  },
  {
    id: 'official-exact-il-em-ema',
    name: 'Illuminazione Emergenza (IL > EM > EMA)',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'EM',
    categoryCode: 'EMA',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },
  {
    id: 'official-exact-il-fa-pro',
    name: 'Proiettori LED (IL > FA > PRO)',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'FA',
    categoryCode: 'PRO',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },
  {
    id: 'official-exact-il-fa-str',
    name: 'Armature Stradali LED (IL > FA > STR)',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'FA',
    categoryCode: 'STR',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },
  {
    id: 'official-exact-il-la-gu10',
    name: 'Lampadine Faretti GU10 (IL > LA > GU10)',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'LA',
    categoryCode: 'GU10',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },
  {
    id: 'official-exact-il-ili-cam',
    name: 'Campane Industriali High-Bay (IL > ILI > CAM)',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'ILI',
    categoryCode: 'CAM',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },
  {
    id: 'official-exact-eu-ai-dif',
    name: 'Dischi Abrasivi Flex (EU > AI > DIF)',
    scopeType: 'EXACT_PATH',
    groupCode: 'EU',
    familyCode: 'AI',
    categoryCode: 'DIF',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },
  {
    id: 'official-exact-eu-lb-idp',
    name: 'Idropulitrici (EU > LB > IDP)',
    scopeType: 'EXACT_PATH',
    groupCode: 'EU',
    familyCode: 'LB',
    categoryCode: 'IDP',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 2.44,
    kArc: 2.98,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },
  {
    id: 'official-exact-ed-ge-pci',
    name: 'Grandi Elettrodomestici Incasso (ED > GE > PCI)',
    scopeType: 'EXACT_PATH',
    groupCode: 'ED',
    familyCode: 'GE',
    categoryCode: 'PCI',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 2.44,
    kArc: 2.98,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 480,
    isActive: true,
  },

  // --------------------------------------------------------------------------
  // LIVELLO 3 — CATEGORY_CODE Trasversale (`categoryCode` ovunque classificato)
  // Categorie approvate al rincaro B2B × 3.50 (Cl. 250)
  // --------------------------------------------------------------------------
  {
    id: 'official-cat-ca',
    name: 'Canaline Passacavi (CA)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'CA',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kArc: 4.27,
    kSrap: 1.75,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  {
    id: 'official-cat-ctac',
    name: 'Accessori Canalizzazione (CTAC)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'CTAC',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kArc: 4.27,
    kSrap: 1.75,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  {
    id: 'official-cat-cor',
    name: 'Tubi Corrugati (COR)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'COR',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kArc: 4.27,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  ...[
    ['RSI', 'Raccordi Tubo-Scatola RK (RSI)'],
    ['MRK', 'Manicotti per Tubi RK (MRK)'],
    ['MRKS', 'Manicotti Scorrevoli RK (MRKS)'],
    ['CL9', 'Curve 90° Tubi RK (CL9)'],
    ['CL9S', 'Curve 90° Ispezionabili RK (CL9S)'],
    ['CP9', 'Curve Piane RK (CP9)'],
    ['GRS', 'Giunti Rigidi/Snodati RK (GRS)'],
    ['TR', 'Raccordi a T per Tubi RK (TR)'],
    ['CLI', 'Clip Fissaggio Tubi RK (CLI)'],
  ].map(([code, label]) => ({
    id: `official-cat-${code.toLowerCase()}`,
    name: label,
    scopeType: 'CATEGORY_CODE' as const,
    categoryCode: code,
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kArc: 4.27,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  })),
  {
    id: 'official-cat-mter',
    name: 'Materiale Messa a Terra (MTER)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'MTER',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kArc: 4.27,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  {
    id: 'official-cat-pano',
    name: 'Pannelli Fotovoltaici (PANO)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'PANO',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kArc: 4.27,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  {
    id: 'official-cat-arac',
    name: 'Armadi e Quadri Rack/Elettrici (ARAC)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'ARAC',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kArc: 4.27,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  {
    id: 'official-cat-gter',
    name: 'Guaine Termorestringenti (GTER)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'GTER',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  {
    id: 'official-cat-tl',
    name: 'Tubi LED Vetro 120–150cm (TL)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'TL',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 450,
    isActive: true,
  },
  // Categoria trasversale B2B × 3.20 (Cl. 220): Pannelli LED
  {
    id: 'official-cat-pl',
    name: 'Pannelli LED 60x60 / 120x30 / 150cm (PL)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'PL',
    zucchettiClassCode: '220',
    kB2b: 3.2,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 420,
    isActive: true,
  },
  // Categoria trasversale confermata standard B2B × 3.00 + LVE × 4.00: Fascette (UT + EL)
  {
    id: 'official-cat-fae',
    name: 'Fascette Cablaggio Unificate UT/EL (FAE)',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'FAE',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 400,
    isActive: true,
  },

  // --------------------------------------------------------------------------
  // LIVELLO 5a — GROUP_FAMILY (`groupCode + familyCode`)
  // --------------------------------------------------------------------------
  ...['AU', 'MGT', 'CT', 'CGP', 'PAS', 'CAV', 'PA', 'MOR', 'EFI'].map((fam) => ({
    id: `official-gf-el-${fam.toLowerCase()}`,
    name: `Elettrico Industriale & Cavi (EL > ${fam})`,
    scopeType: 'GROUP_FAMILY' as const,
    groupCode: 'EL',
    familyCode: fam,
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 300,
    isActive: true,
  })),
  ...['CD', 'CE', 'CAD', 'SC', 'QU'].map((fam) => ({
    id: `official-gf-el-${fam.toLowerCase()}`,
    name: `Elettrico Civile & Distribuzione (EL > ${fam})`,
    scopeType: 'GROUP_FAMILY' as const,
    groupCode: 'EL',
    familyCode: fam,
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 300,
    isActive: true,
  })),
  ...['ATV', 'TL'].map((fam) => ({
    id: `official-gf-et-${fam.toLowerCase()}`,
    name: `Elettronica Audio/TV & Telecomandi (ET > ${fam})`,
    scopeType: 'GROUP_FAMILY' as const,
    groupCode: 'ET',
    familyCode: fam,
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 300,
    isActive: true,
  })),

  // --------------------------------------------------------------------------
  // LIVELLO 5b — GROUP (`groupCode`)
  // --------------------------------------------------------------------------
  {
    id: 'official-grp-il',
    name: 'Illuminazione Standard (Gruppo IL)',
    scopeType: 'GROUP',
    groupCode: 'IL',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kArc: 4.88,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-el',
    name: 'Materiale Elettrico Standard (Gruppo EL)',
    scopeType: 'GROUP',
    groupCode: 'EL',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 2.0,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-ut',
    name: 'Utensileria & Fissaggio (Gruppo UT)',
    scopeType: 'GROUP',
    groupCode: 'UT',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-gi',
    name: 'Giardinaggio (Gruppo GI)',
    scopeType: 'GROUP',
    groupCode: 'GI',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-sc',
    name: 'Serie Civili (Gruppo SC)',
    scopeType: 'GROUP',
    groupCode: 'SC',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-eu',
    name: 'Elettroutensili (Gruppo EU)',
    scopeType: 'GROUP',
    groupCode: 'EU',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-ca',
    name: 'Casa & Bagno (Gruppo CA)',
    scopeType: 'GROUP',
    groupCode: 'CA',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-pts',
    name: 'Pittura & Edilizia Leggera (Gruppo PTS)',
    scopeType: 'GROUP',
    groupCode: 'PTS',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-et',
    name: 'Elettronica, Smart Home & Videosorveglianza (Gruppo ET)',
    scopeType: 'GROUP',
    groupCode: 'ET',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 2.5,
    kArc: 3.05,
    kSrap: 1.35,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },
  {
    id: 'official-grp-ed',
    name: 'Elettrodomestici (Gruppo ED)',
    scopeType: 'GROUP',
    groupCode: 'ED',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 2.44,
    kArc: 2.98,
    kSrap: 1.5,
    ...BASE_FIXED_LISTS,
    priority: 200,
    isActive: true,
  },

  // --------------------------------------------------------------------------
  // LIVELLO 5c — GLOBAL_DEFAULT
  // --------------------------------------------------------------------------
  BUILT_IN_GLOBAL_DEFAULT_RULE,
]);

// ============================================================================
// Utilità Numeriche e Normalizzazione Codici
// ============================================================================

/**
 * Arrotondamento decimale esente da errori di rappresentazione IEEE-754
 * (es. `roundTo(1.005, 2) === 1.01`, `roundTo(5.238, 5) === 5.238`).
 */
export function roundTo(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) return 0;
  const d = Math.max(0, Math.min(10, Math.trunc(decimals)));
  const factor = Math.pow(10, d);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function ceilTo(value: number, decimals = 2): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const d = Math.max(0, Math.min(10, Math.trunc(decimals)));
  const factor = Math.pow(10, d);
  return Math.ceil(value * factor - 1e-9) / factor;
}

function normCode(value?: string | null): string {
  if (!value) return '';
  return String(value).trim().toUpperCase();
}

/**
 * Normalizza il codice listino Zucchetti preservando il casing canonico
 * (`'isi'` e `'nous'` minuscoli come da anagrafica A0002, gli altri maiuscoli).
 */
export function normalizePriceListCode(
  code?: string | null
): ZucchettiSalesPriceListCode | null {
  if (!code) return null;
  const upper = String(code).trim().toUpperCase();
  switch (upper) {
    case 'B2B':
      return 'B2B';
    case 'LVE':
      return 'LVE';
    case 'ARC':
      return 'ARC';
    case 'SRAP':
      return 'SRAP';
    case 'VAELK':
      return 'VAELK';
    case 'ISI':
      return 'isi';
    case 'NOUS':
      return 'nous';
    case 'LISPR':
      return 'LISPR';
    default:
      return null;
  }
}

export function isRetailPromoPriceList(listCode: ZucchettiSalesPriceListCode | string): boolean {
  const canonical = normalizePriceListCode(listCode);
  return canonical === 'LVE' || canonical === 'ARC' || canonical === 'VAELK';
}

/**
 * Converte `% RIC.` / `arcodric` Zucchetti nel moltiplicatore `K`:
 * `K = 1 + (% RIC. / 100)` (es. `"250"` -> `3.50`, `"220"` -> `3.20`, `"200"` -> `3.00`).
 */
export function ricaricoPercentToMultiplier(
  arcodricOrPct?: string | number | null
): number | null {
  if (arcodricOrPct === null || arcodricOrPct === undefined) return null;
  const raw = String(arcodricOrPct).trim().replace(',', '.');
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return roundTo(1 + parsed / 100, 4);
}

/**
 * Converte il moltiplicatore `K` nella `% RIC.` Zucchetti (`(K - 1) * 100`, es. `3.50` -> `250`).
 */
export function multiplierToRicaricoPercent(k: number): number {
  if (!Number.isFinite(k) || k <= 0) return 0;
  return roundTo((k - 1) * 100, 2);
}

function normalizeMarginFraction(minMargin?: number | null): number {
  if (minMargin === null || minMargin === undefined || !Number.isFinite(minMargin)) {
    return DEFAULT_MIN_NET_MARGIN_B2B;
  }
  if (minMargin < 0) return 0;
  // Tollera sia frazione (0.10) sia percentuale intera (10 -> 0.10)
  const fraction = minMargin >= 1 ? minMargin / 100 : minMargin;
  return Math.min(0.95, fraction);
}

// ============================================================================
// 1. Risolutore Gerarchico a 5 Livelli (`resolveMarkupRule`)
// ============================================================================

function matchesOptionalBrandAndSupplier(
  rule: MarkupRuleRecord,
  articleBrand: string,
  articleSupplier: string
): boolean {
  const ruleBrand = normCode(rule.brandCode);
  if (ruleBrand && ruleBrand !== articleBrand) {
    return false;
  }
  const ruleSupplier = normCode(rule.supplierCode);
  if (ruleSupplier && ruleSupplier !== articleSupplier) {
    return false;
  }
  return true;
}

function compareSameScopeRules(a: MarkupRuleRecord, b: MarkupRuleRecord): number {
  const specA = (normCode(a.supplierCode) ? 2 : 0) + (normCode(a.brandCode) ? 1 : 0);
  const specB = (normCode(b.supplierCode) ? 2 : 0) + (normCode(b.brandCode) ? 1 : 0);
  if (specA !== specB) {
    return specB - specA; // Più specifica (fornitore/marca) vince sempre a parità di livello
  }
  const prioA = a.priority ?? 100;
  const prioB = b.priority ?? 100;
  return prioB - prioA; // Convenzione Registro Archelia OS: numero priority maggiore = priorità più alta (es. 500 > 450 > 100)
}

function buildMultipliersFromRule(rule: MarkupRuleRecord): {
  kB2b: number;
  kLve: number;
  kArc: number;
  kSrap: number;
  kVaelk: number;
  kIsi: number;
  kNous: number;
  kLispr: number;
  multipliers: Record<ZucchettiSalesPriceListCode, number>;
} {
  const kB2b = rule.kB2b > 0 ? rule.kB2b : DEFAULT_STANDARD_K_B2B;
  const kLve = rule.kLve > 0 ? rule.kLve : DEFAULT_STANDARD_K_B2B;
  const kArc =
    rule.kArc !== null && rule.kArc !== undefined && rule.kArc > 0
      ? roundTo(rule.kArc, 4)
      : roundTo(kLve * ITALY_VAT_MULTIPLIER, 2);
  const kSrap = rule.kSrap && rule.kSrap > 0 ? rule.kSrap : 1.5;
  const kVaelk = rule.kVaelk && rule.kVaelk > 0 ? rule.kVaelk : 3.5;
  const kIsi = rule.kIsi && rule.kIsi > 0 ? rule.kIsi : 1.2;
  const kNous = rule.kNous && rule.kNous > 0 ? rule.kNous : 3.3;
  const kLispr = rule.kLispr && rule.kLispr > 0 ? rule.kLispr : 5.0;

  return {
    kB2b,
    kLve,
    kArc,
    kSrap,
    kVaelk,
    kIsi,
    kNous,
    kLispr,
    multipliers: {
      B2B: kB2b,
      LVE: kLve,
      ARC: kArc,
      SRAP: kSrap,
      VAELK: kVaelk,
      isi: kIsi,
      nous: kNous,
      LISPR: kLispr,
    },
  };
}

function resolveLockedLists(lock?: SkuPriceLockRecord | null): ZucchettiSalesPriceListCode[] {
  if (!lock || lock.isActive === false) return [];
  const rawList = lock.lockedLists ?? [];
  if (rawList.length === 0) {
    return [...ZUCCHETTI_SALES_PRICE_LISTS];
  }
  const hasWildcard = rawList.some((item) => {
    const u = normCode(item);
    return u === '*' || u === 'ALL' || u === 'TUTTI';
  });
  if (hasWildcard) {
    return [...ZUCCHETTI_SALES_PRICE_LISTS];
  }
  const normalized = new Set<ZucchettiSalesPriceListCode>();
  for (const item of rawList) {
    const canonical = normalizePriceListCode(item);
    if (canonical) normalized.add(canonical);
  }
  return Array.from(normalized);
}

/**
 * Risolve la regola di ricarico applicabile a un articolo seguendo rigorosamente
 * la gerarchia aziendale a 5 livelli approvata su Archelia OS.
 */
export function resolveMarkupRule(
  article: ArticleMarkupContext,
  rules?: ReadonlyArray<MarkupRuleRecord> | null,
  locks?: ReadonlyArray<SkuPriceLockRecord> | null,
  options?: ResolveMarkupOptions
): ResolvedMarkupRule {
  const skuNorm = normCode(article.sku);
  const groupCode = normCode(article.groupCode ?? article.productGroup ?? article.argruppo);
  const familyCode = normCode(article.familyCode ?? article.family ?? article.arfamigl);
  const categoryCode = normCode(article.categoryCode ?? article.category ?? article.arcatego);
  const brandCode = normCode(article.brandCode ?? article.brand ?? article.armarca);
  const supplierCode = normCode(article.supplierCode);

  // Pool regole attive: fallback automatico alle regole ufficiali built-in se DB vuoto
  const providedActiveRules = (rules ?? []).filter((r) => r && r.isActive !== false);
  const activeRules: MarkupRuleRecord[] =
    providedActiveRules.length === 0
      ? [...BUILT_IN_OFFICIAL_MARKUP_RULES]
      : options?.includeBuiltInFallbackRules
        ? [...providedActiveRules, ...BUILT_IN_OFFICIAL_MARKUP_RULES]
        : providedActiveRules;

  // Livello 1: Verifica eventuale SKU Price Lock attivo
  const matchedLock = (locks ?? []).find(
    (l) => l && l.isActive !== false && normCode(l.sku) === skuNorm && skuNorm !== ''
  );
  const lockedLists = resolveLockedLists(matchedLock);
  const isSkuLocked = lockedLists.length > 0;

  // Helper di ricerca per scopeType
  const findBestInScope = (
    scopeType: MarkupScopeType,
    predicate: (r: MarkupRuleRecord) => boolean
  ): MarkupRuleRecord | null => {
    const candidates = activeRules.filter(
      (r) =>
        normCode(r.scopeType) === scopeType &&
        predicate(r) &&
        matchesOptionalBrandAndSupplier(r, brandCode, supplierCode)
    );
    if (candidates.length === 0) return null;
    candidates.sort(compareSameScopeRules);
    return candidates[0];
  };

  let underlyingLevel: 2 | 3 | 4 | 5 = 5;
  let underlyingScopeType: Exclude<ResolvedMarkupSource, 'SKU_LOCK'> = 'GLOBAL_DEFAULT';
  let chosenRule: MarkupRuleRecord | null = null;

  // Livello 2: Regola EXACT_PATH (groupCode + familyCode + categoryCode)
  if (groupCode && familyCode && categoryCode) {
    const exactRule = findBestInScope(
      'EXACT_PATH',
      (r) =>
        normCode(r.groupCode) === groupCode &&
        normCode(r.familyCode) === familyCode &&
        normCode(r.categoryCode) === categoryCode
    );
    if (exactRule) {
      underlyingLevel = 2;
      underlyingScopeType = 'EXACT_PATH';
      chosenRule = exactRule;
    }
  }

  // Livello 3: Regola CATEGORY_CODE trasversale (intercetta categorie sparpagliate)
  if (!chosenRule && categoryCode) {
    const categoryRule = findBestInScope(
      'CATEGORY_CODE',
      (r) => normCode(r.categoryCode) === categoryCode
    );
    if (categoryRule) {
      underlyingLevel = 3;
      underlyingScopeType = 'CATEGORY_CODE';
      chosenRule = categoryRule;
    }
  }

  // Risoluzione base Livello 5 (GROUP_FAMILY -> GROUP -> GLOBAL_DEFAULT) utile anche come base per Livello 4
  const resolveLevel5BaseRule = (): {
    rule: MarkupRuleRecord;
    scope: 'GROUP_FAMILY' | 'GROUP' | 'GLOBAL_DEFAULT';
  } => {
    if (groupCode && familyCode) {
      const gfRule = findBestInScope(
        'GROUP_FAMILY',
        (r) => normCode(r.groupCode) === groupCode && normCode(r.familyCode) === familyCode
      );
      if (gfRule) return { rule: gfRule, scope: 'GROUP_FAMILY' };
    }
    if (groupCode) {
      const grpRule = findBestInScope('GROUP', (r) => normCode(r.groupCode) === groupCode);
      if (grpRule) return { rule: grpRule, scope: 'GROUP' };
    }
    const globalRule =
      findBestInScope('GLOBAL_DEFAULT', () => true) ?? BUILT_IN_GLOBAL_DEFAULT_RULE;
    return { rule: globalRule, scope: 'GLOBAL_DEFAULT' };
  };

  // Livello 4: `arcodric` Zucchetti sull'articolo se valido e superiore al default (`> 3.00`)
  if (!chosenRule) {
    const kFromArcodric = ricaricoPercentToMultiplier(article.arcodric);
    const level5 = resolveLevel5BaseRule();

    if (kFromArcodric !== null && kFromArcodric > DEFAULT_STANDARD_K_B2B) {
      const mergedKLve = Math.max(level5.rule.kLve || DEFAULT_STANDARD_K_B2B, kFromArcodric);
      const rawArcCode = String(article.arcodric).trim();
      underlyingLevel = 4;
      underlyingScopeType = 'ZUCCHETTI_ARCODRIC';
      chosenRule = {
        ...level5.rule,
        id: `arcodric-${rawArcCode}`,
        name: `Classe Ricarico Articolo Zucchetti (ARCODRIC ${rawArcCode})`,
        scopeType: 'ZUCCHETTI_ARCODRIC',
        zucchettiClassCode: rawArcCode,
        kB2b: Math.max(level5.rule.kB2b || DEFAULT_STANDARD_K_B2B, kFromArcodric),
        kLve: mergedKLve,
        kArc: roundTo(mergedKLve * ITALY_VAT_MULTIPLIER, 4),
      };
    } else {
      // Livello 5: GROUP_FAMILY -> GROUP -> GLOBAL_DEFAULT
      underlyingLevel = 5;
      underlyingScopeType = level5.scope;
      chosenRule = level5.rule;
    }
  }

  const built = buildMultipliersFromRule(chosenRule);
  const classCode =
    chosenRule.zucchettiClassCode?.trim() ||
    String(Math.round(multiplierToRicaricoPercent(built.kB2b)));

  return {
    ruleId: chosenRule.id ?? null,
    name: isSkuLocked ? `SKU Price Lock (${chosenRule.name})` : chosenRule.name,
    matchedLevel: isSkuLocked ? 1 : underlyingLevel,
    scopeType: isSkuLocked ? 'SKU_LOCK' : underlyingScopeType,
    underlyingLevel,
    underlyingScopeType,
    zucchettiClassCode: classCode,
    ...built,
    minNetMarginB2b: normalizeMarginFraction(chosenRule.minNetMarginB2b),
    isSkuLocked,
    lockedLists,
    lockReason: matchedLock?.reason ?? null,
    lockedBy: matchedLock?.lockedBy ?? null,
    matchedRule: chosenRule,
  };
}

// ============================================================================
// 3. Costo Netto Bolla/Fattura, Sconti in Cascata, Trasporto, Multipli & Arrotondamenti
// ============================================================================

export type CascadeDiscountInput =
  | number
  | {
      percent?: number | null;
      amount?: number | null;
      /** `'SC'` = sconto (riduce prezzo), `'MG'` = maggiorazione (aumenta prezzo). */
      type?: 'SC' | 'MG' | string | null;
    };

/**
 * Calcola il prezzo/costo unitario netto applicando sconti (o maggiorazioni) in cascata.
 * Esempio: `10.00€` con `[40, 10, 3]` -> `10 * 0.60 * 0.90 * 0.97 = 5.238€`.
 */
export function applyCascadeDiscounts(
  grossPrice: number,
  discounts?: ReadonlyArray<CascadeDiscountInput> | null,
  precisionDecimals = 5
): number {
  if (!Number.isFinite(grossPrice) || grossPrice <= 0) return 0;
  let current = grossPrice;
  if (discounts && discounts.length > 0) {
    for (const item of discounts) {
      if (typeof item === 'number') {
        if (!Number.isFinite(item) || item === 0) continue;
        // Convenzione: positivo = sconto %, negativo = maggiorazione %
        current = current * (1 - item / 100);
      } else if (item && typeof item === 'object') {
        const isSurcharge = normCode(item.type) === 'MG';
        if (item.percent !== null && item.percent !== undefined && Number.isFinite(item.percent)) {
          const pct = Math.abs(item.percent);
          current = isSurcharge ? current * (1 + pct / 100) : current * (1 - pct / 100);
        } else if (
          item.amount !== null &&
          item.amount !== undefined &&
          Number.isFinite(item.amount)
        ) {
          const amt = Math.abs(item.amount);
          current = isSurcharge ? current + amt : current - amt;
        }
      }
    }
  }
  return Math.max(0, roundTo(current, precisionDecimals));
}

export interface FreightAllocationRowInput {
  rowId?: string | number;
  quantityRaw: number;
  netUnitCost: number;
  packMultiplier?: number;
  isFreightOrAccessoryLine?: boolean;
}

export interface FreightAllocationRowResult {
  rowId?: string | number;
  rowNetTotal: number;
  weightShare: number;
  allocatedFreightTotal: number;
  allocatedFreightPerRawUnit: number;
  allocatedFreightPerNormalizedUnit: number;
}

/**
 * Ripartisce pro-quota il costo complessivo di trasporto/imballo sul valore netto
 * merceologico di ciascuna riga della fattura/DDT.
 */
export function allocateFreightProRata(
  rows: ReadonlyArray<FreightAllocationRowInput>,
  totalFreightCost: number
): FreightAllocationRowResult[] {
  const safeFreight =
    Number.isFinite(totalFreightCost) && totalFreightCost > 0 ? totalFreightCost : 0;

  const prepared = rows.map((r) => {
    const qtyRaw = Number.isFinite(r.quantityRaw) && r.quantityRaw > 0 ? r.quantityRaw : 0;
    const unitCost = Number.isFinite(r.netUnitCost) && r.netUnitCost > 0 ? r.netUnitCost : 0;
    const packMult =
      r.packMultiplier !== undefined && Number.isFinite(r.packMultiplier) && r.packMultiplier > 0
        ? r.packMultiplier
        : 1;
    const isAccessory = Boolean(r.isFreightOrAccessoryLine);
    const rowNetTotal = isAccessory ? 0 : qtyRaw * unitCost;
    return { r, qtyRaw, packMult, isAccessory, rowNetTotal };
  });

  const totalMerchandiseValue = prepared.reduce((acc, item) => acc + item.rowNetTotal, 0);

  return prepared.map(({ r, qtyRaw, packMult, isAccessory, rowNetTotal }) => {
    if (isAccessory || safeFreight <= 0 || totalMerchandiseValue <= 0 || rowNetTotal <= 0) {
      return {
        rowId: r.rowId,
        rowNetTotal: roundTo(rowNetTotal, 5),
        weightShare: 0,
        allocatedFreightTotal: 0,
        allocatedFreightPerRawUnit: 0,
        allocatedFreightPerNormalizedUnit: 0,
      };
    }

    const weightShare = rowNetTotal / totalMerchandiseValue;
    const allocatedFreightTotal = safeFreight * weightShare;
    const allocatedFreightPerRawUnit = qtyRaw > 0 ? allocatedFreightTotal / qtyRaw : 0;
    const normalizedQty = qtyRaw * packMult;
    const allocatedFreightPerNormalizedUnit =
      normalizedQty > 0 ? allocatedFreightTotal / normalizedQty : 0;

    return {
      rowId: r.rowId,
      rowNetTotal: roundTo(rowNetTotal, 5),
      weightShare: roundTo(weightShare, 6),
      allocatedFreightTotal: roundTo(allocatedFreightTotal, 5),
      allocatedFreightPerRawUnit: roundTo(allocatedFreightPerRawUnit, 5),
      allocatedFreightPerNormalizedUnit: roundTo(allocatedFreightPerNormalizedUnit, 5),
    };
  });
}

export interface UnitMultiplierNormalizationInput {
  priceOrCost: number;
  /** Moltiplicatore confezione fornitore (`SupplierProductMap.packMultiplier`, es. 1 box = 20 PZ). */
  packMultiplier?: number | null;
  /** Moltiplicatore Zucchetti `armoltip` tra `arunmis1` (es. MT) e `arunmis2` (es. RT matassa 100m). */
  armoltip?: number | null;
  arunmis1?: string | null;
  arunmis2?: string | null;
  /**
   * Se `'UM2_PACK'`, `priceOrCost` è espresso per confezione/matassa `arunmis2`
   * e viene diviso per `armoltip` per ottenere il prezzo unitario `arunmis1` (`Num(18,5)`).
   */
  inputBasis?: 'INVOICE_PACK' | 'UM1_BASE' | 'UM2_PACK';
}

export interface UnitMultiplierNormalizationResult {
  /** Prezzo/costo unitario riferito a `arunmis1` (formato `Num(18,5)` per XML `ADHOC_PREZZI`). */
  baseUm1UnitValue: number;
  /** Prezzo/costo confezione web riferito a `arunmis2` (`baseUm1UnitValue * armoltip`). */
  packUm2Value: number;
  effectiveDivisorApplied: number;
  armoltip: number;
}

/**
 * Normalizza multipli confezione fornitore (`packMultiplier`) e multipli matassa Zucchetti (`armoltip`),
 * prevenendo errori di moltiplicazione `x10` / `x100` tra prezzo metro/pezzo (`arunmis1`) e matassa (`arunmis2`).
 */
export function normalizeUnitMultiplier(
  input: UnitMultiplierNormalizationInput
): UnitMultiplierNormalizationResult {
  const raw = Number.isFinite(input.priceOrCost) && input.priceOrCost > 0 ? input.priceOrCost : 0;
  const packMult =
    input.packMultiplier !== null &&
    input.packMultiplier !== undefined &&
    Number.isFinite(input.packMultiplier) &&
    input.packMultiplier > 0
      ? input.packMultiplier
      : 1;
  const hasUm2 = Boolean(input.arunmis2 === undefined ? true : normCode(input.arunmis2));
  const armoltip =
    hasUm2 &&
    input.armoltip !== null &&
    input.armoltip !== undefined &&
    Number.isFinite(input.armoltip) &&
    input.armoltip > 0
      ? input.armoltip
      : 1;

  const basis = input.inputBasis ?? 'INVOICE_PACK';
  let divisor = 1;
  if (basis === 'INVOICE_PACK') {
    divisor = packMult;
  } else if (basis === 'UM2_PACK') {
    divisor = packMult > 1 ? packMult : armoltip;
  }

  const baseUm1UnitValue = divisor > 0 ? roundTo(raw / divisor, 5) : 0;
  const packUm2Value = armoltip > 1 ? roundTo(baseUm1UnitValue * armoltip, 2) : baseUm1UnitValue;

  return {
    baseUm1UnitValue,
    packUm2Value,
    effectiveDivisorApplied: divisor,
    armoltip,
  };
}

export interface ComputeNetInvoiceUnitCostInput {
  unitPriceGross: number;
  discounts?: ReadonlyArray<CascadeDiscountInput> | null;
  quantityRaw?: number;
  /** Moltiplicatore confezione riga bolla -> unità base Zucchetti `arunmis1` (default `1`). */
  packMultiplier?: number;
  /** Moltiplicatore `armoltip` Zucchetti (usato se `invoicePriceIsUm2Pack === true`). */
  armoltip?: number;
  invoicePriceIsUm2Pack?: boolean;
  /** Spesa trasporto già allocata per singola unità grezza di fattura (`quantityRaw`). */
  allocatedFreightPerRawUnit?: number;
  /** In alternativa: ripartizione pro-quota al volo passando `totalFreightCost` e `totalMerchandiseNet`. */
  allocateFreightProRata?: boolean;
  totalFreightCost?: number;
  totalMerchandiseNet?: number;
  /** Modalità costo base per calcolo listini: `'LAST_COST'` (default) oppure `'WEIGHTED_AVG'` su `PR`. */
  costBasisMode?: CostBasisMode;
  /** Giacenza fisica attuale in `PR` (in unità base `arunmis1`) per il calcolo medio ponderato. */
  currentStockPr?: number;
  /** Costo netto unitario precedente (`slvaluca` / `nett`, in unità base `arunmis1`). */
  previousUnitCost?: number | null;
}

export interface ComputedInvoiceUnitCostResult {
  discountedRawUnitCost: number;
  effectivePackDivisor: number;
  quantityNormalized: number;
  netUnitCostBeforeFreight: number;
  allocatedFreightPerNormalizedUnit: number;
  lastInvoiceUnitCost: number;
  weightedAvgUnitCost: number;
  effectiveUnitCost: number;
  costBasisModeUsed: CostBasisMode;
}

/**
 * Calcola il costo netto unitario effettivo (`arunmis1`, precisione `Num(18,5)`) a partire
 * da una riga Fattura/DDT: sconti in cascata + conversione confezione (`packMultiplier` / `armoltip`)
 * + quota trasporto pro-rata + scelta tra Ultimo Costo (`LAST_COST`) e Costo Medio Ponderato (`WEIGHTED_AVG` con `PR`).
 */
export function computeNetInvoiceUnitCost(
  input: ComputeNetInvoiceUnitCostInput
): ComputedInvoiceUnitCostResult {
  const qtyRaw =
    input.quantityRaw !== undefined && Number.isFinite(input.quantityRaw) && input.quantityRaw > 0
      ? input.quantityRaw
      : 1;

  const discountedRawUnitCost = applyCascadeDiscounts(input.unitPriceGross, input.discounts, 5);

  const packMult =
    input.packMultiplier !== undefined &&
    Number.isFinite(input.packMultiplier) &&
    input.packMultiplier > 0
      ? input.packMultiplier
      : 1;
  const armoltip =
    input.armoltip !== undefined && Number.isFinite(input.armoltip) && input.armoltip > 0
      ? input.armoltip
      : 1;

  const effectivePackDivisor =
    input.invoicePriceIsUm2Pack && packMult === 1 && armoltip > 1 ? armoltip : packMult;

  const quantityNormalized = roundTo(qtyRaw * effectivePackDivisor, 5);
  const netUnitCostBeforeFreight = roundTo(discountedRawUnitCost / effectivePackDivisor, 5);

  // Calcolo quota trasporto per unità normalizzata
  let freightPerRawUnit =
    input.allocatedFreightPerRawUnit !== undefined &&
    Number.isFinite(input.allocatedFreightPerRawUnit) &&
    input.allocatedFreightPerRawUnit > 0
      ? input.allocatedFreightPerRawUnit
      : 0;

  if (
    freightPerRawUnit === 0 &&
    input.allocateFreightProRata &&
    input.totalFreightCost &&
    input.totalFreightCost > 0 &&
    input.totalMerchandiseNet &&
    input.totalMerchandiseNet > 0
  ) {
    const lineNet = discountedRawUnitCost * qtyRaw;
    const lineShare = lineNet / input.totalMerchandiseNet;
    const lineFreightTotal = input.totalFreightCost * lineShare;
    freightPerRawUnit = qtyRaw > 0 ? lineFreightTotal / qtyRaw : 0;
  }

  const allocatedFreightPerNormalizedUnit = roundTo(freightPerRawUnit / effectivePackDivisor, 5);
  const lastInvoiceUnitCost = roundTo(
    netUnitCostBeforeFreight + allocatedFreightPerNormalizedUnit,
    5
  );

  // Calcolo Costo Medio Ponderato con giacenza attuale in PR
  const stockPr =
    input.currentStockPr !== undefined &&
    Number.isFinite(input.currentStockPr) &&
    input.currentStockPr > 0
      ? input.currentStockPr
      : 0;
  const prevCost =
    input.previousUnitCost !== null &&
    input.previousUnitCost !== undefined &&
    Number.isFinite(input.previousUnitCost) &&
    input.previousUnitCost > 0
      ? input.previousUnitCost
      : 0;

  let weightedAvgUnitCost = lastInvoiceUnitCost;
  if (stockPr > 0 && prevCost > 0 && quantityNormalized > 0 && lastInvoiceUnitCost > 0) {
    weightedAvgUnitCost = roundTo(
      (stockPr * prevCost + quantityNormalized * lastInvoiceUnitCost) /
        (stockPr + quantityNormalized),
      5
    );
  }

  const requestedMode = input.costBasisMode ?? 'LAST_COST';
  const effectiveUnitCost =
    requestedMode === 'WEIGHTED_AVG' ? weightedAvgUnitCost : lastInvoiceUnitCost;

  return {
    discountedRawUnitCost,
    effectivePackDivisor,
    quantityNormalized,
    netUnitCostBeforeFreight,
    allocatedFreightPerNormalizedUnit,
    lastInvoiceUnitCost,
    weightedAvgUnitCost,
    effectiveUnitCost,
    costBasisModeUsed: requestedMode,
  };
}

export interface MinSafeB2bOptions {
  /**
   * - `'MARGIN_ON_REVENUE'` (default, Sez. 3.2): `Costo / ((1 - m) * 0.45)`
   * - `'MARKUP_ON_COST'` (soglia Guardrail #2): `(Costo * (1 + m)) / 0.45`
   */
  formulaMode?: 'MARGIN_ON_REVENUE' | 'MARKUP_ON_COST';
  decimals?: number;
}

/**
 * Calcola il Listino B2B Minimo di sicurezza affinché, anche dopo lo sconto massimo
 * rivenditore `50% + 10%` (`0.45`), resti garantito il margine netto minimo `minMargin`.
 * Formula Sez. 3.2: `netCost / ((1 - minMargin) * 0.45)`.
 */
export function computeMinSafeB2bListPrice(
  netCost: number,
  minMargin: number = DEFAULT_MIN_NET_MARGIN_B2B,
  options?: MinSafeB2bOptions
): number {
  if (!Number.isFinite(netCost) || netCost <= 0) return 0;
  const m = normalizeMarginFraction(minMargin);
  const mode = options?.formulaMode ?? 'MARGIN_ON_REVENUE';

  const rawMinListPrice =
    mode === 'MARKUP_ON_COST'
      ? (netCost * (1 + m)) / B2B_MAX_DISCOUNT_RETENTION
      : netCost / ((1 - m) * B2B_MAX_DISCOUNT_RETENTION);

  const decimals = options?.decimals ?? (rawMinListPrice < 1.0 ? 4 : 2);
  // Arrotonda sempre per eccesso (ceil) così non scende mai sotto la soglia salvavita
  return ceilTo(rawMinListPrice, decimals);
}

export interface RoundPriceOptions {
  /** Unità di misura base dell'articolo (`MT` attiva 4 decimali automatici su B2B/LVE). */
  unit?: string | null;
  /** Opzione arrotondamento psicologico/commerciale sui listini Retail (`ARC` / `VAELK`). */
  commercialEnding?: CommercialRoundingEnding;
  /** Se `true`, su B2B/LVE >= 1.00€ arrotonda al multiplo di `€0,05` più vicino. */
  step005?: boolean;
}

/**
 * Arrotondamenti distinti per canale (Sez. 3.3):
 * - `B2B` / `LVE` (e `SRAP` / `isi`): 2 decimali puliti, con passaggio automatico a 4 decimali
 *   se il prezzo è `< 1.00€` oppure l'unità di misura è al metro (`MT`).
 * - `ARC` / `VAELK`: 2 decimali standard, oppure arrotondamento commerciale opzionale (`.90` / `.99` / `.50`).
 */
export function roundPriceForList(
  rawPrice: number,
  listCode: ZucchettiSalesPriceListCode | string,
  options?: RoundPriceOptions
): number {
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return 0;
  const canonical = normalizePriceListCode(listCode) ?? 'B2B';
  const unitNorm = normCode(options?.unit);
  const isMeterUnit = unitNorm === 'MT' || unitNorm === 'ML' || unitNorm === 'M';

  // Opzione arrotondamento commerciale su listini Retail B2C (ARC / VAELK) per importi >= 1.00€
  const ending = options?.commercialEnding ?? 'NONE';
  if ((canonical === 'ARC' || canonical === 'VAELK') && ending !== 'NONE' && rawPrice >= 1.0) {
    const intPart = Math.floor(rawPrice);
    const targetFrac = ending === '.99' ? 0.99 : ending === '.90' ? 0.9 : 0.5;
    let candidate = roundTo(intPart + targetFrac, 2);
    if (candidate + 1e-6 < rawPrice) {
      candidate = roundTo(intPart + 1 + targetFrac, 2);
    }
    return candidate;
  }

  // Eccezione automatica a 4 decimali per minuteria (< 1.00€) o cavi/tubi al metro (MT)
  if (rawPrice < 1.0 || (isMeterUnit && (canonical === 'B2B' || canonical === 'LVE' || canonical === 'SRAP' || canonical === 'isi'))) {
    return roundTo(rawPrice, 4);
  }

  if (options?.step005 && (canonical === 'B2B' || canonical === 'LVE')) {
    return roundTo(Math.round((rawPrice + Number.EPSILON) * 20) / 20, 2);
  }

  return roundTo(rawPrice, 2);
}

export interface HistoricalMarginAdjustmentInput {
  newUnitCost: number;
  previousUnitCost?: number | null;
  existingActivePrice?: number | null;
  standardMultiplierK: number;
}

/**
 * Opzione `preserveHistoricalMargin` (Sez. 3.2 punto 3):
 * Se su un articolo il vecchio prezzo esistente aveva già un ricarico superiore al `K` standard
 * (`existingActivePrice > previousUnitCost * standardK`) e nella nuova bolla il costo sale (`+X%`),
 * adegua proporzionalmente del `+X%` anche il prezzo calcolato preservando il margine storico.
 */
export function computeHistoricalMarginAdjustedPrice(
  input: HistoricalMarginAdjustmentInput
): { rawTargetPrice: number; preservedHistoricalMultiplier: number | null } {
  const baseStandardPrice = input.newUnitCost * input.standardMultiplierK;
  const prevCost = input.previousUnitCost ?? 0;
  const existing = input.existingActivePrice ?? 0;

  if (
    input.newUnitCost > 0 &&
    prevCost > 0 &&
    existing > 0 &&
    input.newUnitCost > prevCost &&
    existing > prevCost * input.standardMultiplierK + 1e-6
  ) {
    const historicalK = existing / prevCost;
    const costGrowthRatio = input.newUnitCost / prevCost;
    return {
      rawTargetPrice: existing * costGrowthRatio,
      preservedHistoricalMultiplier: roundTo(historicalK, 4),
    };
  }

  return {
    rawTargetPrice: baseStandardPrice,
    preservedHistoricalMultiplier: null,
  };
}

// ============================================================================
// 2 & 4. Valutazione Pre-Modifica ("Solo al Rialzo" Sez. 2.3) + I 5 Guardrail (Sez. 3.4)
// ============================================================================

export const SKIP_HIGHER_EXISTING_REASON =
  'Listino esistente già più alto o uguale — Non toccato' as const;

export interface EvaluateSingleListPriceInput {
  listCode: ZucchettiSalesPriceListCode | string;
  calculatedPrice: number;
  existingActivePrice?: number | null;
  netCost?: number;
  minNetMarginB2b?: number;
  multiplierApplied?: number;
  /** Livello 1: Lock manuale attivo su questo specifico listino. */
  isLocked?: boolean;
  lockReason?: string | null;
  /** Guardrail #4: `Product.isFlashPromoLock === true` blocca i listini Retail (`LVE`, `ARC`, `VAELK`). */
  isFlashPromoLock?: boolean;
  /** Eccezione manuale operatore per consentire il ribasso di un singolo prezzo. */
  forceManualDowngrade?: boolean;
  /** Approvazione umana esplicita per sbloccare righe in quarantena (`> +20%`). */
  approveQuarantine?: boolean;
  /** Guardrail #1: abilita/disabilita filtro anti-rumore (default `true`; su `INSERT` disattivato di default). */
  enableNoiseFilter?: boolean;
  applyNoiseFilterOnInsert?: boolean;
  noiseAbsThresholdEur?: number;
  noisePctThreshold?: number;
  /** Guardrail #3: soglia sbalzo anomalo (default `0.20` = `20%`). */
  quarantineJumpPctThreshold?: number;
}

export interface SingleListPriceEvaluation {
  listCode: ZucchettiSalesPriceListCode;
  existingPrice: number | null;
  calculatedPrice: number;
  /** Prezzo proposto dal calcolo (utile in UI anche quando bloccato in quarantena). */
  proposedPrice: number;
  /** Prezzo finale effettivo dopo applicazione di Solo-al-Rialzo e dei Guardrail. */
  finalPrice: number;
  action: PriceEvaluationAction;
  shouldWriteErp: boolean;
  deltaAbs: number;
  deltaPct: number | null;
  multiplierApplied: number;
  reason: string;
  guardrailsTriggered: GuardrailCode[];
  warnings: string[];
}

/**
 * Valuta un singolo listino di vendita applicando nell'ordine:
 * 1. Lock SKU (`LOCKED`) e Guardrail #4 (`isFlashPromoLock` su `LVE`/`ARC`/`VAELK`)
 * 2. Regola Tassativa "Solo al Rialzo" (Sezione 2.3): se `existing >= calculated` e `!forceManualDowngrade`
 *    -> `SKIP_HIGHER_EXISTING` (`shouldWriteErp: false`, `finalPrice: existingActivePrice`)
 * 3. Guardrail #2: Scudo Anti-Sottocosto B2B (`finalB2b * 0.45 <= netCost * (1 + minMargin)` -> `BLOCKED_UNDERCOST`)
 * 4. Guardrail #1: Filtro Anti-Rumore (`|delta| < 0.05€` o `< 0.5%` -> `NOISE_SKIP`, disattivato su primo inserimento)
 * 5. Guardrail #3: Tetto Sbalzo Anomalo (`> +20%` rispetto a `existingActivePrice` -> `QUARANTINE_JUMP` finché `!approveQuarantine`)
 */
export function evaluateSingleListPrice(
  input: EvaluateSingleListPriceInput
): SingleListPriceEvaluation {
  const listCode = normalizePriceListCode(input.listCode) ?? 'B2B';
  const calculatedPrice =
    Number.isFinite(input.calculatedPrice) && input.calculatedPrice > 0
      ? input.calculatedPrice
      : 0;
  const hasExisting =
    input.existingActivePrice !== null &&
    input.existingActivePrice !== undefined &&
    Number.isFinite(input.existingActivePrice) &&
    input.existingActivePrice > 0;
  const existingPrice = hasExisting ? (input.existingActivePrice as number) : null;
  const netCost =
    input.netCost !== undefined && Number.isFinite(input.netCost) && input.netCost > 0
      ? input.netCost
      : 0;
  const minMargin = normalizeMarginFraction(input.minNetMarginB2b);
  const multiplierApplied =
    input.multiplierApplied !== undefined && Number.isFinite(input.multiplierApplied)
      ? input.multiplierApplied
      : netCost > 0 && calculatedPrice > 0
        ? roundTo(calculatedPrice / netCost, 4)
        : 0;

  const guardrailsTriggered: GuardrailCode[] = [];
  const warnings: string[] = [];

  const deltaAbsFromExisting =
    existingPrice !== null ? roundTo(Math.abs(calculatedPrice - existingPrice), 6) : calculatedPrice;
  const deltaPctFromExisting =
    existingPrice !== null && existingPrice > 0
      ? roundTo((calculatedPrice - existingPrice) / existingPrice, 6)
      : null;

  // Helper verifica rischio sottocosto su B2B (anche informativo per SKU bloccati)
  const isPriceUndercostOnB2b = (priceToTest: number): boolean => {
    if (listCode !== 'B2B' || netCost <= 0) return false;
    const netAfterMaxDiscount = roundTo(priceToTest * B2B_MAX_DISCOUNT_RETENTION, 6);
    const minSafeRevenue = roundTo(netCost * (1 + minMargin), 6);
    return netAfterMaxDiscount <= minSafeRevenue;
  };

  // 1A. Livello 1 — SKU Price Lock manuale
  if (input.isLocked) {
    guardrailsTriggered.push('SKU_PRICE_LOCK');
    const lockedFinal = existingPrice ?? 0;
    if (lockedFinal > 0 && isPriceUndercostOnB2b(lockedFinal)) {
      warnings.push(
        `ATTENZIONE: Costo salito su SKU bloccato — il prezzo B2B bloccato (${lockedFinal}€) è sotto la soglia minima anti-sottocosto`
      );
    }
    return {
      listCode,
      existingPrice,
      calculatedPrice,
      proposedPrice: calculatedPrice,
      finalPrice: lockedFinal,
      action: 'LOCKED',
      shouldWriteErp: false,
      deltaAbs: deltaAbsFromExisting,
      deltaPct: deltaPctFromExisting,
      multiplierApplied,
      reason: input.lockReason
        ? `Prezzo bloccato manualmente (Price Lock: ${input.lockReason})`
        : 'Prezzo bloccato manualmente (SKU Price Lock attivo)',
      guardrailsTriggered,
      warnings,
    };
  }

  // 1B. Guardrail #4 — Rispetto Promo Flash Attive sui listini Retail (`LVE`, `ARC`, `VAELK`)
  if (input.isFlashPromoLock === true && isRetailPromoPriceList(listCode)) {
    guardrailsTriggered.push('FLASH_PROMO_LOCK');
    return {
      listCode,
      existingPrice,
      calculatedPrice,
      proposedPrice: calculatedPrice,
      finalPrice: existingPrice ?? 0,
      action: 'LOCKED',
      shouldWriteErp: false,
      deltaAbs: deltaAbsFromExisting,
      deltaPct: deltaPctFromExisting,
      multiplierApplied,
      reason: 'Promo Flash oraria attiva (isFlashPromoLock) — Prezzo Retail non sovrascritto',
      guardrailsTriggered,
      warnings,
    };
  }

  // Caso prezzo calcolato nullo/non valido: non scrivere mai 0 su Zucchetti
  if (calculatedPrice <= 0) {
    return {
      listCode,
      existingPrice,
      calculatedPrice: 0,
      proposedPrice: 0,
      finalPrice: existingPrice ?? 0,
      action: existingPrice !== null ? 'SKIP_HIGHER_EXISTING' : 'NOISE_SKIP',
      shouldWriteErp: false,
      deltaAbs: 0,
      deltaPct: 0,
      multiplierApplied,
      reason:
        existingPrice !== null
          ? SKIP_HIGHER_EXISTING_REASON
          : 'Costo base o prezzo calcolato pari a zero — Nessuna scrittura ERP',
      guardrailsTriggered,
      warnings,
    };
  }

  // 2. REGOLA TASSATIVA SEZIONE 2.3 — "SOLO AL RIALZO"
  if (existingPrice !== null && existingPrice >= calculatedPrice && !input.forceManualDowngrade) {
    // Guardrail #2 controllo anche sul prezzo finale mantenuto: se il costo è esploso rendendo sottocosto persino il vecchio listino
    if (isPriceUndercostOnB2b(existingPrice)) {
      guardrailsTriggered.push('ANTI_UNDERCOST_B2B');
      warnings.push(
        `RISCHIO SOTTOCOSTO B2B: ${existingPrice}€ x 0.45 = ${roundTo(existingPrice * B2B_MAX_DISCOUNT_RETENTION, 4)}€ <= costo min garantito ${roundTo(netCost * (1 + minMargin), 4)}€`
      );
      return {
        listCode,
        existingPrice,
        calculatedPrice,
        proposedPrice: calculatedPrice,
        finalPrice: existingPrice,
        action: 'BLOCKED_UNDERCOST',
        shouldWriteErp: false,
        deltaAbs: deltaAbsFromExisting,
        deltaPct: deltaPctFromExisting,
        multiplierApplied,
        reason: 'Bloccato da Scudo Anti-Sottocosto B2B dopo sconto massimo 50%+10% (0.45)',
        guardrailsTriggered,
        warnings,
      };
    }

    return {
      listCode,
      existingPrice,
      calculatedPrice,
      proposedPrice: calculatedPrice,
      finalPrice: existingPrice,
      action: 'SKIP_HIGHER_EXISTING',
      shouldWriteErp: false,
      deltaAbs: deltaAbsFromExisting,
      deltaPct: deltaPctFromExisting,
      multiplierApplied,
      reason: SKIP_HIGHER_EXISTING_REASON,
      guardrailsTriggered,
      warnings,
    };
  }

  // Da qui: Primo Inserimento (`existingPrice === null`), Rialzo (`existingPrice < calculatedPrice`),
  // oppure Ribasso Manuale Forzato (`forceManualDowngrade === true`).
  const isFirstInsert = existingPrice === null;

  // 3. Guardrail #2 — Scudo Anti-Sottocosto B2B (`finalB2b * 0.45 <= netCost * (1 + minMargin)`)
  if (isPriceUndercostOnB2b(calculatedPrice)) {
    guardrailsTriggered.push('ANTI_UNDERCOST_B2B');
    warnings.push(
      `RISCHIO SOTTOCOSTO B2B: ${calculatedPrice}€ x 0.45 = ${roundTo(calculatedPrice * B2B_MAX_DISCOUNT_RETENTION, 4)}€ <= ${roundTo(netCost * (1 + minMargin), 4)}€`
    );
    return {
      listCode,
      existingPrice,
      calculatedPrice,
      proposedPrice: calculatedPrice,
      finalPrice: existingPrice ?? 0,
      action: 'BLOCKED_UNDERCOST',
      shouldWriteErp: false,
      deltaAbs: deltaAbsFromExisting,
      deltaPct: deltaPctFromExisting,
      multiplierApplied,
      reason: 'Bloccato da Scudo Anti-Sottocosto B2B: margine insufficiente dopo sconto max 50%+10%',
      guardrailsTriggered,
      warnings,
    };
  }

  // 4. Guardrail #1 — Filtro Anti-Rumore (`|delta| < 0.05€` o `< 0.5%`, disattivato di default su primo inserimento)
  const noiseEnabled = input.enableNoiseFilter !== false;
  const checkNoise = noiseEnabled && (!isFirstInsert || input.applyNoiseFilterOnInsert === true);
  if (checkNoise && !input.forceManualDowngrade) {
    const absThr = input.noiseAbsThresholdEur ?? DEFAULT_NOISE_ABS_EUR;
    const pctThr = input.noisePctThreshold ?? DEFAULT_NOISE_PCT;
    const absDeltaPct = deltaPctFromExisting !== null ? Math.abs(deltaPctFromExisting) : 1;

    if (deltaAbsFromExisting < absThr || absDeltaPct < pctThr) {
      guardrailsTriggered.push('NOISE_FILTER');
      return {
        listCode,
        existingPrice,
        calculatedPrice,
        proposedPrice: calculatedPrice,
        finalPrice: existingPrice ?? 0,
        action: 'NOISE_SKIP',
        shouldWriteErp: false,
        deltaAbs: deltaAbsFromExisting,
        deltaPct: deltaPctFromExisting,
        multiplierApplied,
        reason: `Variazione trascurabile anti-rumore (Δ ${roundTo(deltaAbsFromExisting, 4)}€ / ${roundTo(absDeltaPct * 100, 2)}%)`,
        guardrailsTriggered,
        warnings,
      };
    }
  }

  // 5. Guardrail #3 — Tetto Sbalzo Anomalo (`> +20%` o `±20%` rispetto a `existingActivePrice`)
  if (!isFirstInsert && deltaPctFromExisting !== null) {
    const jumpThr = input.quarantineJumpPctThreshold ?? DEFAULT_QUARANTINE_JUMP_PCT;
    const absJump = Math.abs(deltaPctFromExisting);
    if (absJump > jumpThr && input.approveQuarantine !== true) {
      guardrailsTriggered.push('QUARANTINE_JUMP_20PCT');
      const sign = deltaPctFromExisting >= 0 ? '+' : '';
      warnings.push(
        `Sbalzo anomalo ${sign}${roundTo(deltaPctFromExisting * 100, 1)}% su listino ${listCode} (soglia ±${roundTo(jumpThr * 100, 0)}%)`
      );
      return {
        listCode,
        existingPrice,
        calculatedPrice,
        proposedPrice: calculatedPrice,
        finalPrice: existingPrice,
        action: 'QUARANTINE_JUMP',
        shouldWriteErp: false,
        deltaAbs: deltaAbsFromExisting,
        deltaPct: deltaPctFromExisting,
        multiplierApplied,
        reason: `Quarantena Sbalzo Anomalo (${sign}${roundTo(deltaPctFromExisting * 100, 1)}% > ${roundTo(jumpThr * 100, 0)}%) — Richiede approvazione umana`,
        guardrailsTriggered,
        warnings,
      };
    }
  }

  // Inserimento o Aggiornamento approvato!
  if (isFirstInsert) {
    return {
      listCode,
      existingPrice: null,
      calculatedPrice,
      proposedPrice: calculatedPrice,
      finalPrice: calculatedPrice,
      action: 'INSERT',
      shouldWriteErp: true,
      deltaAbs: calculatedPrice,
      deltaPct: null,
      multiplierApplied,
      reason: 'Primo inserimento listino su Zucchetti',
      guardrailsTriggered,
      warnings,
    };
  }

  const sign = (deltaPctFromExisting ?? 0) >= 0 ? '+' : '';
  return {
    listCode,
    existingPrice,
    calculatedPrice,
    proposedPrice: calculatedPrice,
    finalPrice: calculatedPrice,
    action: 'UPDATE',
    shouldWriteErp: true,
    deltaAbs: deltaAbsFromExisting,
    deltaPct: deltaPctFromExisting,
    multiplierApplied,
    reason: input.forceManualDowngrade && calculatedPrice < existingPrice!
      ? `Ribasso manuale forzato dall'operatore (${sign}${roundTo((deltaPctFromExisting ?? 0) * 100, 2)}%)`
      : `Adeguamento listino al rialzo (${sign}${roundTo((deltaPctFromExisting ?? 0) * 100, 2)}%)`,
    guardrailsTriggered,
    warnings,
  };
}

// ============================================================================
// Valutazione Completa Multi-Listino per Articolo + Guardrail #5 (`B2B <= ARC / 1.22`)
// ============================================================================

export interface EvaluateArticlePricingInput {
  article: ArticleMarkupContext;
  netCost: number;
  previousUnitCost?: number | null;
  existingPrices?: Record<string, number | null | undefined> | null;
  rules?: ReadonlyArray<MarkupRuleRecord> | null;
  locks?: ReadonlyArray<SkuPriceLockRecord> | null;
  /** Sottoinsieme opzionale di listini da valutare (default: tutti gli 8 `ZUCCHETTI_SALES_PRICE_LISTS`). */
  targetLists?: ReadonlyArray<ZucchettiSalesPriceListCode | string>;
  /** Unità di misura base articolo (`MT` attiva arrotondamento a 4 decimali su B2B/LVE). */
  unit?: string | null;
  commercialEndingRetail?: CommercialRoundingEnding;
  step005Imponibili?: boolean;
  /** Opzione Sez. 3.2.3: adegua proporzionalmente i listini con margine storico superiore a K quando il costo sale. */
  preserveHistoricalMargin?: boolean;
  /** Override manuali puntuali inseriti dall'operatore in UI per singolo listino. */
  manualOverridePrices?: Record<string, number | null | undefined> | null;
  forceManualDowngrade?: boolean;
  approveQuarantine?: boolean;
  isFlashPromoLock?: boolean;
  enableNoiseFilter?: boolean;
  applyNoiseFilterOnInsert?: boolean;
  noiseAbsThresholdEur?: number;
  noisePctThreshold?: number;
  quarantineJumpPctThreshold?: number;
  minNetMarginB2bOverride?: number;
  /**
   * Guardrail #5 (`B2B <= ARC / 1.22`):
   * - `false` (default): emette warning strutturato (`hasB2bAboveRetailWarning = true`) evidenziando l'incongruenza in tabella;
   * - `true`: blocca anche la scrittura automatica di `B2B` mettendolo in `QUARANTINE_JUMP` finché non approvato.
   */
  blockOnB2bExceedsRetail?: boolean;
  includeBuiltInFallbackRules?: boolean;
}

export interface B2bVsRetailCoherenceCheck {
  isCoherent: boolean;
  finalB2b: number;
  finalArc: number;
  retailNetExVat: number;
  excessEur: number;
  blocked: boolean;
}

export interface ArticlePricingEvaluation {
  sku: string;
  netCost: number;
  ruleApplied: ResolvedMarkupRule;
  evaluations: Record<ZucchettiSalesPriceListCode, SingleListPriceEvaluation>;
  existingPrices: Record<ZucchettiSalesPriceListCode, number | null>;
  calculatedPrices: Record<ZucchettiSalesPriceListCode, number>;
  finalPrices: Record<ZucchettiSalesPriceListCode, number>;
  priceActions: Record<ZucchettiSalesPriceListCode, PriceEvaluationAction>;
  listsToWriteErp: ZucchettiSalesPriceListCode[];
  hasAnyErpWrite: boolean;
  hasQuarantine: boolean;
  hasBlockedUndercost: boolean;
  hasB2bAboveRetailWarning: boolean;
  b2bVsRetailCoherence: B2bVsRetailCoherenceCheck;
  guardrailsTriggered: GuardrailCode[];
  warnings: string[];
}

function normalizePriceMap(
  raw?: Record<string, number | null | undefined> | null
): Partial<Record<ZucchettiSalesPriceListCode, number>> {
  const out: Partial<Record<ZucchettiSalesPriceListCode, number>> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    const canonical = normalizePriceListCode(k);
    if (!canonical) continue;
    if (v !== null && v !== undefined && Number.isFinite(v) && v > 0) {
      out[canonical] = v;
    }
  }
  return out;
}

/**
 * Esegue la valutazione completa di un articolo su tutti i listini Zucchetti,
 * combinando Risolutore Gerarchico a 5 livelli, Regola Tassativa "Solo al Rialzo",
 * Arrotondamenti per canale e tutti i 5 Guardrail Salvavita (incluso Guardrail #5 `B2B <= ARC / 1.22`).
 */
export function evaluateArticlePricing(
  input: EvaluateArticlePricingInput
): ArticlePricingEvaluation {
  const ruleApplied = resolveMarkupRule(input.article, input.rules, input.locks, {
    includeBuiltInFallbackRules: input.includeBuiltInFallbackRules,
  });

  const existingMap = normalizePriceMap(input.existingPrices);
  const manualMap = normalizePriceMap(input.manualOverridePrices);
  const lockedSet = new Set<ZucchettiSalesPriceListCode>(ruleApplied.lockedLists);

  const requestedSet: Set<ZucchettiSalesPriceListCode> | null =
    input.targetLists && input.targetLists.length > 0
      ? new Set(
          input.targetLists
            .map((c) => normalizePriceListCode(c))
            .filter((c): c is ZucchettiSalesPriceListCode => c !== null)
        )
      : null;

  const minMargin =
    input.minNetMarginB2bOverride !== undefined
      ? normalizeMarginFraction(input.minNetMarginB2bOverride)
      : ruleApplied.minNetMarginB2b;

  const safeNetCost =
    Number.isFinite(input.netCost) && input.netCost > 0 ? input.netCost : 0;

  const evaluations = {} as Record<ZucchettiSalesPriceListCode, SingleListPriceEvaluation>;
  const existingPrices = {} as Record<ZucchettiSalesPriceListCode, number | null>;
  const calculatedPrices = {} as Record<ZucchettiSalesPriceListCode, number>;
  const finalPrices = {} as Record<ZucchettiSalesPriceListCode, number>;
  const priceActions = {} as Record<ZucchettiSalesPriceListCode, PriceEvaluationAction>;
  const allGuardrails = new Set<GuardrailCode>();
  const allWarnings: string[] = [];

  for (const listCode of ZUCCHETTI_SALES_PRICE_LISTS) {
    const existing = existingMap[listCode] ?? null;
    existingPrices[listCode] = existing;

    const standardK = ruleApplied.multipliers[listCode];
    const manualPrice = manualMap[listCode];

    let calculatedRounded = 0;
    let effectiveK = standardK;

    if (manualPrice !== undefined && manualPrice > 0) {
      calculatedRounded = roundPriceForList(manualPrice, listCode, {
        unit: input.unit,
        commercialEnding: 'NONE',
      });
      effectiveK = safeNetCost > 0 ? roundTo(calculatedRounded / safeNetCost, 4) : standardK;
    } else if (safeNetCost > 0) {
      let rawTarget = safeNetCost * standardK;
      if (input.preserveHistoricalMargin) {
        const hist = computeHistoricalMarginAdjustedPrice({
          newUnitCost: safeNetCost,
          previousUnitCost: input.previousUnitCost,
          existingActivePrice: existing,
          standardMultiplierK: standardK,
        });
        rawTarget = hist.rawTargetPrice;
        if (hist.preservedHistoricalMultiplier !== null) {
          effectiveK = hist.preservedHistoricalMultiplier;
        }
      }

      calculatedRounded = roundPriceForList(rawTarget, listCode, {
        unit: input.unit,
        commercialEnding:
          listCode === 'ARC' || listCode === 'VAELK'
            ? input.commercialEndingRetail ?? 'NONE'
            : 'NONE',
        step005: input.step005Imponibili,
      });
    }

    calculatedPrices[listCode] = calculatedRounded;

    const singleEval = evaluateSingleListPrice({
      listCode,
      calculatedPrice: calculatedRounded,
      existingActivePrice: existing,
      netCost: safeNetCost,
      minNetMarginB2b: minMargin,
      multiplierApplied: effectiveK,
      isLocked: lockedSet.has(listCode),
      lockReason: ruleApplied.lockReason,
      isFlashPromoLock: input.isFlashPromoLock,
      forceManualDowngrade:
        input.forceManualDowngrade === true &&
        (manualPrice !== undefined || requestedSet === null || requestedSet.has(listCode)),
      approveQuarantine: input.approveQuarantine,
      enableNoiseFilter: manualPrice !== undefined ? false : input.enableNoiseFilter,
      applyNoiseFilterOnInsert: input.applyNoiseFilterOnInsert,
      noiseAbsThresholdEur: input.noiseAbsThresholdEur,
      noisePctThreshold: input.noisePctThreshold,
      quarantineJumpPctThreshold: input.quarantineJumpPctThreshold,
    });

    // Se `targetLists` esclude questo listino, non scriviamo mai su ERP per quel listino
    if (requestedSet !== null && !requestedSet.has(listCode) && singleEval.shouldWriteErp) {
      singleEval.shouldWriteErp = false;
    }

    evaluations[listCode] = singleEval;
    finalPrices[listCode] = singleEval.finalPrice;
    priceActions[listCode] = singleEval.action;

    for (const g of singleEval.guardrailsTriggered) allGuardrails.add(g);
    for (const w of singleEval.warnings) allWarnings.push(w);
  }

  // --------------------------------------------------------------------------
  // Guardrail #5 — Coerenza `B2B <= ARC / 1.22` (Imponibile B2B vs Retail Netto IVA)
  // --------------------------------------------------------------------------
  const finalB2b = finalPrices.B2B;
  const finalArc = finalPrices.ARC;
  const precisionForCoherence = finalB2b > 0 && finalB2b < 1.0 ? 4 : 2;
  const retailNetExVat = finalArc > 0 ? roundTo(finalArc / ITALY_VAT_MULTIPLIER, precisionForCoherence) : 0;
  const roundedFinalB2b = roundTo(finalB2b, precisionForCoherence);

  const isCoherent =
    finalArc <= 0 || finalB2b <= 0 || roundedFinalB2b <= retailNetExVat + 1e-6;
  const excessEur = isCoherent ? 0 : roundTo(roundedFinalB2b - retailNetExVat, 4);
  let blockedByRetailCoherence = false;

  if (!isCoherent) {
    allGuardrails.add('B2B_EXCEEDS_RETAIL_NET');
    const coherenceWarning = `INCONGRUENZA B2B vs RETAIL: Listino B2B (${finalB2b}€) superiore al prezzo pubblico imponibile ARC/1.22 (${retailNetExVat}€, +${excessEur}€)`;
    allWarnings.push(coherenceWarning);
    evaluations.B2B.guardrailsTriggered.push('B2B_EXCEEDS_RETAIL_NET');
    evaluations.B2B.warnings.push(coherenceWarning);

    if (input.blockOnB2bExceedsRetail === true && input.approveQuarantine !== true) {
      blockedByRetailCoherence = true;
      evaluations.B2B.shouldWriteErp = false;
      if (evaluations.B2B.action === 'UPDATE' || evaluations.B2B.action === 'INSERT') {
        evaluations.B2B.action = 'QUARANTINE_JUMP';
        evaluations.B2B.finalPrice = evaluations.B2B.existingPrice ?? 0;
        evaluations.B2B.reason = `${coherenceWarning} — Messo in quarantena per verifica`;
        finalPrices.B2B = evaluations.B2B.finalPrice;
        priceActions.B2B = evaluations.B2B.action;
      }
    }
  }

  const listsToWriteErp = ZUCCHETTI_SALES_PRICE_LISTS.filter(
    (code) => evaluations[code].shouldWriteErp
  );
  const hasQuarantine = ZUCCHETTI_SALES_PRICE_LISTS.some(
    (code) => evaluations[code].action === 'QUARANTINE_JUMP'
  );
  const hasBlockedUndercost = ZUCCHETTI_SALES_PRICE_LISTS.some(
    (code) => evaluations[code].action === 'BLOCKED_UNDERCOST'
  );

  return {
    sku: input.article.sku,
    netCost: safeNetCost,
    ruleApplied,
    evaluations,
    existingPrices,
    calculatedPrices,
    finalPrices,
    priceActions,
    listsToWriteErp,
    hasAnyErpWrite: listsToWriteErp.length > 0,
    hasQuarantine,
    hasBlockedUndercost,
    hasB2bAboveRetailWarning: !isCoherent,
    b2bVsRetailCoherence: {
      isCoherent,
      finalB2b: finalPrices.B2B,
      finalArc,
      retailNetExVat,
      excessEur,
      blocked: blockedByRetailCoherence,
    },
    guardrailsTriggered: Array.from(allGuardrails),
    warnings: allWarnings,
  };
}
