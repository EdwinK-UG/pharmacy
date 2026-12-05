import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ current: { status: 'idle', phones: 0 } as unknown }));
vi.mock('./pc.js', () => ({ usePcLinkState: () => state.current }));

import { PhoneLinkButton } from './PhoneLinkButton.js';

const render = () =>
  renderToStaticMarkup(
    <PhoneLinkButton label="Scan with my phone" shortLabel="Phone" testId="t" />,
  );

describe('PhoneLinkButton', () => {
  beforeEach(() => {
    state.current = { status: 'idle', phones: 0 };
  });

  it('is named "Scan with my phone" when no phone is linked, with the short word visible', () => {
    const html = render();
    expect(html).toContain('aria-label="Scan with my phone"');
    expect(html).toContain('title="Scan with my phone"');
    expect(html).not.toContain('data-connected');
    expect(html).toContain('>Phone<');
  });

  it('says "(connected)" in its name and title, and marks itself, when a phone is linked (icon-only rows too)', () => {
    state.current = { status: 'active', phones: 1 };
    const html = render();
    expect(html).toContain('aria-label="Scan with my phone (connected)"');
    expect(html).toContain('title="Scan with my phone (connected)"');
    expect(html).toContain('data-connected="true"');
    expect(html).toContain('Phone connected');
  });
});
