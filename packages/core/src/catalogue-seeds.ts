import type { CommandBus, CommandContext, LedgerCommand } from './command-bus.js';
import type { BarcodeSymbologySchema, LocationKindSchema, RegulatoryClassSchema } from './ops.js';
import type { ProductKind } from './product-kind.js';
import { generateUlid } from './ulid.js';
import type { z } from 'zod';

export type RegulatoryClass = z.infer<typeof RegulatoryClassSchema>;
export type BarcodeSymbology = z.infer<typeof BarcodeSymbologySchema>;
export type LocationKind = z.infer<typeof LocationKindSchema>;

export interface SeedGeneric {
  id: string;
  innName: string;
  synonyms: readonly string[];
  defaultRegClass: RegulatoryClass;
  therapeuticClass: string;
  coldChain?: boolean;
}

export interface DosageFormInfo {
  code: string;
  label: string;
  defaultBaseUnitName: string;
  defaultSplittable: boolean;
}

/**
 * Standard pharmaceutical dosage forms with default base-unit naming and splittability.
 * Liquids, inhalers, creams, drops, and vials default to non-splittable (PLAN §5.2).
 */
export const DOSAGE_FORMS: readonly DosageFormInfo[] = [
  { code: 'tablet', label: 'Tablet', defaultBaseUnitName: 'tablet', defaultSplittable: true },
  { code: 'capsule', label: 'Capsule', defaultBaseUnitName: 'capsule', defaultSplittable: true },
  { code: 'syrup', label: 'Syrup', defaultBaseUnitName: 'bottle', defaultSplittable: false },
  {
    code: 'suspension',
    label: 'Oral Suspension',
    defaultBaseUnitName: 'bottle',
    defaultSplittable: false,
  },
  {
    code: 'injection',
    label: 'Injection',
    defaultBaseUnitName: 'vial',
    defaultSplittable: false,
  },
  { code: 'cream', label: 'Cream', defaultBaseUnitName: 'tube', defaultSplittable: false },
  { code: 'ointment', label: 'Ointment', defaultBaseUnitName: 'tube', defaultSplittable: false },
  {
    code: 'drops',
    label: 'Eye/Ear Drops',
    defaultBaseUnitName: 'bottle',
    defaultSplittable: false,
  },
  { code: 'inhaler', label: 'Inhaler', defaultBaseUnitName: 'inhaler', defaultSplittable: false },
  {
    code: 'suppository',
    label: 'Suppository',
    defaultBaseUnitName: 'suppository',
    defaultSplittable: true,
  },
  {
    code: 'sachet',
    label: 'Sachet / Powder',
    defaultBaseUnitName: 'sachet',
    defaultSplittable: true,
  },
  {
    code: 'solution',
    label: 'IV / Oral Solution',
    defaultBaseUnitName: 'bottle',
    defaultSplittable: false,
  },
  { code: 'gel', label: 'Gel', defaultBaseUnitName: 'tube', defaultSplittable: false },
  {
    code: 'patch',
    label: 'Transdermal Patch',
    defaultBaseUnitName: 'patch',
    defaultSplittable: true,
  },
] as const;

/**
 * Curated open-licence WHO INN seed list covering common Ugandan community pharmacy stock.
 * Contains ONLY nomenclature, counter synonyms, and regulatory/therapeutic classification —
 * no clinical dosing or contraindication advice (HANDOFF §4 rule 8).
 */
