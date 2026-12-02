import { SEED_GENERICS, SEED_LOCATIONS, type RegulatoryClass } from './catalogue-seeds.js';
import { ndaGenericId, type NdaEntry, type NdaPack } from './nda-dictionary.js';
import { NON_DRUG_ITEMS, type NonDrugItem } from './non-drug-dictionary.js';
import type { LedgerOpPayloadMap } from './ops.js';
import { NO_EXPIRY_DATE, type ProductKind } from './product-kind.js';

/**
 * Demo and sample data built from REAL product identities (the NDA dictionary), so a demo pharmacy
 * looks like one. Only what no register holds is made up: costs, selling prices, quantities, batch
 * numbers and sales. Nothing clinical is written: names, strengths, forms, pack units, manufacturers
 * and NDA numbers are the register's own.
 *
 * The scale path (`repeat: true`) is for tests that need more products than the register holds
 * (the 20,000-product performance budgets): it repeats entries with a numbered suffix. It is never
 * used by "Load sample data".
 */

export const DEFAULT_DEMO_SEED = 20260418;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type DemoProductSpec =
  | { kind: 'nda'; entry: NdaEntry; variant: number }
  | { kind: 'non_drug'; item: NonDrugItem; variant: number };

export interface SelectDemoOptions {
  seed?: number;
  /**
   * Scale tests only: when more products are wanted than the register can give, repeat entries with
   * a numbered suffix. Off by default: then the result is shorter, never padded.
   */
  repeat?: boolean;
}

function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = a[i] as T;
    a[i] = a[j] as T;
    a[j] = t;
  }
  return a;
}

/**
 * Well-known Uganda pharmacy best-sellers, matched by brand text in the NDA dictionary (case
 * insensitive). Each pattern takes up to `take` entries, current-register ones first, so Panadol
 * Extra (2024 register only) is found. "Load sample data" puts these FIRST, so they get stock and
 * sales history. Names only: nothing clinical. A pattern that matches nothing is skipped.
 */
export const DEMO_BEST_SELLERS: ReadonlyArray<{ match: RegExp; take: number }> = [
  { match: /^panadol (extra|advance|night|baby)/i, take: 6 },
  { match: /^panadol\b/i, take: 3 },
  { match: /^hedon\b/i, take: 2 },
  { match: /^mara ?moja\b/i, take: 1 },
  { match: /^action\b(?! double)/i, take: 2 },
  { match: /^cetamol\b/i, take: 3 },
  { match: /\bparacetamol\b/i, take: 3 },
  { match: /^coartem\b/i, take: 3 },
  { match: /artemether.*lumefantrine/i, take: 3 },
  { match: /^amoxil\b/i, take: 2 },
  { match: /\bamoxicillin\b/i, take: 3 },
  { match: /^augmentin\b/i, take: 3 },
  { match: /^flagyl\b/i, take: 2 },
  { match: /\bmetronidazole\b/i, take: 2 },
  { match: /^(ors|oral rehydration)\b/i, take: 2 },
  { match: /\bzinc\b/i, take: 3 },
  { match: /^septrin\b/i, take: 2 },
  { match: /cotrimoxazole/i, take: 2 },
  { match: /^zentel\b/i, take: 2 },
  { match: /albendazole/i, take: 2 },
  { match: /\bibuprofen\b/i, take: 3 },
  { match: /\bcough\b|\bsyrup\b.*(cough|expectorant)|benylin|piriton/i, take: 4 },
  { match: /^vitamin c\b/i, take: 2 },
  { match: /^(lydia|postinor|marvelon|microgynon|depo)/i, take: 5 },
  { match: /^eno\b/i, take: 1 },
  { match: /^strepsils\b/i, take: 2 },
  { match: /^diclofenac\b/i, take: 2 },
];

export interface AllDemoSelection {
  specs: DemoProductSpec[];
  /** How many of the first specs are the curated best-sellers (they get stock and sales first). */
  bestSellers: number;
}

