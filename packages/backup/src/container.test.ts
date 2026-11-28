import { describe, expect, it } from 'vitest';
import { utf8 } from './bytes.js';
import {
  createBackupKeys,
  keysetKeyCheck,
  openBackup,
  parseContainer,
  passphraseProblem,
  sealBackup,
} from './container.js';
import { KDF_LIMITS } from './crypto.js';
import { BackupCorruptError, BackupFormatError, WrongKeyError } from './errors.js';
import { parseRecoveryKey, RecoveryKeyError, recoveryKeyQrText } from './recovery-key.js';
import { CHEAP_KDF } from './testkit.js';

const PASS = 'correct horse battery staple';

async function setup() {
  const made = await createBackupKeys(PASS, { cost: CHEAP_KDF });
  const plaintext = utf8('{"hello":"pharmacy"}\n'.repeat(500));
  const sealed = await sealBackup({ kind: 'snapshot', keyset: made.keyset, plaintext });
  return { ...made, plaintext, sealed };
}

describe('backup container: encryption round trip', () => {
  it('opens with the passphrase and returns exactly what was sealed', async () => {
    const { sealed, plaintext } = await setup();
    const opened = await openBackup(sealed, { passphrase: PASS });
    expect(Buffer.from(opened.plaintext).equals(Buffer.from(plaintext))).toBe(true);
    expect(opened.header.kind).toBe('snapshot');
  });

  it('opens with the recovery key (24 words) when the passphrase is forgotten', async () => {
    const { sealed, plaintext, recoveryWords } = await setup();
    expect(recoveryWords).toHaveLength(24);
    const opened = await openBackup(sealed, {
      recoveryKey: parseRecoveryKey(recoveryWords.join(' ')),
    });
    expect(Buffer.from(opened.plaintext).equals(Buffer.from(plaintext))).toBe(true);
  });

  it('opens with the recovery key read from the QR text or a numbered paper list', async () => {
    const { sealed, recoveryWords, recoveryQrText } = await setup();
    expect(recoveryQrText).toBe(recoveryKeyQrText(recoveryWords));
    await openBackup(sealed, { recoveryKey: parseRecoveryKey(recoveryQrText) });
    const numbered = recoveryWords.map((w, i) => `${String(i + 1)}. ${w.toUpperCase()}`).join('\n');
    await openBackup(sealed, { recoveryKey: parseRecoveryKey(numbered) });
  });

  it('rejects a wrong passphrase and a wrong recovery key, and says which', async () => {
    const { sealed } = await setup();
    await expect(openBackup(sealed, { passphrase: 'not the passphrase' })).rejects.toBeInstanceOf(
      WrongKeyError,
    );
    const other = await createBackupKeys('another long passphrase', { cost: CHEAP_KDF });
    await expect(
      openBackup(sealed, { recoveryKey: parseRecoveryKey(other.recoveryWords.join(' ')) }),
    ).rejects.toMatchObject({ name: 'WrongKeyError', by: 'recovery' });
  });

  it('a wrong passphrase also fails on a normalised-equal but different string', async () => {
    const { sealed } = await setup();
    await expect(openBackup(sealed, { passphrase: PASS + ' ' })).rejects.toBeInstanceOf(
      WrongKeyError,
    );
    // NFKC: a full-width space-free equivalent still opens (same text on any keyboard).
    await openBackup(sealed, { passphrase: PASS.normalize('NFD') });
  });

  it('detects any tampering: header bytes, body bytes, truncation, extra bytes', async () => {
    const { sealed } = await setup();
    const { header } = parseContainer(sealed);
    expect(header.v).toBe(1);
    const headerLen = new DataView(sealed.buffer, sealed.byteOffset).getUint32(8);
    const bodyStart = 12 + headerLen;

    const flip = (at: number): Uint8Array => {
      const copy = sealed.slice();
      copy[at] = (copy[at] ?? 0) ^ 1;
      return copy;
    };
    // body: first byte, middle, last byte (the GCM tag)
    for (const at of [bodyStart, bodyStart + 100, sealed.length - 1]) {
      await expect(openBackup(flip(at), { passphrase: PASS })).rejects.toBeInstanceOf(
        BackupCorruptError,
      );
    }
    // header: changing the creation time (AAD) or a wrap breaks the file
    const text = new TextDecoder().decode(sealed.subarray(12, bodyStart));
    const edited = text.replace(
      /"createdAt":"(\d{4})/,
      (_m, y: string) => `"createdAt":"${String(Number(y) + 1)}`,
    );
    const tampered = new Uint8Array([
      ...sealed.subarray(0, 12),
      ...utf8(edited),
      ...sealed.subarray(bodyStart),
    ]);
    await expect(openBackup(tampered, { passphrase: PASS })).rejects.toBeInstanceOf(Error);
    // truncated and extended
    await expect(
      openBackup(sealed.subarray(0, sealed.length - 5), { passphrase: PASS }),
    ).rejects.toBeInstanceOf(BackupCorruptError);
    await expect(
      openBackup(new Uint8Array([...sealed, 0]), { passphrase: PASS }),
    ).rejects.toBeInstanceOf(BackupCorruptError);
  });

  it('refuses files that are not backups', async () => {
    await expect(openBackup(utf8('hello'), { passphrase: PASS })).rejects.toBeInstanceOf(
      BackupFormatError,
    );
    await expect(
      openBackup(utf8('{"json":"export"}'.repeat(10)), { passphrase: PASS }),
    ).rejects.toBeInstanceOf(BackupFormatError);
    const { sealed } = await setup();
    const cut = sealed.subarray(0, 40);
    await expect(openBackup(cut, { passphrase: PASS })).rejects.toBeInstanceOf(BackupFormatError);
  });

  it('bounds the key-derivation cost a hostile file can ask for', async () => {
    const { sealed } = await setup();
    const headerLen = new DataView(sealed.buffer, sealed.byteOffset).getUint32(8);
    const header = JSON.parse(new TextDecoder().decode(sealed.subarray(12, 12 + headerLen))) as {
      kdf: { m: number; t: number };
    };
    for (const kdf of [
      { ...header.kdf, m: KDF_LIMITS.maxM + 1 },
      { ...header.kdf, t: KDF_LIMITS.maxT + 1 },
      { ...header.kdf, m: 1 },
    ]) {
      const bad = utf8(JSON.stringify({ ...header, kdf }));
      const view = new Uint8Array(12 + bad.length + 10);
      view.set(sealed.subarray(0, 8));
      new DataView(view.buffer).setUint32(8, bad.length);
      view.set(bad, 12);
      const started = Date.now();
      await expect(openBackup(view, { passphrase: PASS })).rejects.toBeInstanceOf(
        BackupFormatError,
      );
      expect(Date.now() - started).toBeLessThan(500);
    }
  });

  it('is probabilistic: the same data sealed twice shares no nonce, salt or bytes', async () => {
    const { keyset, plaintext } = await setup();
    const a = await sealBackup({ kind: 'snapshot', keyset, plaintext });
    const b = await sealBackup({ kind: 'snapshot', keyset, plaintext });
    expect(parseContainer(a).header.nonce).not.toBe(parseContainer(b).header.nonce);
    expect(parseContainer(a).header.fileSalt).not.toBe(parseContainer(b).header.fileSalt);
    expect(Buffer.from(a.subarray(-64)).equals(Buffer.from(b.subarray(-64)))).toBe(false);
  });

  it('leaves no readable data, names or key material in the file', async () => {
    const { sealed, keyset } = await setup();
    const text = Buffer.from(sealed).toString('latin1');
    expect(text).not.toContain('pharmacy');
    expect(text).not.toContain(keyset.dataKeyHex);
    expect(text.startsWith('DAWABAK1')).toBe(true);
  });

  it('a keyset reproduces the data key check; the passphrase has a minimum length', async () => {
    const { keyset } = await setup();
    const opened = await openBackup(
      await sealBackup({ kind: 'segment', keyset, plaintext: utf8('x') }),
      {
        passphrase: PASS,
      },
    );
    expect(opened.header.kind).toBe('segment');
    expect(keysetKeyCheck(keyset)).toMatch(/^[0-9a-f]{64}$/);
    expect(passphraseProblem('short')).not.toBeNull();
    expect(passphraseProblem(PASS)).toBeNull();
    await expect(createBackupKeys('short', { cost: CHEAP_KDF })).rejects.toThrow();
  });
});

