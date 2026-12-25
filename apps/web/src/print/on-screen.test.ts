import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setCurrentUser } from '../auth/session.js';
import { showPrintOnScreen } from './on-screen.js';

const paper = vi.hoisted(() => ({ sendPaper: vi.fn() }));
vi.mock('./phone-documents.js', () => paper);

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
  contentWindow = {
    document: {
      open: vi.fn(),
      write: vi.fn(),
      close: vi.fn(),
      body: { style: {} },
      querySelector: () => ({}),
      querySelectorAll: () => [
        { style: {}, textContent: 'TEST — NOT FOR SALE\nTotal 2,500' },
        { style: {}, textContent: 'Slip 1' },
      ],
    },
  };
  style = {};
  textContent = '';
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
  paper.sendPaper.mockReset();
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

function android(invoke: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  vi.stubGlobal('navigator', { userAgent: 'Android' });
}
const share = () => find('data-testid', 'share-receipt')?.dispatchEvent(new Event('click'));

it('shares one receipt and its slips in order, without preparing it twice or sending HTML', async () => {
  const invoke = vi.fn().mockResolvedValueOnce('ticket');
  android(invoke);
  await showPrintOnScreen('rendered', 'receipt');
  share();
  share();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke).toHaveBeenNthCalledWith(1, 'prepare_receipt_pdf', {
    blocks: ['TEST — NOT FOR SALE\nTotal 2,500', 'Slip 1'],
  });
  expect(invoke).toHaveBeenNthCalledWith(2, 'share_receipt_pdf', { ticket: 'ticket' });
});

it.each(['lock', 'close'])('cancels pending PDF sharing on %s', async (action) => {
  const invoke = vi.fn().mockResolvedValue('ticket');
  android(invoke);
  await showPrintOnScreen('rendered', 'receipt');
  share();
  if (action === 'lock') setCurrentUser(null);
  else close();
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledOnce();
});

it('prints a receipt on A4 once, and not at all when some of it may be on paper', async () => {
  const invoke = vi.fn().mockResolvedValue('ticket');
  android(invoke);
  paper.sendPaper.mockResolvedValueOnce(false).mockResolvedValue(true);
  await showPrintOnScreen('rendered', 'receipt', 'Nothing was printed.');
  const a4 = () => find('data-testid', 'print-on-a4');
  const tap = () => a4()?.dispatchEvent(new Event('click'));
  // Android's print screen did not open the first time, so it may be asked again.
  tap();
  await vi.waitFor(() => expect(a4()).toHaveProperty('disabled', false));
  expect(a4()?.remove).not.toHaveBeenCalled();
  tap();
  await vi.waitFor(() => expect(a4()?.remove).toHaveBeenCalledOnce());
  expect(paper.sendPaper).toHaveBeenCalledTimes(2);
  expect(paper.sendPaper.mock.calls[1]?.[0]).toBe('print');
  close();

  nodes = [];
  await showPrintOnScreen('rendered', 'receipt', undefined, true);
  expect(a4()).toBeUndefined();
  expect(find('data-testid', 'share-receipt')).toBeDefined();
});

it('does not offer a PDF of a label', async () => {
  android(vi.fn());
  await showPrintOnScreen('rendered', 'label');
  expect(find('data-testid', 'share-receipt')).toBeUndefined();
});

it('allows retry when PDF creation fails', async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error('storage')).mockResolvedValue('ticket');
  android(invoke);
  await showPrintOnScreen('rendered', 'receipt');
  share();
  await vi.waitFor(() =>
    expect(find('role', 'status')).toHaveProperty(
      'textContent',
      expect.stringContaining('Try again'),
    ),
  );
  share();
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('share_receipt_pdf', { ticket: 'ticket' }),
  );
});

it.each([
  ['receipt', 'share-receipt'],
  ['scanbook', 'share-document'],
] as const)('offers a %s to an A4 printer and as a PDF', async (kind, shareId) => {
  android(vi.fn());
  await showPrintOnScreen('rendered', kind);
  expect(find('data-testid', 'print-on-a4')).toHaveProperty('textContent', 'Print on A4');
  expect(find('data-testid', shareId)).toHaveProperty('textContent', 'Share as PDF');
});

it('sends labels and stickers to Print setup, not to an A4 printer', async () => {
  android(vi.fn());
  await showPrintOnScreen('rendered', 'sticker');
  expect(find('data-testid', 'print-on-a4')).toBeUndefined();
  expect(find('data-testid', 'share-document')).toBeUndefined();
  expect(find('role', 'status')?.textContent).toContain('Choose a label printer');
});

it('says why the printer did not print it', async () => {
  android(vi.fn());
  await showPrintOnScreen('rendered', 'label', 'Nothing was printed. Bluetooth is off.');
  expect(find('role', 'alert')?.textContent).toBe('Nothing was printed. Bluetooth is off.');
});
