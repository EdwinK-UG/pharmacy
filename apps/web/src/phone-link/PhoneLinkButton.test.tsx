import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  current: {
    status: 'active',
    url: 'https://example.test/scan',
    phones: 1,
    expiresAt: Date.now() + 60_000,
    transport: 'ws',
  },
}));
vi.mock('./pc.js', () => ({ usePcLinkState: () => state.current, getPcLink: () => ({}) }));

import { PhoneLinkButton } from './PhoneLinkButton.js';
import { PhoneLinkPanel } from './PhoneLinkPanel.js';

describe('PhoneLinkButton', () => {
  it('keeps its scan action when a phone has paired', () => {
    const html = renderToStaticMarkup(<PhoneLinkButton shortLabel="Other phone" />);
    expect(html).toContain('aria-label="Scan with another phone"');
    expect(html).toContain('title="Scan with another phone"');
    expect(html).toContain('>Other phone<');
    expect(html).not.toContain('connected');
  });
});

describe('PhoneLinkPanel', () => {
  const render = () =>
    renderToStaticMarkup(
      <PhoneLinkPanel label="Send invoice photo from phone" onClose={vi.fn()} />,
    );

  it('describes pairing and explains where to set up access to pharmacy records', () => {
    const html = render();
    expect(html).toContain('aria-label="Send invoice photo from phone"');
    expect(html).toContain('1 phone paired for scans.');
    expect(html).toContain('reopen the link on the phone while online');
    expect(html).toContain('Devices &amp; sync');
    expect(html).not.toContain('1 phone connected');
  });

  it('offers a fresh link when the last reported pairing has expired', () => {
    state.current.expiresAt = Date.now() - 1;
    const html = render();
    expect(html).toContain('Make a new QR code');
    expect(html).not.toContain('paired for scans');
    expect(html).not.toContain('phone-link-qr');
  });
});
