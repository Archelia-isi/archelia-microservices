import type { PrismaClient, ZucchettiPriceListRule } from '@prisma/client';

export type MarkupRuleScopeType =
  | 'EXACT_PATH'
  | 'CATEGORY_CODE'
  | 'GROUP_FAMILY'
  | 'GROUP'
  | 'GLOBAL_DEFAULT';

export interface OfficialMarkupRuleSeed {
  id: string;
  name: string;
  scopeType: MarkupRuleScopeType;
  groupCode: string | null;
  familyCode: string | null;
  categoryCode: string | null;
  brandCode: string | null;
  supplierCode: string | null;
  zucchettiClassCode: string | null;
  kB2b: number;
  kLve: number;
  kArc: number | null;
  kSrap: number;
  kVaelk: number;
  kIsi: number;
  kNous: number;
  kLispr: number;
  minNetMarginB2b: number;
  priority: number;
  isActive: boolean;
  notes: string | null;
}

export interface SeedMarkupRegistryResult {
  totalOfficialRules: number;
  created: number;
  updated: number;
  totalActiveInDb: number;
  rules: ZucchettiPriceListRule[];
}

type MarkupRegistryPrismaClient = Pick<PrismaClient, 'zucchettiPriceListRule'>;

const round2 = (n: number): number => Math.round(n * 100) / 100;

function makeRule(input: {
  id: string;
  name: string;
  scopeType: MarkupRuleScopeType;
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  brandCode?: string | null;
  supplierCode?: string | null;
  zucchettiClassCode?: string | null;
  kB2b: number;
  kLve: number;
  kArc?: number | null;
  kSrap: number;
  kVaelk?: number;
  kIsi?: number;
  kNous?: number;
  kLispr?: number;
  minNetMarginB2b?: number;
  priority: number;
  notes?: string | null;
}): OfficialMarkupRuleSeed {
  const kArc = input.kArc !== undefined ? input.kArc : round2(input.kLve * 1.22);
  return {
    id: input.id,
    name: input.name,
    scopeType: input.scopeType,
    groupCode: input.groupCode ?? null,
    familyCode: input.familyCode ?? null,
    categoryCode: input.categoryCode ?? null,
    brandCode: input.brandCode ?? null,
    supplierCode: input.supplierCode ?? null,
    zucchettiClassCode: input.zucchettiClassCode ?? null,
    kB2b: input.kB2b,
    kLve: input.kLve,
    kArc,
    kSrap: input.kSrap,
    kVaelk: input.kVaelk ?? 3.5,
    kIsi: input.kIsi ?? 1.2,
    kNous: input.kNous ?? 3.3,
    kLispr: input.kLispr ?? 5.0,
    minNetMarginB2b: input.minNetMarginB2b ?? 0.1,
    priority: input.priority,
    isActive: true,
    notes: input.notes ?? null,
  };
}

/**
 * Matrice Ufficiale del "Registro dei Ricarichi di Archelia OS" (Sezione 2.2 Approvata).
 *
 * Categorie approvate al rincaro B2B:
 * - B2B = 3.50 (Classe Zucchetti "250"):
 *   CA, CTAC (LVE 3.50, SRAP 1.75);
 *   COR, RSI, MRK, MRKS, CL9, CL9S, CP9, GRS, TR, CLI, MTER, PANO, ARAC (LVE 3.50, SRAP 2.00);
 *   TL (LVE 4.00, SRAP 1.35);
 *   GTER (LVE 4.00, SRAP 2.00).
 * - B2B = 3.20 (Classe Zucchetti "220"):
 *   EXACT_PATH IL > ILI > PLA (LVE 3.75, SRAP 1.35);
 *   CATEGORY_CODE PL (LVE 4.00, SRAP 1.35).
 * - Tutte le altre categorie confermate NO al rincaro B2B (PAS, RK, GU, PF/PROFI, BI/ABM, PALI,
 *   FAE, VITI/TAS, MORSE/PU/MARC/FE/PR, CAVU/CAVM/CTRI, MA/DI/DM/MCCB) restano a B2B = 3.00.
 */
