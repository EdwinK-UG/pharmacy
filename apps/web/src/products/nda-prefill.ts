import { DOSAGE_FORMS, SEED_GENERICS, divRoundHalfUpUgx, ugx } from '@dawa/core';
import { ndaGenericId, type NdaEntry, type NdaPack } from '@dawa/core/nda-dictionary';
import type { QuickAddProductInput, RegulatoryClass } from '@dawa/core';

/**
 * How a pick from the NDA drug dictionary fills the product form, and how the form's pack fields
 * become the product's unit levels. Pure, so the rules are tested without a screen.
 *
 * The dictionary only SUGGESTS: brand, generic, strength, form, pack units and manufacturer come
 * from the register; the price, the regulatory class and anything the register does not say are
 * the person's to set. Nothing clinical is invented.
 */

export interface PackFields {
  /** The smallest sellable unit: "tablet", "bottle", "vial" ... */
  baseUnitName: string;
  /** What the container holds ("100 ml"), shown in the unit's name. Empty for counted units. */
  content: string;
  /** Base units in the biggest pack (the one the price is for). "1" = sold singly. */
  packBaseQty: string;
  /** Base units in the middle level (a strip or blister), or "" for none. */
  innerQty: string;
  innerName: string;
  /** What the biggest pack is called ("Box", "Pack", "Container"). */
  topName: string;
  /** The register's pack tells whether units can be sold singly; null = follow the dosage form. */
  splittable: boolean | null;
}

export interface NdaFormFill {
  brandName: string;
  genericId: string;
  /** A generic from the register that is not in the catalogue yet. */
  newGeneric: { id: string; innName: string } | null;
  strengthValue: string;
  strengthUnit: string;
  /** A `DOSAGE_FORMS` code, or null to leave the form as it is. */
  dosageForm: string | null;
  regClass: RegulatoryClass | null;
  manufacturer: string;
  ndaRegNo: string;
  pack: PackFields | null;
}

const cap = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export function packFieldsFrom(pack: NdaPack): PackFields {
  const levels = pack.levels;
  const base = levels[0];
  const top = levels.length > 1 ? levels[levels.length - 1] : undefined;
  const inner = levels.length > 2 ? levels[1] : undefined;
  return {
    baseUnitName: base?.name ?? pack.baseUnit,
    content: pack.content ?? '',
    packBaseQty: String(top?.baseQty ?? 1),
    innerQty: inner ? String(inner.baseQty) : '',
    innerName: inner?.name ?? 'strip',
    topName: cap(top?.name ?? 'Pack'),
    // One level only (a bottle of 100 ml): sold as it comes. Several levels: units are sold singly.
    splittable: levels.length > 1,
  };
}

export function formFillFromNda(entry: NdaEntry, packIndex = 0): NdaFormFill {
  const seed = entry.genericId ? SEED_GENERICS.find((g) => g.id === entry.genericId) : undefined;
  const pack = entry.packs[packIndex] ?? entry.packs[0];
  return {
    brandName: entry.brand,
    genericId: seed ? seed.id : entry.generic ? ndaGenericId(entry.generic) : '',
    newGeneric:
      !seed && entry.generic ? { id: ndaGenericId(entry.generic), innName: entry.generic } : null,
    strengthValue: entry.strengthValue ?? '',
    strengthUnit: entry.strengthUnit ?? (entry.strengthValue ? '' : 'mg'),
    dosageForm: entry.form,
    regClass: seed ? seed.defaultRegClass : null,
    manufacturer: entry.manufacturer ?? '',
    ndaRegNo: entry.nda,
    pack: pack ? packFieldsFrom(pack) : null,
  };
}

export interface UnitBuildInput {
  /** The form's code (decides the default base unit name and whether units can be split). */
  dosageForm: string;
  pack: PackFields;
  /** Price of the biggest pack, whole UGX. */
  packPriceUgx: number;
  barcode: string | null;
}

function titleUnit(name: string, content: string): string {
  return `${cap(name)}${content ? ` (${content})` : ''}`;
}

/**
 * The unit levels for the form's pack fields. Base unit first. A unit that is not split (a bottle)
 * is one level carrying the price and the barcode; a splittable one has the base unit, an optional
 * strip or blister, and the pack, each priced pro rata in whole UGX (half up).
 */
export function buildUnits(input: UnitBuildInput): QuickAddProductInput['units'] {
  const form = DOSAGE_FORMS.find((f) => f.code === input.dosageForm) ?? DOSAGE_FORMS[0];
  const baseName = input.pack.baseUnitName.trim() || form?.defaultBaseUnitName || 'unit';
  const splittable = input.pack.splittable ?? form?.defaultSplittable ?? true;
  const price = input.packPriceUgx;
  if (!splittable) {
    return [
      {
        level: baseName,
        name: titleUnit(baseName, input.pack.content),
        baseQty: 1,
        sellPriceUgx: price,
        barcode: input.barcode,
        splittable: false,
      },
    ];
  }
  const packQty = Number(input.pack.packBaseQty);
  const innerQty = input.pack.innerQty.trim() === '' ? 0 : Number(input.pack.innerQty);
  const units: Array<QuickAddProductInput['units'][number]> = [
    {
      level: baseName,
      name: titleUnit(baseName, input.pack.content),
      baseQty: 1,
      sellPriceUgx: divRoundHalfUpUgx(ugx(price), packQty) as number,
      splittable: true,
    },
  ];
  const innerOk =
    Number.isSafeInteger(innerQty) &&
    innerQty > 1 &&
    innerQty < packQty &&
    packQty % innerQty === 0;
  if (innerOk) {
    const innerName = input.pack.innerName.trim() || 'strip';
    units.push({
      level: innerName,
      name: `${cap(innerName)} (${String(innerQty)})`,
      baseQty: innerQty,
      sellPriceUgx: divRoundHalfUpUgx(ugx(price * innerQty), packQty) as number,
      splittable: true,
    });
  }
  units.push({
    level: 'pack',
    name: `${input.pack.topName.trim() || 'Pack'} (${String(packQty)})`,
    baseQty: packQty,
    sellPriceUgx: price,
    barcode: input.barcode,
    splittable: true,
  });
  return units;
}

/** The unit level a barcode on the pack belongs to. */
export function barcodeUnitLevel(units: QuickAddProductInput['units']): string {
  const withBarcode = units.find((u) => u.barcode);
  return withBarcode?.level ?? units[units.length - 1]?.level ?? 'pack';
}
