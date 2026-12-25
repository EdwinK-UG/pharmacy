// Printing from the installed app in a CI emulator, against a pretend network printer on this
// computer (the emulator reaches it at 10.0.2.2). It keeps the exact bytes of every job, so a job
// that is sent twice, or a drawer pulse on a reprint, shows. Called by android-smoke.mjs.
import { expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

const PRINTER = '10.0.2.2';
export const DRAWER = Buffer.from([0x1b, 0x70]); // ESC p, whichever pin

class Printer {
  /** Every finished connection, oldest first. */
  jobs = [];
  /** Break the connection after the first bytes, as a printer that loses power does. */
  breaks = false;
  #server = null;
  #open = new Set();

  async on() {
    this.#server = createServer({ allowHalfOpen: true }, (socket) => {
      this.#open.add(socket);
      const parts = [];
      let done = false;
      const finish = () => {
        if (!done) this.jobs.push(Buffer.concat(parts));
        done = true;
      };
      socket.on('end', () => {
        finish();
        // A printer may hang up at once, or stay. The emulators' own network sometimes turns the
        // first into a broken connection, which the app rightly reports as a job to check. So this
        // one stays; the Rust tests cover both.
        setTimeout(() => socket.end(), 3000).unref();
      });
      socket.on('data', (part) => {
        parts.push(part);
        if (this.breaks) socket.resetAndDestroy();
      });
      socket.on('error', () => undefined);
      socket.on('close', () => {
        this.#open.delete(socket);
        finish();
      });
    });
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(9100, '127.0.0.1', resolve);
    });
  }

  async off() {
    for (const socket of this.#open) socket.destroy();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  /** The next jobs, once they are all in. Fails when more came than were asked for. */
  async take(count) {
    await expect.poll(() => this.jobs.length, { timeout: 30000 }).toBeGreaterThanOrEqual(count);
    expect(this.jobs).toHaveLength(count);
    return this.jobs.splice(0).map((bytes) => ({
      bytes,
      text: bytes.toString('latin1'),
      drawer: bytes.includes(DRAWER),
    }));
  }
}

/** Taps a button of Android's own windows by the start of its text. */
export async function tapNative(device, text, timeout = 30_000) {
  let at = null;
  await expect
    .poll(
      async () => {
        const xml = await nativeScreen(device);
        at = findNative(xml, text);
        if (!at) await closeFrozen(device, xml);
        return at !== null;
      },
      { timeout },
    )
    .toBe(true);
  await tapAt(device, at);
}

/** What Android itself has on the screen, its own windows included. */
async function nativeScreen(device) {
  await device.shell('uiautomator dump /sdcard/dawa.xml');
  return (await device.shell('cat /sdcard/dawa.xml')).toString();
}
function findNative(xml, wanted) {
  const node = (xml.match(/<node [^>]*>/g) ?? []).find((n) =>
    wanted.test(/ text="([^"]*)"/.exec(n)?.[1] ?? ''),
  );
  return node ? /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node) : null;
}
const tapAt = (device, [, left, top, right, bottom]) =>
  device.shell(
    `input tap ${String((Number(left) + Number(right)) / 2)} ${String((Number(top) + Number(bottom)) / 2)}`,
  );

/**
 * A slow emulator's own home screen sometimes freezes, and Android's window about it lies over
 * everything and takes every tap and key. This presses its Wait. If the app itself froze, it fails.
 */
export async function closeFrozen(device, xml) {
  xml ??= await nativeScreen(device);
  const frozen = / text="([^"]* responding[^"]*)"/.exec(xml)?.[1];
  if (!frozen) return;
  if (/dawa/i.test(frozen)) throw new Error('The app froze: ' + frozen);
  const wait = findNative(xml, /^Wait$/);
  if (wait) await tapAt(device, wait);
}

