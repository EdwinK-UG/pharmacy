// @vitest-environment happy-dom
import { DEFAULT_PHARMACY_SYNONYMS, PharmacySearchIndex, indexSaleProduct } from '@dawa/search';
import { LearningSetting } from './LearningSetting.js';
import { recordVoiceChoices } from './learning.js';
import { TalkKeySetting } from './TalkKeySetting.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { guidedSaleExperimentOn, voiceSaleExperimentOn } from '../guided-sale/flag.js';
import type { PosProductRecord } from '../pos/RetailPos.js';
import {
  parkVoiceDraft,
  resumeVoiceDraft,
  reconcileVoiceDraft,
  claimVoiceDraft,
  peekVoiceDraft,
  resetVoiceDraftForTests,
  takeVoiceDraft,
} from './draft-store.js';
import {
  VOICE_UNAVAILABLE_MESSAGE,
  checkOnDeviceSpeechAvailability,
  chooseSpeechEngine,
  installOnDeviceSpeechPack,
  startOnDeviceSpeech,
  type BrowserSpeechRecognitionInstance,
} from './speech.js';
import VoiceSalePanel, {
  type VoiceSaleCartAddition,
  type VoiceSalePanelProps,
} from './VoiceSalePanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makePosProduct(
  over: Partial<PosProductRecord> & { id: string; brandName: string; genericName: string },
): PosProductRecord {
  return {
    genericId: null,
    synonyms: [],
    strengthValue: '500',
    strengthUnit: 'mg',
    dosageForm: 'tablet',
    kind: 'medicine',
    regClass: 'OTC',
    units: [
      { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 200, splittable: true },
      { level: 'strip', name: 'Strip of 10', baseQty: 10, sellPriceUgx: 2000, splittable: true },
      { level: 'pack', name: 'Box of 100', baseQty: 100, sellPriceUgx: 18000, splittable: true },
    ],
    barcodes: [],
    batches: [],
    totalSellableBase: 200,
    ...over,
  };
}

const PANADOL = makePosProduct({
  id: 'p-panadol',
  brandName: 'Panadol',
  genericName: 'Paracetamol',
  regClass: 'OTC',
});
const CETIRIZINE = makePosProduct({
  id: 'p-cetirizine',
  brandName: 'Zyrtec',
  genericName: 'Cetirizine',
  strengthValue: '10',
  regClass: 'OTC',
});
const AMOXICILLIN = makePosProduct({
  id: 'p-amox',
  brandName: 'Amoxil',
  genericName: 'Amoxicillin',
  regClass: 'ClassB',
});

const PRODUCTS_MAP = new Map<string, PosProductRecord>([
  [PANADOL.id, PANADOL],
  [CETIRIZINE.id, CETIRIZINE],
  [AMOXICILLIN.id, AMOXICILLIN],
]);
const NDA_IDS = new Set([PANADOL.id, CETIRIZINE.id, AMOXICILLIN.id]);

function simpleSearch(query: string) {
  const q = query.toLowerCase();
  const hits: { productId: string; score: number }[] = [];
  for (const p of PRODUCTS_MAP.values()) {
    const hay = `${p.brandName} ${p.genericName} ${p.strengthValue}`.toLowerCase();
    if (q.split(/\s+/).some((w) => w.length >= 3 && hay.includes(w))) {
      hits.push({ productId: p.id, score: 100 });
    }
  }
  return hits;
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  resetVoiceDraftForTests();
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container.remove();
});

/** Makes every press in this test a hold: the clock moves a second on each reading. */
function holdPresses() {
  let clock = 1_800_000_000_000;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1000));
  onTestFinished(() => spy.mockRestore());
}

function renderPanel(over: Partial<VoiceSalePanelProps> = {}) {
  const onAddLines = vi.fn<(lines: readonly VoiceSaleCartAddition[]) => void>();
  const onClose = vi.fn();
  const requestApproval = vi.fn<(req: ApprovalRequest) => Promise<ApprovalOutcome | null>>(
    async () => ({ approverUserId: 'usr-pharm', reason: '' }),
  );
  const props: VoiceSalePanelProps = {
    open: true,
    userId: 'usr-cashier',
    userRole: 'dispenser',
    canDutySignIn: false,
    locked: false,
    productsById: PRODUCTS_MAP,
    catalogVersion: 1,
    searchCatalogue: simpleSearch,
    defaultUnitChoice: 'strip',
    onAddLines,
    onClose,
    requestApproval,
    ndaRegisteredOverride: NDA_IDS,
    speechAvailabilityOverride: 'unavailable',
    ...over,
  };
  if (!root) root = createRoot(container);
  act(() => {
    root?.render(<VoiceSalePanel {...props} />);
  });
  return {
    props,
    onAddLines,
    onClose,
    requestApproval,
    rerender(next: Partial<VoiceSalePanelProps>) {
      act(() => {
        root?.render(<VoiceSalePanel {...props} {...next} />);
      });
    },
  };
}

describe('voice sale: experiment flags (flag.ts)', () => {
  it('supports guided-sale and voice-sale together and clears all on empty ?experiments=', () => {
    expect(guidedSaleExperimentOn()).toBe(false);
    expect(voiceSaleExperimentOn()).toBe(false);

    // Turning on guided-sale, then voice-sale keeps both on
    window.history.replaceState({}, '', '/?experiments=guided-sale');
    expect(guidedSaleExperimentOn()).toBe(true);
    expect(voiceSaleExperimentOn()).toBe(false);

    window.history.replaceState({}, '', '/?experiments=voice-sale');
    expect(voiceSaleExperimentOn()).toBe(true);
    expect(guidedSaleExperimentOn()).toBe(true);

    // Comma list enables both in one visit
    window.localStorage.clear();
    window.history.replaceState({}, '', '/?experiments=guided-sale,voice-sale');
    expect(guidedSaleExperimentOn()).toBe(true);
    expect(voiceSaleExperimentOn()).toBe(true);

    // Empty ?experiments= clears all
    window.history.replaceState({}, '', '/?experiments=');
    expect(guidedSaleExperimentOn()).toBe(false);
    expect(voiceSaleExperimentOn()).toBe(false);
    expect(window.localStorage.getItem('dawa.experiments')).toBeNull();
  });
});

