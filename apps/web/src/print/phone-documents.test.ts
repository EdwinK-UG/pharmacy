import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setCurrentUser } from '../auth/session.js';
import { sendPaper } from './phone-documents.js';

const owner = {
  id: 'test-owner',
  displayName: 'Test Owner',
  role: 'owner',
  initials: null,
  active: true,
  hasPin: true,
  hasPassword: true,
} as const;

const classes = new Set<string>();
const node = () => ({ className: '', textContent: '', append: vi.fn(), remove: vi.fn() });
let made: ReturnType<typeof node>[];
/** A part of the screen, as far as laying it out needs one. */
const element = { cloneNode: () => 'copy' } as unknown as Element;
let invoke: ReturnType<typeof vi.fn>;

beforeEach(() => {
  made = [];
  classes.clear();
  invoke = vi.fn((command: string) =>
    Promise.resolve(command.startsWith('prepare') ? 'ticket' : null),
  );
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  vi.stubGlobal('document', {
    head: { append: vi.fn() },
    body: { append: vi.fn() },
    documentElement: {
      classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) },
    },
    createElement: () => {
      const next = node();
      made.push(next);
      return next;
    },
  });
  setCurrentUser(owner);
});
afterEach(() => {
  setCurrentUser(null);
  vi.unstubAllGlobals();
});

const gone = () =>
  classes.size === 0 && made.length === 2 && made.every((n) => n.remove.mock.calls.length === 1);

describe('A4 documents on the phone', () => {
  it('is on the page only while the PDF is made, then opens the print screen with its ticket', async () => {
    invoke.mockImplementationOnce(() => {
      expect([...classes]).toEqual(['phone-paper-on']);
      return Promise.resolve('one');
    });
    await sendPaper('print', 'Invoice INV-1', { element });
    expect(gone()).toBe(true);
    expect(invoke.mock.calls).toEqual([
      ['prepare_page_pdf', { name: 'Invoice INV-1', secret: false }],
      ['print_pdf', { ticket: 'one' }],
    ]);
  });

  it('leaves the page clean when the PDF cannot be made, and can be asked again', async () => {
    invoke.mockRejectedValueOnce(new Error('no memory'));
    await expect(sendPaper('print', 'Invoice', { element })).rejects.toThrow('no memory');
    expect(gone()).toBe(true);
    await sendPaper('share', 'Invoice', { element });
    expect(invoke).toHaveBeenLastCalledWith('share_pdf', { ticket: 'ticket' });
  });

  it('tells the phone when a document is a secret', async () => {
    await sendPaper('print', 'Recovery key', { element }, { secret: true });
    expect(invoke).toHaveBeenCalledWith('prepare_page_pdf', {
      name: 'Recovery key',
      secret: true,
    });
  });

  it('hands over a finished PDF as it is', async () => {
    await sendPaper('share', 'Sales report', { pdf: new Uint8Array([37, 80]) });
    expect(invoke).toHaveBeenCalledWith('prepare_file_pdf', {
      name: 'Sales report',
      bytes: [37, 80],
    });
    expect(made).toHaveLength(0);
  });

  it.each(['locked', 'someone else', 'closed'])(
    'opens nothing when the till was %s meanwhile',
    async (what) => {
      let open = true;
      invoke.mockImplementationOnce(() => {
        if (what === 'locked') setCurrentUser(null);
        else if (what === 'closed') open = false;
        else setCurrentUser({ ...owner, id: 'other' });
        return Promise.resolve('ticket');
      });
      await sendPaper('print', 'Invoice', { element }, { still: () => open });
      expect(invoke).toHaveBeenCalledOnce();
      expect(gone()).toBe(true);
    },
  );

  it('makes one document at a time', async () => {
    await Promise.all([
      sendPaper('print', 'One', { element }),
      sendPaper('print', 'Two', { element }),
    ]);
    expect(invoke.mock.calls.map(([command]) => command as string)).toEqual([
      'prepare_page_pdf',
      'print_pdf',
    ]);
  });
});
