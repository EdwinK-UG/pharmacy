import { evaluateLicence } from '@dawa/licensing';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LicenceBanner } from './LicenceBanner.js';
import { LicenceContext, type LicenceContextValue } from './context.js';

const noop = () => Promise.resolve();
const unlicensed = evaluateLicence({ verification: null, nowMs: 0 });
// A status that sells, with nothing else to say: only the computer note can show.
const selling = { ...unlicensed, state: 'active', canSell: true, canWrite: true } as const;

function render(otherComputer: boolean): string {
  const value: LicenceContextValue = {
    status: selling,
    eulaAccepted: true,
    hasUsers: true,
    deviceId: 'dev-a',
    clockBehindMs: 0,
    otherComputer,
    requestCode: '',
    loadError: null,
    refresh: noop,
    install: noop,
    acceptEula: noop,
  };
  return renderToStaticMarkup(
    <LicenceContext.Provider value={value}>
      <LicenceBanner onOpenLicence={() => undefined} />
    </LicenceContext.Provider>,
  );
}

describe('licence banner: another computer', () => {
  it('says so, and selling stays on', () => {
    const html = render(true);
    expect(html).toContain('data-testid="licence-banner-other-computer"');
    expect(html).toContain('send your supplier the activation request code again');
  });

  it('shows nothing when the computer matches', () => {
    expect(render(false)).toBe('');
  });
});