describe('voice sale: strictly on-device speech wrapper', () => {
  it('never uses online SpeechRecognition when available() is missing or processLocally cannot be set', async () => {
    // Classic online-only SpeechRecognition (no static available())
    class OnlineOnlyRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onresult = null;
      onerror = null;
      onend = null;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
    }
    const onlineGlobal = { SpeechRecognition: OnlineOnlyRecognition };
    expect(await checkOnDeviceSpeechAvailability('en-US', onlineGlobal)).toBe('unavailable');

    const onError = vi.fn();
    const session = startOnDeviceSpeech({
      globalObj: onlineGlobal,
      onTranscript: vi.fn(),
      onEnd: vi.fn(),
      onError,
    });
    expect(session).toBeNull();
    expect(onError).toHaveBeenCalledWith(VOICE_UNAVAILABLE_MESSAGE);

    // Browser exposes available() but refuses processLocally = true on the instance
    class RefusingLocalRecognition {
      static available = vi.fn(async () => 'available');
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      get processLocally() {
        return false;
      }
      set processLocally(_v: boolean) {
        // ignored by browser
      }
      onresult = null;
      onerror = null;
      onend = null;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
    }
    const refusingGlobal = { SpeechRecognition: RefusingLocalRecognition };
    const onError2 = vi.fn();
    const s2 = startOnDeviceSpeech({
      globalObj: refusingGlobal,
      onTranscript: vi.fn(),
      onEnd: vi.fn(),
      onError: onError2,
    });
    expect(s2).toBeNull();
    expect(onError2).toHaveBeenCalledWith(VOICE_UNAVAILABLE_MESSAGE);
  });

  it('requires the local property even when the browser reports available', () => {
    const start = vi.fn();
    class MissingLocal {
      static available = () => 'available';
      start = start;
    }
    const session = startOnDeviceSpeech({
      globalObj: { SpeechRecognition: MissingLocal },
      onEnd: vi.fn(),
      onTranscript: vi.fn(),
      onError: vi.fn(),
    });
    expect(session).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['blur', 'error', 'cancel', 'release', 'space', 'F6'])(
    'drops incomplete browser speech on %s',
    async (how) => {
      const sessions: BrowserSpeechRecognitionInstance[] = [];
      class Local implements BrowserSpeechRecognitionInstance {
        static available = () => 'available';
        processLocally = false;
        lang = '';
        continuous = false;
        interimResults = false;
        maxAlternatives = 1;
        onresult = null;
        onerror = null;
        onend = null;
        start() {
          sessions.push(this);
        }
        stop = vi.fn();
        abort = vi.fn();
      }
      const panel = renderPanel({
        speechGlobalOverride: { SpeechRecognition: Local },
        speechAvailabilityOverride: 'available',
      });
      await act(async () => {});
      const mic = container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-mic-btn"]');
      if (!mic) throw new Error('Missing mic');
      const press = (down: boolean) => {
        if (how === 'space' || how === 'F6')
          (how === 'F6' ? window : mic).dispatchEvent(
            new KeyboardEvent(down ? 'keydown' : 'keyup', {
              key: how === 'F6' ? 'F6' : ' ',
              bubbles: true,
            }),
          );
        else
          mic.dispatchEvent(
            new PointerEvent(down ? 'pointerdown' : 'pointerup', {
              bubbles: true,
              button: 0,
              pointerId: 1,
            }),
          );
      };
      act(() => press(true));
      const session = sessions[0];
      if (!session) throw new Error('No capture');
      const late = session.onend;
      act(() => {
        session.onresult?.({
          resultIndex: 0,
          results: [
            {
              length: 1,
              isFinal: ['blur', 'error', 'cancel'].includes(how),
              0: { transcript: 'Panadol nine strips' },
            },
          ],
        });
      });
      expect(container.querySelector('textarea')?.value).toBe('');
      act(() => {
        if (how === 'blur') window.dispatchEvent(new Event('blur'));
        else if (how === 'error') session.onerror?.({ error: 'no-speech' });
        else if (how === 'cancel')
          mic.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
        else press(false);
        late?.();
      });
      expect(container.querySelector('textarea')?.value).toBe('');
      expect(addButton()).toBeNull();
      expect(panel.onAddLines).not.toHaveBeenCalled();
    },
  );

  it('releases browser speech once, accepts the final result and ignores a synthetic click', async () => {
    holdPresses();
    const start = vi.fn(),
      stop = vi.fn(),
      abort = vi.fn();
    const sessions: BrowserSpeechRecognitionInstance[] = [];
    class Local implements BrowserSpeechRecognitionInstance {
      static available = () => 'available';
      processLocally = false;
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onresult = null;
      onend = null;
      onerror = null;
      start() {
        sessions.push(this);
        start();
      }
      stop = stop;
      abort = abort;
    }
    await act(async () => {
      renderPanel({
        speechGlobalOverride: { SpeechRecognition: Local },
        speechAvailabilityOverride: 'available',
      });
    });
    const mic = container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-mic-btn"]');
    if (!mic) throw new Error('Missing microphone');
    act(() => {
      mic.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    act(() => {
      mic.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      mic.click();
    });
    expect(start).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
    act(() => {
      sessions[0]?.onresult?.({
        resultIndex: 0,
        results: [{ length: 1, isFinal: true, 0: { transcript: 'Panadol one strip' } }],
      });
      sessions[0]?.onend?.();
    });
    expect(container.querySelector('textarea')?.value).toBe('Panadol one strip');
    expect(addButton()).toBeNull();
  });

  it('calls available({ langs: [en-US], processLocally: true }) and starts with processLocally = true', async () => {
    const started: BrowserSpeechRecognitionInstance[] = [];
    const availableSpy = vi.fn(async () => 'available');
    class OnDeviceRecognition implements BrowserSpeechRecognitionInstance {
      static available = availableSpy;
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      processLocally?: boolean;
      onresult = null;
      onerror = null;
      onend = null;
      start = vi.fn(() => {
        started.push(this);
      });
      stop = vi.fn();
      abort = vi.fn();
    }
    const fakeGlobal = { SpeechRecognition: OnDeviceRecognition };
    expect(await checkOnDeviceSpeechAvailability('en-US', fakeGlobal)).toBe('available');
    expect(availableSpy).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });

    const handle = startOnDeviceSpeech({
      globalObj: fakeGlobal,
      onTranscript: vi.fn(),
      onEnd: vi.fn(),
      onError: vi.fn(),
    });
    expect(handle).not.toBeNull();
    expect(started).toHaveLength(1);
    expect(started[0]?.processLocally).toBe(true);
    expect(started[0]?.lang).toBe('en-US');
    handle?.stop();
  });
});