/** The text of each page of a PDF, and where the first page's text begins, in mm from the left. */
async function pdfPages(bytes) {
  const web = createRequire(new URL('../../web/package.json', import.meta.url));
  const { getDocument } = await import(
    pathToFileURL(web.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href
  );
  const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const pages = [];
  let left = Infinity;
  for (let n = 1; n <= pdf.numPages; n++) {
    const { items } = await (await pdf.getPage(n)).getTextContent();
    pages.push(items.map((item) => item.str).join(' '));
    if (n === 1)
      for (const item of items)
        if (item.str.trim()) left = Math.min(left, (item.transform[4] / 72) * 25.4);
  }
  return { pages, left };
}

const inFront = async (device) => (await device.shell('dumpsys activity activities')).toString();

/**
 * Goes back from one of Android's own screens. Android gives the key to the window that has the focus:
 * pressed while the screen still opens it is lost, and pressed once too often it goes back in the app.
 */
export async function leave(device, screen, patience = 10_000) {
  let pressed = 0;
  await expect
    .poll(
      async () => {
        const shown = new RegExp('ResumedActivity.*' + screen).test(await inFront(device));
        if (pressed && !shown) return 'gone';
        const focus = (await device.shell('dumpsys window | grep mCurrentFocus')).toString();
        if (/Not Responding/i.test(focus)) await closeFrozen(device);
        else if (new RegExp(screen).test(focus) && Date.now() - pressed > patience) {
          await device.shell('input keyevent KEYCODE_BACK');
          pressed = Date.now();
        }
        return pressed ? 'closing' : 'opening';
      },
      { timeout: 60_000 },
    )
    .toBe('gone');
}

/**
 * Waits for Android's own print screen, leaves it, and waits until it is gone. Back in the moment
 * that it opens makes the one of Android 16 crash, and Android then closes the app below it too.
 */
async function printScreen(device, look = () => device.shell('sleep 4')) {
  await expect.poll(() => inFront(device), { timeout: 60000 }).toMatch(/PrintActivity/);
  await look();
  await leave(device, 'PrintActivity');
}

/** The parts of the Sell screen the printing checks use. `page` gives the page of the moment. */
export function desk(page, product) {
  const byId = (id) => page().getByTestId(id);
  const setup = () => byId('print-setup-panel');
  const result = () => byId('print-test-result');
  const preview = () => byId('on-screen-print');

  async function openSetup() {
    await byId('nav-retail-pos').click();
    await byId('pos-search-input').waitFor();
    if (await setup().isVisible()) return;
    await byId('pos-more-btn').click();
    await byId('print-setup-btn').click();
    await setup().waitFor();
    await byId('print-more').click();
  }
  async function closeSetup() {
    await byId('pos-more-btn').click();
    await byId('print-setup-btn').click();
    await expect(setup()).toHaveCount(0);
  }
  async function stock() {
    await byId('nav-products').click();
    const item = byId('catalogue-item').filter({ hasText: product });
    await expect(item).toContainText('on hand', { timeout: 30_000 });
    const count = Number(/(\d+) on hand/.exec(await item.innerText())?.[1]);
    await byId('nav-retail-pos').click();
    return count;
  }
  /** One strip for exact cash. The sale must complete whatever the printer does. */
  let last = '';
  async function sell(dose) {
    const search = byId('pos-search-input');
    await search.fill(product);
    await byId('pos-search-results').locator('li').filter({ hasText: product }).first().click();
    await expect(byId('pos-cart-lines')).toContainText(product);
    if (dose) {
      // The line's name opens its unit, discount and dose on a phone.
      await byId('pos-cart-lines').getByRole('button', { name: product }).first().click();
      await page().getByPlaceholder('Dose e.g. 1x3x5').fill(dose);
    }
    await byId('exact-cash-btn').click();
    const banner = byId('pos-status-banner');
    const done = async () =>
      (await banner.count()) > 0
        ? (/Sale (RCP-\S+) completed/.exec(await banner.innerText())?.[1] ?? last)
        : last;
    await expect.poll(done, { timeout: 60000 }).not.toBe(last);
    last = await done();
    await expect(byId('cart-total')).toHaveText('UGX 0');
    await expect(byId('print-status')).toContainText(last);
    return last;
  }
  /**
   * The printer has the job, but the app still waits a moment for its last word. A printer that goes
   * off in that moment makes it a job to check, and rightly so.
   */
  const settled = () => expect(byId('print-reprint')).toBeEnabled({ timeout: 30_000 });
  const receiptText = (job, number) => {
    expect(job.text).toContain(number);
    expect(job.text).toContain('Cedar Test Tablets');
    expect(job.text).toContain('NOT FOR SALE');
  };
  return { byId, setup, result, preview, openSetup, closeSetup, stock, sell, settled, receiptText };
}

/**
 * `phone` is missing for the short check on older phones: one network receipt with its reprint, what
 * the app says about Bluetooth there, and a receipt on A4.
 */
export async function testPrinting(page, { product, phone, device, pkg }) {
  // Asked for anew each time: the app is restarted half way, and gets a new page.
  const { byId, result, preview, openSetup, closeSetup, stock, sell, settled, receiptText } = desk(
    () => page,
    product,
  );
  const printer = new Printer();

  await printer.on();
  try {
    await openSetup();
    await byId('print-receipt-model').selectOption('epson-tm-t20');
    await expect(byId('print-cash-drawer')).toHaveValue('pin2');
    await expect(byId('print-test-receipt')).toBeDisabled();
    await expect(byId('print-paper-width')).toHaveValue('80');
    await byId('print-receipt-printer-by').selectOption('network');
    await byId('print-receipt-printer-address').fill('8.8.8.8');
    await expect(byId('print-test-receipt')).toBeDisabled();
    await byId('print-receipt-printer-address').fill(PRINTER);
    await byId('print-test-receipt').click();
    await expect(result()).toContainText('Sent a test receipt');
    const [test] = await printer.take(1);
    expect(test.text).toContain('Test print');
    expect(test.text).toContain('48 characters per line');
    expect(test.drawer).toBe(false);
    // The narrow roll, and back.
    await byId('print-paper-width').selectOption('58');
    await byId('print-test-receipt').click();
    expect((await printer.take(1))[0].text).toContain('32 characters per line');
    await expect(byId('print-test-receipt')).toBeEnabled();
    await byId('print-paper-width').selectOption('80');
    await expect(byId('print-receipt-cols')).toHaveValue('48');
    await page.screenshot({ path: 'android-print-setup.png' });
    await closeSetup();

    const before = await stock();
    const first = await sell();
    await expect(byId('print-status')).toContainText('sent to the printer');
    await expect(preview()).toHaveCount(0);
    const [receipt] = await printer.take(1);
    receiptText(receipt, first);
    expect(receipt.drawer).toBe(true);

    await byId('print-reprint').click();
    const [again] = await printer.take(1);
    receiptText(again, first);
    expect(again.drawer).toBe(false);
    // The same receipt, apart from the pulse.
    expect(again.bytes.length).toBe(receipt.bytes.length - 5);
    await settled();
    console.log('Network printer: test, sale receipt with one drawer pulse, reprint without');

    // A printer that is off: the sale stands, the receipt shows on screen with the reason, and
    // nothing is sent later by itself.
    await printer.off();
    const second = await sell();
    await expect(preview()).toContainText('Nothing was printed. The printer did not answer.', {
      timeout: 30000,
    });
    await expect(preview().frameLocator('iframe').locator('pre.receipt')).toContainText(second);
    await page.screenshot({ path: 'android-print-off.png' });
    await byId('on-screen-print-close').click();
    await expect(byId('print-status')).toContainText('not finished');
    await printer.on();
    await page.waitForTimeout(4000);
    expect(printer.jobs).toHaveLength(0);
    await byId('print-reprint').click();
    const [late] = await printer.take(1);
    receiptText(late, second);
    expect(late.drawer).toBe(false);
    await expect(byId('print-status')).toContainText('sent to the printer');
    expect(before - (await stock())).toBe(20); // two sales of one strip of 10
    console.log('Printer off: sale kept, reason shown, nothing resent, reprint works');

    await openSetup();
    await byId('print-label-printer-by').selectOption('bluetooth');
    await byId('print-label-printer-find').click();
    if (!phone) {
      // Before Android 12 there is no question to answer. Most emulators have no Bluetooth.
      await expect(result()).toContainText(
        /no Bluetooth|Bluetooth is off|paired|choose your printer/i,
      );
      console.log('Bluetooth on this Android: ' + (await result().innerText()));
      for (const id of ['print-receipt-printer-by', 'print-label-printer-by'])
        await byId(id).selectOption('');
      await closeSetup();
      // Without a printer. The WebView makes the page, and older ones do it their own way.
      await sell();
      await byId('print-on-a4').click();
      await printScreen(device);
      await expect(byId('print-on-a4')).toHaveCount(0); // once; after that it is a reprint
      await byId('on-screen-print-close').click();
      console.log('A receipt as an A4 page in the print screen of this Android');
      return page;
    }

    // Android 12 and later ask. Refused: said plainly. Allowed: the paired printers.
    await tapNative(device, /^Don.t allow$/i);
    await expect(result()).toContainText('Allow “Nearby devices”');
    await page.screenshot({ path: 'android-print-permission.png' });
    await device.shell(`pm grant ${pkg} android.permission.BLUETOOTH_CONNECT`);
    await byId('print-label-printer-find').click();
    await expect(result()).toContainText(
      /no Bluetooth|Bluetooth is off|paired|choose your printer/i,
    );
    console.log('Bluetooth allowed: ' + (await result().innerText()));

    // Labels: both resolutions, and a sale with a dose prints its receipt and its label.
    await byId('print-label-size').selectOption('50x30');
    await byId('print-label-printer-by').selectOption('network');
    await byId('print-label-printer-address').fill(PRINTER);
    const testLabels = [];
    for (const dpi of ['203', '300']) {
      await byId('print-label-dpi').selectOption(dpi);
      await byId('print-test-label').click();
      await expect(result()).toContainText('Sent a test label');
      const [label] = await printer.take(1);
      expect(label.text).toContain('SIZE 50 mm,30 mm');
      expect(label.text).toContain('PRINT 1');
      testLabels.push(label.text);
    }
    expect(testLabels[0]).not.toBe(testLabels[1]);

    // The settings outlive the app.
    page = await phone.restart();
    await openSetup();
    await expect(byId('print-receipt-printer-address')).toHaveValue(PRINTER);
    await expect(byId('print-label-printer-address')).toHaveValue(PRINTER);
    await expect(byId('print-label-dpi')).toHaveValue('300');
    await closeSetup();

    const dosed = await sell('1x3x5');
    const jobs = await printer.take(2);
    const label = jobs.find((j) => j.text.includes('SIZE 50 mm'));
    const paper = jobs.find((j) => j !== label);
    receiptText(paper, dosed);
    expect(label.text).toContain('Cedar Test Tablets');
    expect(label.text).toMatch(/3 times a day/);
    await expect(byId('print-status-labels')).toContainText('sent to the printer');
    console.log('Labels at 203 and 300 dpi, and a dose label with its receipt');

    // A connection that breaks part way: the app cannot know, so it says so and sends nothing more.
    printer.breaks = true;
    await sell();
    await expect(preview()).toContainText('some of it may be printed', { timeout: 30000 });
    await byId('on-screen-print-close').click();
    printer.breaks = false;
    await page.waitForTimeout(4000);
    await printer.take(1);

    // In-store barcodes: a sheet of stickers for the label printer, and the scan book on A4.
    await byId('nav-products').click();
    for (let n = 1; n <= 37; n++) {
      await byId('quick-add-product-btn').click();
      await byId('qa-brand').fill('Shelf Test ' + String(n).padStart(2, '0'));
      await byId('qa-generic').selectOption('gen-paracetamol');
      await byId('qa-strength').fill('500');
      await byId('qa-price').fill('100');
      await byId('qa-submit').click();
      await expect(byId('qa-submit')).toHaveCount(0);
    }
    await byId('products-more').click();
    await byId('menu-assign-all').click();
    await byId('assign-all-go').click();
    await byId('print-new-stickers').click({ timeout: 90000 });
    const [stickers] = await printer.take(1);
    expect(stickers.text.match(/^BARCODE /gm)).toHaveLength(37);
    expect(stickers.text.match(/^PRINT 1/gm)).toHaveLength(37);
    await expect(byId('sticker-job')).toContainText('sent to the printer');

    await byId('print-new-scanbook').click();
    await expect(preview()).toHaveAccessibleName('Scan book');
    await byId('print-on-a4').click();
    await printScreen(device, async () => {
      // It stays through a turn of the phone.
      await phone.rotate(1);
      await phone.rotate(0);
      await device.shell('sleep 4');
      expect(await inFront(device)).toMatch(/PrintActivity/);
      await phone.picture('android-print-a4.png');
    });
    const files = async () =>
      (await device.shell(`run-as ${pkg} ls -1 cache/receipts`))
        .toString()
        .split('\n')
        .map((line) => line.trim())
        .map((line) => line.replace(/\\(.)/g, '$1')) // this shell writes a space as "\\ "
        .filter((line) => line.endsWith('.pdf') && !/^DawaTill-\d+\.pdf$/.test(line)); // not a receipt
    expect(await files()).toEqual([]); // printing leaves no file

    /** Shares a document as far as Android's list of apps, and reads what they would get. */
    const share = async (button) => {
      const old = await files();
      await byId(button).click();
      await expect
        .poll(() => inFront(device), { timeout: 60000 })
        .toMatch(/Chooser|IntentResolver/i);
      const added = (await files()).filter((name) => !old.includes(name));
      expect(added).toHaveLength(1);
      // As text, because the shell of an old Android changes line ends.
      const pdf = (
        await device.shell(`run-as ${pkg} base64 'cache/receipts/${added[0]}'`)
      ).toString();
      expect(pdf.slice(0, 200), added[0]).toMatch(/^JVBERi0/); // "%PDF-"
      await leave(device, '(Chooser|IntentResolver|intentresolver)');
      return pdfPages(Buffer.from(pdf, 'base64'));
    };
    const { pages, left } = await share('share-document');
    console.log(`Scan book: ${String(pages.length)} pages, ${left.toFixed(1)} mm from the left`);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain('page 1 of 2');
    expect(pages[1]).toContain('page 2 of 2');
    expect(left).toBeGreaterThan(7);
    expect(left).toBeLessThan(10);
    // The document only: nothing of the app's own screen behind it.
    expect(pages.join(' ')).not.toMatch(/Print setup|Products known|Receive/);
    await byId('on-screen-print-close').click();
    console.log('37 stickers in one job, and a 2-page scan book printed, cancelled and shared');

    // The other two kinds of A4 document: a part of the screen, and a finished PDF.
    const open = async (id) => {
      if (!(await byId(id).isVisible())) await byId('nav-more').click();
      await byId(id).click();
    };
    await open('nav-wholesale');
    await byId('ws-tab-invoice').click();
    await byId('ws-search-input').fill('2*' + product);
    await byId('ws-search-hits').waitFor();
    await byId('ws-search-input').press('Enter');
    await byId('ws-issue-btn').click();
    const number = (await byId('ws-doc-number').innerText()).trim();
    expect(number).toMatch(/^INV-/);
    await byId('ws-doc-print').click();
    await printScreen(device);
    const invoice = (await share('ws-doc-share')).pages.join(' ');
    expect(invoice).toContain(number);
    expect(invoice).toContain(product);
    expect(invoice).not.toMatch(/Share as PDF|Receivables/);
    await byId('ws-doc-close').click();
    await open('nav-reports');
    await byId('rpt-doc').waitFor();
    await byId('rpt-export-pdf').click();
    expect((await share('rpt-pdf-share')).pages.join(' ')).toContain('Day close (Z-report)');
    console.log('A wholesale invoice printed and shared, and a report shared');

    // Back to no printer: the screen again.
    await openSetup();
    for (const id of ['print-receipt-printer-by', 'print-label-printer-by'])
      await byId(id).selectOption('');
    await byId('print-label-size').selectOption('off');
    await closeSetup();
    expect(printer.jobs).toHaveLength(0);

    // Every reprint is written down once: two here, one in the sale check before.
    if (!(await byId('nav-audit').isVisible())) await byId('nav-more').click();
    await byId('nav-audit').click();
    await page.getByPlaceholder('Search the description').fill('Printed receipt');
    await expect(byId('audit-row').filter({ hasText: /Printed receipt .+ again/ })).toHaveCount(3);
    return page;
  } finally {
    await printer.off().catch(() => undefined);
  }
}
