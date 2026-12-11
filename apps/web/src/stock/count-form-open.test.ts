import { describe, expect, it, vi } from 'vitest';
import { focusQtyUnlessInForm, openCountForm, type OpenCountFormSteps } from './count-form-open.js';

/** A promise the test settles when it chooses: the order of events is the test's, not the clock's. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A tiny stand-in for the form: three fields, the cursor, and `contains`. */
function fakeForm() {
  const page = { active: null as Node | null };
  const field = (name: string) => {
    const el = { name, focus: () => (page.active = el as unknown as Node) };
    return el;
  };
  const qty = field('qty');
  const expiry = field('expiry');
  const search = field('search');
  const fields = new Set<unknown>([qty, expiry]);
  const form = { contains: (n: Node | null) => fields.has(n) };
  const typeInto = (el: { focus: () => void }) => el.focus();
  return { page, qty, expiry, search, form, typeInto };
}

function harness<S>(load: () => Promise<S>) {
  const log: string[] = [];
  const timers: Array<() => void> = [];
  let seq = 0;
  const open = (over: Partial<OpenCountFormSteps<S>> = {}) => {
    let mine = -1;
    return openCountForm<S>({
      show: () => {
        mine = ++seq;
        log.push(`show#${String(mine)}`);
        return true;
      },
      defer: (fn) => timers.push(fn),
      focusQty: () => log.push('focus'),
      load,
      apply: (s) => log.push(`apply:${JSON.stringify(s)}`),
      isCurrent: () => seq === mine,
      ...over,
    });
  };
  const runTimers = () => {
    for (const t of timers.splice(0)) t();
  };
  return { log, open, runTimers };
}

describe('openCountForm', () => {
  it('puts the cursor in Quantity when the fields show, not when the database answers', async () => {
    const db = deferred<{ onHand: number }>();
    const h = harness(() => db.promise);
    const opening = h.open();
    h.runTimers(); // the fields are on screen
    expect(h.log).toEqual(['show#1', 'apply:null', 'focus']);

    db.resolve({ onHand: 12 }); // the database answers later
    await opening;
    h.runTimers();
    expect(h.log).toEqual(['show#1', 'apply:null', 'focus', 'apply:{"onHand":12}']);
    expect(h.log.filter((l) => l === 'focus')).toHaveLength(1);
  });

  it('the database answering while the expiry is typed leaves the text in Expiry (the CI flake)', async () => {
    // The old screen moved the cursor to Quantity AFTER this read: an expiry being typed at that
    // moment went into the quantity ("106/2028"), the line was refused and never showed.
    const db = deferred<{ onHand: number }>();
    const f = fakeForm();
    let qtyText = '';
    let expiryText = '';
    const type = (text: string) => {
      if (f.page.active === (f.qty as unknown as Node)) qtyText += text;
      if (f.page.active === (f.expiry as unknown as Node)) expiryText += text;
    };
    f.search.focus();
    const h = harness(() => db.promise);
    const opening = h.open({
      focusQty: () => {
        focusQtyUnlessInForm(f.qty, f.form, f.page.active);
      },
    });
    h.runTimers();
    f.typeInto(f.qty); // what a fill does: the field, then the text
    type('1');
    f.typeInto(f.expiry); // the person moves on to Expiry...
    db.resolve({ onHand: 0 }); // ...and the database answers now
    await opening;
    h.runTimers();
    type('06/2028');
    expect({ qtyText, expiryText }).toEqual({ qtyText: '1', expiryText: '06/2028' });
  });

  it('drops a late answer for an item that is no longer open', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const answers = [first.promise, second.promise];
    const h = harness(() => answers.shift() as Promise<string>);
    const a = h.open();
    const b = h.open(); // another item opened before the first answer came
    second.resolve('second item');
    first.resolve('first item');
    await Promise.all([a, b]);
    h.runTimers();
    expect(h.log).toEqual([
      'show#1',
      'apply:null',
      'show#2',
      'apply:null',
      'apply:"second item"',
      'focus', // once: the first form's cursor move is dropped too
    ]);
  });

  it('opens nothing for an unknown item', async () => {
    const h = harness(() => Promise.resolve(1));
    await h.open({ show: () => false });
    h.runTimers();
    expect(h.log).toEqual([]);
  });

  it('a failed read keeps the form open with no warning, and is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const err = new Error('database busy');
      const h = harness(() => Promise.reject(err));
      await expect(h.open()).resolves.toBeUndefined();
      h.runTimers();
      expect(h.log).toEqual(['show#1', 'apply:null', 'focus']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('opening count'), err);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('focusQtyUnlessInForm', () => {
  it('moves the cursor to Quantity from outside the form (the search box, or nowhere)', () => {
    const f = fakeForm();
    f.search.focus();
    expect(focusQtyUnlessInForm(f.qty, f.form, f.page.active)).toBe(true);
    expect(f.page.active).toBe(f.qty);
    f.page.active = null;
    expect(focusQtyUnlessInForm(f.qty, f.form, f.page.active)).toBe(true);
  });

  it('leaves the cursor in a field of the form the person is already in', () => {
    const f = fakeForm();
    f.expiry.focus();
    expect(focusQtyUnlessInForm(f.qty, f.form, f.page.active)).toBe(false);
    expect(f.page.active).toBe(f.expiry);
  });

  it('does nothing while the fields are not on screen', () => {
    const f = fakeForm();
    expect(focusQtyUnlessInForm(null, f.form, null)).toBe(false);
  });
});