describe('desktop Whisper selection and capture', () => {
  function desktopEnvironment(model: 'ready' | 'missing' | 'invalid' = 'ready') {
    let receive: ((event: { data: unknown }) => void) | null = null;
    let pending: ((text: string) => void) | undefined;
    let rejectPending: (() => void) | undefined;
    const audio: Uint8Array[] = [];
    const stopTrack = vi.fn();
    const disconnect = vi.fn();
    const close = vi.fn(async () => {});
    const invoke = vi.fn(
      (command: string, body?: Uint8Array, request?: { headers: Record<string, string> }) => {
        void request;
        if (command === 'plugin:voice|voice_model_status') {
          return Promise.resolve({ state: model, bytes: 10, sha256: 'a'.repeat(64) });
        }
        if (command === 'plugin:voice|voice_transcribe' && body) {
          audio.push(body);
          return new Promise<string>((resolve, reject) => {
            rejectPending = () => reject(new Error('model unavailable'));
            pending = resolve;
          });
        }
        return Promise.resolve();
      },
    );
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke } });
    vi.stubGlobal(
      'AudioContext',
      class {
        audioWorklet = { addModule: vi.fn(async () => {}) };
        destination = {};
        createMediaStreamSource() {
          return { connect: (node: unknown) => node, disconnect };
        }
        close = close;
        resume = vi.fn(async () => {});
      },
    );
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        port = {
          set onmessage(fn: (event: { data: unknown }) => void) {
            receive = fn;
          },
          postMessage(message: string) {
            if (message === 'finish') receive?.({ data: { done: true } });
          },
          close: vi.fn(),
        };
        connect() {}
        disconnect = disconnect;
      },
    );
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) },
    });
    return {
      invoke,
      audio,
      stopTrack,
      fail: () => rejectPending?.(),
      complete: (text: string) => pending?.(text),
      emit: (pcm: Float32Array) => receive?.({ data: { pcm, used: pcm.length } }),
    };
  }

  afterEach(() => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    Reflect.deleteProperty(navigator, 'mediaDevices');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('times owner browser Whisper with the talk key, stock hints and final cart confirmation', async () => {
    holdPresses();
    const capture = desktopEnvironment();
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    window.history.replaceState({}, '', '/?experiments=whisper-browser');
    const browser = await import('./browser-whisper.js');
    const transcribe = vi.fn(async () => 'Panadol 1 strip');
    vi.spyOn(browser, 'openBrowserWhisper').mockResolvedValue({ bytes: 954562154, transcribe });
    const panel = renderPanel({ userRole: 'owner' });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' })));
    await act(async () => {
      capture.emit(new Float32Array([0.5]));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'F6' }));
    });
    expect(transcribe).toHaveBeenCalledWith(
      expect.any(Float32Array),
      expect.stringContaining('Panadol'),
      expect.anything(),
    );
    expect(container.textContent).toMatch(/Whisper · Transcribed in \d+\.\d{2} s/);
    expect(panel.onAddLines).not.toHaveBeenCalled();
    panel.rerender({ locked: true });
    expect(container.textContent).not.toContain('Transcribed in');
  });

  it('chooses desktop Whisper before checking the browser, and types when no local engine exists', async () => {
    const browser = vi.fn(() => 'available');
    const globalObj = { SpeechRecognition: { available: browser } };
    expect((await chooseSpeechEngine(globalObj)).source).toBe('on_device');
    const env = desktopEnvironment();
    browser.mockClear();
    expect((await chooseSpeechEngine(globalObj)).source).toBe('on_device_whisper');
    expect(browser).not.toHaveBeenCalled();
    expect(env.invoke).toHaveBeenCalledWith(
      'plugin:voice|voice_model_status',
      undefined,
      undefined,
    );
    env.invoke.mockResolvedValue({ state: 'missing', bytes: 0, sha256: '' });
    expect((await chooseSpeechEngine(globalObj)).source).toBe('on_device');
    expect((await chooseSpeechEngine({})).source).toBe('typed');
  });

  it.each(['close', 'lock', 'sign-out'] as const)(
    'stops and clears pending PCM on %s',
    async (action) => {
      holdPresses();
      const env = desktopEnvironment();
      const panel = renderPanel();
      await act(async () => {
        await chooseSpeechEngine();
      });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' }));
      });
      const pcm = new Float32Array([0.5, 0.25]);
      await act(async () => {
        env.emit(pcm);
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'F6' }));
      });
      expect([...pcm]).toEqual([0, 0]);
      expect(env.stopTrack).toHaveBeenCalledOnce();
      expect(env.audio[0]?.some(Boolean)).toBe(true);

      if (action === 'close') {
        act(() =>
          container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-close"]')?.click(),
        );
      } else panel.rerender(action === 'lock' ? { locked: true } : { userId: null });
      expect(env.audio[0]?.some(Boolean)).toBe(false);
      expect(env.invoke).toHaveBeenCalledWith(
        'plugin:voice|voice_cancel',
        expect.any(Object),
        undefined,
      );
      await act(async () => env.complete('Panadol one strip'));
      expect(
        container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]')?.value,
      ).toBe('');
    },
  );

  it('requires registration before capture, discards late results after typing and falls back on failure', async () => {
    holdPresses();
    const env = desktopEnvironment();
    const panel = renderPanel({ ndaRegisteredOverride: null });
    await act(async () => {
      await chooseSpeechEngine();
    });
    const mic = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-mic-btn"]');
    expect(mic()?.disabled).toBe(true);
    panel.rerender({ ndaRegisteredOverride: NDA_IDS });
    await checkOrder('Panadol one strip');
    expect(addButton()?.disabled).toBe(false);
    const speak = async () => {
      await act(async () => {
        mic()?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      });
      expect(addButton()).toBeNull();
      await act(async () => {
        env.emit(new Float32Array([0.4]));
        mic()?.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      });
    };
    await speak();
    expect(env.stopTrack).toHaveBeenCalledOnce();
    const input = container.querySelector('textarea');
    if (!input) throw new Error('Missing input');
    act(() => setTextareaValue(input, 'Panadol two strips'));
    await act(async () => env.complete('Panadol nine strips'));
    expect(input.value).toBe('Panadol two strips');
    expect(addButton()).toBeNull();
    await speak();
    await act(async () => env.fail());
    expect(mic()).toBeNull();
    expect(env.audio).toHaveLength(2);
    expect(env.audio.every((a) => !a.some(Boolean))).toBe(true);
  });

  it('cancels a held microphone on loss of focus', async () => {
    const env = desktopEnvironment();
    renderPanel();
    await act(async () => {
      await chooseSpeechEngine();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' }));
    });
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(env.stopTrack).toHaveBeenCalledOnce();
    expect(env.audio).toHaveLength(0);
  });

  it('feeds Whisper text through the existing confirmation and clears the draft input on Add', async () => {
    holdPresses();
    const env = desktopEnvironment();
    const { onAddLines } = renderPanel();
    await act(async () => {
      await chooseSpeechEngine();
    });
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' })));
    await act(async () => {
      env.emit(new Float32Array([0.5]));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'F6' }));
      env.complete('Panadol 1 strip');
    });
    expect(env.audio[0]?.some(Boolean)).toBe(false);
    const request = env.invoke.mock.calls.find(([cmd]) => cmd === 'plugin:voice|voice_transcribe');
    expect(atob(request?.[2]?.headers['x-voice-prompt'] ?? '')).toContain('Panadol');
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]');
    expect(input?.value).toBe('Panadol 1 strip');
    expect(onAddLines).not.toHaveBeenCalled();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="voice-sale-understand-btn"]')
        ?.click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-add-btn"]')?.click(),
    );
    expect(onAddLines).toHaveBeenCalledWith([
      { productId: PANADOL.id, qty: 1, targetUnitLevel: 'strip' },
    ]);
    expect(input?.value).toBe('');
  });
});

function addButton() {
  return container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-add-btn"]');
}
async function checkOrder(text: string) {
  const input = container.querySelector('textarea');
  if (!input) throw new Error('Missing input');
  act(() => setTextareaValue(input, text));
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="voice-sale-understand-btn"]')
      ?.click(),
  );
}

function byId(id: string) {
  const element = container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!element) throw new Error('Missing ' + id);
  return element;
}

