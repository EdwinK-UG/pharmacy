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

const malaria = { ruleId: 'sample.malaria', source: 'sample' as const };
const typhoid = { ruleId: 'sample.typhoid', source: 'sample' as const };
const STEPS = ['greet', 'ask', 'recommend', 'counsel', 'close', 'add_on', 'follow_up'];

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
    updateGuidedDraft((d) => ({ ...d, conditions: [malaria], currentStep: 3 }));
    const taken = takeGuidedDraft();
    expect(taken.conditions).toEqual([malaria]);
    expect(getGuidedDraft().conditions).toEqual([]);
    expect(getGuidedDraft().currentStep).toBe(0);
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
    mode: 'full' as 'full' | 'light',
    userId: 'usr-1',
    cart: [] as CartLine[],
    productsById: new Map([[product.id, product]]),
    catalogVersion: 1,
    ruleLibraryJson: '',
    onAddProduct: () => undefined,
    requestApproval: () => Promise.resolve(null),
  };

  const render = (over: Partial<typeof props> = {}) =>
    renderToStaticMarkup(<GuidedSalePanel {...props} {...over} />);
  const atStep = (id: string, conditions = [malaria], extra = {}) =>
    updateGuidedDraft((d) => ({ ...d, conditions, currentStep: STEPS.indexOf(id), ...extra }));

  it('shows one step at a time, starting with Greet, with the seven steps as a progress bar', () => {
    const html = render();
    expect(html).toContain('data-testid="guided-sale-steps"');
    for (const step of STEPS) expect(html).toContain(`data-testid="guided-step-${step}"`);
    expect(html).toContain('data-testid="guided-current-step-greet"');
    expect(html).toContain('Step 1 of 7');
    expect(html).not.toContain('data-testid="guided-current-step-ask"');
    // Greet shows no condition search; that waits for the Ask step.
    expect(html).not.toContain('data-testid="guided-condition-search"');
    expect(html).toContain('Done, next');
  });

  it('asks for the condition or complaints at the Ask step, and lists every condition to pick', () => {
    atStep('ask', []);
    const html = render();
    expect(html).toContain('data-testid="guided-current-step-ask"');
    expect(html).toContain('data-testid="guided-condition-search"');
    for (const id of ['malaria', 'cold_flu', 'stomach_ache', 'typhoid']) {
      expect(html).toContain(`data-testid="guided-rule-sample.${id}"`);
    }
  });

  it('after picking conditions, the Ask step shows their questions and danger signs, marked test only', () => {
    atStep('ask', [malaria, typhoid]);
    const html = render();
    expect(html).toContain('data-testid="guided-condition-chosen-sample.malaria"');
    expect(html).toContain('data-testid="guided-condition-chosen-sample.typhoid"');
    // With conditions picked, the full list of conditions makes way until the dispenser types.
    expect(html).not.toContain('data-testid="guided-condition-matches"');
    expect(html).toContain('Has typhoid been confirmed');
    expect(html).toContain('Has a malaria test');
    expect(html).toContain('TEST ONLY');
    expect(html).toContain('Uganda Clinical Guidelines 2023, section 2.5.2');
    expect(html).toContain('Uganda Clinical Guidelines 2023, section 2.1.9');
    expect(html).toContain('Danger signs: refer if any');
    expect(html).not.toMatch(/margin|UGX|cost/i);
  });

  it('later steps follow the conditions picked, and ask for one when none is', () => {
    atStep('counsel', [malaria, typhoid]);
    const counsel = render();
    expect(counsel).toContain('Malaria (uncomplicated) and Typhoid');
    expect(counsel).toContain('Finish the whole course');
    atStep('follow_up', [malaria]);
    expect(render()).toContain('go to a health facility at once if a danger sign appears');
    atStep('recommend', []);
    const none = render();
    expect(none).toContain('data-testid="guided-need-condition"');
    expect(none).not.toContain('data-testid="guided-suggestions"');
  });

  it('shows a referral and no suggestions when a danger sign is ticked', () => {
    atStep('recommend', [malaria], { dangerSigns: 1 });
    const html = render();
    expect(html).toContain('data-testid="guided-referral"');
    expect(html).not.toContain('data-testid="guided-suggestions"');
  });

  it('marks a step done and ends on Done at the last step', () => {
    atStep('follow_up', [malaria], { ticked: new Set(['greet', 'ask']) });
    const html = render();
    expect(html).toContain('Step 7 of 7');
    expect(html).toContain('aria-label="1. Greet, done"');
    expect(html).toContain('aria-label="3. Recommend"');
    expect(html).not.toContain('data-testid="guided-step-skip"');
  });

  it('shows the light guide as the condition search, without the steps', () => {
    const html = render({ mode: 'light' });
    expect(html).toContain('Light guide');
    expect(html).toContain('data-testid="guided-condition-search"');
    expect(html).not.toContain('data-testid="guided-sale-steps"');
  });
});
