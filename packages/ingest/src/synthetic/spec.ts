import type { TruthInvoice, TruthLine } from '../eval/truth.js';

/**
 * Synthetic invoices for the reader evaluation: invented suppliers and trade names, no real
 * invoice, patient or pharmacy data. Two layouts modelled on the pilot pharmacy's two suppliers
 * (the real ones are PRIVATE and never enter git):
 *
 *  - layout "A": "Tax Invoice", dot-matrix A4, columns Sr.No | Description of Goods | Quantity |
 *    Batch | Expiry (dd-Mon-yy) | Rate | Amount | Tax, several pages, ballpoint ticks and
 *    strike-throughs across the batch column;
 *  - layout "B": Tally-style computer invoice, columns SI No | Description of Goods | Quantity |
 *    Rate | per | Amount, no batch or expiry.
 */

export type SyntheticLayout = 'A' | 'B';

export interface SyntheticProduct {
  id: string;
  /** As printed on the invoice. */
  description: string;
  brand: string;
  generic: string;
  strength: string;
  form: string;
  /** Price band in UGX. */
  rate: [number, number];
}

export const SYNTHETIC_PRODUCTS: SyntheticProduct[] = [
  {
    id: 'syn-001',
    description: 'ZEDOCEF 250 TABS',
    brand: 'Zedocef',
    generic: 'Cefuroxime',
    strength: '250mg',
    form: 'tablet',
    rate: [18000, 26000],
  },
  {
    id: 'syn-002',
    description: 'AMOXIMAX 500 CAPS',
    brand: 'Amoximax',
    generic: 'Amoxicillin',
    strength: '500mg',
    form: 'capsule',
    rate: [9000, 15000],
  },
  {
    id: 'syn-003',
    description: 'PARAFAST TABS',
    brand: 'Parafast',
    generic: 'Paracetamol',
    strength: '500mg',
    form: 'tablet',
    rate: [2500, 4500],
  },
  {
    id: 'syn-004',
    description: 'COFLYN SYRUP',
    brand: 'Coflyn',
    generic: 'Cough syrup',
    strength: '100ml',
    form: 'syrup',
    rate: [3500, 6000],
  },
  {
    id: 'syn-005',
    description: 'NOVAGYL 400 TABS',
    brand: 'Novagyl',
    generic: 'Metronidazole',
    strength: '400mg',
    form: 'tablet',
    rate: [3000, 5200],
  },
  {
    id: 'syn-006',
    description: 'MALARIX DS TABS',
    brand: 'Malarix DS',
    generic: 'Artemether/Lumefantrine',
    strength: '80/480mg',
    form: 'tablet',
    rate: [6500, 9500],
  },
  {
    id: 'syn-007',
    description: 'VITAGLOW SYRUP',
    brand: 'Vitaglow',
    generic: 'Multivitamin',
    strength: '200ml',
    form: 'syrup',
    rate: [4500, 7500],
  },
  {
    id: 'syn-008',
    description: 'ORALYTE SACHETS',
    brand: 'Oralyte',
    generic: 'ORS',
    strength: '20.5g',
    form: 'sachet',
    rate: [11000, 16000],
  },
  {
    id: 'syn-009',
    description: 'BETAFLAM GEL',
    brand: 'Betaflam',
    generic: 'Diclofenac',
    strength: '30g',
    form: 'gel',
    rate: [2800, 4800],
  },
  {
    id: 'syn-010',
    description: 'DOLOSTOP 50 TABS',
    brand: 'Dolostop',
    generic: 'Diclofenac',
    strength: '50mg',
    form: 'tablet',
    rate: [5500, 8500],
  },
  {
    id: 'syn-011',
    description: 'CIPROLEX 500 TABS',
    brand: 'Ciprolex',
    generic: 'Ciprofloxacin',
    strength: '500mg',
    form: 'tablet',
    rate: [8000, 12500],
  },
  {
    id: 'syn-012',
    description: 'AZIROX 250 CAPS',
    brand: 'Azirox',
    generic: 'Azithromycin',
    strength: '250mg',
    form: 'capsule',
    rate: [14000, 21000],
  },
  {
    id: 'syn-013',
    description: 'FLUNEX CAPS',
    brand: 'Flunex',
    generic: 'Cold and flu',
    strength: '',
    form: 'capsule',
    rate: [3000, 5000],
  },
  {
    id: 'syn-014',
    description: 'GASTROCALM SUSP',
    brand: 'Gastrocalm',
    generic: 'Antacid',
    strength: '200ml',
    form: 'suspension',
    rate: [3800, 6200],
  },
  {
    id: 'syn-015',
    description: 'SALBUVENT INHALER',
    brand: 'Salbuvent',
    generic: 'Salbutamol',
    strength: '100mcg',
    form: 'inhaler',
    rate: [9000, 13000],
  },
  {
    id: 'syn-016',
    description: 'LYNZOLID 600 TABS',
    brand: 'Lynzolid',
    generic: 'Linezolid',
    strength: '600mg',
    form: 'tablet',
    rate: [28000, 42000],
  },
  {
    id: 'syn-017',
    description: 'ZINCOVIT DROPS',
    brand: 'Zincovit',
    generic: 'Zinc',
    strength: '15ml',
    form: 'drops',
    rate: [2200, 3800],
  },
  {
    id: 'syn-018',
    description: 'IBUFLEX 400 TABS',
    brand: 'Ibuflex',
    generic: 'Ibuprofen',
    strength: '400mg',
    form: 'tablet',
    rate: [3200, 5600],
  },
  {
    id: 'syn-019',
    description: 'CETRIZON 10 TABS',
    brand: 'Cetrizon',
    generic: 'Cetirizine',
    strength: '10mg',
    form: 'tablet',
    rate: [1800, 3200],
  },
  {
    id: 'syn-020',
    description: 'OMEZOL 20 CAPS',
    brand: 'Omezol',
    generic: 'Omeprazole',
    strength: '20mg',
    form: 'capsule',
    rate: [4500, 7500],
  },
  {
    id: 'syn-021',
    description: 'PEDIAGEL NAPPY CREAM',
    brand: 'Pediagel',
    generic: 'Zinc oxide',
    strength: '50g',
    form: 'cream',
    rate: [5200, 8200],
  },
  {
    id: 'syn-022',
    description: 'FERROMAX TABS',
    brand: 'Ferromax',
    generic: 'Ferrous fumarate',
    strength: '200mg',
    form: 'tablet',
    rate: [2600, 4200],
  },
  {
    id: 'syn-023',
    description: 'GLUCOSTAT 500 TABS',
    brand: 'Glucostat',
    generic: 'Metformin',
    strength: '500mg',
    form: 'tablet',
    rate: [4200, 7000],
  },
  {
    id: 'syn-024',
    description: 'RESPIRON SYRUP',
    brand: 'Respiron',
    generic: 'Expectorant',
    strength: '100ml',
    form: 'syrup',
    rate: [3600, 5800],
  },
];