describe('recovery key parsing', () => {
  it('explains a wrong length, unknown words and a bad checksum', async () => {
    const { recoveryWords } = await createBackupKeys(PASS, { cost: CHEAP_KDF });
    expect(() => parseRecoveryKey(recoveryWords.slice(0, 23).join(' '))).toThrowError(
      RecoveryKeyError,
    );
    try {
      parseRecoveryKey([...recoveryWords.slice(0, 23), 'pharmacyx'].join(' '));
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ reason: 'unknown_words', unknownWords: ['pharmacyx'] });
    }
    // swapping two words keeps every word valid but (almost always) breaks the checksum: a single
    // swap passes it by chance 1 time in 256, so try every neighbouring swap and expect failures
    let caught = 0;
    for (let i = 0; i < recoveryWords.length - 1; i += 1) {
      const swapped = [...recoveryWords];
      const [a, b] = [swapped[i], swapped[i + 1]];
      if (a === b) continue;
      swapped[i] = b as string;
      swapped[i + 1] = a as string;
      try {
        parseRecoveryKey(swapped.join(' '));
      } catch (e) {
        if (e instanceof RecoveryKeyError && e.reason === 'bad_checksum') caught += 1;
      }
    }
    expect(caught).toBeGreaterThan(15);
  });
});
