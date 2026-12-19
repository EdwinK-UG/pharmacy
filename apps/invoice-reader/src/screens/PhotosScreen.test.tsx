// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLOUD_PROVIDER_KEY,
  loadCloudProviderChoice,
  pickCloudProvider,
  saveCloudProviderChoice,
  type FreeCloudProviderId,
  type FreeCloudStatus,
} from '../reading/free-cloud.js';
import { PhotosScreen } from './PhotosScreen.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOTH: FreeCloudStatus = {
  tier: 'free',
  providers: [{ id: 'gemini', tier: 'free' }, { id: 'deepseek' }],
  visitorDailyPages: 5,
  maxPagesPerRead: 4,
};
const GEMINI_ONLY: FreeCloudStatus = { ...BOTH, providers: [{ id: 'gemini', tier: 'free' }] };

let root: Root | null = null;
let host: HTMLElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  localStorage.removeItem(CLOUD_PROVIDER_KEY);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  localStorage.removeItem(CLOUD_PROVIDER_KEY);
});

function show(freeCloud: FreeCloudStatus, provider?: FreeCloudProviderId) {
  const picks: FreeCloudProviderId[] = [];
  const render = (p?: FreeCloudProviderId) =>
    act(() => {
      root ??= createRoot(host);
      root.render(
        <PhotosScreen
          files={[]}
          busy={false}
          progress={null}
          error={null}
          prompt={null}
          onAddFiles={() => undefined}
          onMoveFile={() => undefined}
          onRemoveFile={() => undefined}
          onReadInvoice={() => undefined}
          freeCloud={freeCloud}
          cloudProvider={p}
          onCloudProviderChange={(id) => {
            picks.push(id);
            render(id);
          }}
          onReadInCloud={() => undefined}
          onBack={() => undefined}
        />,
      );
    });
  render(provider);
  return picks;
}

const radios = () => [...host.querySelectorAll<HTMLInputElement>('input[name="cloud-reader"]')];

describe('choosing the cloud reader', () => {
  it('offers Gemini and DeepSeek when both are set up, and the notice follows the pick', () => {
    const picks = show(BOTH, 'gemini');
    expect(radios().map((r) => r.value)).toEqual(['gemini', 'deepseek']);
    expect(host.textContent).toContain('Gemini');
    expect(host.textContent).toContain('DeepSeek');
    expect(host.textContent).toContain('Your photos go to Google to be read.');
    act(() => radios()[1]?.click());
    expect(picks).toEqual(['deepseek']);
    expect(radios()[1]?.checked).toBe(true);
    expect(host.textContent).toContain('Your photos go to DeepSeek to be read.');
    expect(host.textContent).not.toContain('Google');
  });

  it('shows no choice when only one reader is set up', () => {
    show(GEMINI_ONLY);
    expect(radios()).toHaveLength(0);
    expect(host.textContent).toContain('Your photos go to Google to be read.');
  });

  it('remembers the last pick on this device while that reader is still set up', () => {
    expect(pickCloudProvider(BOTH, loadCloudProviderChoice())).toBe('gemini');
    saveCloudProviderChoice('deepseek');
    expect(loadCloudProviderChoice()).toBe('deepseek');
    expect(pickCloudProvider(BOTH, loadCloudProviderChoice())).toBe('deepseek');
    // DeepSeek turned off on the site: back to the first one set up.
    expect(pickCloudProvider(GEMINI_ONLY, loadCloudProviderChoice())).toBe('gemini');
    localStorage.setItem(CLOUD_PROVIDER_KEY, 'something-else');
    expect(loadCloudProviderChoice()).toBeNull();
  });
});
