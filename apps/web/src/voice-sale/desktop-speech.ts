import { signOpMessage } from '@dawa/core';
import { getCurrentUser, subscribeCurrentUser } from '../auth/session.js';
import {
  heldSigningSecret,
  remainingOwnerConfirmation,
  subscribeOwnerConfirm,
} from '../auth/owner-confirm.js';
import { requireSigningSecret } from '../auth/signing.js';
import { getTauriInvoke } from '../db/client.js';
import workletUrl from './pcm-worklet.ts?worker&url';
import {
  VOICE_MAX_LISTEN_MS,
  type DesktopModelStatus,
  type OnDeviceWhisperEngine,
  type SpeechSessionHandle,
} from './speech.js';

type VoiceInvoke = <T>(
  cmd: string,
  args?: Record<string, unknown> | Uint8Array,
  options?: { headers: Record<string, string> },
) => Promise<T>;

const SAMPLES_PER_SECOND = 16_000;
const MAX_SAMPLES = (VOICE_MAX_LISTEN_MS / 1000) * SAMPLES_PER_SECOND;
const VOICE_PLUGIN = 'plugin:voice|';
const MISSING_SHELL = 'The desktop speech engine is unavailable on this computer.';

function invoke<T>(
  command: string,
  args?: Record<string, unknown> | Uint8Array,
  options?: { headers: Record<string, string> },
): Promise<T> {
  const shell = getTauriInvoke() as VoiceInvoke | null;
  if (!shell) return Promise.reject(new Error(MISSING_SHELL));
  return shell<T>(VOICE_PLUGIN + command, args, options);
}

export function desktopModelStatus(): Promise<DesktopModelStatus> {
  return invoke('voice_model_status');
}

export interface ModelProgress {
  bytes: number;
  totalBytes: number | null;
}

export function desktopModelProgress(): Promise<ModelProgress | null> {
  return invoke('voice_model_progress');
}

async function modelApproval(userId: string, action: 'install' | 'remove', url = '', hash = '') {
  const denied = 'Confirm the owner password to manage speech models.';
  if (!isLiveOwner(userId)) throw new Error(denied);
  const nonce = await invoke<string>('voice_model_challenge');
  const secret = heldSigningSecret(userId);
  if (!secret || !nonce || !isLiveOwner(userId)) throw new Error(denied);
  const message = JSON.stringify(['voice-model-v1', nonce, userId, action, url, hash]);
  return { userId, signature: signOpMessage(secret, new TextEncoder().encode(message)) };
}

function isLiveOwner(userId: string) {
  const user = getCurrentUser();
  return user?.id === userId && user.active && user.role === 'owner' && !!heldSigningSecret(userId);
}
async function changeModel(userId: string, action: 'install' | 'remove', url = '', sha256 = '') {
  if (!(await requireSigningSecret(userId)) || !isLiveOwner(userId))
    throw new Error('Confirm the owner password to manage speech models.');
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    void invoke('voice_model_revoke').catch(() => undefined);
  };
  const check = () => {
    if (!isLiveOwner(userId)) revoke();
  };
  const unsubscribe = subscribeOwnerConfirm(check);
  const session = subscribeCurrentUser(check);
  const timer = setTimeout(revoke, remainingOwnerConfirmation(userId));
  window.addEventListener('pagehide', revoke);
  try {
    const approval = await modelApproval(userId, action, url, sha256);
    if (revoked || !isLiveOwner(userId)) throw new Error('Confirm the owner password again.');
    await invoke(
      action === 'install' ? 'voice_model_install' : 'voice_model_remove',
      action === 'install' ? { url, sha256, approval } : { approval },
    );
    if (revoked || !isLiveOwner(userId))
      throw new Error('Session changed. Check model status before retrying.');
  } finally {
    window.removeEventListener('pagehide', revoke);
    clearTimeout(timer);
    unsubscribe();
    session();
  }
}

export function installDesktopModel(userId: string, url: string, sha256: string) {
  return changeModel(userId, 'install', url, sha256);
}
export function removeDesktopModel(userId: string) {
  return changeModel(userId, 'remove');
}

