import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setCurrentUser } from '../auth/session.js';
import { showPrintOnScreen } from './on-screen.js';

const owner = {
  id: 'test-owner',
  displayName: 'Test Owner',
  role: 'owner',
  initials: null,
  active: true,
  hasPin: true,
  hasPassword: true,
} as const;
class ElementStub extends EventTarget {
  style = {};
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  append() {}
  focus() {}
  remove = vi.fn();
}
let nodes: ElementStub[];
const find = (name: string, value: string) => nodes.find((el) => el.attributes.get(name) === value);
const close = () => find('data-testid', 'on-screen-print-close')?.dispatchEvent(new Event('click'));

beforeEach(() => {
  nodes = [];
  vi.stubGlobal('HTMLElement', ElementStub);
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      body: { appendChild: vi.fn() },
      createElement: () => {
        const element = new ElementStub();
        nodes.push(element);
        return element;
      },
    }),
  );
  setCurrentUser(owner);
});
afterEach(() => {
  setCurrentUser(null);
  vi.unstubAllGlobals();
});

it('shows the receipt before the labels and removes the first keyboard handler', async () => {
  const remove = vi.spyOn(document, 'removeEventListener');
  await showPrintOnScreen('receipt', 'receipt');
  await showPrintOnScreen('labels', 'label');
  expect(find('aria-label', 'Dispensing labels')).toBeUndefined();
  close();
  expect(find('aria-label', 'Receipt')?.remove).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  expect(find('aria-label', 'Dispensing labels')).toBeDefined();
});

it.each([null, { ...owner, id: 'other' }])(
  'discards open and pending documents on a session change (%s)',
  async (next) => {
    await showPrintOnScreen('receipt', 'receipt');
    await showPrintOnScreen('labels', 'label');
    setCurrentUser(next);
    expect(find('aria-label', 'Receipt')?.remove).toHaveBeenCalledOnce();
    close();
    expect(find('aria-label', 'Dispensing labels')).toBeUndefined();
    setCurrentUser(null);
    await expect(showPrintOnScreen('book', 'scanbook')).rejects.toThrow('Sign in');
    setCurrentUser(owner);
    await showPrintOnScreen('new', 'sticker');
    expect(find('aria-label', 'Barcode stickers')).toBeDefined();
  },
);