/**
 * "Load sample data" (P1c): EVERY usable product of the dictionary (human, herbal, local traditional;
 * registrations that are no longer current included) plus every built-in non-drug item. Usable means
 * a brand and at least one pack. Deterministic: the curated best-sellers first, then the rest in
 * register order. Nothing is invented: identities are the register's own.
 */
export function selectAllDemoProducts(entries: readonly NdaEntry[]): AllDemoSelection {
  const usable = entries.filter((e) => e.packs.length > 0 && e.brand);
  const taken = new Set<string>();
  const first: DemoProductSpec[] = [];
  for (const { match, take } of DEMO_BEST_SELLERS) {
    const hits = usable
      .filter((e) => !taken.has(e.nda) && match.test(e.brand))
      .sort((a, b) => Number(b.inCurrentRegister) - Number(a.inCurrentRegister))
      .slice(0, take);
    for (const e of hits) {
      taken.add(e.nda);
      first.push({ kind: 'nda', entry: e, variant: 0 });
    }
  }
  const rest = usable
    .filter((e) => !taken.has(e.nda))
    .map((entry): DemoProductSpec => ({ kind: 'nda', entry, variant: 0 }));
  const nonDrug = NON_DRUG_ITEMS.map(
    (item): DemoProductSpec => ({ kind: 'non_drug', item, variant: 0 }),
  );
  return { specs: [...first, ...nonDrug, ...rest], bestSellers: first.length + nonDrug.length };
}

/**
 * Picks `count` real products, deterministically for a seed. Essential medicines first (every
 * generic the app already knows, one entry each in turn, so paracetamol, amoxicillin,
 * artemether-lumefantrine, ORS, zinc and metformin come before the long tail), then the rest of the
 * CURRENT human register, a few herbal products (about 3%) and a handful of built-in non-drug items.
 * Registrations that are no longer current and the local traditional list are not used.
 */