/** The desktop app's own whisper.cpp engine. */
export const desktopWhisper: OnDeviceWhisperEngine = {
  async transcribe(pcm, prompt, signal) {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const cancel = () => void invoke('voice_cancel', { id }).catch(() => undefined);
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const hint = btoa(String.fromCharCode(...new TextEncoder().encode(prompt)));
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const text = await invoke<string>('voice_transcribe', bytes, {
        headers: { 'x-voice-id': id, 'x-voice-prompt': hint },
      });
      signal.throwIfAborted();
      return text;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  },
};

export interface WhisperCaptureOptions {
  prompt: string;
  onProcessing: () => void;
  onTranscript: (text: string) => void;
  onEnd: () => void;
  onError: (message: string, engineFailed?: boolean) => void;
}

type WorkletMessage = { pcm: Float32Array; used: number } | { done: true };

export function startWhisperSpeech(
  options: WhisperCaptureOptions,
  engine = desktopWhisper,
): SpeechSessionHandle {
  const audio = new Float32Array(MAX_SAMPLES);
  const abort = new AbortController();
  let length = 0;
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let worklet: AudioWorkletNode | undefined;
  let phase: 'starting' | 'recording' | 'finishing' | 'processing' | 'closed' = 'starting';
  let timer: ReturnType<typeof setTimeout>;

  const stopMicrophone = () => {
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    source?.disconnect();
    source = undefined;
  };

  const closeGraph = () => {
    stopMicrophone();
    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;
    if (context) void context.close().catch(() => undefined);
    context = undefined;
  };

  const cleanup = () => {
    phase = 'closed';
    clearTimeout(timer);
    worklet?.port.postMessage('clear');
    closeGraph();
    audio.fill(0);
    length = 0;
  };

  const stop = () => {
    if (phase === 'closed') return;
    abort.abort();
    cleanup();
  };

  const fail = (message: string, engineFailed = false) => {
    if (abort.signal.aborted) return;
    cleanup();
    options.onError(message, engineFailed);
    options.onEnd();
  };

  const transcribe = () => {
    if (phase === 'closed' || phase === 'processing') return;
    clearTimeout(timer);
    phase = 'processing';
    closeGraph();
    if (!length) {
      fail('No speech heard. Try again or type instead.');
      return;
    }
    options.onProcessing();
    void engine
      .transcribe(audio.subarray(0, length), options.prompt, abort.signal)
      .then((text) => {
        if (abort.signal.aborted) return;
        cleanup();
        if (text.trim()) options.onTranscript(text);
        else options.onError('No speech heard. Try again or type instead.');
        options.onEnd();
      })
      .catch(() =>
        fail('Whisper could not transcribe this recording. Try again or type instead.', true),
      );
  };

  const finish = () => {
    if (phase === 'starting') {
      stop();
      options.onEnd();
    } else if (phase === 'recording') {
      phase = 'finishing';
      stopMicrophone();
      clearTimeout(timer);
      timer = setTimeout(transcribe, 1000);
      worklet?.port.postMessage('finish');
    }
  };

  const onMessage = ({ data }: MessageEvent<WorkletMessage>) => {
    if ('done' in data) {
      transcribe();
      return;
    }
    if (phase === 'recording' || phase === 'finishing') {
      const size = Math.min(data.used, MAX_SAMPLES - length);
      audio.set(data.pcm.subarray(0, size), length);
      length += size;
    }
    data.pcm.fill(0);
  };

  // Suppress a permission result that arrives after push-to-talk release, close, lock or sign-out.
  const start = async () => {
    const pending = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (abort.signal.aborted) {
      pending.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = pending;
    const graph = new AudioContext();
    context = graph;
    await graph.audioWorklet.addModule(workletUrl);
    if (abort.signal.aborted) return;
    worklet = new AudioWorkletNode(graph, 'voice-sale-pcm');
    worklet.port.onmessage = onMessage;
    worklet.onprocessorerror = () =>
      fail('The microphone could not process audio. Type instead.', true);
    source = graph.createMediaStreamSource(stream);
    source.connect(worklet).connect(graph.destination);
    phase = 'recording';
    await graph.resume();
  };

  timer = setTimeout(finish, VOICE_MAX_LISTEN_MS);
  void start().catch(() =>
    fail('Microphone unavailable. Check permission or type instead.', !!stream),
  );
  return { finish, stop };
}