export const OFFICIAL_MARKUP_RULES: readonly OfficialMarkupRuleSeed[] = [
  // ============================================================================
  // 1. RINCARO B2B = 3.50 (Classe Zucchetti "250")
  // ============================================================================
  makeRule({
    id: 'official-cat-ca',
    name: 'Canaline Passacavi (CA) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'CA',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kSrap: 1.75,
    priority: 450,
    notes: 'Barre fuori sagoma 2m; approvato SÌ rincaro B2B ×3,50 / LVE ×3,50 / SRAP ×1,75 (Cl. 250).',
  }),
  makeRule({
    id: 'official-cat-ctac',
    name: 'Accessori Canalizzazione (CTAC) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'CTAC',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kSrap: 1.75,
    priority: 450,
    notes: 'Giunti, angoli, curve e tappi canaline su tutti i percorsi; approvato SÌ B2B ×3,50 / LVE ×3,50 / SRAP ×1,75.',
  }),
  makeRule({
    id: 'official-cat-cor',
    name: 'Tubi Corrugati (COR) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'COR',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kSrap: 2.0,
    priority: 450,
    notes: 'Matasse tubi corrugati voluminose; approvato SÌ B2B ×3,50 / LVE ×3,50 / SRAP ×2,00 (mentre GU resta a ×3,00).',
  }),
  // Raccordi, Manicotti, Curve 90° e Clip per Tubi RK (il tubo RK resta a ×3,00)
  ...[
    { code: 'RSI', label: 'Raccordi Tubo-Scatola RK (RSI)' },
    { code: 'MRK', label: 'Manicotti per Tubi RK (MRK)' },
    { code: 'MRKS', label: 'Manicotti Scorrevoli RK (MRKS)' },
    { code: 'CL9', label: 'Curve 90° per Tubi RK (CL9)' },
    { code: 'CL9S', label: 'Curve 90° Scomponibili RK (CL9S)' },
    { code: 'CP9', label: 'Curve Passaparete RK (CP9)' },
    { code: 'GRS', label: 'Giunti Rigidi/Snodati RK (GRS)' },
    { code: 'TR', label: 'Derivazioni a T per Tubi RK (TR)' },
    { code: 'CLI', label: 'Clip Fissaggio per Tubi RK (CLI)' },
  ].map(({ code, label }) =>
    makeRule({
      id: `official-cat-${code.toLowerCase()}`,
      name: `${label} — Rincaro B2B ×3,50`,
      scopeType: 'CATEGORY_CODE',
      categoryCode: code,
      zucchettiClassCode: '250',
      kB2b: 3.5,
      kLve: 3.5,
      kSrap: 2.0,
      priority: 450,
      notes: 'Micro-accessori/raccordi per tubi rigidi RK; approvato SÌ B2B ×3,50 / LVE ×3,50 / SRAP ×2,00 (tubo RK resta a ×3,00).',
    })
  ),
  makeRule({
    id: 'official-cat-mter',
    name: 'Materiale di Messa a Terra (MTER) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'MTER',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kSrap: 2.0,
    priority: 450,
    notes: 'Paline, bandelle e accessori messa a terra; approvato SÌ B2B ×3,50 / LVE ×3,50 / SRAP ×2,00.',
  }),
  makeRule({
    id: 'official-cat-pano',
    name: 'Pannelli Fotovoltaici (PANO) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'PANO',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kSrap: 2.0,
    priority: 450,
    notes: 'Moduli fotovoltaici fuori sagoma su bancale; approvato SÌ B2B ×3,50 / LVE ×3,50 / SRAP ×2,00.',
  }),
  makeRule({
    id: 'official-cat-arac',
    name: 'Armadi e Quadri (ARAC) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'ARAC',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 3.5,
    kSrap: 2.0,
    priority: 450,
    notes: 'Armadi rack e quadri voluminosi; approvato SÌ B2B ×3,50 / LVE ×3,50 / SRAP ×2,00.',
  }),
  makeRule({
    id: 'official-cat-tl',
    name: 'Tubi LED in Vetro 120–150cm (TL) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'TL',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 4.0,
    kSrap: 1.35,
    priority: 450,
    notes: 'Tubi LED vetro fragili in spedizione; approvato SÌ B2B ×3,50 / LVE ×4,00 / SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-cat-gter',
    name: 'Guaine Termorestringenti (GTER) — Rincaro B2B ×3,50',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'GTER',
    zucchettiClassCode: '250',
    kB2b: 3.5,
    kLve: 4.0,
    kSrap: 2.0,
    priority: 450,
    notes: 'Guaine termorestringenti micro-spezzoni; approvato SÌ B2B ×3,50 / LVE ×4,00 / SRAP ×2,00.',
  }),

  // ============================================================================
  // 2. RINCARO B2B = 3.20 (Classe Zucchetti "220")
  // ============================================================================
  makeRule({
    id: 'official-exact-il-ili-pla',
    name: 'Plafoniere Stagne Industriali (IL > ILI > PLA) — Rincaro B2B ×3,20',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'ILI',
    categoryCode: 'PLA',
    zucchettiClassCode: '220',
    kB2b: 3.2,
    kLve: 3.75,
    kSrap: 1.35,
    priority: 500,
    notes: 'Plafoniere stagne industriali 120–150cm (le plafoniere civili IL > ILLU/ILE > PLA restano a ×3,00).',
  }),
  makeRule({
    id: 'official-cat-pl',
    name: 'Pannelli LED 60x60 / 120x30 (PL) — Rincaro B2B ×3,20',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'PL',
    zucchettiClassCode: '220',
    kB2b: 3.2,
    kLve: 4.0,
    kSrap: 1.35,
    priority: 420,
    notes: 'Pannelli LED trasversali (IL > ILLU/ILC > PL); approvato SÌ B2B ×3,20 / LVE ×4,00 / SRAP ×1,35.',
  }),

  // ============================================================================
  // 3. REGOLE STANDARD B2B = 3.00 (Percorsi Esatti & Categorie Trasversali)
  // ============================================================================
  makeRule({
    id: 'official-cat-fae',
    name: 'Fascette Cablaggio (FAE — UT ed EL) — Standard B2B ×3,00 / LVE ×4,00',
    scopeType: 'CATEGORY_CODE',
    categoryCode: 'FAE',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kSrap: 1.5,
    priority: 400,
    notes: 'Unifica tutte le fascette cablaggio sia sotto UT sia sotto EL: B2B ×3,00, LVE ×4,00, SRAP ×1,50.',
  }),
  makeRule({
    id: 'official-exact-il-em-ema',
    name: 'Illuminazione Emergenza (IL > EM > EMA) — Standard B2B ×3,00 / LVE ×4,00',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'EM',
    categoryCode: 'EMA',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kSrap: 1.5,
    priority: 480,
    notes: 'Lampade di emergenza: B2B ×3,00, LVE ×4,00, SRAP ×1,50.',
  }),
  makeRule({
    id: 'official-exact-il-fa-pro',
    name: 'Proiettori LED (IL > FA > PRO) — Standard B2B ×3,00 / SRAP ×1,35',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'FA',
    categoryCode: 'PRO',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kSrap: 1.35,
    priority: 480,
    notes: 'Eccezione SRAP ×1,35 su Proiettori LED (IL > FA > PRO).',
  }),
  makeRule({
    id: 'official-exact-il-fa-str',
    name: 'Armature Stradali LED (IL > FA > STR) — Standard B2B ×3,00 / SRAP ×1,35',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'FA',
    categoryCode: 'STR',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kSrap: 1.35,
    priority: 480,
    notes: 'Eccezione SRAP ×1,35 su Armature Stradali (IL > FA > STR).',
  }),
  makeRule({
    id: 'official-exact-il-la-gu10',
    name: 'Lampadine e Faretti GU10 (IL > LA > GU10) — Standard B2B ×3,00 / SRAP ×1,35',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'LA',
    categoryCode: 'GU10',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kSrap: 1.35,
    priority: 480,
    notes: 'Eccezione SRAP ×1,35 su Lampadine GU10 (IL > LA > GU10).',
  }),
  makeRule({
    id: 'official-exact-il-ili-cam',
    name: 'Campane Industriali High-Bay (IL > ILI > CAM) — Standard B2B ×3,00 / SRAP ×1,35',
    scopeType: 'EXACT_PATH',
    groupCode: 'IL',
    familyCode: 'ILI',
    categoryCode: 'CAM',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kSrap: 1.35,
    priority: 480,
    notes: 'Eccezione SRAP ×1,35 su Campane Industriali (IL > ILI > CAM).',
  }),
  makeRule({
    id: 'official-exact-eu-ai-dif',
    name: 'Dischi Flex Abrasivi (EU > AI > DIF) — Standard B2B ×3,00 / SRAP ×1,50',
    scopeType: 'EXACT_PATH',
    groupCode: 'EU',
    familyCode: 'AI',
    categoryCode: 'DIF',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.5,
    priority: 480,
    notes: 'Dischi Flex e taglio (EU > AI > DIF): B2B ×3,00, LVE ×3,00, SRAP ×1,50.',
  }),
  makeRule({
    id: 'official-exact-eu-lb-idp',
    name: 'Idropulitrici (EU > LB > IDP) — Standard B2B ×3,00 / LVE ×2,44',
    scopeType: 'EXACT_PATH',
    groupCode: 'EU',
    familyCode: 'LB',
    categoryCode: 'IDP',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 2.44,
    kSrap: 1.5,
    priority: 480,
    notes: 'Idropulitrici (EU > LB > IDP): B2B ×3,00, LVE ×2,44 (+144%), SRAP ×1,50.',
  }),

  // ============================================================================
  // 4. REGOLE STANDARD B2B = 3.00 PER GRUPPO + FAMIGLIA (GROUP_FAMILY)
  // ============================================================================
  // EL Industriale & Cavi: AU, MGT, CT, CGP, PAS, CAV, PA, MOR, EFI -> B2B 3.00, LVE 3.00, SRAP 2.00
  ...[
    { fam: 'AU', label: 'Automazione Industriale (EL > AU)' },
    { fam: 'MGT', label: 'Magnetotermici, Differenziali e MCCB (EL > MGT)' },
    { fam: 'CT', label: 'Tubi Rigidi RK e Canalizzazione Standard (EL > CT)' },
    { fam: 'CGP', label: 'Guaine Spiralate GU e Protezione Cavi (EL > CGP)' },
    { fam: 'PAS', label: 'Passerelle Portacavi Metalliche (EL > PAS)' },
    { fam: 'CAV', label: 'Cavi Elettrici CAVU/CAVM/CTRI (EL > CAV)' },
    { fam: 'PA', label: 'Spine e Prese Industriali CEE (EL > PA)' },
    { fam: 'MOR', label: 'Morsettiere, Puntalini e Connessioni (EL > MOR)' },
    { fam: 'EFI', label: 'Elementi di Fissaggio, Pressacavi e Fermacavo (EL > EFI)' },
  ].map(({ fam, label }) =>
    makeRule({
      id: `official-gf-el-${fam.toLowerCase()}`,
      name: `${label} — Standard B2B ×3,00`,
      scopeType: 'GROUP_FAMILY',
      groupCode: 'EL',
      familyCode: fam,
      zucchettiClassCode: '200',
      kB2b: 3.0,
      kLve: 3.0,
      kSrap: 2.0,
      priority: 300,
      notes: 'EL Industriale & Cavi confermato a B2B ×3,00, LVE ×3,00, SRAP ×2,00 (salvo categorie specifiche CA/CTAC/COR/Raccordi RK/GTER/ARAC/MTER/FAE).',
    })
  ),
  makeRule({
    id: 'official-gf-el-cd',
    name: 'Materiale Elettrico Civile / Cassette / Centralini (EL > CD) — Standard B2B ×3,00',
    scopeType: 'GROUP_FAMILY',
    groupCode: 'EL',
    familyCode: 'CD',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.35,
    priority: 300,
    notes: 'EL Civile (CE, CAD, SC, QU sotto EL > CD): B2B ×3,00, LVE ×3,00, SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-gf-et-atv',
    name: 'Antennistica e TV/SAT (ET > ATV) — Standard B2B ×3,00 / LVE ×3,00',
    scopeType: 'GROUP_FAMILY',
    groupCode: 'ET',
    familyCode: 'ATV',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.35,
    priority: 300,
    notes: 'Eccezione gruppo ET: famiglia ATV con LVE ×3,00 (+200%) e SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-gf-et-tl',
    name: 'Telefonia e Telecomandi (ET > TL) — Standard B2B ×3,00 / LVE ×3,00',
    scopeType: 'GROUP_FAMILY',
    groupCode: 'ET',
    familyCode: 'TL',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.35,
    priority: 300,
    notes: 'Eccezione gruppo ET: famiglia TL con LVE ×3,00 (+200%) e SRAP ×1,35.',
  }),

  // ============================================================================
  // 5. REGOLE STANDARD B2B = 3.00 PER GRUPPO MERCEOLOGICO (GROUP)
  // ============================================================================
  makeRule({
    id: 'official-grp-il',
    name: 'Gruppo Illuminazione (Resto IL: PF/PROFI, BI/ABM, PALI, Plafoniere Civili, Strip) — B2B ×3,00 / LVE ×4,00',
    scopeType: 'GROUP',
    groupCode: 'IL',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 4.0,
    kSrap: 2.0,
    priority: 200,
    notes: 'Resto Gruppo IL (inclusi Profili PF/PROFI, Binari BI/ABM, Pali PALI, Plafoniere civili ILLU/ILE > PLA): B2B ×3,00, LVE ×4,00, SRAP ×2,00.',
  }),
  makeRule({
    id: 'official-grp-el',
    name: 'Gruppo Elettricità (Resto EL) — Standard B2B ×3,00 / LVE ×3,00',
    scopeType: 'GROUP',
    groupCode: 'EL',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 2.0,
    priority: 200,
    notes: 'Regola base Gruppo EL per le famiglie non elencate separatamente: B2B ×3,00, LVE ×3,00, SRAP ×2,00.',
  }),
  makeRule({
    id: 'official-grp-ut',
    name: 'Gruppo Utensileria e Fissaggi (UT: VITI, TAS, Utensili) — Standard B2B ×3,00',
    scopeType: 'GROUP',
    groupCode: 'UT',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.5,
    priority: 200,
    notes: 'Tutto UT eccetto FAE (incluse Viti VITI e Tasselli TAS): B2B ×3,00, LVE ×3,00, SRAP ×1,50.',
  }),
  makeRule({
    id: 'official-grp-gi',
    name: 'Gruppo Giardinaggio (GI) — Standard B2B ×3,00',
    scopeType: 'GROUP',
    groupCode: 'GI',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.5,
    priority: 200,
    notes: 'Tutto GI Giardinaggio: B2B ×3,00, LVE ×3,00, SRAP ×1,50.',
  }),
  makeRule({
    id: 'official-grp-sc',
    name: 'Gruppo Serie Civili (SC) — Standard B2B ×3,00',
    scopeType: 'GROUP',
    groupCode: 'SC',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.35,
    priority: 200,
    notes: 'Tutto SC Serie Civili: B2B ×3,00, LVE ×3,00, SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-grp-eu',
    name: 'Gruppo Elettroutensili (EU) — Standard B2B ×3,00',
    scopeType: 'GROUP',
    groupCode: 'EU',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.35,
    priority: 200,
    notes: 'Tutto EU Elettroutensili (eccetto DIF e IDP): B2B ×3,00, LVE ×3,00, SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-grp-ca',
    name: 'Gruppo Casa, Bagno e Arredo (Gruppo CA) — Standard B2B ×3,00',
    scopeType: 'GROUP',
    groupCode: 'CA',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.35,
    priority: 200,
    notes: 'Gruppo merceologico CA (Casa/Bagno, distinto dalla categoria omogenea CA Canaline): B2B ×3,00, LVE ×3,00, SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-grp-pts',
    name: 'Gruppo Pittura e Vernici (PTS) — Standard B2B ×3,00',
    scopeType: 'GROUP',
    groupCode: 'PTS',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kSrap: 1.35,
    priority: 200,
    notes: 'Tutto PTS Pittura: B2B ×3,00, LVE ×3,00, SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-grp-et',
    name: 'Gruppo Elettronica, Smart Home, Videosorveglianza e Batterie (ET) — B2B ×3,00 / LVE ×2,50',
    scopeType: 'GROUP',
    groupCode: 'ET',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 2.5,
    kSrap: 1.35,
    priority: 200,
    notes: 'Gruppo ET (SM, TE, SEC, BAT, ACI, AL, TWP; eccetto ATV e TL): B2B ×3,00, LVE ×2,50 (+150%), SRAP ×1,35.',
  }),
  makeRule({
    id: 'official-grp-ed',
    name: 'Gruppo Elettrodomestici e Climatizzazione (ED) — B2B ×3,00 / LVE ×2,44',
    scopeType: 'GROUP',
    groupCode: 'ED',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 2.44,
    kSrap: 1.5,
    priority: 200,
    notes: 'Gruppo ED Elettrodomestici (incluso GE > PCI): B2B ×3,00, LVE ×2,44 (+144%), SRAP ×1,50.',
  }),

  // ============================================================================
  // 6. FALLBACK AZIENDALE GLOBALE (GLOBAL_DEFAULT)
  // ============================================================================
  makeRule({
    id: 'official-global-default',
    name: 'Default Globale Aziendale Izzo Distribuzione (GLOBAL_DEFAULT)',
    scopeType: 'GLOBAL_DEFAULT',
    zucchettiClassCode: '200',
    kB2b: 3.0,
    kLve: 3.0,
    kArc: 3.66,
    kSrap: 1.5,
    kVaelk: 3.5,
    kIsi: 1.2,
    kNous: 3.3,
    kLispr: 5.0,
    minNetMarginB2b: 0.1,
    priority: 100,
    notes: 'Regola base aziendale di fallback per qualsiasi articolo privo di regola specifica.',
  }),
] as const;

