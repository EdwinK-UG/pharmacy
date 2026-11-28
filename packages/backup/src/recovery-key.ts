import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { bytesToHex } from './bytes.js';

/**
 * The recovery key: 256 random bits shown as 24 ordinary English words (BIP-39 list, with its
 * built-in checksum so a mistyped word is caught) or as a QR code of the same text. Whoever holds
 * it can open every backup, so it is printed once and kept somewhere safe (ADR-011 §2).
 */
export const RECOVERY_KEY_BYTES = 32;
export const RECOVERY_KEY_WORD_COUNT = 24;
const QR_PREFIX = 'DAWA-RK1';

export class RecoveryKeyError extends Error {
  constructor(
    readonly reason: 'wrong_length' | 'unknown_words' | 'bad_checksum',
    message: string,
    readonly unknownWords: readonly string[] = [],
  ) {
    super(message);
    this.name = 'RecoveryKeyError';
  }
}

export function generateRecoveryKey(): { bytes: Uint8Array; words: string[] } {
  const bytes = randomBytes(RECOVERY_KEY_BYTES);
  return { bytes, words: recoveryKeyToWords(bytes) };
}

export function recoveryKeyToWords(bytes: Uint8Array): string[] {
  return entropyToMnemonic(bytes, wordlist).split(' ');
}

/** Text for the QR code: scanning it (or pasting what a phone scanner shows) restores the key. */
export function recoveryKeyQrText(words: readonly string[]): string {
  return `${QR_PREFIX} ${words.join(' ')}`;
}

/** A short public id so a paper sheet can be matched to a backup. It reveals nothing useful. */
export function recoveryKeyId(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes)).slice(0, 8);
}

/**
 * Reads what a person typed or pasted: words in any case, separated by spaces, commas or new
 * lines, with or without numbering ("1. word"), or the full QR text.
 */
export function parseRecoveryKey(input: string): Uint8Array {
  let words = input
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w !== '');
  // The QR prefix reads "dawa rk" once digits and dashes are gone.
  if (words[0] === 'dawa' && words[1] === 'rk') words = words.slice(2);
  if (words.length !== RECOVERY_KEY_WORD_COUNT) {
    throw new RecoveryKeyError(
      'wrong_length',
      `A recovery key has ${String(RECOVERY_KEY_WORD_COUNT)} words; you entered ${String(words.length)}`,
    );
  }
  const list = new Set(wordlist);
  const unknown = words.filter((w) => !list.has(w));
  if (unknown.length > 0) {
    throw new RecoveryKeyError(
      'unknown_words',
      `Not recovery-key words: ${unknown.join(', ')}. Check the spelling against your printed sheet`,
      unknown,
    );
  }
  const mnemonic = words.join(' ');
  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new RecoveryKeyError(
      'bad_checksum',
      'These 24 words are valid words but not a valid recovery key: a word is wrong or out of order',
    );
  }
  return mnemonicToEntropy(mnemonic, wordlist);
}
