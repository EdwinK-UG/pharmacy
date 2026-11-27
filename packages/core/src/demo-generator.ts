import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { DOSAGE_FORMS, SEED_GENERICS, SEED_LOCATIONS } from './catalogue-seeds.js';
import { toKampalaIsoDate } from './fefo.js';
import { computeOpHash, GENESIS_HASH } from './hash-chain.js';
import { HlcClock } from './hlc.js';
import { validateOpPayload, type LedgerOpPayloadMap, type LedgerOpType, type Op } from './ops.js';
import { applyOpToProjections } from './projections.js';
import { generateUlid } from './ulid.js';

export interface DemoGeneratorOptions {
  /** Number of products to generate (default: 2000 per HANDOFF §3 M04). */
  productCount?: number;
  /** Number of calendar days of sales history to generate (default: 730 = 2 years). */
  daysOfSales?: number;
  /** Average sales per day (default: 5 -> ~3,650 sales over 2 years). */
  salesPerDay?: number;
  /** Deterministic PRNG seed (default: 20260418). */
  seed?: number;
  /** End date anchor in ms (default: 2026-11-27T12:00:00Z). */
  endTimestampMs?: number;
  tenantId?: string;
  branchId?: string;
  deviceId?: string;
  actorUserId?: string;
  /** Ops committed per SQLite transaction batch (default: 500). */
  batchCommitSize?: number;
}