async function manualQuery(query: string) {
  const field = container.querySelector<HTMLInputElement>('input[placeholder^="Search stock"]');
  if (!field) throw new Error('Missing stock search');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, query);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('voice sale: counter orders', () => {
  it('checks the two typed medicines separately against the Sell index and only adds on confirmation', async () => {
    const products = [
      { ...PANADOL, id: 'c', brandName: 'Cetamol', synonyms: ['Panadol'] },
      { ...PANADOL, id: 's', brandName: 'Simdol' },
      { ...CETIRIZINE, id: 'z', brandName: 'Codimex-ct' },
    ];
    const index = new PharmacySearchIndex(
      products.map((p) => indexSaleProduct(p, 0)),
      DEFAULT_PHARMACY_SYNONYMS,
    );
    const searchCatalogue = vi.fn((q: string, n: number) => index.search(q, n));
    const panel = renderPanel({
      productsById: new Map(products.map((p) => [p.id, p])),
      ndaRegisteredOverride: new Set(products.map((p) => p.id)),
      searchCatalogue,
    });
    await checkOrder('Three tablets of Panadol Two tablets of cetirizine');
    expect(searchCatalogue.mock.calls).toEqual([
      ['Panadol', 48],
      ['cetirizine', 48],
    ]);
    expect(container.querySelectorAll('[data-amber]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid^="voice-tokens"]')).toBeNull();
    expect(container.textContent).not.toMatch(
      /\[product\]|\[ignored\]|multiple numbers|Sertraline|Cetamol|Simdol|Paracetamol/i,
    );
    const missing = byId('voice-row-0');
    expect(missing.textContent).toContain("Panadol isn't in your stock");
    expect(missing.textContent).toContain('3 tablets');
    expect(missing.querySelector('input[type=search]')).not.toBeNull();
    expect(missing.textContent).not.toMatch(/codimex|cetirizine/i);
    expect(byId('voice-row-1').textContent).not.toContain('Panadol');
    expect(byId('voice-row-1').querySelector('details')?.open).toBe(false);
    expect(byId('voice-row-1').textContent).toMatch(/Codimex-ct.*Cetirizine.*10mg.*tablet/);
    expect(addButton()?.disabled).toBe(true);
    expect(addButton()?.textContent).toBe('Add 2 to cart');
    expect(byId('voice-row-1').textContent).toContain('Ready');
    expect(byId('voice-qty-1')).toHaveProperty('value', '2');
    expect(byId('voice-unit-1')).toHaveProperty('value', 'tablet');
    expect(addButton()?.disabled).toBe(true);
    await manualQuery('Panadol');
    expect(missing.textContent).not.toContain('Cetamol');
    act(() => byId('voice-remove-0').click());
    expect(addButton()?.disabled).toBe(false);
    expect(addButton()?.textContent).toBe('Add 1 to cart');
    expect(panel.onAddLines).not.toHaveBeenCalled();
    await act(async () => addButton()?.click());
    expect(panel.onAddLines).toHaveBeenCalledWith([
      { productId: 'z', qty: 2, targetUnitLevel: 'tablet' },
    ]);
    expect(container.querySelector('textarea')?.value).toBe('');
  });

  it('shows one reason at a time and requires a deliberate quantity choice', async () => {
    const panel = renderPanel();
    await checkOrder('Panadol for a child');
    expect(byId('voice-reason-0').textContent).toBe('Say how many');
    expect(byId('voice-qty-0')).toHaveProperty('value', '');
    act(() => byId('voice-confirm-default-0').click());
    expect(byId('voice-reason-0').textContent).toBe('Check patient details');
    expect(addButton()?.disabled).toBe(true);
    act(() => byId('voice-context-check-0').click());
    expect(addButton()?.disabled).toBe(false);
    act(() => byId('voice-sale-close').click());
    expect(panel.onAddLines).not.toHaveBeenCalled();
    expect(panel.onClose).toHaveBeenCalledOnce();
  });

  it('blocks a conflicting register form even after a manual pick and count', async () => {
    const panel = renderPanel({
      productsById: new Map([[PANADOL.id, { ...PANADOL, dosageForm: 'capsule' }]]),
    });
    await checkOrder('Panadol two tablets');
    expect(byId('voice-reason-0').textContent).toBe('Check the dosage form');
    act(() => byId('voice-cand-0-1').click());
    expect(byId('voice-reason-0').textContent).toContain('Dosage form does not match');
    const select = byId('voice-unit-0') as HTMLSelectElement;
    act(() => {
      select.value = 'tablet';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => {
      const input = byId('voice-qty-0');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '2');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(addButton()?.disabled).toBe(true);
    await act(async () => addButton()?.click());
    expect(panel.onAddLines).not.toHaveBeenCalled();
  });

  it('keeps manual results scoped to their row through other edits and out of order responses', async () => {
    const pending = new Map<string, (hits: ReturnType<typeof simpleSearch>) => void>();
    renderPanel({
      searchCatalogue: (query) =>
        query.startsWith('P')
          ? new Promise<ReturnType<typeof simpleSearch>>((resolve) => pending.set(query, resolve))
          : simpleSearch(query),
    });
    await checkOrder('Unknown two tablets and cetirizine 1 strip');
    await manualQuery('Pa');
    await manualQuery('Panadol');
    act(() => {
      const qty = byId('voice-qty-1');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(qty, '2');
      qty.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => pending.get('Panadol')?.(simpleSearch('Panadol')));
    await act(async () => pending.get('Pa')?.([]));
    expect(byId('voice-result-0').textContent).toContain('Panadol');
    expect(byId('voice-row-1').textContent).not.toContain('Panadol');
    expect(addButton()?.disabled).toBe(true);
  });

  it('preselects a close-sounding stock name in amber and keeps the manual lookup', async () => {
    renderPanel();
    await checkOrder('Banado 2 strips');
    // Edwin, 19 Dec 2026: the most likely medicine is preselected, amber, with what was heard.
    expect(byId('voice-picked-0').textContent).toBe('Panadol');
    expect(byId('voice-row-0').getAttribute('data-amber')).toBe('true');
    expect(byId('voice-reason-0').textContent).toContain('Heard "Banado"');
    expect(addButton()?.disabled).toBe(false);
    act(() =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Other product…')
        ?.click(),
    );
    await manualQuery('Banado');
    act(() =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Sounds like…')
        ?.click(),
    );
    expect(byId('voice-result-0').textContent).toContain('Panadol');
    expect(addButton()?.disabled).toBe(true);
    act(() => byId('voice-result-0').click());
    // The chosen product sounds like what was heard, so the spoken count stays.
    expect(byId('voice-unit-0')).toHaveProperty('value', 'strip');
    expect(byId('voice-qty-0')).toHaveProperty('value', '2');
    expect(addButton()?.disabled).toBe(false);
  });
});

describe('voice sale: VoiceSalePanel UI and safety gates', () => {
  it.each([
    'one-half a tablet twice daily for five days',
    '½ a tablet twice daily for five days',
    '1⁄2 a tablet twice daily for five days',
    '0,5 tablets',
    'one and a quarter tablets',
    'two tablets twice daily',
    '1 tablet twice a week for 2 weeks',
    'one tablet at night',
    'two tablets twice daily for 5 days as needed',
    '1 tablet every 8 hours for 3 days',
    'one tablet twice daily for 3 weeks old',
    'one or two tablets twice daily for five days',
    'two tablets bid',
    '1x3',
    'for a child 8 kg',
    'for an infant weighing 8 kilos',
    'for a baby of 8',
    '250 mg two tablets',
    '650 two strips',
    'Extra two strips',
  ])('never publishes an ambiguous or conflicting order (%s)', async (phrase) => {
    const panel = renderPanel();
    await checkOrder('Panadol ' + phrase);
    expect(addButton()?.disabled).toBe(true);
    await act(async () => {
      addButton()?.click();
    });
    expect(panel.onAddLines).not.toHaveBeenCalled();
    expect(peekVoiceDraft()).toBeNull();
  });
  it.each([
    'a kid',
    'a five-year-old',
    'pregnancy',
    'breast feeding',
    'a child aged 5',
    'a baby 3 weeks old',
  ])('checks context for %s without changing the quantity', async (detail) => {
    const panel = renderPanel();
    await checkOrder('Panadol two strips for ' + detail);
    expect(addButton()?.disabled).toBe(true);
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-testid="voice-context-check-0"]')?.click(),
    );
    await act(async () => addButton()?.click());
    expect(panel.requestApproval).toHaveBeenCalledOnce();
    expect(panel.onAddLines).toHaveBeenCalledWith([
      { productId: PANADOL.id, qty: 2, targetUnitLevel: 'strip', reviewedBy: 'usr-pharm' },
    ]);
    expect(JSON.stringify(peekVoiceDraft())).not.toContain('context_');
  });

  it('uses the shop duty scope and invalidates a Class C confirmation when it changes', async () => {
    const productsById = new Map([[PANADOL.id, { ...PANADOL, regClass: 'ClassC' }]]);
    const panel = renderPanel({ productsById, dutyScope: 'classes_a_b' });
    await checkOrder('Panadol two tablets');
    expect(addButton()?.disabled).toBe(false);
    panel.rerender({ dutyScope: 'classes_a_b_c' });
    expect(addButton()).toBeNull();
    await checkOrder('Panadol two tablets');
    await act(async () => addButton()?.click());
    expect(panel.requestApproval).toHaveBeenCalledOnce();
    expect(panel.onAddLines).toHaveBeenCalledWith([
      { productId: PANADOL.id, qty: 2, targetUnitLevel: 'tablet', reviewedBy: 'usr-pharm' },
    ]);
  });

  it('keeps the old selection blocked during a replacement search', async () => {
    const panel = renderPanel();
    await checkOrder('Panadol two strips');
    expect(addButton()?.disabled).toBe(false);
    act(() =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent?.includes('Other product'))
        ?.click(),
    );
    const field = container.querySelector('input[placeholder^="Search stock"]');
    if (!field) throw new Error('Missing manual search');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        field,
        'Zyrtec',
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(addButton()?.disabled).toBe(true);
    await act(async () => addButton()?.click());
    expect(panel.onAddLines).not.toHaveBeenCalled();
  });
  it('does not transfer a count or dose to an incompatible selected strength', async () => {
    const panel = renderPanel();
    await checkOrder('Panadol 250 mg 1x2x5');
    expect(byId('voice-reason-0').textContent).toContain('Heard 250mg');
    expect(byId('voice-cand-0-1').textContent).toContain('500mg');
    expect(addButton()?.disabled).toBe(true);
    const choice = container.querySelector<HTMLButtonElement>('[data-testid="voice-cand-0-1"]');
    if (!choice) throw new Error('Missing product');
    act(() => choice.click());
    expect(byId('voice-qty-0')).toHaveProperty('value', '');
    expect(addButton()?.disabled).toBe(true);
    expect(byId('voice-reason-0').textContent).toContain('Heard 250mg');
    expect(panel.onAddLines).not.toHaveBeenCalled();
  });

  it('confirms the explicit quantity once without deriving a dose from duration', async () => {
    const { onAddLines } = renderPanel();
    await checkOrder('Panadol two strips for a week');
    expect(addButton()?.disabled).toBe(true);
    act(() =>
      container.querySelector<HTMLInputElement>('[data-testid="voice-context-check-0"]')?.click(),
    );
    await act(async () => addButton()?.click());
    expect(onAddLines).toHaveBeenCalledWith([
      { productId: PANADOL.id, qty: 2, targetUnitLevel: 'strip' },
    ]);
  });
  it('requires a fresh unit and count after switching to a product without strips', async () => {
    const alt = makePosProduct({
      id: 'alt',
      brandName: 'Other',
      genericName: 'Paracetamol',
      units: PANADOL.units.filter((u) => u.level !== 'strip'),
    });
    renderPanel({
      productsById: new Map([
        [PANADOL.id, PANADOL],
        [alt.id, alt],
      ]),
      ndaRegisteredOverride: new Set([PANADOL.id, alt.id]),
      searchCatalogue: () => [
        { productId: PANADOL.id, score: 100 },
        { productId: alt.id, score: 50 },
      ],
    });
    await checkOrder('Panadol two strips');
    expect(addButton()?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="voice-cand-0-2"]')).toBeNull();
    act(() =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent?.includes('Other product'))
        ?.click(),
    );
    await manualQuery('Other');
    act(() => byId('voice-result-0').click());
    expect(addButton()?.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('[data-testid="voice-qty-0"]')?.value).toBe(
      '',
    );
    expect(container.querySelector('select')?.value).toBe('');
  });
  it('drops an approval returned after a catalogue change', async () => {
    let approve: ((approval: ApprovalOutcome) => void) | undefined;
    const panel = renderPanel({
      requestApproval: () =>
        new Promise((resolve) => {
          approve = resolve;
        }),
    });
    await checkOrder('Amoxil one strip');
    act(() => addButton()?.click());
    expect(approve).toBeDefined();
    panel.rerender({ catalogVersion: 2 });
    await act(async () => approve?.({ approverUserId: 'usr-pharm', reason: '' }));
    expect(panel.onAddLines).not.toHaveBeenCalled();
    expect(peekVoiceDraft()).toBeNull();
  });
  it('invalidates rows on edits, registration and stock changes', async () => {
    const panel = renderPanel();
    await checkOrder('Panadol one strip');
    const input = container.querySelector('textarea');
    if (!input) throw new Error('Missing input');
    expect(addButton()?.disabled).toBe(false);
    act(() => setTextareaValue(input, 'Panadol two strips for a child'));
    expect(addButton()).toBeNull();
    await checkOrder('Panadol one strip');
    panel.rerender({ catalogVersion: 2, ndaRegisteredOverride: new Set() });
    expect(addButton()).toBeNull();
    // An NDA number is no longer required (Edwin, 19 Dec 2026).
    await checkOrder('Panadol one strip');
    expect(addButton()?.disabled).toBe(false);
    panel.rerender({ productsById: new Map([[PANADOL.id, { ...PANADOL, totalSellableBase: 0 }]]) });
    await checkOrder('Panadol one strip');
    expect(addButton()?.disabled).toBe(true);
    expect(panel.onAddLines).not.toHaveBeenCalled();
  });
  it('requires a fresh count when switching units and refuses a changed regimen total', async () => {
    renderPanel();
    await checkOrder('Panadol 1 x 3 x 7');
    const unit = container.querySelector('select');
    const qty = container.querySelector<HTMLInputElement>('[data-testid="voice-qty-0"]');
    if (!unit || !qty) throw new Error('Missing unit or count');
    expect(qty.value).toBe('21');
    act(() => {
      unit.value = 'strip';
      unit.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(qty.value).toBe('');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(qty, '21');
      qty.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(addButton()?.disabled).toBe(true);
  });
  it('asks for a quantity tick after picking a manual result with no count', async () => {
    renderPanel();
    await checkOrder('Unknown');
    const field = container.querySelector<HTMLInputElement>('input[placeholder^="Search stock"]');
    if (!field) throw new Error('Missing manual search');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        field,
        'Panadol',
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent?.includes('Panadol'))
        ?.click();
    });
    expect(container.querySelector('[data-testid="voice-confirm-default-0"]')).not.toBeNull();
    expect(addButton()?.disabled).toBe(true);
  });
  it('does not record a refused order and reconciles parked carts, removals and cashier changes', async () => {
    const panel = renderPanel({
      onAddLines: () => {
        throw new Error('Insufficient stock');
      },
    });
    await checkOrder('Panadol two strips');
    await act(async () => addButton()?.click());
    expect(peekVoiceDraft()).toBeNull();
    panel.rerender({ onAddLines: panel.onAddLines });
    await act(async () => addButton()?.click());
    expect(peekVoiceDraft()?.lines[0]?.finalQtyBase).toBe(20);
    parkVoiceDraft('a');
    resumeVoiceDraft('b');
    expect(peekVoiceDraft()).toBeNull();
    resumeVoiceDraft('a');
    expect(peekVoiceDraft()?.lines).toHaveLength(1);
    reconcileVoiceDraft([{ productId: PANADOL.id, qty: 1, unitBaseQty: 10 }]);
    expect(peekVoiceDraft()).toBeNull();
    await checkOrder('Panadol one strip');
    await act(async () => addButton()?.click());
    parkVoiceDraft('c');
    claimVoiceDraft(null);
    resumeVoiceDraft('c');
    expect(peekVoiceDraft()).toBeNull();
  });

  it('renders nothing when closed/off', () => {
    renderPanel({ open: false });
    expect(container.querySelector('[data-testid="voice-sale-panel"]')).toBeNull();
  });

  it('hides the microphone button when on-device speech is unavailable and shows fallback note', async () => {
    await act(async () => {
      renderPanel({ speechAvailabilityOverride: 'unavailable' });
    });
    expect(container.querySelector('[data-testid="voice-sale-mic-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="voice-sale-unavailable-msg"]')?.textContent).toBe(
      VOICE_UNAVAILABLE_MESSAGE,
    );
    expect(container.querySelector('[data-testid="voice-sale-input"]')).not.toBeNull();
  });

  it('blocks Add for an unresolved count (no quantity or duration without regimen)', async () => {
    renderPanel();
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]');
    const checkBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="voice-sale-understand-btn"]',
    );
    expect(input).not.toBeNull();
    expect(checkBtn).not.toBeNull();
    if (!input || !checkBtn) return;

    act(() => {
      setTextareaValue(input, 'Panadol');
    });
    await act(async () => {
      checkBtn.click();
    });

    const row0 = container.querySelector('[data-testid="voice-row-0"]');
    expect(row0?.getAttribute('data-amber')).toBe('true');
    const addBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-add-btn"]');
    expect(addBtn?.disabled).toBe(true);

    // Ticking "Confirm 1 strip of 10" resolves the amber line and enables Add
    const confirmDefault = container.querySelector<HTMLButtonElement>(
      '[data-testid="voice-confirm-default-0"]',
    );
    expect(confirmDefault).not.toBeNull();
    act(() => {
      confirmDefault?.click();
    });
    expect(row0?.getAttribute('data-amber')).toBe('false');
    expect(addBtn?.disabled).toBe(false);
  });

  it('preselects the higher scoring spelling of a name heard two ways with the Sell index', async () => {
    const products = ['Alarid', 'Alerid'].map((brandName) => ({
      ...PANADOL,
      id: brandName,
      brandName,
      genericName: 'Ingredient',
    }));
    const index = new PharmacySearchIndex(
      products.map((p, i) => indexSaleProduct(p, i)),
      DEFAULT_PHARMACY_SYNONYMS,
    );
    const panel = renderPanel({
      productsById: new Map(products.map((p) => [p.id, p])),
      ndaRegisteredOverride: new Set(products.map((p) => p.id)),
      searchCatalogue: (q, n) => index.search(q, n),
    });
    await checkOrder('Alorid two tablets');
    const select = byId('voice-product-0') as HTMLSelectElement;
    expect(select.value).toBe('Alerid');
    expect(Array.from(select.options, (o) => o.value)).toEqual(['Alarid', 'Alerid']);
    expect(byId('voice-row-0').getAttribute('data-amber')).toBe('true');
    // Both are the same generic, strength and form, so only the misheard name is shown.
    expect(byId('voice-reason-0').textContent).toBe('Heard "Alorid"');
    expect(addButton()?.disabled).toBe(false);
    expect(panel.onAddLines).not.toHaveBeenCalled();
    await act(async () => addButton()?.click());
    expect(panel.onAddLines).toHaveBeenCalledWith([
      { productId: 'Alerid', qty: 2, targetUnitLevel: 'tablet' },
    ]);
    expect(peekVoiceDraft()?.lines[0]).toMatchObject({
      matchRank: 1,
      flags: expect.arrayContaining(['sound_alike']),
    });
  });

  it('keeps prescription approval for the preselected brand and lists alternatives first', async () => {
    const products = ['Simdol', 'Cetamol', 'Third'].map((brandName, i) => ({
      ...PANADOL,
      id: brandName,
      brandName,
      regClass: i === 0 ? 'ClassB' : 'OTC',
    }));
    const panel = renderPanel({
      productsById: new Map(products.map((p) => [p.id, p])),
      ndaRegisteredOverride: new Set(products.map((p) => p.id)),
      searchCatalogue: () => products.map((p, i) => ({ productId: p.id, score: 100 - i * 10 })),
    });
    await checkOrder('paracetamol 2 tablets');
    const select = byId('voice-product-0') as HTMLSelectElement;
    expect(select.value).toBe('Simdol');
    expect(Array.from(select.options, (o) => o.value)).toEqual(['Cetamol', 'Third', 'Simdol']);
    // Interchangeable brands of the heard generic are a free choice, not a warning.
    expect(container.querySelector('[data-testid="voice-reason-0"]')).toBeNull();
    expect(byId('voice-row-0').getAttribute('data-amber')).toBe('false');
    expect(addButton()?.disabled).toBe(false);
    await act(async () => addButton()?.click());
    expect(panel.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining('Simdol') }),
    );
    expect(panel.onAddLines).toHaveBeenCalledWith([
      { productId: 'Simdol', qty: 2, targetUnitLevel: 'tablet', reviewedBy: 'usr-pharm' },
    ]);
  });

  it('shows a stocked sound-alike first in the dropdown and rechecks the chosen product', async () => {
    const rival = {
      ...CETIRIZINE,
      id: 'rival',
      brandName: 'Other',
      genericName: 'Sertraline',
      strengthValue: '50',
    };
    const panel = renderPanel({
      productsById: new Map([...PRODUCTS_MAP, [rival.id, { ...rival, regClass: 'ClassB' }]]),
      ndaRegisteredOverride: new Set([...NDA_IDS, rival.id]),
      searchCatalogue: () => [
        { productId: CETIRIZINE.id, score: 100 },
        { productId: rival.id, score: 91 },
      ],
    });
    await checkOrder('cetirizine 1 strip');
    expect(byId('voice-row-0').getAttribute('data-amber')).toBe('true');
    expect(byId('voice-reason-0').textContent).toBe('Also sounds like Sertraline');
    expect(addButton()?.disabled).toBe(false);
    const select = byId('voice-product-0') as HTMLSelectElement;
    expect(select.value).toBe(CETIRIZINE.id);
    expect(select.options[0]?.value).toBe('rival');
    act(() => {
      select.value = 'rival';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(byId('voice-reason-0').textContent).toBe('Also sounds like Cetirizine');
    expect(addButton()?.disabled).toBe(false);
    await act(async () => addButton()?.click());
    expect(panel.requestApproval).toHaveBeenCalledOnce();
    expect(panel.onAddLines).toHaveBeenCalledWith([
      { productId: 'rival', qty: 1, targetUnitLevel: 'strip', reviewedBy: 'usr-pharm' },
    ]);
    expect(peekVoiceDraft()?.lines[0]).toMatchObject({ productChanged: true, matchRank: 2 });
  });

  it('requests pharmacist approval for Rx lines (unless pharmacist is already signed in)', async () => {
    const { onAddLines, requestApproval } = renderPanel({
      userRole: 'dispenser',
      canDutySignIn: false,
    });
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]');
    const checkBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="voice-sale-understand-btn"]',
    );
    if (!input || !checkBtn) return;

    act(() => {
      setTextareaValue(input, 'amoxicillin 1x3x7');
    });
    await act(async () => {
      checkBtn.click();
    });

    const addBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-add-btn"]');
    expect(addBtn?.disabled).toBe(false);

    await act(async () => {
      addBtn?.click();
    });

    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: 'duty.sign_in',
        roles: ['owner', 'pharmacist'],
      }),
    );
    expect(onAddLines).toHaveBeenCalledWith([
      {
        productId: 'p-amox',
        reviewedBy: 'usr-pharm',
        qty: 21,
        targetUnitLevel: 'tablet',
        dosageShorthand: '1x3x7',
      },
    ]);
    // Structured draft holds approverUserId and NO spoken words/transcript
    const draft = peekVoiceDraft();
    expect(draft?.lines[0]?.approverUserId).toBe('usr-pharm');
    expect(JSON.stringify(draft)).not.toContain('amoxicillin');

    // Now as a signed-in pharmacist: NOT asked for approval
    const pharm = renderPanel({
      userId: 'usr-pharm',
      userRole: 'pharmacist',
      canDutySignIn: true,
    });
    const input2 = container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]');
    const checkBtn2 = container.querySelector<HTMLButtonElement>(
      '[data-testid="voice-sale-understand-btn"]',
    );
    if (!input2 || !checkBtn2) return;
    act(() => {
      setTextareaValue(input2, 'amoxicillin 1 strip');
    });
    await act(async () => {
      checkBtn2.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-add-btn"]')?.click();
    });
    expect(pharm.requestApproval).not.toHaveBeenCalled();
    expect(pharm.onAddLines).toHaveBeenCalledWith([
      {
        productId: 'p-amox',
        reviewedBy: 'usr-pharm',
        qty: 1,
        targetUnitLevel: 'strip',
      },
    ]);
  });

  it('shows the approved order details and respects cancellation for pregnancy context', async () => {
    const requestApproval = vi.fn<(req: ApprovalRequest) => Promise<ApprovalOutcome | null>>(
      async () => null, // cancelled first
    );
    const { onAddLines } = renderPanel({ requestApproval });
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]');
    const checkBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="voice-sale-understand-btn"]',
    );
    if (!input || !checkBtn) return;

    act(() => {
      setTextareaValue(input, 'Panadol 10 tablets pregnant');
    });
    await act(async () => {
      checkBtn.click();
    });

    // Must tick context check before Add is enabled
    const addBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-add-btn"]');
    expect(addBtn?.disabled).toBe(true);
    const ctxBox = container.querySelector<HTMLInputElement>(
      '[data-testid="voice-context-check-0"]',
    );
    act(() => {
      ctxBox?.click();
    });
    expect(addBtn?.disabled).toBe(false);

    await act(async () => {
      addBtn?.click();
    });
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: 'duty.sign_in',
        roles: ['owner', 'pharmacist'],
        detail: expect.stringMatching(/Panadol.*10 .*10 base units/),
      }),
    );
    // Cancelled approval adds nothing to cart
    expect(onAddLines).not.toHaveBeenCalled();
  });

  it('clears transcript in memory on close, sign-out (user change), and lock', async () => {
    const { rerender, onClose } = renderPanel();
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]');
    if (!input) return;

    act(() => {
      setTextareaValue(input, 'Panadol 2 strips');
    });
    expect(input.value).toBe('Panadol 2 strips');

    // Sign-out / user change wipes transcript
    rerender({ userId: 'usr-other' });
    expect(input.value).toBe('');

    // Lock wipes transcript
    act(() => {
      setTextareaValue(input, 'Panadol 3 strips');
    });
    expect(input.value).toBe('Panadol 3 strips');
    rerender({ userId: 'usr-other', locked: true });
    expect(input.value).toBe('');

    // Close button wipes transcript and calls onClose
    rerender({ userId: 'usr-other', locked: false });
    act(() => {
      setTextareaValue(input, 'Panadol 4 strips');
    });
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-close"]');
    act(() => {
      closeBtn?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('');
    await act(async () => {});
  });
});

