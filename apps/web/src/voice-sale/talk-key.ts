/**
 * The key that starts and stops Voice sale listening on this computer (default F6). A foot pedal,
 * presenter clicker or headset button can be used when it sends a key press. Stored per device.
 */
export const DEFAULT_TALK_KEY = 'F6';
const STORAGE_KEY = 'dawa.voiceSale.talkKey';

// Sell and browser shortcuts, and keys that type or edit text.
const REFUSED = new Set([
  'F1',
  'F2',
  'F4',
  'F5',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'Shift',
  'Control',
  'Alt',
  'AltGraph',
  'Meta',
  'CapsLock',
  'NumLock',
  'ContextMenu',
  'Dead',
  'Process',
  'Unidentified',
]);

// Keys that move the cursor in a text box: ignored there, so typing is never interrupted.
const TEXT_NAVIGATION = new Set([
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
]);

/** Why this key can't be the talk button, or null when it can. */
export function talkKeyProblem(key: string): string | null {
  if (key.length === 1 || key === 'Spacebar')
    return 'That key types text. Choose a key that does not type, such as F6 or a pedal.';
  if (REFUSED.has(key)) return `${key} is already used by Sell or the browser. Choose another key.`;
  return null;
}

export function readTalkKey(storage: Pick<Storage, 'getItem'> | null = safeStorage()): string {
  const saved = storage?.getItem(STORAGE_KEY) ?? null;
  return saved && !talkKeyProblem(saved) ? saved : DEFAULT_TALK_KEY;
}

export function saveTalkKey(
  key: string,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = safeStorage(),
): string | null {
  const problem = talkKeyProblem(key);
  if (problem) return problem;
  if (key === DEFAULT_TALK_KEY) storage?.removeItem(STORAGE_KEY);
  else storage?.setItem(STORAGE_KEY, key);
  window.dispatchEvent(new Event(TALK_KEY_EVENT));
  return null;
}

export const TALK_KEY_EVENT = 'dawa-voice-talk-key';

/** True when the talk key should act now: cursor keys are left to a focused text box. */
export function talkKeyApplies(event: KeyboardEvent, talkKey: string): boolean {
  if (event.key !== talkKey) return false;
  const target = event.target as HTMLElement | null;
  const typing =
    !!target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
  return !(typing && TEXT_NAVIGATION.has(talkKey));
}

/** How the key is named on screen. */
export function talkKeyLabel(key: string): string {
  return key === 'MediaPlayPause' ? 'Play/Pause' : key;
}

function safeStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}
