/**
 * Negative controls for the footprints of ADR-025, automated (review #84, SHOULD 7).
 *
 * Each control weakens ONE footprint entry (an `rw` or `need` made `add`, or a key dropped) and runs
 * the conflict scenarios and a set of random seeds with that weakened table. At least one must then
 * fail: otherwise the tests could not tell the real footprint from a wrong one, and the entry is not
 * actually protected. A control that no test catches fails this file.
 */
import { describe, expect, it } from 'vitest';
import type { Op } from './ops.js';
import { opFootprint, type AccessMode, type Footprint } from './sync-order.js';
import { expectConverged, runScenario } from './sync-random.testkit.js';
import { SCENARIOS, setScenarioFootprint } from './sync-scenarios.testkit.js';

type FootprintFn = (op: Op) => Footprint | 'global';

interface Control {
  name: string;
  types: readonly string[];
  /** Which entries to weaken: key prefix and mode. */
  key: string;
  from: AccessMode;
  /** The weaker mode, or null to drop the entry. */
  to: AccessMode | null;
}

const CONTROLS: Control[] = [
  {
    name: 'delivery settles no-stock sales',
    types: ['batch.received'],
    key: 'unalloc:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'first reversal of a sale wins',
    types: ['sale.voided', 'sale.refunded'],
    key: 'reversal:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'the first sale keeps a receipt or invoice number',
    types: ['sale.completed', 'wholesale.invoice_issued'],
    key: 'salenumber:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'a reversal needs its sale',
    types: ['sale.voided', 'sale.refunded'],
    key: 'sale:',
    from: 'need',
    to: 'add',
  },
  {
    name: 'a no-stock sale line waits for a delivery',
    types: ['sale.completed'],
    key: 'unalloc:',
    from: 'add',
    to: null,
  },
  {
    // Its lifecycle and code keys are each also covered by `need product` and by the claimers'
    // own `rw`, so only dropping all of them (keeping `need product`) is a meaningful control.
    name: 'removing a product is ordered against its barcodes and lifecycle',
    types: ['product.removed'],
    key: '',
    from: 'rw',
    to: null,
  },
  {
    name: 'discontinue needs the product',
    types: ['product.discontinued', 'product.reactivated'],
    key: 'product:',
    from: 'need',
    to: 'add',
  },
  {
    name: 'a GRN averages cost over inflow',
    types: ['grn.posted'],
    key: 'inflow:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'barcode codes are first-wins',
    types: ['product_barcode.upserted'],
    key: 'barcode-codes',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'shelf codes are first-wins',
    types: ['location.upserted'],
    key: 'loccodes',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'a payment needs the invoice it pays',
    types: ['wholesale.payment_received'],
    key: 'doc:',
    from: 'need',
    to: 'add',
  },
  {
    name: 'one message per dedupe key, the first queued wins',
    types: ['outbox.queued'],
    key: 'outbox-dedupe:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'a duty end needs its start',
    types: ['duty.ended'],
    key: 'duty:',
    from: 'need',
    to: 'add',
  },
  {
    name: 'the first end of a duty wins',
    types: ['duty.ended'],
    key: 'dutyend:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'ops on one patient are ordered',
    types: ['patient.upserted'],
    key: 'patient:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'a class change is checked against the class set before it',
    types: ['product.upserted'],
    key: 'class:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'a barcode move is checked against the classes set before it',
    types: ['product_barcode.upserted'],
    key: 'classes',
    from: 'need',
    to: 'add',
  },
  {
    name: 'a price check sees the price set before it',
    types: ['product_unit.upserted'],
    key: 'unit:',
    from: 'rw',
    to: 'add',
  },
  {
    name: 'alert status moves are first-wins',
    types: ['alert.resolved', 'alert.dismissed'],
    key: 'alert:',
    from: 'rw',
    to: 'add',
  },
];

function weakened(c: Control): FootprintFn {
  return (op) => {
    const fp = opFootprint(op);
    if (fp === 'global' || !c.types.includes(op.type)) return fp;
    const out: Array<readonly [string, AccessMode]> = [];
    for (const [k, m] of fp) {
      if (k.startsWith(c.key) && m === c.from) {
        if (c.to) out.push([k, c.to]);
      } else {
        out.push([k, m]);
      }
    }
    return out;
  };
}

const RANDOM_SEEDS = Array.from({ length: 12 }, (_, i) => 1000 + i * 7919);

/** Runs every scenario and random seed with `fp`; returns how many failed. */
async function failuresWith(fp: FootprintFn): Promise<number> {
  let failed = 0;
  setScenarioFootprint(fp);
  try {
    for (const [, run] of SCENARIOS) {
      try {
        await run();
      } catch {
        failed += 1;
      }
    }
  } finally {
    setScenarioFootprint(undefined);
  }
  if (failed > 0) return failed;
  for (const seed of RANDOM_SEEDS) {
    for (const [deviceCount, profile] of [
      [3, 'mixed'],
      [3, 'skewed'],
    ] as const) {
      const { devices, snapshots } = await runScenario(
        seed,
        deviceCount,
        profile,
        async (d, ops) => {
          await d.bus.ingestRemoteOps(ops, d.clockMs, { footprint: fp });
        },
      );
      try {
        await expectConverged(seed, devices, snapshots);
      } catch {
        failed += 1;
      } finally {
        await Promise.all(devices.map((d) => d.db.destroy()));
      }
      if (failed > 0) return failed;
    }
  }
  return failed;
}

describe('footprint negative controls (ADR-025)', () => {
  it('the real footprints pass every scenario', async () => {
    expect(await failuresWith(opFootprint)).toBe(0);
  }, 300_000);

  for (const c of CONTROLS) {
    it(`weakening "${c.name}" (${c.types.join(', ')} ${c.from} ${c.key} -> ${c.to ?? 'dropped'}) is caught`, async () => {
      // The control must change something, or it tests nothing.
      expect(c.types.length).toBeGreaterThan(0);
      expect(await failuresWith(weakened(c))).toBeGreaterThan(0);
    }, 300_000);
  }
});