export function selectDemoProducts(
  entries: readonly NdaEntry[],
  count: number,
  options: SelectDemoOptions = {},
): DemoProductSpec[] {
  const rand = mulberry32((options.seed ?? DEFAULT_DEMO_SEED) ^ 0x5eed5eed);
  const usable = entries.filter((e) => e.inCurrentRegister && e.packs.length > 0 && e.brand);
  const human = shuffled(
    usable.filter((e) => e.source === 'nda_human'),
    rand,
  );
  const herbal = shuffled(
    usable.filter((e) => e.source === 'nda_herbal'),
    rand,
  );
  const nonDrugCount =
    count < 20
      ? 0
      : Math.min(NON_DRUG_ITEMS.length, Math.max(5, Math.min(12, Math.round(count * 0.015))));
  const herbalCount = Math.min(herbal.length, Math.round(count * 0.03));
  const humanWanted = Math.max(0, count - nonDrugCount - herbalCount);

  // Essentials: one entry per known generic in turn, until about a third of the medicines.
  const byGeneric = new Map<string, NdaEntry[]>();
  for (const e of human) {
    if (!e.genericId) continue;
    const list = byGeneric.get(e.genericId) ?? [];
    list.push(e);
    byGeneric.set(e.genericId, list);
  }
  const essentialTarget = Math.round(humanWanted * 0.35);
  const essentials: NdaEntry[] = [];
  const taken = new Set<string>();
  for (let round = 0; essentials.length < essentialTarget; round++) {
    let any = false;
    for (const g of SEED_GENERICS) {
      const e = byGeneric.get(g.id)?.[round];
      if (!e) continue;
      any = true;
      essentials.push(e);
      taken.add(e.nda);
      if (essentials.length >= essentialTarget) break;
    }
    if (!any) break;
  }
  const rest: NdaEntry[] = human.filter((e) => !taken.has(e.nda));
  const items = shuffled(NON_DRUG_ITEMS, rand).slice(0, nonDrugCount);

  const base: DemoProductSpec[] = [
    ...essentials.map((entry): DemoProductSpec => ({ kind: 'nda', entry, variant: 0 })),
    ...shuffled(
      [
        ...rest
          .slice(0, Math.max(0, humanWanted - essentials.length))
          .map((entry): DemoProductSpec => ({ kind: 'nda', entry, variant: 0 })),
        ...herbal
          .slice(0, herbalCount)
          .map((entry): DemoProductSpec => ({ kind: 'nda', entry, variant: 0 })),
        ...items.map((item): DemoProductSpec => ({ kind: 'non_drug', item, variant: 0 })),
      ],
      rand,
    ),
  ];
  if (!options.repeat || base.length === 0 || base.length >= count) return base.slice(0, count);
  const out = [...base];
  for (let i = 0; out.length < count; i++) {
    const src = base[i % base.length] as DemoProductSpec;
    out.push({ ...src, variant: Math.floor(i / base.length) + 1 });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Planning one product
// ---------------------------------------------------------------------------------------------

type ProductFields = LedgerOpPayloadMap['product.upserted']['fields'];

export interface DemoUnitPlan {
  level: string;
  name: string;
  baseQty: number;
  sellPriceUgx: number;
  splittable: boolean;
  /** In-store barcode on this unit, if any. */
  barcode: string | null;
}

export interface DemoProductPlan {
  fields: ProductFields;
  /** A generic the register names that the app does not know yet: created before the product. */
  newGeneric: { id: string; innName: string } | null;
  units: DemoUnitPlan[];
  costBaseUgx: number;
  /** `YYYY-MM-DD`, or null for stock with no expiry (non-medicines only). */
  expiryDate: string | null;
  initialQtyBase: number;
  /** The unit the demo sales sell. */
  sell: { level: string; baseQty: number; priceUgx: number };
  locationId: string;
  /** Batch number; left out, the generator writes a `DEMO-` one. */
  batchNo?: string;
  /** GTIN printed on the pack (synthetic path only: real GTINs could collide with real products). */
  gtin?: string;
}

function cap(s: string): string {
  return s.length > 0 ? `${s.charAt(0).toUpperCase()}${s.slice(1)}` : s;
}

/** Whole UGX, rounded UP to 50, with a markup of 25 to 49 percent on the cost. Always above cost. */
function retailFrom(costUgx: number, rand: () => number): number {
  const markup = 125 + Math.floor(rand() * 25);
  const price = Math.ceil((costUgx * markup) / 100 / 50) * 50;
  return Math.max(price, costUgx + 50);
}

/** The in-store barcode of the demo range (prefix 29, never a manufacturer GTIN): EAN-13 with check digit. */
export function demoBarcode(index: number): string {
  const twelve = `29${String(index).padStart(10, '0')}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += (i % 2 === 0 ? 1 : 3) * Number(twelve[i]);
  return `${twelve}${String((10 - (sum % 10)) % 10)}`;
}

function packUnits(
  pack: NdaPack,
  retailBase: number,
  barcode: string,
): { units: DemoUnitPlan[]; top: number; sellIndex: number } {
  const levels = pack.levels;
  if (levels.length <= 1) {
    const l = levels[0];
    const name = l?.name ?? pack.baseUnit;
    return {
      units: [
        {
          level: name,
          name: pack.content ? `${cap(name)} (${pack.content})` : cap(name),
          baseQty: 1,
          sellPriceUgx: retailBase,
          splittable: false,
          barcode,
        },
      ],
      top: 1,
      sellIndex: 0,
    };
  }
  const units = levels.map(
    (l, i): DemoUnitPlan => ({
      level: l.name,
      name: i === 0 ? cap(l.name) : `${cap(l.name)} (${String(l.baseQty)})`,
      baseQty: l.baseQty,
      sellPriceUgx: retailBase * l.baseQty,
      splittable: true,
      barcode: i === levels.length - 1 ? barcode : null,
    }),
  );
  // Sell the largest level of up to 30 base units (a blister or strip), else the base unit.
  let sellIndex = 0;
  units.forEach((u, i) => {
    if (u.baseQty <= 30) sellIndex = i;
  });
  return { units, top: units[units.length - 1]?.baseQty ?? 1, sellIndex };
}

export interface PlanContext {
  /** 0-based position of the product in the demo catalogue. */
  index: number;
  /** `YYYY-MM-DD` for an expiring batch: days from the end date are drawn here. */
  expiryFor: (rand: () => number) => string;
}

/** What the demo makes of one chosen product. Costs, prices and quantities are made up; the identity is real. */
export function planCatalogueProduct(
  spec: DemoProductSpec,
  rand: () => number,
  ctx: PlanContext,
): DemoProductPlan {
  const barcode = demoBarcode(ctx.index + 1);
  if (spec.kind === 'non_drug') {
    const cost = (1 + Math.floor(rand() * 40)) * 100;
    const retail = retailFrom(cost, rand);
    const base = spec.item.units[0] ?? 'piece';
    return {
      fields: {
        genericId: null,
        brandName:
          spec.variant > 0 ? `${spec.item.name} (${String(spec.variant + 1)})` : spec.item.name,
        strengthValue: null,
        strengthUnit: null,
        dosageForm: null,
        manufacturer: null,
        ndaRegNo: null,
        regClass: 'Unclassified',
        kind: spec.item.kind satisfies ProductKind,
        isControlled: false,
        coldChain: false,
        therapeuticClass: null,
        active: true,
      },
      newGeneric: null,
      // No box quantities are known for these, so one unit only; no barcode (a common real case).
      units: [
        {
          level: base,
          name: cap(base),
          baseQty: 1,
          sellPriceUgx: retail,
          splittable: false,
          barcode: null,
        },
      ],
      costBaseUgx: cost,
      expiryDate: null,
      initialQtyBase: 60,
      sell: { level: base, baseQty: 1, priceUgx: retail },
      locationId: SEED_LOCATIONS[ctx.index % 4]?.id ?? 'loc-disp-a1',
    };
  }

  const e = spec.entry;
  const pack = e.packs[0] as NdaPack;
  const seed = e.genericId ? SEED_GENERICS.find((g) => g.id === e.genericId) : undefined;
  const single = pack.levels.length <= 1;
  const cost = single ? (1 + Math.floor(rand() * 60)) * 250 : (1 + Math.floor(rand() * 30)) * 50;
  const retail = retailFrom(cost, rand);
  const { units, top, sellIndex } = packUnits(pack, retail, barcode);
  const sellUnit = units[sellIndex] as DemoUnitPlan;
  const regClass: RegulatoryClass = seed ? seed.defaultRegClass : 'Unclassified';
  const generic = e.generic ? e.generic : null;
  const genericId = seed ? seed.id : generic ? ndaGenericId(generic) : null;
  const initialQtyBase = single
    ? 120
    : Math.max(sellUnit.baseQty * 10, Math.min(5000, Math.max(top, sellUnit.baseQty * 50)));
  return {
    fields: {
      genericId,
      brandName: spec.variant > 0 ? `${e.brand} (${String(spec.variant + 1)})` : e.brand,
      strengthValue: e.strengthValue,
      strengthUnit: e.strengthUnit,
      dosageForm: e.form,
      manufacturer: e.manufacturer,
      ndaRegNo: e.nda,
      regClass,
      isControlled: regClass === 'Controlled',
      coldChain: Boolean(seed?.coldChain),
      therapeuticClass: seed ? seed.therapeuticClass : null,
      active: true,
    },
    newGeneric: !seed && generic && genericId ? { id: genericId, innName: generic } : null,
    units,
    costBaseUgx: cost,
    expiryDate: ctx.expiryFor(rand),
    initialQtyBase,
    sell: { level: sellUnit.level, baseQty: sellUnit.baseQty, priceUgx: sellUnit.sellPriceUgx },
    locationId: seed?.coldChain
      ? 'loc-fridge-01'
      : regClass === 'Controlled'
        ? 'loc-ctrl-01'
        : (SEED_LOCATIONS[ctx.index % 4]?.id ?? 'loc-disp-a1'),
  };
}

/** Exposed for tests that check the no-expiry sentinel is what non-medicine demo batches carry. */
export const DEMO_NO_EXPIRY = NO_EXPIRY_DATE;