describe('voice sale: post-sale recording is best-effort and never blocks the sale', () => {
  it('hands off draft once per cashier and swallows recording errors cleanly', async () => {
    const { onAddLines } = renderPanel();
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="voice-sale-input"]');
    const checkBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="voice-sale-understand-btn"]',
    );
    if (!input || !checkBtn) return;

    act(() => {
      setTextareaValue(input, 'Panadol 30 tablets');
    });
    await act(async () => {
      checkBtn.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="voice-sale-add-btn"]')?.click();
    });

    expect(onAddLines).toHaveBeenCalledWith([
      { productId: 'p-panadol', qty: 30, targetUnitLevel: 'tablet' },
    ]);

    const taken = takeVoiceDraft('usr-cashier');
    expect(taken).toEqual({
      input: 'typed',
      lines: [
        expect.objectContaining({
          productId: 'p-panadol',
          heardQtyBase: 30,
          finalQtyBase: 30,
          finalUnitLevel: 'tablet',
          matchRank: 1,
        }),
      ],
    });
    // Taken once only
    expect(takeVoiceDraft('usr-cashier')).toBeNull();

    // Even if recordVoiceSale rejects (e.g. feature switched off mid-sale), fire-and-forget never blocks
    const { recordVoiceSale } = await import('./record-sale.js');
    let swallowed = false;
    if (taken) {
      await recordVoiceSale({
        draft: taken,
        saleId: 'sale-nonexistent',
        actorUserId: 'usr-cashier',
      }).catch(() => {
        swallowed = true;
      });
    }
    expect(swallowed).toBe(true);
  });
});

