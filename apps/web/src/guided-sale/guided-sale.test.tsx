import {
  DEFAULT_APP_SETTINGS,
  serializeGuidedSaleUserModes,
  type GuidedSaleSettings,
} from '@dawa/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { CartLine, PosProductRecord } from '../pos/RetailPos.js';
import {
  getGuidedDraft,
  resetGuidedDraft,
  takeGuidedDraft,
  updateGuidedDraft,
} from './draft-store.js';
import { guidedSaleExperimentOn, guideModeFor, kampalaToday } from './flag.js';
import GuidedSalePanel from './GuidedSalePanel.js';

const gs = (over: Partial<GuidedSaleSettings> = {}): GuidedSaleSettings => ({
  ...DEFAULT_APP_SETTINGS.guidedSale,
  ...over,
});

afterEach(() => resetGuidedDraft());

describe('guided sale: the always-loaded part', () => {
  it('gives no guide while the owner has not switched it on', () => {
    expect(guideModeFor(undefined, 'usr-1')).toBe('off');
    expect(guideModeFor(gs(), 'usr-1')).toBe('off');
    expect(guideModeFor(gs({ enabled: true, defaultMode: 'always' }), null)).toBe('off');
  });

  it('follows the per-person mode once it is on', () => {
    const s = gs({
      enabled: true,
      defaultMode: 'off',
      userModesJson: serializeGuidedSaleUserModes({ 'usr-new': { mode: 'always', since: null } }),
    });
    expect(guideModeFor(s, 'usr-new')).toBe('full');
    expect(guideModeFor(s, 'usr-old')).toBe('off');
  });

  it("reads today's date in Kampala", () => {
    expect(kampalaToday(Date.parse('2026-12-10T21:30:00Z'))).toBe('2026-12-11');
    expect(kampalaToday(Date.parse('2026-12-10T20:59:00Z'))).toBe('2026-12-10');
  });

  it('keeps the experiment switch off where there is no browser storage', () => {
    expect(guidedSaleExperimentOn()).toBe(false);
  });

  it('hands the draft to the sale once and starts the next customer empty', () => {
    updateGuidedDraft((d) => ({ ...d, ruleId: 'sample.malaria', ruleSource: 'sample' }));
    const taken = takeGuidedDraft();
    expect(taken.ruleId).toBe('sample.malaria');
    expect(getGuidedDraft().ruleId).toBeNull();
  });
});

describe('guided sale: counter panel', () => {
  const product: PosProductRecord = {
    id: 'p-al',
    brandName: 'Lumartem',
    genericId: null,
    genericName: 'Artemether + Lumefantrine',
    synonyms: [],
    strengthValue: '20/120',
    strengthUnit: 'mg',
    dosageForm: 'tablet',
    regClass: 'OTC',
    units: [],
    barcodes: [],
    batches: [],
    totalSellableBase: 24,
  };
  const props = {
    mode: 'full' as const,
    userId: 'usr-1',
    cart: [] as CartLine[],
    productsById: new Map([[product.id, product]]),
    catalogVersion: 1,
    ruleLibraryJson: '',
    onAddProduct: () => undefined,
    requestApproval: () => Promise.resolve(null),
  };

  it('shows the seven steps and the sample rules, marked as test only', () => {
    updateGuidedDraft((d) => ({ ...d, ruleId: 'sample.malaria', ruleSource: 'sample' }));
    const html = renderToStaticMarkup(<GuidedSalePanel {...props} />);
    expect(html).toContain('data-testid="guided-sale-steps"');
    for (const step of ['greet', 'ask', 'recommend', 'counsel', 'close', 'add_on', 'follow_up']) {
      expect(html).toContain(`data-testid="guided-step-${step}"`);
    }
    expect(html).toContain('data-testid="guided-rule-sample.malaria"');
    expect(html).toContain('TEST ONLY');
    expect(html).toContain('Uganda Clinical Guidelines 2023, section 2.5.2');
    expect(html).toContain('Danger signs: refer if any');
    // No margin, price or cost ever appears at the counter.
    expect(html).not.toMatch(/margin|UGX|cost/i);
  });

  it('shows a referral and no suggestions when a danger sign is ticked', () => {
    updateGuidedDraft((d) => ({
      ...d,
      ruleId: 'sample.malaria',
      ruleSource: 'sample',
      dangerSigns: 1,
    }));
    const html = renderToStaticMarkup(<GuidedSalePanel {...props} />);
    expect(html).toContain('data-testid="guided-referral"');
    expect(html).not.toContain('data-testid="guided-suggestions"');
  });

  it('shows the light guide without the step list', () => {
    const html = renderToStaticMarkup(<GuidedSalePanel {...props} mode="light" />);
    expect(html).toContain('Light guide');
    expect(html).not.toContain('data-testid="guided-sale-steps"');
  });
});
