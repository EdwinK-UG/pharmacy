// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App.js';
import { DeviceOnlyInvoiceReader } from './embedded.js';
import { clearAllLocalData } from './storage/idb.js';

/**
 * The reader inside DawaTill's desktop app before activation (embedded.tsx) must never ask the
 * site for the free cloud reader, nor offer it. The site's own reader, in the same test set-up,
 * does both: that shows this test would see the request and the button if they were there.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STATUS_ON = {
  enabled: true,
  provider: 'google',
  tier: 'free',
  visitorDailyPages: 5,
  maxPagesPerRead: 5,
};

let cloudRequests: string[] = [];
let root: Root | null = null;
let host: HTMLElement;

beforeEach(async () => {
  cloudRequests = [];
  await clearAllLocalData({ readerOnly: false });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/api/cloud-read/')) {
        cloudRequests.push(url);
        return Promise.resolve(Response.json(STATUS_ON));
      }
      return Promise.reject(new Error(`unexpected request: ${url}`));
    }),
  );
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  }
}

function buttonNamed(name: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
}

/** Opens the photos screen and adds one made-up photo. */
async function addOnePhoto() {
  const start = buttonNamed('Read an invoice');
  expect(start).toBeDefined();
  await act(async () => {
    start?.click();
    await Promise.resolve();
  });
  const input = host.querySelector<HTMLInputElement>('input[type="file"][accept="image/*"]');
  expect(input).not.toBeNull();
  const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])], 'synthetic.jpg', {
    type: 'image/jpeg',
  });
  Object.defineProperty(input, 'files', { configurable: true, value: [photo] });
  await act(async () => {
    input?.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
  expect(buttonNamed('Read invoice')).toBeDefined();
}

async function show(element: React.ReactNode) {
  await act(async () => {
    root = createRoot(host);
    root.render(element);
    await Promise.resolve();
  });
  await settle();
}

describe('the reader inside DawaTill before activation', () => {
  it('never asks for the cloud reader and never shows its button', async () => {
    await show(<DeviceOnlyInvoiceReader onClose={() => undefined} />);
    await addOnePhoto();
    expect(buttonNamed('Read in the cloud')).toBeUndefined();
    expect(host.textContent).not.toContain('read in the cloud');
    expect(host.textContent).not.toContain('Google');
    expect(cloudRequests).toEqual([]);
  });

  it('(control) the site reader asks for it and shows the button when it is on', async () => {
    await show(<App />);
    await addOnePhoto();
    expect(cloudRequests.some((u) => u.endsWith('/api/cloud-read/status'))).toBe(true);
    expect(buttonNamed('Read in the cloud')).toBeDefined();
  });
});
