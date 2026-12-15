import { afterEach, describe, expect, it } from 'vitest';
import {
  getFingerprintHash,
  loadMachineId,
  sameComputerAsLicence,
  setMachineIdForTests,
} from './device.js';

const MACHINE_A = 'a'.repeat(64);
const MACHINE_B = 'b'.repeat(64);

afterEach(() => setMachineIdForTests(null));

describe("the fingerprint and this computer's own id", () => {
  it('in a browser, the fingerprint is not checked against the licence', () => {
    setMachineIdForTests(null);
    expect(sameComputerAsLicence(getFingerprintHash())).toBeNull();
    expect(sameComputerAsLicence('0'.repeat(64))).toBeNull();
  });

  it('on the desktop, the computer id changes the fingerprint', () => {
    const browserOnly = getFingerprintHash();
    setMachineIdForTests(MACHINE_A);
    const onA = getFingerprintHash();
    setMachineIdForTests(MACHINE_B);
    const onB = getFingerprintHash();
    expect(onA).not.toBe(browserOnly);
    expect(onA).not.toBe(onB);
  });

  it('a copy of the app on another computer does not match the licence', () => {
    setMachineIdForTests(MACHINE_A);
    const activatedOnA = getFingerprintHash();
    expect(sameComputerAsLicence(activatedOnA)).toBe(true);
    setMachineIdForTests(MACHINE_B);
    expect(sameComputerAsLicence(activatedOnA)).toBe(false);
  });

  it('a licence set up before the computer id was used still matches', () => {
    const setUpEarlier = getFingerprintHash();
    setMachineIdForTests(MACHINE_A);
    expect(sameComputerAsLicence(setUpEarlier)).toBe(true);
  });

  it('takes the id from the desktop shell, and keeps browser facts alone when it has none', async () => {
    await loadMachineId(() => Promise.resolve(MACHINE_A));
    setMachineIdForTests(MACHINE_A);
    const expected = getFingerprintHash();
    setMachineIdForTests(null);
    await loadMachineId((cmd) => Promise.resolve(cmd === 'machine_id_hash' ? MACHINE_A : null));
    expect(getFingerprintHash()).toBe(expected);

    await loadMachineId(() => Promise.resolve(null));
    expect(sameComputerAsLicence(expected)).toBeNull();
    await loadMachineId(() => Promise.reject(new Error('unknown command')));
    expect(sameComputerAsLicence(expected)).toBeNull();
    await loadMachineId(() => Promise.resolve('not a hash'));
    expect(sameComputerAsLicence(expected)).toBeNull();
    await loadMachineId(null);
    expect(sameComputerAsLicence(expected)).toBeNull();
  });
});
