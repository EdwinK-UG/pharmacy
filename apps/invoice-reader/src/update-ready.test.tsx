// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setUpdateWaiting, UpdateReadyBar } from './update-ready.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  setUpdateWaiting(null);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<UpdateReadyBar />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const button = (name: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

describe('new version ready bar', () => {
  it('shows nothing until a newer version is waiting', () => {
    expect(host.querySelector('[data-testid="update-ready"]')).toBeNull();
  });

  it('offers the waiting version, and Reload switches to it', async () => {
    const apply = vi.fn(() => Promise.resolve());
    act(() => setUpdateWaiting(apply));
    expect(host.textContent).toContain('A new version of the reader is ready');
    await act(async () => {
      button('Reload')?.click();
      await Promise.resolve();
    });
    expect(apply).toHaveBeenCalledWith(true);
  });

  it('can be put off with Later', () => {
    act(() => setUpdateWaiting(() => Promise.resolve()));
    act(() => button('Later')?.click());
    expect(host.querySelector('[data-testid="update-ready"]')).toBeNull();
  });
});
