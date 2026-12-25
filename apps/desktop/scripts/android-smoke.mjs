// Run on one fresh CI emulator, with the debug APK installed and launched by adb.
// Use the real product form, PIN check, ledger and payment UI. No test hooks in the APK.
import { _android as android, expect } from '@playwright/test';
import { randomBytes, randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { testBluetooth } from './android-bluetooth.mjs';
import { testUsb } from './android-usb.mjs';
import { closeFrozen, leave, testPrinting } from './android-print.mjs';
import { testNoVoice, testPhoneEngine, testVoice } from './android-voice-sale.mjs';

const barcode = '4006381333931';
async function scanPhoto(page) {
  const { encode } = createRequire(new URL('../../web/package.json', import.meta.url))('uqr');
  const png = await page.evaluate((matrix) => {
    const canvas = globalThis.document.createElement('canvas');
    canvas.width = canvas.height = (matrix.length + 8) * 8;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'black';
    matrix.forEach((row, y) =>
      row.forEach((bit, x) => {
        if (bit) ctx.fillRect(32 + x * 8, 32 + y * 8, 8, 8);
      }),
    );
    return canvas.toDataURL().split(',')[1];
  }, encode(barcode).data);
  await page.getByTestId('scan-camera-btn').click();
  const picker = page.getByTestId('camera-file');
  await picker.waitFor({ state: 'attached' });
  const live = await page.evaluateHandle(
    () => globalThis.document.querySelector('[data-testid="camera-video"]')?.srcObject,
  );
  await picker.setInputFiles({
    name: 'bad.png',
    mimeType: 'image/png',
    buffer: Buffer.from('invalid'),
  });
  await expect(page.getByTestId('camera-problem')).toBeVisible({ timeout: 30000 });
  await expect
    .poll(() =>
      live.evaluate(
        (stream) => !stream || stream.getTracks().every((track) => track.readyState === 'ended'),
      ),
    )
    .toBe(true);
  await live.dispose();
  await page
    .getByTestId('camera-file')
    .setInputFiles({ name: 'pack.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await expect(page.getByTestId('camera-scanner')).toHaveCount(0, { timeout: 30000 });
}

/** A supplier's invoice as a small PDF with real text in it. */
function supplierPdf() {
  const text = [
    ['40 760', 'KAMPALA PHARMA DISTRIBUTORS LTD'],
    ['40 740', 'INVOICE NO: INV-PDF-9001'],
    ...['40 ITEM DESCRIPTION', '260 PACK', '330 BATCH', '410 EXPIRY', '480 QTY', '530 COST'].map(
      (cell) => [cell.split(' ')[0] + ' 700', cell.replace(/^\d+ /, '')],
    ),
    ...[
      '40 CEDAR TEST TABLETS',
      '260 10x10',
      '330 PDF-B1',
      '410 09/2099',
      '480 3',
      '530 4,500',
    ].map((cell) => [cell.split(' ')[0] + ' 676', cell.replace(/^\d+ /, '')]),
    ['600 700', 'AMOUNT'],
    ['600 676', '13,500'],
  ]
    .map(([at, words]) => `BT /F1 12 Tf ${at} Td (${words}) Tj ET`)
    .join('\n');
  const parts = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 700 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${String(text.length)} >> stream\n${text}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const starts = parts.map((part, i) => {
    const start = pdf.length;
    pdf += `${String(i + 1)} 0 obj ${part} endobj\n`;
    return start;
  });
  const table = pdf.length;
  pdf +=
    'xref\n0 6\n0000000000 65535 f \n' +
    starts.map((start) => String(start).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer << /Size 6 /Root 1 0 R >>\nstartxref\n${String(table)}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** On the Receive screen: the PDF reader and its worker run in this phone's WebView. */
async function readSupplierPdf(page) {
  await page
    .getByTestId('grn-pdf-input')
    .setInputFiles({ name: 'invoice.pdf', mimeType: 'application/pdf', buffer: supplierPdf() });
  await expect(page.getByTestId('grn-status-banner')).toContainText(
    'Extracted 1 line(s) from digital PDF',
    { timeout: 60_000 },
  );
  console.log('Read a supplier invoice from a PDF');
}

// Simulate the key stream from a paired HID scanner without relying on emulator Bluetooth.
async function scanKeys(page) {
  await page.evaluate((code) => {
    for (const key of [...code, 'Enter'])
      globalThis.document.activeElement.dispatchEvent(
        new globalThis.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
  }, barcode);
}

async function openShift(page) {
  await page.getByTestId('shift-zreport-btn').click();
  const shift = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await shift.getByRole('button', { name: 'Open Shift', exact: true }).click();
  await expect(shift.getByRole('button', { name: 'Close Shift', exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await shift.getByRole('button', { name: 'Close', exact: true }).click();
}

export async function testSale(page, inShell, phone) {
  page.setDefaultTimeout(60_000);
  const byId = (id) => page.getByTestId(id);
  const name = 'Olivia Owner';
  const password = randomBytes(16).toString('hex');
  const pin = String(randomInt(100000, 1000000));
  const signIn = async (next = page) => {
    page = next;
    page.setDefaultTimeout(60_000);
    await byId('login-user-' + name).click();
    await byId('login-pin').fill(pin);
    await byId('login-submit').click();
    await expect(byId('lock-screen')).toHaveCount(0, { timeout: 60_000 });
  };
  await expect(byId('test-build-banner')).toHaveAttribute('data-env', 'staging', {
    timeout: 60_000,
  });
  if (inShell) await byId('phone-alone').click();
  await byId('eula-agree').check({ timeout: 180_000 });
  await byId('eula-name').fill(name);
  await byId('eula-accept').click();
  await byId('fr-name').fill(name);
  await byId('fr-password').fill(password);
  await byId('fr-password2').fill(password);
  await byId('fr-pin').fill(pin);
  await byId('fr-pin2').fill(pin);
  await byId('fr-submit').click();
  await byId('session-lock').click();
  await signIn();
  await byId('nav-products').click();
  // The existing adjust-stock fixture keeps the emulator check independent of a full register import.
  await byId('quick-add-product-btn').click();
  const product = 'Cedar Test Tablets';
  await byId('qa-brand').fill(product);
  await byId('qa-generic').selectOption('gen-paracetamol');
  await byId('qa-strength').fill('500');
  await byId('qa-price').fill('2500');
  await byId('qa-barcode').fill(barcode);
  const save = byId('qa-submit');
  await save.click();
  const item = byId('catalogue-item').filter({ hasText: product });
  // Android's keyboard may still be closing, and moves the button away under the tap.
  await item.waitFor({ timeout: 15_000 }).catch(async () => {
    const refused = page.locator('form', { has: save }).getByRole('alert');
    if (await refused.isVisible()) throw new Error((await refused.textContent()) ?? '');
    if (!(await save.isVisible()) || !(await save.isEnabled())) return;
    console.log('The first tap on Save Product was lost; pressing it again');
    await save.click();
  });
  await item.getByTestId('item-more').click();
  await byId('item-adjust-stock').click();
  const form = byId('adjust-stock');
  await form.getByRole('button', { name: 'Add found batch' }).click();
  await form.getByLabel('Batch number').fill('FIXTURE-01');
  await form.getByLabel('Expiry (required)').fill('2099-01-31');
  await form.getByLabel('Counted quantity').fill('200');
  await form.getByLabel('Reason (required)').selectOption('found');
  await form.getByRole('button', { name: 'Save adjustment' }).click();
  await expect(item).toContainText('200 on hand', { timeout: 60_000 });
  await byId('nav-retail-pos').click();
  const search = byId('pos-search-input');
  await search.waitFor();
  if (inShell) {
    await expect(search).not.toBeFocused();
    await expect(byId('nav-more')).toBeInViewport();
    await byId('nav-more').click();
    const menu = page.getByRole('menu', { name: 'More' });
    await expect(menu).toBeVisible();
    if (phone) {
      // Android gives the first Back to its own things: a keyboard still closing, a system message.
      await phone.back();
      const closed = await menu.waitFor({ state: 'hidden', timeout: 5000 }).then(
        () => true,
        () => false,
      );
      if (!closed) {
        console.log('The first Back did not reach the app; pressing it again');
        await phone.back();
      }
    } else
      await page.evaluate(() =>
        globalThis.dispatchEvent(new Event('dawa-back', { cancelable: true })),
      );
    await expect(menu).toBeHidden();
  }
  if (inShell) await expect(page.getByRole('button', { name: 'Voice sale' })).toHaveCount(0);
  await openShift(page);
  await search.fill(product);
  await byId('pos-search-results').locator('li').filter({ hasText: product }).first().click();
  await expect(byId('pos-cart-lines')).toContainText(product);
  if (phone) {
    // Rotation and process death are separate events. Wait for SQLite to commit the
    // draft before killing this test process, then unlock the same user on relaunch.
    await phone.rotate(1);
    await page.waitForFunction(() => globalThis.innerWidth > globalThis.innerHeight);
    await expect(byId('pos-cart-lines')).toContainText(product);
    await phone.rotate(0);
    await page.waitForFunction(() => globalThis.innerWidth < globalThis.innerHeight);
    await expect(search).not.toBeFocused();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const result = await globalThis.__TAURI_INTERNALS__.invoke('secrets_read_all');
          const key = 'dawa.device.key.v1';
          return !!result.values[key] && localStorage.getItem(key) === null;
        }),
      )
      .toBe(true);
    await signIn(await phone.restart());
    await expect(byId('pos-cart-lines')).toContainText(product, { timeout: 60_000 });
    await expect(byId('pos-search-input')).not.toBeFocused();
  }
  await byId('exact-cash-btn').click();
  await expect(byId('pos-status-banner')).toContainText(/Sale .+ completed/, { timeout: 60_000 });
  if (inShell) {
    const receipt = byId('on-screen-print');
    await expect(receipt).toHaveAccessibleName('Receipt');
    await expect(receipt.frameLocator('iframe').locator('body')).toContainText(
      'TEST — NOT FOR SALE',
    );
    await expect(receipt.frameLocator('iframe').locator('pre.receipt')).toHaveCSS(
      'white-space',
      'pre',
    );
    await expect(byId('print-status')).toContainText('preview only');
    await page.screenshot({ path: 'android-receipt.png' });
    const original = await receipt.frameLocator('iframe').locator('pre.receipt').innerText();
    await expect(byId('share-receipt')).toBeVisible();
    if (phone?.checkShare) {
      await byId('share-receipt').click();
      await phone.checkShare();
    }
    await byId('on-screen-print-close').click();
    await byId('print-reprint').click();
    await expect(receipt.frameLocator('iframe').locator('pre.receipt')).toHaveText(original);
    await byId('on-screen-print-close').click();
  }
  await expect(byId('exact-cash-btn')).toBeDisabled();
  if (phone) {
    await scanKeys(page);
    await expect(byId('pos-cart-lines')).toContainText(product);
    await expect(byId('pos-search-input')).not.toBeFocused();
    const first = await byId('cart-total').innerText();
    await phone.allowCamera?.();
    await scanPhoto(page);
    await expect(byId('cart-total')).not.toHaveText(first);
    const total = await byId('cart-total').innerText();
    await byId('open-tender-btn').click();
    const tender = page.getByRole('dialog', { name: 'Tender Payment' });
    await tender.getByRole('button', { name: '+UGX 1,000', exact: true }).click();
    await byId('momo-remaining').click();
    const ref = tender.getByPlaceholder('TXN ID');
    await expect(ref).toBeFocused();
    await ref.fill('TESTPAY001');
    await tender.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(byId('complete-sale-btn')).toBeEnabled();
    await byId('complete-sale-btn').focus();
    await scanKeys(page);
    await expect(tender).toBeVisible();
    await expect(byId('cart-total')).toHaveText(total);
    await byId('complete-sale-btn').click();
    await byId('on-screen-print-close').click();
    await byId('shift-zreport-btn').click();
    const report = page.getByRole('dialog', { name: 'Shift & Z-Report' });
    await expect(report.getByTestId('sale-refund-btn')).toHaveCount(2);
    for (const [action, count] of [
      ['sale-refund-btn', 1],
      ['sale-void-btn', 0],
    ]) {
      const button = report.getByTestId(action).first();
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 0.95 });
      await button.click();
      await byId('approval-reason').fill(barcode);
      await byId('approval-reason').press('Enter');
      await expect(byId('approval-dialog')).toBeVisible();
      await byId('approval-reason').fill('Practice return');
      await byId('approval-submit').click();
      await expect(byId('approval-dialog')).toHaveCount(0);
      await expect(report.getByTestId('sale-void-btn')).toHaveCount(count, { timeout: 30000 });
    }
    await report.getByRole('spinbutton').fill('0');
    await report.getByRole('button', { name: 'Close Shift', exact: true }).click();
    await expect(report.getByRole('button', { name: 'Open Shift', exact: true })).toBeVisible({
      timeout: 30000,
    });
    await report.getByRole('button', { name: 'Close', exact: true }).click();
    console.log('Reprint, HID, barcode photo, split tender, refund and void passed');
  }
  if (phone) {
    await byId('nav-receiving').click();
    await byId('grn-new-supplier-toggle').click();
    await byId('grn-new-supplier-name').fill('Central Uganda Pharma Distributors (Demo)');
    await byId('grn-new-supplier-save').click();
    await byId('grn-practice-invoice').click();
    await byId('grn-wizard-apply').click();
    await expect(byId('grn-invoice-no')).toHaveValue('TEST-001');
    await expect(byId('grn-line-2')).toBeVisible();
    await expect(byId('nav-more')).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            globalThis.document.documentElement.scrollWidth <=
            globalThis.document.documentElement.clientWidth + 1,
        ),
      )
      .toBe(true);
    await readSupplierPdf(page);
  }
  return { page, product, signIn };
}

/** The short check for older phones: start, sign in, stock, sale, receipt, printer, one scan. */
export async function quickSale(page, device) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  console.log(await page.evaluate(() => globalThis.navigator.userAgent));
  const { product } = await testSale(page, true, null);
  await testPrinting(page, { product, device });
  const chrome = Number(
    /Chrome\/(\d+)/.exec(await page.evaluate(() => globalThis.navigator.userAgent))?.[1],
  );
  if (chrome >= 97) {
    await scanPhoto(page);
    await expect(page.getByTestId('pos-cart-lines')).toContainText('Cedar Test Tablets');
  } else {
    await page.getByTestId('scan-camera-btn').click();
    await expect(page.getByTestId('camera-problem')).toContainText('Update Android System WebView');
    await page.getByRole('button', { name: 'Close camera' }).click();
  }
  // A scanner that types, as a paired Bluetooth one does, works with every version.
  await scanKeys(page);
  await expect(page.getByTestId('pos-cart-lines')).toContainText('Cedar Test Tablets');
  // These emulators are 32-bit, or have too little memory.
  await testNoVoice(page, /needs a phone with (a 64-bit processor|at least 3 GB of memory)/);
  await page.getByTestId('nav-receiving').click();
  await readSupplierPdf(page);
  expect(errors).toEqual([]);
  console.log(
    'Started, signed in, sold, showed the receipt, ' +
      (chrome >= 97 ? 'read a barcode photo' : 'said the camera cannot read barcodes yet') +
      ' and took a barcode from a scanner',
  );
}

/** Every page the phone has now, for the log. */
const pagesOf = (device) =>
  device
    .webViews()
    .map((view) => `${String(view.pid())} ${view.pkg()}`)
    .join(', ') || 'none';

/**
 * The app's page, found by its process number only. Playwright also gives a name, but that can be
 * another process whose line in the process list has the same digits somewhere, and Android 7 gives
 * none. Another app's page may never answer, and stays when DawaTill is closed.
 */
async function appView(device, pkg) {
  let pid;
  const find = () => device.webViews().find((view) => view.pid() === pid);
  try {
    await expect
      .poll(
        async () => {
          pid = Number.parseInt((await device.shell('pidof ' + pkg)).toString(), 10);
          return find() !== undefined;
        },
        { timeout: 90_000 },
      )
      .toBe(true);
  } catch (error) {
    console.error(`The app is process ${String(pid)}. Pages: ${pagesOf(device)}`);
    console.error((await device.shell('grep -a devtools /proc/net/unix')).toString());
    throw error;
  }
  return find();
}

/** Closes the app and opens it again. It is a new process then, with a new connection to its page. */
async function reopen(device, pkg) {
  const pid = Number.parseInt((await device.shell('pidof ' + pkg)).toString(), 10);
  await device.shell('am force-stop ' + pkg);
  await expect
    .poll(() => device.webViews().some((view) => view.pid() === pid), { timeout: 20_000 })
    .toBe(false);
  await device.shell('monkey -p ' + pkg + ' -c android.intent.category.LAUNCHER 1');
}

/**
 * The page of the app that is open. Connecting while the page is still being built now and then
 * waits for good, though the app itself is fine. Playwright has no time limit for it and keeps the
 * stuck connection, so the app is then opened again. Each time is said, and the third one fails.
 */
export async function appPage(device, pkg, patience = 60_000) {
  for (let tries = 1; ; tries++) {
    const view = await appView(device, pkg);
    const answer = view.page().then(async (page) => {
      // An error is an answer too: the page moved on in that moment.
      await page.evaluate(() => true).catch(() => undefined);
      return page;
    });
    answer.catch(() => undefined); // It may still fail when the app is closed below.
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, patience)));
    const page = await Promise.race([answer, late]).finally(() => clearTimeout(timer));
    if (page) return page;
    const problem = 'The app is open, but its page did not answer (try ' + String(tries) + ')';
    if (tries === 3) throw new Error(problem);
    console.log(`${problem}. It is process ${String(view.pid())}. Pages: ${pagesOf(device)}`);
    console.log('Opening the app again');
    await reopen(device, pkg);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const devices = await android.devices({ omitDriverInstall: true });
  try {
    if (devices.length !== 1 || !process.argv[2])
      throw new Error('Expected one emulator and an application ID');
    const device = devices[0];
    const pkg = process.argv[2];
    if (!/^[a-zA-Z0-9_.]+$/.test(pkg)) throw new Error('Invalid application ID');
    const opened = await appPage(device, pkg);
    if (process.argv[3] === 'quick') await quickSale(opened, device);
    else if (process.argv[3] === 'bluetooth') {
      const { page, product } = await testSale(opened, true, null);
      await testBluetooth(page, { product, device, pkg });
    } else if (process.argv[3] === 'phone-engine') {
      const { page } = await testSale(opened, true, null);
      await testPhoneEngine(page);
    } else if (process.argv[3] === 'voice') {
      const { page, product } = await testSale(opened, true, null);
      await testVoice(page, { product, wav: process.argv[4], device, pkg });
    } else if (process.argv[3] === 'usb') {
      const { page, product } = await testSale(opened, true, null);
      await testUsb(page, { product, device });
    } else {
      const phone = {
        allowCamera: () => device.shell('pm grant ' + pkg + ' android.permission.CAMERA'),
        checkShare: async () => {
          // No recipient is selected. Check the native file and the Android chooser, then cancel.
          await expect
            .poll(async () => (await device.shell('dumpsys activity activities')).toString(), {
              timeout: 30000,
            })
            .toMatch(/ChooserActivity|IntentResolver/i);
          const files = (await device.shell('run-as ' + pkg + ' ls -1 cache/receipts'))
            .toString()
            .trim();
          expect(files).toMatch(/^DawaTill-[0-9]+\.pdf$/);
          const header = await device.shell('run-as ' + pkg + ' head -c 5 cache/receipts/' + files);
          expect(header.toString()).toBe('%PDF-');
          await leave(device, '(Chooser|IntentResolver|intentresolver)');
          console.log('Verified native PDF and Android sharing chooser');
        },
        back: async () => {
          await closeFrozen(device);
          await device.shell('input keyevent KEYCODE_BACK');
        },
        picture: (path) => device.screenshot({ path }),
        rotate: (angle) => device.shell('wm user-rotation lock ' + String(angle)),
        restart: async () => {
          await reopen(device, pkg);
          return appPage(device, pkg);
        },
      };
      const { page, product, signIn } = await testSale(opened, true, phone);
      const restart = async () => {
        const next = await phone.restart();
        await signIn(next);
        return next;
      };
      await page.getByTestId('nav-retail-pos').click();
      await openShift(page);
      // This emulator has 2.5 GB of memory.
      console.log((await device.shell('head -n 1 /proc/meminfo')).toString().trim());
      await testNoVoice(page, 'needs a phone with at least 3 GB of memory');
      await testPrinting(page, { product, device, pkg, phone: { ...phone, restart } });
    }
  } catch (error) {
    // The whole screen, with any window of Android's own that got in the way.
    await devices[0]?.screenshot({ path: 'android-problem.png' }).catch(() => undefined);
    throw error;
  } finally {
    await Promise.all(devices.map((device) => device.close()));
  }
}