export interface DemoGenerationSummary {
  generics: number;
  locations: number;
  suppliers: number;
  products: number;
  productUnits: number;
  barcodes: number;
  batches: number;
  sales: number;
  totalOps: number;
  elapsedMs: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ean13WithCheckDigit(twelveDigits: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const d = Number(twelveDigits[i] ?? '0');
    sum += i % 2 === 0 ? d : d * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return `${twelveDigits}${String(check)}`;
}

function addDaysIsoDate(baseMs: number, deltaDays: number): string {
  return toKampalaIsoDate(baseMs + deltaDays * 86_400_000);
}

const DEMO_SUPPLIERS: ReadonlyArray<{
  id: string;
  name: string;
  phone: string;
  address: string;
  returnPolicyMonths: number;
}> = [
  {
    id: 'sup-demo-01',
    name: 'Central Uganda Pharma Distributors (Demo)',
    phone: '+256-414-000101',
    address: 'Industrial Area, Kampala',
    returnPolicyMonths: 6,
  },
  {
    id: 'sup-demo-02',
    name: 'Lake Victoria Medical Supplies (Demo)',
    phone: '+256-414-000102',
    address: 'Ntinda, Kampala',
    returnPolicyMonths: 6,
  },
  {
    id: 'sup-demo-03',
    name: 'East African Generics Wholesale (Demo)',
    phone: '+256-414-000103',
    address: 'Namanve, Wakiso',
    returnPolicyMonths: 3,
  },
  {
    id: 'sup-demo-04',
    name: 'Nile Healthcare Logistics (Demo)',
    phone: '+256-414-000104',
    address: 'Luzira, Kampala',
    returnPolicyMonths: 6,
  },
  {
    id: 'sup-demo-05',
    name: 'Rwenzori Essential Medicines (Demo)',
    phone: '+256-414-000105',
    address: 'Mengo, Kampala',
    returnPolicyMonths: 4,
  },
  {
    id: 'sup-demo-06',
    name: 'Savannah Cold Chain Pharma (Demo)',
    phone: '+256-414-000106',
    address: 'Bugolobi, Kampala',
    returnPolicyMonths: 3,
  },
];

const BRAND_PREFIXES = [
  'Kampa',
  'Med',
  'Vita',
  'Bio',
  'Afri',
  'Nile',
  'Cure',
  'Heal',
  'Opti',
  'Zed',
  'Pro',
  'Nova',
  'Apex',
  'Uni',
  'Reli',
  'Safe',
  'Prime',
  'Care',
  'Flex',
  'Maxi',
] as const;

const MANUFACTURERS = [
  'Kampala Pharma Labs (Demo)',
  'East Africa Medics (Demo)',
  'CiplaQCIL Demo',
  'Cosmos Demo Ltd',
  'Rene Demo Industries',
  'Abacus Demo Pharma',
] as const;

const STRENGTH_PRESETS = [
  { value: '500', unit: 'mg' },
  { value: '250', unit: 'mg' },
  { value: '100', unit: 'mg' },
  { value: '50', unit: 'mg' },
  { value: '20', unit: 'mg' },
  { value: '10', unit: 'mg' },
  { value: '400', unit: 'mg' },
  { value: '125', unit: 'mg/5ml' },
  { value: '200', unit: 'mg/5ml' },
  { value: '1', unit: 'g' },
] as const;

const PAYMENT_METHODS = ['cash', 'cash', 'cash', 'momo_mtn', 'momo_airtel', 'card'] as const;

interface ActiveBatchTracker {
  batchId: string;
  productId: string;
  expiryDate: string;
  costBaseUgx: number;
  sellPriceUnitUgx: number;
  unitLevel: string;
  unitBaseQty: number;
  remainingBase: number;
}

/**
 * Generates a deterministic, hash-chain-valid demo ledger with 2,000 products and 2 years
 * of sales history (HANDOFF §3 M04). Every row is emitted as a real Op and projected through
 * applyOpToProjections so `verifyLedgerIntegrity` and `rebuildProjections` succeed.
 */
export async function generateDemoCatalogueAndSales(
  db: Kysely<LedgerDatabase>,
  options: DemoGeneratorOptions = {},
): Promise<DemoGenerationSummary> {
  const t0 = performance.now();
  const productCount = options.productCount ?? 2000;
  const daysOfSales = options.daysOfSales ?? 730;
  const salesPerDay = options.salesPerDay ?? 5;
  const seed = options.seed ?? 20260418;
  const endTimestampMs = options.endTimestampMs ?? Date.parse('2026-11-27T12:00:00.000Z');
  const startTimestampMs = endTimestampMs - daysOfSales * 86_400_000;
  const tenantId = options.tenantId ?? 'ten-demo';
  const branchId = options.branchId ?? 'br-main';
  const deviceId = options.deviceId ?? 'dev-demo-01';
  const actorUserId = options.actorUserId ?? 'usr-demo-admin';
  const batchCommitSize = options.batchCommitSize ?? 500;

  const rand = mulberry32(seed);
  const clock = new HlcClock(deviceId);

  const lastRow = await db
    .selectFrom('ops')
    .select(['seq', 'hash', 'hlc'])
    .where('device_id', '=', deviceId)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();

  let seq = lastRow?.seq ?? 0;
  let prevHash = lastRow?.hash ?? GENESIS_HASH;
  if (lastRow?.hlc) {
    clock.seed(lastRow.hlc);
  }

  let pendingOps: Op[] = [];
  let totalOps = 0;

  async function flush(): Promise<void> {
    if (pendingOps.length === 0) return;
    const chunk = pendingOps;
    pendingOps = [];
    await db.transaction().execute(async (trx) => {
      for (const op of chunk) {
        await trx
          .insertInto('ops')
          .values({
            id: op.id,
            tenant_id: op.tenantId,
            branch_id: op.branchId,
            device_id: op.deviceId,
            seq: op.seq,
            hlc: op.hlc,
            actor_user_id: op.actorUserId,
            approver_user_id: op.approverUserId ?? null,
            type: op.type,
            payload: JSON.stringify(op.payload),
            schema_version: op.schemaVersion,
            prev_hash: op.prevHash,
            hash: op.hash,
          })
          .execute();
        await applyOpToProjections(trx, op);
      }
    });
  }

  async function emit<T extends LedgerOpType>(
    type: T,
    payload: LedgerOpPayloadMap[T],
    nowMs: number,
  ): Promise<void> {
    const validatedPayload = validateOpPayload(type, payload);
    seq += 1;
    const id = generateUlid(nowMs);
    const hlc = clock.tick(nowMs);
    const hash = await computeOpHash({
      id,
      tenantId,
      branchId,
      deviceId,
      seq,
      hlc,
      actorUserId,
      approverUserId: null,
      type,
      payload: validatedPayload,
      schemaVersion: 1,
      prevHash,
    });
    const op: Op<T> = {
      id,
      tenantId,
      branchId,
      deviceId,
      seq,
      hlc,
      actorUserId,
      approverUserId: null,
      type,
      payload: validatedPayload,
      schemaVersion: 1,
      prevHash,
      hash,
    };
    prevHash = hash;
    totalOps += 1;
    pendingOps.push(op);
    if (pendingOps.length >= batchCommitSize) {
      await flush();
    }
  }

  let setupNow = startTimestampMs - 86_400_000;

  // 1. Seed generics
  for (const gen of SEED_GENERICS) {
    await emit(
      'generic.upserted',
      {
        genericId: gen.id,
        fields: { innName: gen.innName, synonyms: [...gen.synonyms] },
      },
      setupNow++,
    );
  }

  // 2. Seed locations
  for (const loc of SEED_LOCATIONS) {
    await emit(
      'location.upserted',
      {
        locationId: loc.id,
        fields: { branchId, code: loc.code, name: loc.name, kind: loc.kind, active: true },
      },
      setupNow++,
    );
  }

  // 3. Seed demo suppliers (TIN intentionally null — optional in Uganda pilot)
  for (const sup of DEMO_SUPPLIERS) {
    await emit(
      'supplier.upserted',
      {
        supplierId: sup.id,
        fields: {
          name: sup.name,
          tin: null,
          phone: sup.phone,
          address: sup.address,
          returnPolicyMonths: sup.returnPolicyMonths,
          active: true,
        },
      },
      setupNow++,
    );
  }

  // 4. Generate products, units, barcodes, and opening stock batches
  let productUnitsCount = 0;
  let barcodesCount = 0;
  let batchesCount = 0;
  const activeBatches: ActiveBatchTracker[] = [];

  for (let i = 0; i < productCount; i++) {
    const gen = SEED_GENERICS[i % SEED_GENERICS.length];
    const form = DOSAGE_FORMS[i % DOSAGE_FORMS.length];
    const strength = STRENGTH_PRESETS[Math.floor(rand() * STRENGTH_PRESETS.length)];
    const prefix = BRAND_PREFIXES[i % BRAND_PREFIXES.length];
    const mfr = MANUFACTURERS[i % MANUFACTURERS.length];
    const sup = DEMO_SUPPLIERS[i % DEMO_SUPPLIERS.length];
    if (!gen || !form || !strength || !prefix || !mfr || !sup) continue;

    const productId = `prod-demo-${String(i + 1).padStart(4, '0')}`;
    const variantNo = Math.floor(i / SEED_GENERICS.length) + 1;
    const brandName = `${prefix}${gen.innName.split(' ')[0] ?? 'Med'} ${String(variantNo)}`;
    const locationId = gen.coldChain
      ? 'loc-fridge-01'
      : gen.defaultRegClass === 'Controlled'
        ? 'loc-ctrl-01'
        : (SEED_LOCATIONS[i % 4]?.id ?? 'loc-disp-a1');

    await emit(
      'product.upserted',
      {
        productId,
        fields: {
          genericId: gen.id,
          brandName,
          strengthValue: strength.value,
          strengthUnit: strength.unit,
          dosageForm: form.code,
          manufacturer: mfr,
          ndaRegNo: `NDA/DEMO/${String(10000 + i)}`,
          regClass: gen.defaultRegClass,
          isControlled: gen.defaultRegClass === 'Controlled',
          coldChain: Boolean(gen.coldChain),
          therapeuticClass: gen.therapeuticClass,
          active: true,
        },
      },
      setupNow++,
    );

    // Base cost in integer UGX (e.g., 50–1,500 UGX per base unit, rounded to 50)
    const costBaseUgx = (1 + Math.floor(rand() * 30)) * 50;
    const retailBaseUgx = Math.ceil((costBaseUgx * 135) / 100 / 50) * 50;
    const ean = ean13WithCheckDigit(`616000${String(i + 1).padStart(6, '0')}`);

    if (form.defaultSplittable) {
      // 3-tier unit hierarchy: box(100) -> strip(10) -> base(1)
      await emit(
        'product_unit.upserted',
        {
          productId,
          level: form.defaultBaseUnitName,
          name: form.defaultBaseUnitName,
          baseQty: 1,
          sellPriceUgx: retailBaseUgx,
          barcode: null,
          splittable: true,
        },
        setupNow++,
      );
      await emit(
        'product_unit.upserted',
        {
          productId,
          level: 'strip',
          name: 'Strip (10)',
          baseQty: 10,
          sellPriceUgx: retailBaseUgx * 10,
          barcode: null,
          splittable: true,
        },
        setupNow++,
      );
      await emit(
        'product_unit.upserted',
        {
          productId,
          level: 'box',
          name: 'Box (10x10)',
          baseQty: 100,
          sellPriceUgx: Math.floor((retailBaseUgx * 100 * 95) / 100 / 50) * 50,
          barcode: ean,
          splittable: true,
        },
        setupNow++,
      );
      productUnitsCount += 3;

      await emit(
        'product_barcode.upserted',
        {
          barcodeId: `bc-demo-${String(i + 1).padStart(4, '0')}`,
          productId,
          code: ean,
          symbology: 'EAN13',
          unitLevel: 'box',
        },
        setupNow++,
      );
      barcodesCount += 1;
    } else {
      // Non-splittable unit (e.g., bottle/tube/vial/inhaler)
      await emit(
        'product_unit.upserted',
        {
          productId,
          level: form.defaultBaseUnitName,
          name: form.defaultBaseUnitName,
          baseQty: 1,
          sellPriceUgx: retailBaseUgx * 10,
          barcode: ean,
          splittable: false,
        },
        setupNow++,
      );
      productUnitsCount += 1;

      await emit(
        'product_barcode.upserted',
        {
          barcodeId: `bc-demo-${String(i + 1).padStart(4, '0')}`,
          productId,
          code: ean,
          symbology: 'EAN13',
          unitLevel: form.defaultBaseUnitName,
        },
        setupNow++,
      );
      barcodesCount += 1;
    }

    // Receive an initial batch with long shelf-life (valid throughout the 2-year simulation + beyond)
    const batchId = `batch-demo-${String(i + 1).padStart(4, '0')}-a`;
    const expiryDate = addDaysIsoDate(endTimestampMs, 120 + Math.floor(rand() * 540));
    const initialQtyBase = form.defaultSplittable ? 500 : 120;

    await emit(
      'batch.received',
      {
        batchId,
        productId,
        batchNo: `B${String(2025 + (i % 2))}${String(i + 1).padStart(4, '0')}`,
        expiryDate,
        gtin: ean,
        supplierId: sup.id,
        costPerBaseUnit: costBaseUgx,
        receivedAt: new Date(startTimestampMs - 3_600_000).toISOString(),
        locationId,
        qtyBase: initialQtyBase,
        movementId: `mov-rcv-demo-${String(i + 1).padStart(4, '0')}`,
        refType: 'grn',
        refId: `GRN-DEMO-${String((i % 20) + 1).padStart(3, '0')}`,
      },
      setupNow++,
    );
    batchesCount += 1;

    activeBatches.push({
      batchId,
      productId,
      expiryDate,
      costBaseUgx,
      sellPriceUnitUgx: form.defaultSplittable ? retailBaseUgx * 10 : retailBaseUgx * 10,
      unitLevel: form.defaultSplittable ? 'strip' : form.defaultBaseUnitName,
      unitBaseQty: form.defaultSplittable ? 10 : 1,
      remainingBase: initialQtyBase,
    });
  }

  // 5. Generate 2 years of realistic daily sales
  let salesCount = 0;
  for (let day = 0; day < daysOfSales; day++) {
    const dayBaseMs = startTimestampMs + day * 86_400_000;
    // Slight weekday/weekend variation around salesPerDay
    const countToday = Math.max(1, salesPerDay + (day % 3 === 0 ? 1 : day % 7 === 6 ? -1 : 0));

    for (let s = 0; s < countToday; s++) {
      const saleNowMs = dayBaseMs + 28_800_000 + Math.floor(rand() * 36_000_000); // 08:00–18:00
      const createdAt = new Date(saleNowMs).toISOString();
      const lineCount = 1 + Math.floor(rand() * 3); // 1–3 items per basket
      const lines: LedgerOpPayloadMap['sale.completed']['lines'] = [];
      let subtotalUgx = 0;

      for (let l = 0; l < lineCount; l++) {
        const candidate = activeBatches[Math.floor(rand() * activeBatches.length)];
        if (!candidate || candidate.remainingBase < candidate.unitBaseQty) continue;

        const qty = 1 + Math.floor(rand() * 2);
        const qtyBase = qty * candidate.unitBaseQty;
        if (candidate.remainingBase < qtyBase) continue;

        candidate.remainingBase -= qtyBase;
        const lineTotal = qty * candidate.sellPriceUnitUgx;
        subtotalUgx += lineTotal;

        lines.push({
          lineId: `sl-demo-${String(salesCount + 1).padStart(6, '0')}-${String(l + 1)}`,
          productId: candidate.productId,
          batchId: candidate.batchId,
          movementId: `mov-sale-demo-${String(salesCount + 1).padStart(6, '0')}-${String(l + 1)}`,
          unitLevel: candidate.unitLevel,
          qty,
          qtyBase,
          unitPriceUgx: candidate.sellPriceUnitUgx,
          discountUgx: 0,
          costBaseUgx: candidate.costBaseUgx,
        });
      }

      if (lines.length === 0) continue;
      salesCount += 1;
      const saleId = `sale-demo-${String(salesCount).padStart(6, '0')}`;
      const method = PAYMENT_METHODS[Math.floor(rand() * PAYMENT_METHODS.length)] ?? 'cash';

      await emit(
        'sale.completed',
        {
          saleId,
          number: `RCP-DEMO-${String(salesCount).padStart(6, '0')}`,
          channel: 'retail',
          cashierId: actorUserId,
          subtotalUgx,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: subtotalUgx,
          roundingUgx: 0,
          createdAt,
          lines,
          payments: [
            {
              paymentId: `pay-demo-${String(salesCount).padStart(6, '0')}`,
              method,
              amountUgx: subtotalUgx,
            },
          ],
        },
        saleNowMs,
      );
    }
  }

  await flush();

  return {
    generics: SEED_GENERICS.length,
    locations: SEED_LOCATIONS.length,
    suppliers: DEMO_SUPPLIERS.length,
    products: productCount,
    productUnits: productUnitsCount,
    barcodes: barcodesCount,
    batches: batchesCount,
    sales: salesCount,
    totalOps,
    elapsedMs: Math.round(performance.now() - t0),
  };
}