/** Catalogue entries that are NOT on any synthetic invoice (they only make matching harder). */
export const SYNTHETIC_DISTRACTORS: Array<
  Pick<SyntheticProduct, 'id' | 'brand' | 'generic' | 'strength' | 'form'>
> = [
  { id: 'syn-d01', brand: 'Zedocef', generic: 'Cefuroxime', strength: '500mg', form: 'tablet' },
  { id: 'syn-d02', brand: 'Amoximax', generic: 'Amoxicillin', strength: '250mg', form: 'capsule' },
  {
    id: 'syn-d03',
    brand: 'Parafast',
    generic: 'Paracetamol',
    strength: '120mg/5ml',
    form: 'syrup',
  },
  { id: 'syn-d04', brand: 'Novagyl', generic: 'Metronidazole', strength: '200mg', form: 'tablet' },
  { id: 'syn-d05', brand: 'Coflex', generic: 'Cough syrup', strength: '100ml', form: 'syrup' },
  { id: 'syn-d06', brand: 'Malaril', generic: 'Artesunate', strength: '50mg', form: 'tablet' },
  { id: 'syn-d07', brand: 'Betadol', generic: 'Diclofenac', strength: '50mg', form: 'tablet' },
  { id: 'syn-d08', brand: 'Vitaplex', generic: 'Multivitamin', strength: '100ml', form: 'syrup' },
];

export interface SyntheticRow {
  serial: number;
  product: SyntheticProduct;
  /** As printed (the product description, longer when the invoice has wide descriptions). */
  description: string;
  qty: number;
  /** "5 Pkt" (layout A) or "10 Nos" (layout B). */
  qtyText: string;
  unit: string;
  batch: string;
  /** As printed: "30-Sep-27" (A). */
  expiryRaw: string;
  expiryYm: string;
  rate: number;
  amount: number;
  /** Pen mark over this row (layout A only). */
  pen: 'none' | 'tick' | 'strike_batch' | 'tick_and_strike';
  penColour: 'blue' | 'black' | 'violet';
}

