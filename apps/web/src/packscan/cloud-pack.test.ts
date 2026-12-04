import type { CloudPackResponse } from '@dawa/cloud-reading';
import { describe, expect, it, vi } from 'vitest';
import { CloudReadError, readWithPolicy, type ReadPrompts } from '../reading/policy.js';
import { confidenceBand } from './pack-extract.js';
import { extractionFromCloud, readPackWithFlow } from './cloud-pack.js';
import type { PackReading } from './pack-ocr.js';

const field = (value: string | null, confidence = 0.95, uncertain = false) => ({
  value,
  confidence,
  uncertain,
});
const resp = (over: Partial<CloudPackResponse> = {}): CloudPackResponse => ({
  kind: 'pack',
  batch: field('AB12345'),
  expiry: field('2028-03'),
  mfg: field('2025-03'),
  notes: [],
  meta: {
    model: 'claude-haiku-5-5',
    latencyMs: 600,
    images: 1,
    promptVersion: 'v',
    allowance: { entitled: true },
  },
  ...over,
});
const offlineReading: PackReading = {
  lines: [],
  fields: { batch: [], expiry: [], mfg: [] },
  code: null,
  ms: 5,
};

function flow(mode: 'cloud' | 'offline', online = true) {
  const prompts: ReadPrompts = {
    offline: vi.fn(() => Promise.resolve('offline' as const)),
    upgrade: vi.fn(() => Promise.resolve('offline' as const)),
    firstUse: vi.fn(() => Promise.resolve('continue' as const)),
  };
  return {
    prompts,
    mode: () => Promise.resolve(mode),
    read: <C, O>(plan: { cloud: () => Promise<C>; offline: () => Promise<O> }) =>
      readWithPolicy<C, O>({
        mode,
        online,
        noticeSeen: true,
        markNoticeSeen: () => undefined,
        chooseOfflineForDevice: () => undefined,
        prompts,
        ...plan,
      }),
  };
}
const photo = new Blob([new Uint8Array([1])]);
const noCode = () => Promise.resolve(null);

describe('pack photo, cloud first (ADR-022)', () => {
  it('a sure cloud value is a high-band suggestion; month-only dates become the month end', () => {
    const f = extractionFromCloud(resp());
    expect(f.batch[0]).toMatchObject({ value: 'AB12345', source: 'labelled' });
    expect(confidenceBand(f.batch[0]?.confidence ?? 0)).toBe('high');
    expect(f.expiry[0]).toMatchObject({
      iso: '2028-03-31',
      month: '2028-03',
      label: '03/2028',
      hasDay: false,
    });
    expect(f.mfg[0]?.iso).toBe('2025-03-31');
  });

  it('an uncertain value is amber (low band) and a null is not suggested at all', () => {
    const f = extractionFromCloud(resp({ batch: field('X9', 0.5, true), expiry: field(null, 0) }));
    expect(confidenceBand(f.batch[0]?.confidence ?? 1)).toBe('low');
    expect(f.expiry).toEqual([]);
  });

  it('cloud reading fills suggestions, with the reader notes, and marks the source', async () => {
    const cloud = vi.fn(() =>
      Promise.resolve(resp({ notes: ['The photos disagree on the batch'] })),
    );
    const r = await readPackWithFlow(photo, flow('cloud'), { decodeCode: noCode, cloud });
    expect(r?.source).toBe('cloud');
    expect(r?.fields.batch[0]?.value).toBe('AB12345');
    expect(r?.notes).toEqual(['The photos disagree on the batch']);
    expect(cloud).toHaveBeenCalledTimes(1);
  });

  it('a complete GS1 DataMatrix is used first: nothing is sent, nothing is asked', async () => {
    const cloud = vi.fn(() => Promise.resolve(resp()));
    const gs1 = '(01)08901234567890(17)280331(10)LOT77A';
    const f = flow('cloud');
    const r = await readPackWithFlow(photo, f, { decodeCode: () => Promise.resolve(gs1), cloud });
    expect(cloud).not.toHaveBeenCalled();
    expect(f.prompts.firstUse).not.toHaveBeenCalled();
    expect(r?.source).toBe('code');
    expect(r?.fields.batch[0]).toMatchObject({ value: 'LOT77A', source: 'code_text' });
  });

  it('a code with only part of the data leads, and the cloud fills the rest', async () => {
    const cloud = vi.fn(() => Promise.resolve(resp()));
    const gs1 = '(01)08901234567890(10)LOT77A';
    const r = await readPackWithFlow(photo, flow('cloud'), {
      decodeCode: () => Promise.resolve(gs1),
      cloud,
    });
    expect(r?.fields.batch[0]?.value).toBe('LOT77A');
    expect(r?.fields.expiry[0]?.month).toBe('2028-03');
  });

  it('offline reading does not touch the cloud or decode twice', async () => {
    const cloud = vi.fn(() => Promise.resolve(resp()));
    const decode = vi.fn(noCode);
    const offline = vi.fn(() => Promise.resolve(offlineReading));
    const r = await readPackWithFlow(photo, flow('offline'), {
      decodeCode: decode,
      cloud,
      offline,
    });
    expect(r?.source).toBe('offline');
    expect(cloud).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    expect(offline).toHaveBeenCalledTimes(1);
  });

  it('a cloud error falls back to this computer and says so', async () => {
    const cloud = vi.fn(() => Promise.reject(new CloudReadError('timeout', 'slow')));
    const offline = vi.fn(() => Promise.resolve(offlineReading));
    const r = await readPackWithFlow(photo, flow('cloud'), { decodeCode: noCode, cloud, offline });
    expect(r?.source).toBe('offline');
    expect(r?.fellBack).toMatch(/took too long/);
  });

  it('cancelling a prompt reads nothing', async () => {
    const f = flow('cloud', false);
    vi.mocked(f.prompts.offline).mockResolvedValueOnce('cancel');
    const r = await readPackWithFlow(photo, f, {
      decodeCode: noCode,
      cloud: () => Promise.resolve(resp()),
      offline: () => Promise.resolve(offlineReading),
    });
    expect(r).toBeNull();
  });

  it('a front-of-pack photo (no batch, no expiry) is also read on this computer when the screen wants the product', async () => {
    const cloud = vi.fn(() =>
      Promise.resolve(resp({ batch: field(null, 0), expiry: field(null, 0), mfg: field(null, 0) })),
    );
    const offline = vi.fn(() =>
      Promise.resolve({
        ...offlineReading,
        lines: [{ text: 'PANADOL', confidence: 0.9, x: 0, y: 0, width: 100, height: 20 }],
      }),
    );
    const r = await readPackWithFlow(photo, flow('cloud'), {
      decodeCode: noCode,
      cloud,
      offline,
      wantProducts: true,
    });
    expect(r?.source).toBe('offline');
    expect(r?.lines[0]?.text).toBe('PANADOL');
    expect(cloud).toHaveBeenCalledTimes(1);
    // Without the wish for a product (a Receive line) the empty cloud answer is shown as it is.
    const plain = await readPackWithFlow(photo, flow('cloud'), {
      decodeCode: noCode,
      cloud,
      offline,
    });
    expect(plain?.source).toBe('cloud');
    expect(plain?.fields.batch).toEqual([]);
  });
});