export const SEED_GENERICS: readonly SeedGeneric[] = [
  {
    id: 'gen-paracetamol',
    innName: 'Paracetamol',
    synonyms: ['pcm', 'acetaminophen', 'panadol', 'hedex', 'action'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Analgesic / Antipyretic',
  },
  {
    id: 'gen-ibuprofen',
    innName: 'Ibuprofen',
    synonyms: ['ibu', 'brufen', 'advil'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'NSAID',
  },
  {
    id: 'gen-diclofenac',
    innName: 'Diclofenac',
    synonyms: ['diclo', 'voltaren', 'diclofenac sodium', 'diclofenac potassium'],
    defaultRegClass: 'ClassC',
    therapeuticClass: 'NSAID',
  },
  {
    id: 'gen-amoxicillin',
    innName: 'Amoxicillin',
    synonyms: ['amox', 'amoxyl', 'amoxicilline'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Penicillin)',
  },
  {
    id: 'gen-amox-clav',
    innName: 'Amoxicillin + Clavulanic Acid',
    synonyms: ['augmentin', 'co-amoxiclav', 'amoxyclav', 'clavulin'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Penicillin)',
  },
  {
    id: 'gen-azithromycin',
    innName: 'Azithromycin',
    synonyms: ['azithro', 'zithromax', 'azee'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Macrolide)',
  },
  {
    id: 'gen-ciprofloxacin',
    innName: 'Ciprofloxacin',
    synonyms: ['cipro', 'ciprobay'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Fluoroquinolone)',
  },
  {
    id: 'gen-metronidazole',
    innName: 'Metronidazole',
    synonyms: ['flagyl', 'metro'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic / Antiprotozoal',
  },
  {
    id: 'gen-doxycycline',
    innName: 'Doxycycline',
    synonyms: ['doxy', 'vibramycin'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Tetracycline)',
  },
  {
    id: 'gen-ceftriaxone',
    innName: 'Ceftriaxone',
    synonyms: ['rocephin', 'ceftri'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Cephalosporin)',
  },
  {
    id: 'gen-cefixime',
    innName: 'Cefixime',
    synonyms: ['suprax', 'cefix'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Cephalosporin)',
  },
  {
    id: 'gen-cotrimoxazole',
    innName: 'Sulfamethoxazole + Trimethoprim',
    synonyms: ['cotrimoxazole', 'septrin', 'bactrim', 'ctx'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antibiotic (Sulfonamide)',
  },
  {
    id: 'gen-artemether-lumefantrine',
    innName: 'Artemether + Lumefantrine',
    synonyms: ['coartem', 'al', 'alu', 'lonart', 'lumartem'],
    defaultRegClass: 'ClassC',
    therapeuticClass: 'Antimalarial',
  },
  {
    id: 'gen-artesunate',
    innName: 'Artesunate',
    synonyms: ['artesun', 'iv artesunate'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antimalarial',
  },
  {
    id: 'gen-dihydroartemisinin-piperaquine',
    innName: 'Dihydroartemisinin + Piperaquine',
    synonyms: ['duocotecxin', 'dha-ppq', 'p-alaxin'],
    defaultRegClass: 'ClassC',
    therapeuticClass: 'Antimalarial',
  },
  {
    id: 'gen-omeprazole',
    innName: 'Omeprazole',
    synonyms: ['omep', 'losec', 'omez'],
    defaultRegClass: 'ClassC',
    therapeuticClass: 'Gastrointestinal (PPI)',
  },
  {
    id: 'gen-pantoprazole',
    innName: 'Pantoprazole',
    synonyms: ['panto', 'pantocid'],
    defaultRegClass: 'ClassC',
    therapeuticClass: 'Gastrointestinal (PPI)',
  },
  {
    id: 'gen-ors',
    innName: 'Oral Rehydration Salts',
    synonyms: ['ors', 'rehydration'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Electrolytes',
  },
  {
    id: 'gen-zinc-sulfate',
    innName: 'Zinc Sulfate',
    synonyms: ['zinc', 'zn'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Mineral Supplement',
  },
  {
    id: 'gen-cetirizine',
    innName: 'Cetirizine',
    synonyms: ['cetiriz', 'zyrtec', 'alerid'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Antihistamine',
  },
  {
    id: 'gen-loratadine',
    innName: 'Loratadine',
    synonyms: ['claritin', 'lorat'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Antihistamine',
  },
  {
    id: 'gen-chlorpheniramine',
    innName: 'Chlorpheniramine',
    synonyms: ['piriton', 'cpm'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Antihistamine',
  },
  {
    id: 'gen-salbutamol',
    innName: 'Salbutamol',
    synonyms: ['ventolin', 'albuterol', 'asthalin'],
    defaultRegClass: 'ClassC',
    therapeuticClass: 'Respiratory (Bronchodilator)',
  },
  {
    id: 'gen-prednisolone',
    innName: 'Prednisolone',
    synonyms: ['pred', 'omnacortil'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Corticosteroid',
  },
  {
    id: 'gen-hydrocortisone',
    innName: 'Hydrocortisone',
    synonyms: ['hc cream', 'cortisol'],
    defaultRegClass: 'ClassC',
    therapeuticClass: 'Corticosteroid',
  },
  {
    id: 'gen-metformin',
    innName: 'Metformin',
    synonyms: ['glucophage', 'metform'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antidiabetic',
  },
  {
    id: 'gen-glibenclamide',
    innName: 'Glibenclamide',
    synonyms: ['daonil', 'glyburide'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antidiabetic',
  },
  {
    id: 'gen-insulin-mixtard',
    innName: 'Insulin Human (Biphasic 30/70)',
    synonyms: ['mixtard', 'insulin 30/70', 'humulin'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antidiabetic (Cold Chain)',
    coldChain: true,
  },
  {
    id: 'gen-amlodipine',
    innName: 'Amlodipine',
    synonyms: ['norvasc', 'amlo'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antihypertensive',
  },
  {
    id: 'gen-losartan',
    innName: 'Losartan',
    synonyms: ['cozaar', 'losar'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antihypertensive',
  },
  {
    id: 'gen-nifedipine',
    innName: 'Nifedipine',
    synonyms: ['adalat', 'nifed'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antihypertensive',
  },
  {
    id: 'gen-atorvastatin',
    innName: 'Atorvastatin',
    synonyms: ['lipitor', 'atorva'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Lipid Lowering',
  },
  {
    id: 'gen-albendazole',
    innName: 'Albendazole',
    synonyms: ['zentel', 'alben'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Anthelmintic',
  },
  {
    id: 'gen-fluconazole',
    innName: 'Fluconazole',
    synonyms: ['diflucan', 'fluco'],
    defaultRegClass: 'ClassB',
    therapeuticClass: 'Antifungal',
  },
  {
    id: 'gen-clotrimazole',
    innName: 'Clotrimazole',
    synonyms: ['canesten', 'candid'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Antifungal (Topical)',
  },
  {
    id: 'gen-tramadol',
    innName: 'Tramadol',
    synonyms: ['tramal', 'ultram'],
    defaultRegClass: 'Controlled',
    therapeuticClass: 'Opioid Analgesic',
  },
  {
    id: 'gen-diazepam',
    innName: 'Diazepam',
    synonyms: ['valium'],
    defaultRegClass: 'Controlled',
    therapeuticClass: 'Anxiolytic / Anticonvulsant',
  },
  {
    id: 'gen-ascorbic-acid',
    innName: 'Ascorbic Acid (Vitamin C)',
    synonyms: ['vit c', 'vitamin c', 'ceelin'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Vitamin / Supplement',
  },
  {
    id: 'gen-folic-acid',
    innName: 'Folic Acid',
    synonyms: ['folate', 'vit b9'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Vitamin / Supplement',
  },
  {
    id: 'gen-ferrous-sulfate',
    innName: 'Ferrous Sulfate',
    synonyms: ['iron', 'fe'],
    defaultRegClass: 'OTC',
    therapeuticClass: 'Hematinic',
  },
] as const;

export const SEED_LOCATIONS: ReadonlyArray<{
  id: string;
  code: string;
  name: string;
  kind: LocationKind;
}> = [
  {
    id: 'loc-disp-a1',
    code: 'DISP-A1',
    name: 'Dispensing Shelf A1 (Analgesics / OTC)',
    kind: 'shelf',
  },
  { id: 'loc-disp-a2', code: 'DISP-A2', name: 'Dispensing Shelf A2 (Antibiotics)', kind: 'shelf' },
  { id: 'loc-disp-b1', code: 'DISP-B1', name: 'Dispensing Shelf B1 (Chronic Care)', kind: 'shelf' },
  {
    id: 'loc-disp-b2',
    code: 'DISP-B2',
    name: 'Dispensing Shelf B2 (Syrups & Topical)',
    kind: 'shelf',
  },
  { id: 'loc-fridge-01', code: 'FRIDGE-01', name: 'Cold Chain Fridge (2–8 °C)', kind: 'fridge' },
  {
    id: 'loc-ctrl-01',
    code: 'CTRL-01',
    name: 'Controlled Drugs Cupboard',
    kind: 'controlled_cupboard',
  },
  { id: 'loc-bulk-01', code: 'BULK-01', name: 'Back Bulk Store', kind: 'bulk_store' },
  { id: 'loc-quar-01', code: 'QUAR-01', name: 'Quarantine & Returns Bin', kind: 'quarantine' },
] as const;

export interface EmhsluImportRow {
  lineNumber: number;
  innName: string;
  dosageForm: string;
  strength: string;
  levelOfCare: string | null;
  regClass: RegulatoryClass;
}

export interface NdaRegisterImportRow {
  lineNumber: number;
  ndaRegNo: string;
  brandName: string;
  innName: string;
  strength: string | null;
  dosageForm: string | null;
  manufacturer: string | null;
  regClass: RegulatoryClass;
}

export interface SeedImportResult<T> {
  rows: T[];
  warnings: string[];
}

/**
 * Minimal RFC-4180 CSV parser (handles quoted fields and embedded commas/quotes).
 */
export function parseCsvLines(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i] ?? '';
    const next = csvText[i + 1] ?? '';

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function normalizeHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

export function mapRegulatoryClass(raw: string | undefined | null): RegulatoryClass {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s) return 'Unclassified';
  if (s.includes('control') || s.includes('narcotic') || s.includes('psychotropic')) {
    return 'Controlled';
  }
  if (s === 'a' || s.includes('class a') || s.includes('class_a') || s === 'pom_a') {
    return 'ClassA';
  }
  if (s === 'b' || s.includes('class b') || s.includes('class_b') || s === 'pom') {
    return 'ClassB';
  }
  if (s === 'c' || s.includes('class c') || s.includes('class_c') || s.includes('pharmacy')) {
    return 'ClassC';
  }
  if (s === 'otc' || s.includes('over the counter') || s.includes('general sale')) {
    return 'OTC';
  }
  return 'Unclassified';
}

/**
 * Importer stub for Uganda's Essential Medicines and Health Supplies List (EMHSLU) CSV
 * (PLAN §6, HANDOFF §3 M04). Accepts flexible header aliases and emits structured rows + warnings.
 */
export function parseEmhsluCsv(csvText: string): SeedImportResult<EmhsluImportRow> {
  const matrix = parseCsvLines(csvText);
  if (matrix.length < 2) {
    return { rows: [], warnings: ['EMHSLU CSV has no data rows'] };
  }

  const headerRow = matrix[0] ?? [];
  const headers = headerRow.map(normalizeHeader);
  const idxOf = (...aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

  const innIdx = idxOf('inn', 'inn_name', 'generic', 'generic_name', 'medicine_name', 'name');
  const formIdx = idxOf('dosage_form', 'form', 'formulation');
  const strengthIdx = idxOf('strength', 'concentration', 'dose');
  const locIdx = idxOf('level_of_care', 'level', 'ven_level');
  const classIdx = idxOf('reg_class', 'regulatory_class', 'class', 'schedule');

  if (innIdx === -1) {
    return {
      rows: [],
      warnings: [
        'EMHSLU CSV missing required INN/generic column (expected: inn, generic_name, or medicine_name)',
      ],
    };
  }

  const rows: EmhsluImportRow[] = [];
  const warnings: string[] = [];

  for (let i = 1; i < matrix.length; i++) {
    const cols = matrix[i] ?? [];
    const innName = cols[innIdx] ?? '';
    if (!innName) {
      warnings.push(`Row ${String(i + 1)}: skipped empty INN name`);
      continue;
    }
    rows.push({
      lineNumber: i + 1,
      innName,
      dosageForm: (formIdx >= 0 ? cols[formIdx] : '') || 'tablet',
      strength: (strengthIdx >= 0 ? cols[strengthIdx] : '') || '',
      levelOfCare: locIdx >= 0 && cols[locIdx] ? cols[locIdx] : null,
      regClass: mapRegulatoryClass(classIdx >= 0 ? cols[classIdx] : undefined),
    });
  }

  return { rows, warnings };
}

/**
 * Importer stub for Uganda NDA / NDHPA published Register of Human Medicines CSV
 * (PLAN §6, HANDOFF §3 M04).
 */
export function parseNdaRegisterCsv(csvText: string): SeedImportResult<NdaRegisterImportRow> {
  const matrix = parseCsvLines(csvText);
  if (matrix.length < 2) {
    return { rows: [], warnings: ['NDA register CSV has no data rows'] };
  }

  const headerRow = matrix[0] ?? [];
  const headers = headerRow.map(normalizeHeader);
  const idxOf = (...aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

  const regNoIdx = idxOf('nda_reg_no', 'registration_no', 'reg_no', 'nda_number');
  const brandIdx = idxOf('brand_name', 'trade_name', 'product_name', 'brand');
  const innIdx = idxOf('inn', 'inn_name', 'generic_name', 'active_ingredient');
  const strengthIdx = idxOf('strength', 'concentration');
  const formIdx = idxOf('dosage_form', 'form');
  const mfrIdx = idxOf('manufacturer', 'mah', 'holder');
  const classIdx = idxOf('reg_class', 'regulatory_class', 'classification', 'schedule');

  if (brandIdx === -1 || innIdx === -1) {
    return {
      rows: [],
      warnings: ['NDA register CSV missing required brand_name or generic_name column'],
    };
  }

  const rows: NdaRegisterImportRow[] = [];
  const warnings: string[] = [];

  for (let i = 1; i < matrix.length; i++) {
    const cols = matrix[i] ?? [];
    const brandName = cols[brandIdx] ?? '';
    const innName = cols[innIdx] ?? '';
    const ndaRegNo = (regNoIdx >= 0 ? cols[regNoIdx] : '') ?? '';
    if (!brandName || !innName) {
      warnings.push(`Row ${String(i + 1)}: skipped missing brand_name or inn_name`);
      continue;
    }
    rows.push({
      lineNumber: i + 1,
      ndaRegNo,
      brandName,
      innName,
      strength: strengthIdx >= 0 && cols[strengthIdx] ? cols[strengthIdx] : null,
      dosageForm: formIdx >= 0 && cols[formIdx] ? cols[formIdx] : null,
      manufacturer: mfrIdx >= 0 && cols[mfrIdx] ? cols[mfrIdx] : null,
      regClass: mapRegulatoryClass(classIdx >= 0 ? cols[classIdx] : undefined),
    });
  }

  return { rows, warnings };
}

/**
 * Seeds the base WHO INN generics and default pharmacy locations through CommandBus.
 */
export async function seedBaseCatalogue(
  bus: CommandBus,
  ctx: CommandContext,
): Promise<{ genericsCount: number; locationsCount: number }> {
  let offset = 0;
  const baseNow = ctx.nowMs ?? Date.now();

  for (const gen of SEED_GENERICS) {
    await bus.dispatch(
      {
        type: 'generic.upserted',
        payload: {
          genericId: gen.id,
          fields: {
            innName: gen.innName,
            synonyms: [...gen.synonyms],
          },
        },
      },
      { ...ctx, nowMs: baseNow + offset++ },
    );
  }

  for (const loc of SEED_LOCATIONS) {
    await bus.dispatch(
      {
        type: 'location.upserted',
        payload: {
          locationId: loc.id,
          fields: {
            branchId: ctx.branchId,
            code: loc.code,
            name: loc.name,
            kind: loc.kind,
            active: true,
          },
        },
      },
      { ...ctx, nowMs: baseNow + offset++ },
    );
  }

  return {
    genericsCount: SEED_GENERICS.length,
    locationsCount: SEED_LOCATIONS.length,
  };
}

export interface QuickAddProductInput {
  productId?: string;
  brandName: string;
  genericId?: string | null;
  /**
   * A generic that is not in the catalogue yet (picked from the NDA dictionary): it is created
   * first and the product points at it. `genericId` is then ignored.
   */
  newGeneric?: { id: string; innName: string } | null;
  strengthValue?: string | null;
  strengthUnit?: string | null;
  dosageForm?: string | null;
  manufacturer?: string | null;
  ndaRegNo?: string | null;
  regClass?: RegulatoryClass;
  /** What it is (default: a medicine). */
  kind?: ProductKind;
  isControlled?: boolean;
  coldChain?: boolean;
  units: ReadonlyArray<{
    level: string;
    name: string;
    baseQty: number;
    sellPriceUgx: number;
    barcode?: string | null;
    splittable: boolean;
  }>;
  barcodes?: ReadonlyArray<{
    code: string;
    symbology: BarcodeSymbology;
    unitLevel: string;
  }>;
}

/**
 * Dispatches product.upserted, product_unit.upserted, and product_barcode.upserted ops
 * through CommandBus for fast counter/back-office product onboarding.
 */
export async function quickAddProduct(
  bus: CommandBus,
  input: QuickAddProductInput,
  ctx: CommandContext,
): Promise<{ productId: string; opsCount: number }> {
  if (input.units.length === 0) {
    throw new Error('Quick-add product requires at least one unit level');
  }

  // Pre-check barcodes before emitting any ops so a duplicate never leaves a half-created product
  const seenCodes = new Set<string>();
  for (const bc of input.barcodes ?? []) {
    const trimmed = bc.code.trim();
    if (!trimmed) continue;
    if (seenCodes.has(trimmed)) {
      throw new Error(`Duplicate barcode "${trimmed}" in quick-add request`);
    }
    seenCodes.add(trimmed);
    const existingOwner = await bus.findBarcodeProductId(trimmed);
    if (existingOwner && existingOwner !== input.productId) {
      throw new Error(
        `Barcode "${trimmed}" is already assigned to another product (${existingOwner})`,
      );
    }
  }

  const baseNow = ctx.nowMs ?? Date.now();
  const productId = input.productId ?? `prod-${generateUlid(baseNow)}`;
  // Every op goes into one transaction (R1-S2): a refused unit, a barcode taken by another till
  // or a power cut leaves no product at all, never a product with only some of its units.
  const commands: LedgerCommand[] = [];

  let genericId = input.genericId ?? null;
  if (input.newGeneric) {
    genericId = input.newGeneric.id;
    commands.push({
      type: 'generic.upserted',
      payload: {
        genericId: input.newGeneric.id,
        fields: { innName: input.newGeneric.innName.trim(), synonyms: [] },
      },
    });
  }

  commands.push({
    type: 'product.upserted',
    payload: {
      productId,
      fields: {
        genericId,
        brandName: input.brandName.trim(),
        strengthValue: input.strengthValue ?? null,
        strengthUnit: input.strengthUnit ?? null,
        dosageForm: input.dosageForm ?? null,
        manufacturer: input.manufacturer ?? null,
        ndaRegNo: input.ndaRegNo ?? null,
        regClass: input.regClass ?? 'OTC',
        ...(input.kind ? { kind: input.kind } : {}),
        isControlled: input.isControlled ?? input.regClass === 'Controlled',
        coldChain: input.coldChain ?? false,
      },
    },
  });

  for (const unit of input.units) {
    commands.push({
      type: 'product_unit.upserted',
      payload: {
        productId,
        level: unit.level,
        name: unit.name,
        baseQty: unit.baseQty,
        sellPriceUgx: unit.sellPriceUgx,
        barcode: unit.barcode ?? null,
        splittable: unit.splittable,
      },
    });
  }

  for (const bc of input.barcodes ?? []) {
    commands.push({
      type: 'product_barcode.upserted',
      payload: {
        // Same id as when each op was its own dispatch: one millisecond per op before it.
        barcodeId: `bc-${generateUlid(baseNow + commands.length)}`,
        productId,
        code: bc.code.trim(),
        symbology: bc.symbology,
        unitLevel: bc.unitLevel,
      },
    });
  }

  // Op i is stamped baseNow + i, as before.
  const ops = await bus.dispatchBatch(commands, { ...ctx, nowMs: baseNow });
  const opsCount = ops.length;

  return { productId, opsCount };
}