describe('voice sale: downloading the local English speech pack', () => {
  const browserWith = (states: string[], install?: (o: unknown) => unknown) => {
    let i = 0;
    const available = vi.fn(() => states[Math.min(i++, states.length - 1)] ?? 'unavailable');
    class Local {
      static available = available;
      static install = install;
      processLocally = false;
    }
    if (!install) Reflect.deleteProperty(Local, 'install');
    return { globalObj: { SpeechRecognition: Local }, available };
  };
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it('asks only for the local pack, from the click, then checks again', async () => {
    const install = vi.fn(() => Promise.resolve(true));
    const { globalObj } = browserWith(['available'], install);
    const pending = installOnDeviceSpeechPack('en-US', globalObj);
    expect(install).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
    expect(await pending).toBe('available');
    expect(await installOnDeviceSpeechPack('en-US', browserWith(['downloadable']).globalObj)).toBe(
      'unsupported',
    );
    const throwing = browserWith(['downloadable'], () => {
      throw new Error('no gesture');
    });
    expect(await installOnDeviceSpeechPack('en-US', throwing.globalObj)).toBe('unavailable');
    const rejecting = browserWith(['downloadable'], () => Promise.reject(new Error('offline')));
    expect(await installOnDeviceSpeechPack('en-US', rejecting.globalObj)).toBe('downloadable');
  });

  it('offers the download in Sell and turns on the microphone once the pack is ready', async () => {
    const install = vi.fn(() => Promise.resolve(true));
    const { globalObj } = browserWith(['downloadable', 'available'], install);
    renderPanel({ speechGlobalOverride: globalObj, speechAvailabilityOverride: undefined });
    await act(async () => {});
    expect(q('voice-sale-mic-btn')).toBeNull();
    const button = q('voice-sale-pack-install-btn');
    expect(button?.textContent).toBe('Download English speech pack');
    await act(async () => {
      button?.click();
    });
    await act(async () => {});
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
    expect(q('voice-sale-pack-install-btn')).toBeNull();
    expect(q('voice-sale-mic-btn')).not.toBeNull();
    expect(q('voice-sale-input')).not.toBeNull();
  });

  it('keeps typing and offers another try when the download does not finish', async () => {
    const install = vi.fn(() => Promise.resolve(false));
    const { globalObj } = browserWith(['downloadable'], install);
    renderPanel({ speechGlobalOverride: globalObj, speechAvailabilityOverride: undefined });
    await act(async () => {});
    await act(async () => {
      q('voice-sale-pack-install-btn')?.click();
    });
    await act(async () => {});
    expect(q('voice-sale-pack-failed')).not.toBeNull();
    expect(q('voice-sale-pack-install-btn')).not.toBeNull();
    expect(q('voice-sale-mic-btn')).toBeNull();
  });

  it('rechecks a download already in progress and stops polling once ready', async () => {
    vi.useFakeTimers();
    try {
      const { globalObj, available } = browserWith(['downloading', 'available']);
      await act(async () => {
        renderPanel({ speechGlobalOverride: globalObj, speechAvailabilityOverride: undefined });
      });
      expect(q('voice-sale-pack-downloading')).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(q('voice-sale-mic-btn')).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(available).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says plainly when the browser cannot download the pack, and shows a download in progress', async () => {
    const { globalObj } = browserWith(['downloadable']);
    renderPanel({ speechGlobalOverride: globalObj, speechAvailabilityOverride: undefined });
    await act(async () => {});
    expect(q('voice-sale-pack-install-btn')).toBeNull();
    expect(q('voice-sale-pack-unsupported')?.textContent).toContain('can’t download it');
    act(() => {
      root?.unmount();
    });
    root = null;
    const downloading = browserWith(['downloading'], vi.fn());
    renderPanel({
      speechGlobalOverride: downloading.globalObj,
      speechAvailabilityOverride: undefined,
    });
    await act(async () => {});
    expect(q('voice-sale-pack-downloading')).not.toBeNull();
    expect(q('voice-sale-pack-install-btn')).toBeNull();
  });
});

describe('voice sale: tap to talk and the talk button', () => {
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  function localSpeech() {
    const sessions: BrowserSpeechRecognitionInstance[] = [];
    const stop = vi.fn(function (this: BrowserSpeechRecognitionInstance) {
      this.onresult?.({
        resultIndex: 0,
        results: Object.assign(
          [Object.assign([{ transcript: 'Panadol two strips' }], { isFinal: true })],
          {},
        ),
      } as never);
      this.onend?.();
    });
    const abort = vi.fn();
    class Local implements BrowserSpeechRecognitionInstance {
      static available = () => 'available';
      processLocally = false;
      lang = '';
      continuous = false;
      interimResults = true;
      maxAlternatives = 1;
      onresult: BrowserSpeechRecognitionInstance['onresult'] = null;
      onend: BrowserSpeechRecognitionInstance['onend'] = null;
      onerror: BrowserSpeechRecognitionInstance['onerror'] = null;
      start() {
        sessions.push(this);
      }
      stop = stop;
      abort = abort;
    }
    return { Local, sessions, stop, abort };
  }
  afterEach(() => {
    window.localStorage.removeItem('dawa.voiceSale.talkKey');
  });

  it('keeps listening through pauses after a tap, and a second tap stops it', async () => {
    const { Local, sessions, stop } = localSpeech();
    await act(async () => {
      renderPanel({
        speechGlobalOverride: { SpeechRecognition: Local },
        speechAvailabilityOverride: 'available',
      });
    });
    const mic = q('voice-sale-mic-btn');
    if (!mic) throw new Error('Missing microphone');
    expect(mic.textContent).toBe('Tap or hold to talk (F6)');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'F6' }));
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.continuous).toBe(true);
    expect(sessions[0]?.processLocally).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    expect(q('voice-sale-mic-btn')?.textContent).toBe('Listening… tap to stop (F6)');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' }));
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'F6' }));
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(sessions).toHaveLength(1);
    expect((q('voice-sale-input') as HTMLTextAreaElement | null)?.value).toBe('Panadol two strips');
  });

  it('cancels a tap session with nothing left to check', async () => {
    const { Local, abort } = localSpeech();
    await act(async () => {
      renderPanel({
        speechGlobalOverride: { SpeechRecognition: Local },
        speechAvailabilityOverride: 'available',
      });
    });
    const mic = q('voice-sale-mic-btn');
    act(() => {
      mic?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      mic?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
    });
    expect(q('voice-sale-mic-cancel-btn')).not.toBeNull();
    act(() => {
      q('voice-sale-mic-cancel-btn')?.click();
    });
    expect(abort).toHaveBeenCalledOnce();
    expect((q('voice-sale-input') as HTMLTextAreaElement | null)?.value).toBe('');
    expect(q('voice-sale-mic-cancel-btn')).toBeNull();
  });

  it('discards a tapped session, including late final speech, when the page is hidden', async () => {
    const { Local, sessions, abort } = localSpeech();
    await act(async () => {
      renderPanel({
        speechGlobalOverride: { SpeechRecognition: Local },
        speechAvailabilityOverride: 'available',
      });
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'F6' }));
    });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        sessions[0]?.stop();
      });
      expect(abort).toHaveBeenCalledOnce();
      expect(byId('voice-sale-input')).toHaveProperty('value', '');
      expect(q('voice-sale-mic-cancel-btn')).toBeNull();
    } finally {
      hidden.mockRestore();
    }
  });

  it('uses the talk button chosen for this computer and leaves cursor keys to the text box', async () => {
    window.localStorage.setItem('dawa.voiceSale.talkKey', 'PageDown');
    const { Local, sessions } = localSpeech();
    await act(async () => {
      renderPanel({
        speechGlobalOverride: { SpeechRecognition: Local },
        speechAvailabilityOverride: 'available',
      });
    });
    expect(q('voice-sale-mic-btn')?.textContent).toBe('Tap or hold to talk (PageDown)');
    const input = q('voice-sale-input');
    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6' }));
    });
    expect(sessions).toHaveLength(0);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown' }));
    });
    expect(sessions).toHaveLength(1);
  });

  it('refuses every reserved till key during Set talk button without losing a valid key', () => {
    root = createRoot(container);
    act(() => root?.render(<TalkKeySetting />));
    const bind = (key: string) => {
      act(() => byId('voice-sale-talk-key-set').click());
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    };
    bind('F7');
    for (const key of ['F2', 'F4', 'F8', 'F9', 'F10', 'Enter']) {
      bind(key);
      expect(byId('voice-sale-talk-key-msg').textContent).toContain('already used');
      expect(window.localStorage.getItem('dawa.voiceSale.talkKey')).toBe('F7');
    }
  });

  it('refuses talk buttons that type or that Sell already uses', async () => {
    const { talkKeyProblem, saveTalkKey, readTalkKey } = await import('./talk-key.js');
    for (const key of ['a', ' ', 'Enter', 'F2', 'F4', 'F8', 'F9', 'F10', 'Escape', 'Shift'])
      expect(talkKeyProblem(key)).not.toBeNull();
    for (const key of ['F6', 'F7', 'PageDown', 'MediaPlayPause', 'F13'])
      expect(talkKeyProblem(key)).toBeNull();
    expect(saveTalkKey('F9')).not.toBeNull();
    expect(readTalkKey()).toBe('F6');
    expect(saveTalkKey('F7')).toBeNull();
    expect(readTalkKey()).toBe('F7');
  });
});