export interface SyntheticPage {
  rows: SyntheticRow[];
  /** Print the column header on this page (layout A continuation pages may omit it). */
  header: boolean;
}

export interface SyntheticInvoiceSpec {
  id: string;
  layout: SyntheticLayout;
  supplierName: string;
  address: string;
  invoiceNo: string;
  /** ISO date of the invoice. */
  invoiceDate: string;
  pages: SyntheticPage[];
  /** The description column header sits to the right of where the descriptions start. */
  wideDescription?: boolean;
  grandTotal: number;
  /** How the page is photographed. */
  photo: {
    rotationDeg: number;
    skew: number;
    folder: boolean;
    seed: number;
    /** The photo is stored turned this many quarter turns clockwise (0 = upright). */
    quarterTurns?: number;
    /** The upright photo sits on a wider (landscape) background, as when a phone is held sideways. */
    landscapeCanvas?: boolean;
    /** The photo is stored this many times larger (a 12 MP phone photo): exercises the OCR size cap. */
    outputScale?: number;
  };
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export const SYNTHETIC_SUPPLIERS: Record<SyntheticLayout, { name: string; address: string }> = {
  A: {
    name: 'NILE VALLEY PHARMA DISTRIBUTORS LTD',
    address: 'Plot 12, Industrial Area, Kampala - TEL 0700 000 111',
  },
  B: {
    name: 'LAKESIDE MEDICAL SUPPLIES',
    address: 'Block 4, Market Street, Jinja - TEL 0700 000 222',
  },
};

interface PlanItem {
  /** Descriptions run longer than their header and start left of it (layout A). */
  wideDescription?: boolean;
  layout: SyntheticLayout;
  rowsPerPage: number[];
  headerOnContinuation: boolean;
  photo: SyntheticInvoiceSpec['photo'];
  pen: boolean;
}

/** The fixed plan of the checked-in set: 9 invoices of layout A and 8 of layout B; six are stored sideways or upside down, one is an upright page on a landscape canvas. */
export const SYNTHETIC_PLAN: PlanItem[] = [
  {
    layout: 'A',
    rowsPerPage: [16],
    headerOnContinuation: true,
    photo: { rotationDeg: 3.5, skew: 0.05, folder: true, seed: 11 },
    pen: true,
  },
  {
    layout: 'A',
    rowsPerPage: [17, 6],
    headerOnContinuation: true,
    photo: { rotationDeg: -2.5, skew: 0.07, folder: true, seed: 12 },
    pen: true,
  },
  {
    layout: 'A',
    rowsPerPage: [14, 9],
    headerOnContinuation: false,
    photo: { rotationDeg: 1.5, skew: 0.04, folder: true, seed: 13 },
    pen: true,
  },
  {
    layout: 'A',
    rowsPerPage: [14],
    headerOnContinuation: true,
    photo: { rotationDeg: 0, skew: 0, folder: false, seed: 14 },
    pen: false,
  },
  {
    layout: 'B',
    rowsPerPage: [12],
    headerOnContinuation: true,
    photo: { rotationDeg: 2, skew: 0.04, folder: true, seed: 21 },
    pen: false,
  },
  {
    layout: 'B',
    rowsPerPage: [18],
    headerOnContinuation: true,
    photo: { rotationDeg: -3, skew: 0.06, folder: true, seed: 22 },
    pen: false,
  },
  {
    layout: 'B',
    rowsPerPage: [10, 8],
    headerOnContinuation: true,
    photo: { rotationDeg: 1, skew: 0.03, folder: true, seed: 23 },
    pen: false,
  },
  {
    layout: 'B',
    rowsPerPage: [14],
    headerOnContinuation: true,
    photo: { rotationDeg: 0, skew: 0, folder: false, seed: 24 },
    pen: false,
  },
  {
    layout: 'A',
    rowsPerPage: [12],
    headerOnContinuation: true,
    photo: { rotationDeg: 2, skew: 0.04, folder: true, seed: 31, quarterTurns: 1 },
    pen: true,
  },
  {
    layout: 'B',
    rowsPerPage: [10],
    headerOnContinuation: true,
    photo: { rotationDeg: -2, skew: 0.04, folder: true, seed: 32, quarterTurns: 3 },
    pen: false,
  },
  {
    layout: 'A',
    rowsPerPage: [11],
    headerOnContinuation: true,
    photo: { rotationDeg: 1.5, skew: 0.03, folder: true, seed: 33, quarterTurns: 2 },
    pen: true,
  },
  {
    layout: 'A',
    rowsPerPage: [10],
    headerOnContinuation: true,
    photo: { rotationDeg: 0, skew: 0, folder: false, seed: 34, quarterTurns: 1 },
    pen: false,
  },
  {
    layout: 'B',
    rowsPerPage: [12],
    headerOnContinuation: true,
    photo: { rotationDeg: 1, skew: 0.03, folder: true, seed: 35, landscapeCanvas: true },
    pen: false,
  },
  {
    layout: 'A',
    rowsPerPage: [12],
    headerOnContinuation: true,
    wideDescription: true,
    photo: { rotationDeg: 1, skew: 0.02, folder: true, seed: 36 },
    pen: true,
  },
  {
    layout: 'B',
    rowsPerPage: [12],
    headerOnContinuation: true,
    photo: { rotationDeg: 2.2, skew: 0, folder: true, seed: 37, quarterTurns: 1 },
    pen: false,
  },
  {
    layout: 'B',
    rowsPerPage: [10],
    headerOnContinuation: true,
    photo: { rotationDeg: 1, skew: 0.03, folder: true, seed: 38, outputScale: 1.7 },
    pen: false,
  },
  {
    layout: 'A',
    rowsPerPage: [14],
    headerOnContinuation: true,
    wideDescription: true,
    // Drift across the table (descriptions far left, amounts at the right) is about one row pitch.
    photo: { rotationDeg: 2.9, skew: 0, folder: true, seed: 39, quarterTurns: 1 },
    pen: false,
  },
];

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

function makeBatch(rnd: () => number): string {
  const letters = 'ABCDEFGHKLMNPRSTUVWXYZ';
  const l = (): string => letters[Math.floor(rnd() * letters.length)] ?? 'A';
  const style = Math.floor(rnd() * 3);
  if (style === 0)
    return `${l()}${l()}${pad(20 + Math.floor(rnd() * 6))}${pad(Math.floor(rnd() * 99), 3)}`;
  if (style === 1) return `${l()}${String(240000 + Math.floor(rnd() * 99999))}`;
  return `${l()}${l()}${String(1000 + Math.floor(rnd() * 8999))}${l()}`;
}

export function buildSyntheticInvoices(seed = 2026): SyntheticInvoiceSpec[] {
  const specs: SyntheticInvoiceSpec[] = [];
  SYNTHETIC_PLAN.forEach((plan, idx) => {
    const rnd = mulberry32(seed * 100 + idx);
    const sup = SYNTHETIC_SUPPLIERS[plan.layout];
    const total = plan.rowsPerPage.reduce((a, b) => a + b, 0);
    // Distinct products within one invoice.
    const pool = [...SYNTHETIC_PRODUCTS].sort(() => rnd() - 0.5).slice(0, total);
    const month = 1 + Math.floor(rnd() * 11);
    const day = 1 + Math.floor(rnd() * 27);
    const invoiceDate = `2026-${pad(month)}-${pad(day)}`;
    let serial = 0;
    const pages: SyntheticPage[] = plan.rowsPerPage.map((n, pi) => {
      const rows: SyntheticRow[] = [];
      for (let r = 0; r < n; r++) {
        const product = pool[serial] as SyntheticProduct;
        serial++;
        const qty = 1 + Math.floor(rnd() * 24);
        const rate =
          Math.round((product.rate[0] + rnd() * (product.rate[1] - product.rate[0])) / 50) * 50;
        const em = Math.floor(rnd() * 12);
        const ey = 27 + Math.floor(rnd() * 3);
        const ed = plan.layout === 'A' ? 1 + Math.floor(rnd() * (DAYS_IN_MONTH[em] ?? 28)) : 0;
        const unit =
          plan.layout === 'A'
            ? (['Pkt', 'Box', 'Btl', 'Strp'][Math.floor(rnd() * 4)] ?? 'Pkt')
            : 'Nos';
        const roll = rnd();
        const pen: SyntheticRow['pen'] =
          !plan.pen || plan.layout !== 'A'
            ? 'none'
            : roll < 0.3
              ? 'tick'
              : roll < 0.55
                ? 'strike_batch'
                : roll < 0.7
                  ? 'tick_and_strike'
                  : 'none';
        const colourRoll = rnd();
        rows.push({
          serial,
          product,
          description: plan.wideDescription ? `${product.description} 10S` : product.description,
          qty,
          qtyText: `${String(qty)} ${unit}`,
          unit,
          batch: plan.layout === 'A' ? makeBatch(rnd) : '',
          expiryRaw: plan.layout === 'A' ? `${pad(ed)}-${MONTHS[em] ?? 'Jan'}-${pad(ey)}` : '',
          expiryYm: plan.layout === 'A' ? `20${pad(ey)}-${pad(em + 1)}` : '',
          rate,
          amount: qty * rate,
          pen,
          penColour: colourRoll < 0.7 ? 'blue' : colourRoll < 0.85 ? 'violet' : 'black',
        });
      }
      return { rows, header: pi === 0 || plan.headerOnContinuation };
    });
    const grandTotal = pages.reduce((s, p) => s + p.rows.reduce((t, r) => t + r.amount, 0), 0);
    specs.push({
      id: `syn-${plan.layout.toLowerCase()}-${pad(idx + 1)}`,
      layout: plan.layout,
      supplierName: sup.name,
      address: sup.address,
      invoiceNo:
        plan.layout === 'A'
          ? `TI/26/${String(4100 + idx * 37)}`
          : `LMS-${String(20260 + idx * 13)}`,
      invoiceDate,
      pages,
      ...(plan.wideDescription ? { wideDescription: true } : {}),
      grandTotal,
      photo: plan.photo,
    });
  });
  return specs;
}

/** The truth JSON of a spec, in the private-set format. `images` names the files the renderer writes. */
export function truthFromSpec(spec: SyntheticInvoiceSpec): TruthInvoice {
  const lines: TruthLine[] = [];
  spec.pages.forEach((page, pi) => {
    page.rows.forEach((row) => {
      const line: TruthLine = {
        description: row.description,
        pack: null,
        qty: row.qty,
        free_qty: 0,
        batch: row.batch || null,
        expiry: row.expiryYm || null,
        expiry_raw: row.expiryRaw || null,
        unit_price: row.rate,
        amount: row.amount,
        row_no: row.serial,
        page: pi + 1,
        uncertain: [],
        product_id: row.product.id,
      };
      lines.push(line);
    });
  });
  return {
    supplier: spec.supplierName,
    invoice_number: spec.invoiceNo,
    invoice_date: spec.invoiceDate,
    currency: 'UGX',
    images: spec.pages.map((_, pi) => ({
      file: `${spec.id}-p${String(pi + 1)}.jpg`,
      page: pi + 1,
      role: 'page',
    })),
    line_items: lines,
    totals: { grand_total: spec.grandTotal },
    has_batch_numbers: spec.layout === 'A',
    pen_marks: spec.pages.flatMap((p, pi) =>
      p.rows
        .filter((r) => r.pen !== 'none')
        .map((r) => ({ page: pi + 1, row_no: r.serial, kind: r.pen, colour: r.penColour })),
    ),
    layout_notes:
      spec.layout === 'A'
        ? 'Synthetic. Layout A: dot-matrix Tax Invoice, Sr.No | Description of Goods | Quantity | Batch | Expiry | Rate | Amount | Tax.'
        : 'Synthetic. Layout B: Tally-style, SI No | Description of Goods | Quantity | Rate | per | Amount; no batch or expiry.',
  };
}

/** The catalogue CSV for the synthetic set (id, brand_name, generic_name, strength, dosage_form). */
export function syntheticCatalogueCsv(): string {
  const rows = [
    ...SYNTHETIC_PRODUCTS.map((p) => [p.id, p.description, p.generic, p.strength, p.form]),
    ...SYNTHETIC_DISTRACTORS.map((p) => [p.id, p.brand, p.generic, p.strength, p.form]),
  ];
  return (
    ['id,brand_name,generic_name,strength,dosage_form', ...rows.map((r) => r.join(','))].join(
      '\n',
    ) + '\n'
  );
}

export function formatMoney(n: number, decimals = 0): string {
  const [int, frac] = n.toFixed(decimals).split('.');
  return `${(int ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? `.${frac}` : ''}`;
}

export function formatInvoiceDate(iso: string, style: 'dd-Mon-yyyy' | 'dd/mm/yyyy'): string {
  const [y, m, d] = iso.split('-');
  if (style === 'dd/mm/yyyy') return `${d ?? ''}/${m ?? ''}/${y ?? ''}`;
  return `${d ?? ''}-${MONTHS[Number(m) - 1] ?? 'Jan'}-${y ?? ''}`;
}
