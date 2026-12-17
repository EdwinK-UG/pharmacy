import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateLicence, type LicenceState } from '@dawa/licensing';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LicenceContext, type LicenceContextValue } from './context.js';

const desktop = { value: false };
vi.mock('../pwa.js', () => ({ isTauriRuntime: () => desktop.value }));
// Stand-ins: these tests are about which screen the gate picks, not the screens themselves.
vi.mock('./ActivationScreen.js', () => ({
  ActivationScreen: (p: { step: string; onOpenInvoiceReader?: () => void }) => (
    <div data-testid={`activation-${p.step}`} data-reader={p.onOpenInvoiceReader ? 'yes' : 'no'} />
  ),
  RecoveryScreen: () => <div data-testid="recovery" />,
}));
vi.mock('../auth/AuthProvider.js', () => ({
  AuthProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock('./FreeInvoiceReader.js', () => ({
  FreeInvoiceReader: () => <div data-testid="free-reader" />,
}));

const { gateView, freeReaderOffered } = await import('./gate-view.js');
const { LicenceGate } = await import('./LicenceGate.js');

const STATES: LicenceState[] = [
  'unlicensed',
  'invalid',
  'unactivated',
  'active',
  'maintenance_lapsed',
  'grace',
  'read_only',
];

function statusOf(state: LicenceState) {
  return { ...evaluateLicence({ verification: null, nowMs: 0 }), state };
}

/** The gate's rule before the free reader existed (unchanged): when the pharmacy opens. */
function opensPharmacy(state: LicenceState, hasUsers: boolean, eulaAccepted: boolean): boolean {
  const needsLicence =
    state === 'unlicensed' ||
    state === 'unactivated' ||
    ((state === 'invalid' || state === 'read_only') && !hasUsers);
  return !needsLicence && (eulaAccepted || hasUsers);
}

const cases = STATES.flatMap((state) =>
  [false, true].flatMap((hasUsers) =>
    [false, true].flatMap((eulaAccepted) =>
      [false, true].flatMap((readerOpen) =>
        [false, true].map((onDesktop) => ({
          state,
          hasUsers,
          eulaAccepted,
          readerOpen,
          onDesktop,
        })),
      ),
    ),
  ),
);

describe('licence gate with the free Invoice Reader', () => {
  it('opens the pharmacy in exactly the same cases as before, whatever the reader does', () => {
    for (const c of cases) {
      const view = gateView(
        {
          status: statusOf(c.state),
          hasUsers: c.hasUsers,
          eulaAccepted: c.eulaAccepted,
          loadError: null,
        },
        c.readerOpen,
        c.onDesktop,
      );
      expect(view === 'app', JSON.stringify(c)).toBe(
        opensPharmacy(c.state, c.hasUsers, c.eulaAccepted),
      );
    }
  });

  it('shows the reader only on the desktop app, on a new copy that still needs a licence, when asked', () => {
    for (const c of cases) {
      const view = gateView(
        {
          status: statusOf(c.state),
          hasUsers: c.hasUsers,
          eulaAccepted: c.eulaAccepted,
          loadError: null,
        },
        c.readerOpen,
        c.onDesktop,
      );
      const closed = gateView(
        {
          status: statusOf(c.state),
          hasUsers: c.hasUsers,
          eulaAccepted: c.eulaAccepted,
          loadError: null,
        },
        false,
        false,
      );
      if (view === 'free-reader') {
        expect(c.onDesktop && c.readerOpen && !c.hasUsers, JSON.stringify(c)).toBe(true);
        expect(closed, JSON.stringify(c)).toBe('activation');
      } else {
        // Anywhere else the reader changes nothing.
        expect(view, JSON.stringify(c)).toBe(closed);
      }
    }
  });

  it('is never offered to a pharmacy that already has users (owner recovery comes first)', () => {
    for (const state of STATES) {
      expect(
        gateView(
          { status: statusOf(state), hasUsers: true, eulaAccepted: true, loadError: null },
          true,
          true,
        ),
      ).not.toBe('free-reader');
    }
    expect(freeReaderOffered('recovery', true)).toBe(false);
    expect(freeReaderOffered('eula', true)).toBe(false);
    expect(freeReaderOffered('app', true)).toBe(false);
    expect(freeReaderOffered('activation', false)).toBe(false);
  });

  it('a load error or an unopened ledger still shows nothing else', () => {
    expect(
      gateView({ status: null, hasUsers: false, eulaAccepted: false, loadError: 'x' }, true, true),
    ).toBe('load-error');
    expect(
      gateView({ status: null, hasUsers: false, eulaAccepted: false, loadError: null }, true, true),
    ).toBe('opening');
  });
});

describe('licence gate screen', () => {
  const noop = () => Promise.resolve();
  function render(state: LicenceState, hasUsers: boolean): string {
    const value: LicenceContextValue = {
      status: statusOf(state),
      eulaAccepted: false,
      hasUsers,
      deviceId: 'dev-a',
      clockBehindMs: 0,
      otherComputer: false,
      requestCode: '',
      loadError: null,
      refresh: noop,
      install: noop,
      acceptEula: noop,
    };
    return renderToStaticMarkup(
      <LicenceContext.Provider value={value}>
        <LicenceGate>
          <div data-testid="pharmacy" />
        </LicenceGate>
      </LicenceContext.Provider>,
    );
  }

  beforeEach(() => {
    desktop.value = false;
  });

  it('desktop, not activated: the activation screen offers the reader; the pharmacy stays closed', () => {
    desktop.value = true;
    const html = render('unactivated', false);
    expect(html).toContain('data-testid="activation-licence"');
    expect(html).toContain('data-reader="yes"');
    expect(html).not.toContain('data-testid="pharmacy"');
  });

  it('in a browser, not activated: no reader offer, as before', () => {
    const html = render('unlicensed', false);
    expect(html).toContain('data-reader="no"');
    expect(html).not.toContain('data-testid="pharmacy"');
  });

  it('desktop, users but no usable licence: owner recovery only, no reader', () => {
    desktop.value = true;
    const html = render('unactivated', true);
    expect(html).toContain('data-testid="recovery"');
    expect(html).not.toContain('free-reader');
    expect(html).not.toContain('data-testid="pharmacy"');
  });
});

describe('the free reader has no way into the pharmacy', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const readerSrc = join(here, '../../../invoice-reader/src');

  function sources(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir)) {
      const full = join(dir, e);
      if (statSync(full).isDirectory()) sources(full, out);
      else if (/\.(ts|tsx)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(full);
    }
    return out;
  }

  // The ledger, sign-in, sync, backup, notices, printing and the desktop shell's commands.
  const FORBIDDEN = [
    /from '@dawa\/(db|sync|backup|notify|print|search)'/,
    /from '(\.\.\/)+web\//,
    /\bCommandBus\b/,
    /\.dispatch\(/,
    /__TAURI/,
    /\binvoke\(/,
  ];

  it('the reader app source never imports the ledger, sync, backup or the shell', () => {
    const files = sources(readerSrc);
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const re of FORBIDDEN) expect(text, `${f} ${String(re)}`).not.toMatch(re);
    }
  });

  it("DawaTill opens it only through the device-only entry, and saves files with DawaTill's own save", () => {
    const wrapper = readFileSync(join(here, 'FreeInvoiceReader.tsx'), 'utf8');
    const imports = [...wrapper.matchAll(/(?:from |import\()'([^']+)'/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(
      ['../../../invoice-reader/src/embedded.js', '../files/save-file.js', 'react'].sort(),
    );
    const entry = readFileSync(join(readerSrc, 'embedded.tsx'), 'utf8');
    expect(entry).toMatch(/<App deviceOnly\b/);
  });
});