describe('voice sale: fixes from the 19 Dec 2026 review', () => {
  const pick = (testId: string, value: string) =>
    act(() => {
      const select = byId(testId) as HTMLSelectElement;
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });

  it('says a product is out of stock instead of "not in your stock"', async () => {
    renderPanel({
      productsById: new Map([...PRODUCTS_MAP, [PANADOL.id, { ...PANADOL, totalSellableBase: 0 }]]),
    });
    await checkOrder('Panadol 2 strips');
    expect(byId('voice-reason-0').textContent).toBe('Panadol is out of stock');
    expect(addButton()?.disabled).toBe(true);
  });

  it('checks stock for the same product across rows together', async () => {
    renderPanel({
      productsById: new Map([...PRODUCTS_MAP, [PANADOL.id, { ...PANADOL, totalSellableBase: 40 }]]),
    });
    await checkOrder('Panadol two strips, Panadol three strips');
    expect(byId('voice-reason-0').textContent).toBe(
      'Not enough stock for all rows of this medicine',
    );
    expect(addButton()?.disabled).toBe(true);
    await checkOrder('Panadol two strips, Panadol one strip');
    expect(addButton()?.disabled).toBe(false);
  });

  it('asks for a fresh count after a manual pick of an unrelated product', async () => {
    renderPanel();
    await checkOrder('Panadol 2 strips');
    act(() =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Other product…')
        ?.click(),
    );
    await manualQuery('Zyrtec');
    act(() => byId('voice-result-0').click());
    expect(byId('voice-qty-0')).toHaveProperty('value', '');
    expect(addButton()?.disabled).toBe(true);
  });

  it('learns which product a heard name meant, per person first', async () => {
    const products = new Map<string, PosProductRecord>([
      [PANADOL.id, PANADOL],
      [
        'p-panadol-extra',
        makePosProduct({
          id: 'p-panadol-extra',
          brandName: 'Panadol Extra',
          genericName: 'Paracetamol/Caffeine',
        }),
      ],
    ]);
    const search = () => [
      { productId: PANADOL.id, score: 100 },
      { productId: 'p-panadol-extra', score: 99 },
    ];
    const first = renderPanel({ productsById: products, searchCatalogue: search });
    await checkOrder('Banado 2 strips');
    expect((byId('voice-product-0') as HTMLSelectElement).value).toBe(PANADOL.id);
    pick('voice-product-0', 'p-panadol-extra');
    await act(async () => addButton()?.click());
    expect(first.onAddLines).toHaveBeenCalledWith([
      { productId: 'p-panadol-extra', qty: 2, targetUnitLevel: 'strip' },
    ]);
    act(() => root?.unmount());
    root = null;

    renderPanel({ productsById: products, searchCatalogue: search });
    await checkOrder('Banado 2 strips');
    expect((byId('voice-product-0') as HTMLSelectElement).value).toBe('p-panadol-extra');
    expect(byId('voice-row-0').getAttribute('data-amber')).toBe('true');
    expect(byId('voice-reason-0').textContent).toContain('Learned from earlier choices');
    expect(addButton()?.disabled).toBe(false);
    // Nothing from the order other than the medicine words is kept.
    const stored = window.localStorage.getItem('dawa.voiceSale.learning.v1') ?? '';
    expect(stored).toContain('banado');
    expect(stored).not.toMatch(/strips|"2"/);
  });

  it('learns whether a bare count means tablets or strips for each person', async () => {
    const confirmTablets = async (userId: string) => {
      const panel = renderPanel({ userId });
      await checkOrder('two Panadol');
      pick('voice-unit-0', 'tablet');
      act(() => {
        const qty = byId('voice-qty-0') as HTMLInputElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(qty, '2');
        qty.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => addButton()?.click());
      expect(panel.onAddLines).toHaveBeenCalledWith([
        { productId: PANADOL.id, qty: 2, targetUnitLevel: 'tablet' },
      ]);
      act(() => root?.unmount());
      root = null;
    };
    renderPanel({ userId: 'usr-a' });
    await checkOrder('two Panadol');
    expect(byId('voice-unit-0')).toHaveProperty('value', 'strip');
    act(() => root?.unmount());
    root = null;
    await confirmTablets('usr-a');
    await confirmTablets('usr-a');
    renderPanel({ userId: 'usr-a' });
    await checkOrder('two Panadol');
    expect(byId('voice-unit-0')).toHaveProperty('value', 'tablet');
    expect(byId('voice-qty-0')).toHaveProperty('value', '2');
  });

  it('lets the owner clear what voice sale has learned', () => {
    recordVoiceChoices('usr-a', [
      { phrase: 'banado', productId: PANADOL.id, learnName: true, bareCountUnit: 'tablet' },
    ]);
    root = createRoot(container);
    act(() => root?.render(<LearningSetting />));
    const clear = byId('voice-sale-learning-clear') as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    act(() => clear.click());
    expect(window.localStorage.getItem('dawa.voiceSale.learning.v1')).toBeNull();
    expect(byId('voice-sale-learning-msg').textContent).toContain('forgot');
    expect(clear.disabled).toBe(true);
  });
});