function buildLogicalScopeKey(rule: {
  scopeType: string;
  groupCode?: string | null;
  familyCode?: string | null;
  categoryCode?: string | null;
  brandCode?: string | null;
  supplierCode?: string | null;
}): string {
  return [
    rule.scopeType.trim().toUpperCase(),
    (rule.groupCode ?? '').trim().toUpperCase(),
    (rule.familyCode ?? '').trim().toUpperCase(),
    (rule.categoryCode ?? '').trim().toUpperCase(),
    (rule.brandCode ?? '').trim().toUpperCase(),
    (rule.supplierCode ?? '').trim().toUpperCase(),
  ].join('|');
}

/**
 * Popola in modo 100% idempotente il "Registro dei Ricarichi di Archelia OS" (`ZucchettiPriceListRule`)
 * facendo match sia per `id` deterministico sia per chiave logica di scope (`scopeType + codici tassonomia`),
 * senza mai duplicare record esistenti o cancellare regole custom create dagli operatori.
 */
export async function seedOfficialMarkupRegistry(
  prismaClient: MarkupRegistryPrismaClient
): Promise<SeedMarkupRegistryResult> {
  const existingRules = await prismaClient.zucchettiPriceListRule.findMany();

  const byId = new Map<string, ZucchettiPriceListRule>();
  const byLogicalKey = new Map<string, ZucchettiPriceListRule>();

  for (const r of existingRules) {
    byId.set(r.id, r);
    const key = buildLogicalScopeKey(r);
    if (!byLogicalKey.has(key)) {
      byLogicalKey.set(key, r);
    }
  }

  let created = 0;
  let updated = 0;
  const persistedRules: ZucchettiPriceListRule[] = [];

  for (const seed of OFFICIAL_MARKUP_RULES) {
    const logicalKey = buildLogicalScopeKey(seed);
    const existing = byId.get(seed.id) ?? byLogicalKey.get(logicalKey);

    const payload = {
      name: seed.name,
      scopeType: seed.scopeType,
      groupCode: seed.groupCode,
      familyCode: seed.familyCode,
      categoryCode: seed.categoryCode,
      brandCode: seed.brandCode,
      supplierCode: seed.supplierCode,
      zucchettiClassCode: seed.zucchettiClassCode,
      kB2b: seed.kB2b,
      kLve: seed.kLve,
      kArc: seed.kArc,
      kSrap: seed.kSrap,
      kVaelk: seed.kVaelk,
      kIsi: seed.kIsi,
      kNous: seed.kNous,
      kLispr: seed.kLispr,
      minNetMarginB2b: seed.minNetMarginB2b,
      priority: seed.priority,
      isActive: seed.isActive,
      notes: seed.notes,
    };

    if (existing) {
      const saved = await prismaClient.zucchettiPriceListRule.update({
        where: { id: existing.id },
        data: payload,
      });
      updated++;
      persistedRules.push(saved);
      byId.set(saved.id, saved);
      byLogicalKey.set(logicalKey, saved);
    } else {
      const saved = await prismaClient.zucchettiPriceListRule.create({
        data: {
          id: seed.id,
          ...payload,
        },
      });
      created++;
      persistedRules.push(saved);
      byId.set(saved.id, saved);
      byLogicalKey.set(logicalKey, saved);
    }
  }

  const totalActiveInDb = await prismaClient.zucchettiPriceListRule.count({
    where: { isActive: true },
  });

  return {
    totalOfficialRules: OFFICIAL_MARKUP_RULES.length,
    created,
    updated,
    totalActiveInDb,
    rules: persistedRules,
  };
}
