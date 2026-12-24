// Printing over a USB cable from the installed app in a CI emulator, to a pretend printer on the
// emulator's own test port (android-usb-printer.sh). Android sees a real USB printer there and asks
// the person about it. Called by android-smoke.mjs, after this file itself has prepared the emulator:
//
//   node android-usb.mjs ready
import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { desk, DRAWER, tapNative } from './android-print.mjs';

const NAME = 'DawaTill test printer';
const SCRIPT = '/data/local/tmp/android-usb-printer.sh';
const PAPER = '/data/local/tmp/usb-printer/paper';

/** Gives the emulator a USB port and the printer, not plugged in yet. Before the app is started. */
async function ready() {
  const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 60_000 }).trim();
  // An emulator that has only just started may refuse this once or twice.
  for (let tries = 1; ; tries++) {
    try {
      adb('root');
      adb('wait-for-device');
      if (adb('shell', 'id -u') === '0') break;
      throw new Error('adb is not root on this emulator');
    } catch (error) {
      if (tries === 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  adb('push', fileURLToPath(new URL('android-usb-printer.sh', import.meta.url)), SCRIPT);
  adb('shell', `sh ${SCRIPT} host`);
  for (let tries = 0; adb('shell', 'getprop sys.boot_completed') !== '1'; tries++) {
    if (tries === 60) throw new Error('Android did not start again');
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!adb('shell', 'pm list features').includes('android.hardware.usb.host'))
    throw new Error('This emulator still has no USB port');
  adb('shell', `sh ${SCRIPT} make`);
  console.log('A USB port and a pretend printer are ready');
}

export async function testUsb(page, { product, device }) {
  const { byId, result, preview, openSetup, closeSetup, stock, sell, settled, receiptText } = desk(
    () => page,
    product,
  );
  const printer = (command) => device.shell(`sh ${SCRIPT} ${command}`);
  const plug = async () => {
    await printer('read');
    await printer('plug');
    await expect
      .poll(async () => (await device.shell('dumpsys usb')).toString(), { timeout: 20_000 })
      .toContain('product_name=' + NAME);
  };
  const paper = async () => (await device.shell(`base64 ${PAPER}`)).toString();
  /** What came out of the printer since the last time, once no more is coming. */
  const take = async () => {
    let last = '';
    await expect
      .poll(
        async () => {
          const before = last;
          last = await paper();
          return last !== '' && last === before;
        },
        { timeout: 40_000, intervals: [1000] },
      )
      .toBe(true);
    await device.shell(`: >${PAPER}`);
    const bytes = Buffer.from(last, 'base64');
    const text = bytes.toString('latin1');
    // Every job starts by resetting the printer (ESC @), so two resets are two copies.
    expect(text.split('\x1b@')).toHaveLength(2);
    return { text, pulses: text.split(DRAWER.toString('latin1')).length - 1 };
  };
  const nothing = async () => {
    await page.waitForTimeout(4000);
    expect(await paper()).toBe('');
  };

  await openSetup();
  await byId('print-receipt-model').selectOption('xprinter-xp-80');
  await byId('print-receipt-printer-by').selectOption('usb');
  await byId('print-receipt-printer-find').click();
  await expect(result()).toContainText('No USB printer found.');
  await expect(byId('print-test-receipt')).toBeDisabled();
  await plug();
  await byId('print-receipt-printer-find').click();
  await expect(result()).toContainText(`Found ${NAME}.`);

  // Android asks. No: nothing is printed, and the screen says what to tap. Yes: it prints.
  await byId('print-test-receipt').click();
  await tapNative(device, /^Cancel$/i);
  await expect(result()).toContainText('Nothing was printed. Tap OK when the phone asks');
  await nothing();
  await byId('print-test-receipt').click();
  await expect
    .poll(async () => (await device.shell('dumpsys activity activities')).toString())
    .toMatch(/ResumedActivity.*UsbPermissionActivity/);
  await device.screenshot({ path: 'android-usb-question.png' });
  await tapNative(device, /^OK$/i);
  await expect(result()).toContainText('Sent a test receipt', { timeout: 40_000 });
  const wide = await take();
  expect(wide.text).toContain('Test print');
  expect(wide.text).toContain('48 characters per line');
  expect(wide.pulses).toBe(0);

  // The same printer is not taken for labels too by itself, only when the person chooses it.
  await byId('print-label-printer-by').selectOption('usb');
  await byId('print-label-printer-find').click();
  await expect(result()).toContainText(`Found only ${NAME}, which already prints your receipts.`);
  await expect(byId('print-label-printer')).toHaveValue('');
  await expect(byId('print-test-label')).toBeDisabled();
  await byId('print-label-printer').selectOption({ label: NAME });
  await byId('print-label-printer-find').click();
  await expect(result()).toContainText(`Found ${NAME}.`);
  await byId('print-label-printer-by').selectOption('');

  // Any other printer keeps the narrow roll.
  await byId('print-paper-width').selectOption('58');
  await byId('print-receipt-model').selectOption('generic-80');
  await expect(byId('print-paper-width')).toHaveValue('58');
  await byId('print-receipt-model').selectOption('xprinter-xp-80');
  await expect(byId('print-paper-width')).toHaveValue('80');

  // The narrow roll in the same printer. Android does not ask again.
  await byId('print-paper-width').selectOption('58');
  await byId('print-test-receipt').click();
  const narrow = await take();
  expect(narrow.text).toContain('32 characters per line');
  expect(narrow.text).not.toMatch(/-{33}/);
  await device.screenshot({ path: 'android-usb-setup.png' });
  await closeSetup();
  console.log('USB printer: found, asked about, refused, allowed; tests at 80 and 58 mm');

  const before = await stock();
  const first = await sell();
  await expect(byId('print-status')).toContainText('sent to the printer', { timeout: 40_000 });
  const receipt = await take();
  receiptText(receipt, first);
  expect(receipt.pulses).toBe(1);
  const widest = Math.max(...receipt.text.split('\n').map((line) => line.length));
  expect(widest).toBeLessThanOrEqual(32 + 16); // the printer's own codes at the start of a line
  await byId('print-reprint').click();
  const again = await take();
  receiptText(again, first);
  expect(again.pulses).toBe(0);
  await settled();
  console.log('A 58 mm sale receipt with one drawer pulse, reprint without');

  // The printer takes no more data, as with its lid open.
  await printer('stop');
  const second = await sell();
  await expect(preview()).toContainText('The printer stopped part way', { timeout: 40_000 });
  await byId('on-screen-print-close').click();
  await printer('unplug');
  await device.shell(`: >${PAPER}`);

  // Then its cable is out.
  await sell();
  await expect(preview()).toContainText('Nothing was printed. The printer is not plugged in.', {
    timeout: 40_000,
  });
  await device.screenshot({ path: 'android-usb-unplugged.png' });
  await byId('on-screen-print-close').click();

  // Plugged in again: nothing comes out by itself. Android asks anew, and the reprint comes once.
  await plug();
  await nothing();
  await byId('print-reprint').click();
  await tapNative(device, /^OK$/i);
  const late = await take();
  expect(late.text).toContain('Cedar Test Tablets');
  expect(late.text).not.toContain(second);
  expect(late.pulses).toBe(0);
  await settled();
  await nothing();
  expect(before - (await stock())).toBe(30); // three sales of one strip of 10
  console.log('Stopped part way and unplugged: sales kept, reasons shown, nothing resent');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== 'ready') throw new Error('Only: node android-usb.mjs ready');
  await ready();
}
