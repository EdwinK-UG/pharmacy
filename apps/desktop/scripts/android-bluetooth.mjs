// Printing over Bluetooth from the installed app in a CI emulator, to a pretend printer on the
// emulator's virtual radio (android-bluetooth-printer.py). It is paired in Android's own settings,
// as a real one is. Called by android-smoke.mjs.
import { expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { desk, DRAWER, tapNative } from './android-print.mjs';

const NAME = 'DawaTill test printer';

class BluetoothPrinter {
  /** Every connection that ended, oldest first, as the bytes it brought. */
  jobs = [];
  #said = [];
  #program;

  async start() {
    const script = fileURLToPath(new URL('android-bluetooth-printer.py', import.meta.url));
    this.#program = spawn('python3', [script], { stdio: ['pipe', 'pipe', 'inherit'] });
    createInterface({ input: this.#program.stdout }).on('line', (line) => {
      const event = JSON.parse(line);
      if (event.job === undefined) this.#said.push(event);
      else this.jobs.push(Buffer.from(event.job, 'base64'));
    });
    await this.#hear((event) => event.ready);
  }

  async #hear(wanted) {
    await expect.poll(() => this.#said.some(wanted), { timeout: 30_000 }).toBe(true);
    this.#said = [];
  }

  async tell(command) {
    this.#program.stdin.write(command + '\n');
    await this.#hear((event) => event.did === command);
  }

  /** The next job, and no other. */
  async take() {
    await expect.poll(() => this.jobs.length, { timeout: 40_000 }).toBeGreaterThan(0);
    expect(this.jobs).toHaveLength(1);
    const [bytes] = this.jobs.splice(0);
    return { bytes, text: bytes.toString('latin1'), drawer: bytes.includes(DRAWER) };
  }

  stop() {
    this.#program?.kill();
  }
}

/** Settings, "Pair new device", the printer's name, "Pair": what the person does with a real one. */
async function pair(device, pkg) {
  await device.shell('cmd bluetooth_manager enable');
  await device.shell('am start -a android.settings.BLUETOOTH_SETTINGS');
  await tapNative(device, /^Pair new device$/i);
  await tapNative(device, new RegExp(`^${NAME}$`), 60_000);
  // A printer has no screen or keys, so Android may pair it without a question.
  await tapNative(device, /^Pair$/i, 10_000).catch(() => undefined);
  await expect
    .poll(async () => (await device.shell('dumpsys bluetooth_manager')).toString(), {
      timeout: 60_000,
    })
    .toMatch(new RegExp(`Bonded devices:[\\s\\S]{0,400}${NAME}`));
  await device.screenshot({ path: 'android-bluetooth-paired.png' });
  await device.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
}

export async function testBluetooth(page, { product, device, pkg }) {
  const { byId, result, preview, openSetup, closeSetup, stock, sell, settled, receiptText } = desk(
    () => page,
    product,
  );
  const printer = new BluetoothPrinter();
  try {
    await printer.start();
    await pair(device, pkg);

    await openSetup();
    await byId('print-receipt-model').selectOption('epson-tm-t20');
    await byId('print-receipt-printer-by').selectOption('bluetooth');
    await byId('print-receipt-printer-find').click();
    await tapNative(device, /^Allow$/i);
    await expect(result()).toContainText('Now choose your printer in the list.');
    await byId('print-receipt-printer').selectOption({ label: NAME });
    await byId('print-test-receipt').click();
    await expect(result()).toContainText('Sent a test receipt', { timeout: 40_000 });
    const test = await printer.take();
    expect(test.text).toContain('Test print');
    expect(test.drawer).toBe(false);
    await device.screenshot({ path: 'android-bluetooth-setup.png' });
    await closeSetup();

    const before = await stock();
    const first = await sell();
    await expect(byId('print-status')).toContainText('sent to the printer', { timeout: 40_000 });
    const receipt = await printer.take();
    receiptText(receipt, first);
    expect(receipt.drawer).toBe(true);
    await byId('print-reprint').click();
    const again = await printer.take();
    receiptText(again, first);
    expect(again.drawer).toBe(false);
    await settled();
    console.log('Bluetooth printer: test, sale receipt with one drawer pulse, reprint without');

    // The printer walks out of range after the first bytes.
    await printer.tell('break');
    const second = await sell();
    await expect(preview()).toContainText('The printer stopped part way', { timeout: 40_000 });
    const part = await printer.take();
    expect(part.bytes.length).toBeGreaterThan(0);
    await device.screenshot({ path: 'android-bluetooth-broken.png' });
    await byId('on-screen-print-close').click();
    await printer.tell('steady');
    await page.waitForTimeout(5000);
    expect(printer.jobs).toHaveLength(0);
    await byId('print-reprint').click();
    const whole = await printer.take();
    receiptText(whole, second);
    expect(whole.drawer).toBe(false);
    await settled();
    console.log('Bluetooth lost part way: said so, nothing resent, reprint works');

    // The printer is off, then Bluetooth itself.
    await printer.tell('off');
    await sell();
    await expect(preview()).toContainText('Nothing was printed. The printer did not answer.', {
      timeout: 60_000,
    });
    await byId('on-screen-print-close').click();
    await printer.tell('on');
    await page.waitForTimeout(5000);
    expect(printer.jobs).toHaveLength(0);
    await device.shell('cmd bluetooth_manager disable');
    // The command returns before Android is done. Until then the app rightly blames the printer.
    await expect
      .poll(async () => (await device.shell('dumpsys bluetooth_manager')).toString(), {
        timeout: 30_000,
      })
      .toMatch(/Bluetooth Status\s+enabled: false/);
    await sell();
    await expect(preview()).toContainText('Bluetooth is off', { timeout: 40_000 });
    await byId('on-screen-print-close').click();
    expect(printer.jobs).toHaveLength(0);
    expect(before - (await stock())).toBe(40); // four sales of one strip of 10
    console.log('Printer off, Bluetooth off: sales kept, reasons shown, nothing resent');
  } finally {
    printer.stop();
  }
}
