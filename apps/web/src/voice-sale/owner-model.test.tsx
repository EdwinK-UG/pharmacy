// @vitest-environment happy-dom
import { markOwnerConfirmed, clearOwnerConfirm } from '../auth/owner-confirm.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceSaleView } from './VoiceSaleView.js';

const auth = vi.hoisted(() => ({
  user: { role: 'owner', id: 'owner', active: true },
  locked: false,
  can: vi.fn(),
  voiceSale: { enabled: true },
}));
vi.mock('../auth/session.js', () => ({
  getCurrentUser: () => (auth.locked ? null : auth.user),
  subscribeCurrentUser: () => () => undefined,
}));
vi.mock('../auth/context.js', () => ({ useAuth: () => auth }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  auth.can.mockReset();
  auth.locked = false;
  markOwnerConfirmed('owner', Date.now(), '01'.repeat(32));
});

afterEach(() => {
  act(() => root.unmount());
  clearOwnerConfirm();
  container.remove();
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
});

describe('owner speech-model installation', () => {
  it('offers the verified model size only on the owner test URL', async () => {
    auth.can.mockReturnValue(true);
    const browser = await import('./browser-whisper.js');
    const probe = vi.spyOn(browser, 'openBrowserWhisper').mockResolvedValue('missing');
    try {
      await act(async () => root.render(<VoiceSaleView />));
      expect(probe).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Download Whisper');
      window.history.replaceState({}, '', '/?experiments=whisper-browser');
      await act(async () => root.render(<VoiceSaleView />));
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(container.textContent).toContain('Download Whisper speech model (about 955 MB)');
      auth.locked = true;
      await act(async () => root.render(<VoiceSaleView />));
      expect(container.textContent).not.toContain('Download Whisper');
    } finally {
      window.history.replaceState({}, '', '/');
      probe.mockRestore();
    }
  });

  it('refuses a lock during authorization and skips unchanged saves', async () => {
    auth.can.mockReturnValue(true);
    const invoke = vi.fn(async (command: string) => {
      if (command.endsWith('challenge')) {
        clearOwnerConfirm();
        return 'nonce';
      }
      return { state: 'missing' };
    });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke } });
    await act(async () => root.render(<VoiceSaleView />));
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-save"]')?.disabled,
    ).toBe(true);
    const { removeDesktopModel } = await import('./desktop-speech.js');
    await act(async () => {
      await expect(removeDesktopModel('owner')).rejects.toThrow(/owner password/);
    });
    expect(invoke.mock.calls.some(([cmd]) => cmd.endsWith('remove'))).toBe(false);
  });

  it('revokes an already authorized transfer on lock and ignores a late completion', async () => {
    let finish: () => void = () => undefined;
    let signal: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      signal = resolve;
    });
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd.endsWith('challenge')) return 'nonce';
      if (cmd.endsWith('install')) {
        signal();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
    });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke } });
    const { installDesktopModel } = await import('./desktop-speech.js');
    const transfer = installDesktopModel(
      'owner',
      'https://models.example.com/model.bin',
      'a'.repeat(64),
    );
    await started;
    auth.locked = true;
    clearOwnerConfirm();
    expect(invoke.mock.calls.some(([cmd]) => cmd.endsWith('_revoke'))).toBe(true);
    finish();
    await expect(transfer).rejects.toThrow(/Session changed/);
  });

  it('keeps model settings behind settings.manage', async () => {
    const invoke = vi.fn();
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke } });
    auth.can.mockReturnValue(false);
    await act(async () => root.render(<VoiceSaleView />));
    expect(auth.can).toHaveBeenCalledWith('settings.manage');
    expect(container.querySelector('form')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('passes the owner URL and hash to the desktop verifier and removes the installed model', async () => {
    let installed = false;
    const invoke = vi.fn(async (command: string) => {
      switch (command) {
        case 'plugin:voice|voice_model_challenge':
          return 'nonce';
        case 'plugin:voice|voice_model_install':
          installed = true;
          return;
        case 'plugin:voice|voice_model_remove':
          installed = false;
          return;
        case 'plugin:voice|voice_model_status':
          return installed
            ? { state: 'ready', bytes: 20_000_000, sha256: 'a'.repeat(64) }
            : { state: 'missing' };
      }
    });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke } });
    auth.can.mockReturnValue(true);
    await import('./desktop-speech.js');
    await act(async () => root.render(<VoiceSaleView />));
    expect(container.textContent).toContain('Model not installed.');
    const fields = container.querySelectorAll<HTMLInputElement>('form input');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      for (const [i, value] of ['https://models.example.com/model.bin', 'a'.repeat(64)].entries()) {
        const field = fields.item(i);
        setValue?.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await act(async () => {
      container
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(invoke).toHaveBeenCalledWith(
      'plugin:voice|voice_model_install',
      {
        url: 'https://models.example.com/model.bin',
        sha256: 'a'.repeat(64),
        approval: { userId: 'owner', signature: expect.stringMatching(/^[a-f0-9]{128}$/) },
      },
      undefined,
    );
    expect(container.textContent).toContain('Verified Whisper model installed');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Remove model')
        ?.click();
    });
    expect(invoke).toHaveBeenCalledWith(
      'plugin:voice|voice_model_remove',
      { approval: { userId: 'owner', signature: expect.any(String) } },
      undefined,
    );
    expect(container.textContent).toContain('Model not installed.');
  });
});
