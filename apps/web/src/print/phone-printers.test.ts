import {
  BackgroundPrintQueue,
  GENERIC_RECEIPT_58,
  RECEIPT_PRESETS,
  describeEscPos,
  formatEscPosReceipt,
  formatTsplBarcodeStickers,
  formatTsplLabels,
  labelDocumentsFromReceipt,
  type ReceiptDocument,
} from '@dawa/print';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCurrentUser } from '../auth/session.js';
import { receiptOptionsFor } from './documents.js';
import {
  PHONE_JOB_MS,
  PHONE_MODELS,
  PhonePrintTransport,
  isPrinterAddress,
  listBluetoothPrinters,
  listUsbPrinters,
  parsePhonePrinter,
  phoneJobWords,
  phonePrintProblem,
  samePhonePrinter,
  savePhonePrinter,
  sendPhoneTest,
  type PhonePrinter,
} from './phone-printers.js';
import {
  DEFAULT_PRINT_SETTINGS,
  applyLabelPreset,
  applyReceiptPreset,
  loadPrintSettings,
  sanitizePrintSettings,
  savePrintSettings,
  type PrintSettings,
} from './print-settings.js';
import { createPrintQueue } from './queue.js';
import { testReceiptBytes } from './test-prints.js';

const BLUETOOTH = 'bluetooth:66:32:0A:B1:C2:D3 MTP-II';
const receipt: ReceiptDocument = {
  tradingName: 'Test Pharmacy',
  legalName: null,
  address: 'Kampala',
  tin: null,
  receiptNumber: 'RCP-1',
  issuedAtIso: '2026-11-28T09:15:00.000Z',
  cashierName: 'Cashier',
  lines: [
    {
      name: 'Panadol 500mg',
      qty: 10,
      unitLabel: 'tablet',
      unitPriceUgx: 250,
      lineTotalUgx: 2500,
      labelInstructions: 'Take 2 tablets 3 times a day for 5 days',
    },
  ],
  subtotalUgx: 2500,
  discountUgx: 0,
  roundingUgx: 0,
  totalUgx: 2500,
  payments: [{ method: 'cash', amountUgx: 2500 }],
  changeUgx: 0,
};
const momo = (amountUgx: number) => ({ method: 'momo_mtn', amountUgx, ref: 'TESTPAY001' });

function phone(
  over: Partial<PrintSettings>,
  answer: () => Promise<void> = () => Promise.resolve(),
) {
  let settings = { ...DEFAULT_PRINT_SETTINGS, ...over };
  const sent: { printer: PhonePrinter; bytes: Uint8Array }[] = [];
  const shown: { kind: string; problem: string | undefined; html: string }[] = [];
  const queue: BackgroundPrintQueue = new BackgroundPrintQueue(
    new PhonePrintTransport(
      (onScreen) => {
        const job = queue.getRecentJobs().find((j) => j.status === 'printing');
        if (job) job.onScreen = onScreen;
      },
      () => settings,
      (printer, bytes) => {
        sent.push({ printer, bytes });
        return answer();
      },
      (html, kind, problem) => {
        shown.push({ html, kind, problem });
        return Promise.resolve();
      },
    ),
    { timeoutMs: PHONE_JOB_MS },
  );
  return {
    queue,
    sent,
    shown,
    change: (next: Partial<PrintSettings>) => (settings = { ...settings, ...next }),
    settings: () => settings,
  };
}

afterEach(() => {
  setCurrentUser(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the chosen printer', () => {
  it('is saved in the same device settings and read back after a restart', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    });
    const paired: PhonePrinter = {
      kind: 'bluetooth',
      address: '66:32:0A:B1:C2:D3',
      name: 'MTP-II',
    };
    savePrintSettings({
      ...applyLabelPreset(applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'xprinter-xp-58'), 'none'),
      receiptPrinter: savePhonePrinter(paired),
      labelPrinter: savePhonePrinter({ kind: 'network', address: '192.168.1.50' }),
      labelDpi: 300,
    });
    const again = loadPrintSettings();
    expect(parsePhonePrinter(again.receiptPrinter)).toEqual(paired);
    expect(parsePhonePrinter(again.labelPrinter)).toEqual({
      kind: 'network',
      address: '192.168.1.50',
    });
    expect(again).toMatchObject({ receiptModel: 'xprinter-xp-58', receiptCols: 32, labelDpi: 300 });
  });

  it('a USB printer is known by its maker and model, whatever port it is in', () => {
    const cable: PhonePrinter = { kind: 'usb', address: '04b8:0e28', name: 'TM-T20III' };
    expect(savePhonePrinter(cable)).toBe('usb:04b8:0e28 TM-T20III');
    expect(parsePhonePrinter(savePhonePrinter(cable))).toEqual(cable);
    expect(parsePhonePrinter('usb:04B8:0E28')).toEqual({ ...cable, name: 'USB printer' });
  });

  it('every kind on the phone stands for models with the same settings, and none is left out', () => {
    const settings = (id: string) => {
      const { receiptModel: _, ...rest } = applyReceiptPreset(DEFAULT_PRINT_SETTINGS, id);
      return rest;
    };
    for (const kind of PHONE_MODELS.slice(0, -1))
      for (const id of kind.ids) expect(settings(id), id).toEqual(settings(kind.ids[0]));
    expect(PHONE_MODELS.flatMap((kind) => kind.ids).sort()).toEqual(
      RECEIPT_PRESETS.map((p) => p.id).sort(),
    );
  });

  it.each(['', 'EPSON TM-T20', 'network:8.8.8.8', 'network:', 'bluetooth:nonsense', 'usb:1'])(
    'an older or unknown setting (%j) means no printer, not a wrong one',
    (saved) => {
      expect(
        parsePhonePrinter(sanitizePrintSettings({ receiptPrinter: saved }).receiptPrinter),
      ).toBe(null);
    },
  );

  it('takes only addresses on the pharmacy network', () => {
    for (const ok of ['192.168.1.50', '10.0.2.2', '172.16.0.1', '172.31.9.9', '169.254.1.1'])
      expect(isPrinterAddress(ok), ok).toBe(true);
    for (const bad of ['8.8.8.8', '127.0.0.1', '172.32.0.1', '192.168.1', '192.168.1.256', '', 'a'])
      expect(isPrinterAddress(bad), bad).toBe(false);
  });
});

describe('a job from the Sell screen', () => {
  it('without a printer shows on screen and says it is a preview', async () => {
    const { queue, sent, shown } = phone({});
    const job = queue.enqueue(receipt, {});
    await queue.idle();
    expect(sent).toHaveLength(0);
    expect(shown).toEqual([expect.objectContaining({ kind: 'receipt', problem: undefined })]);
    expect(phoneJobWords(job)).toBe('preview only');
  });

  it.each([
    ['58 mm', applyReceiptPreset(DEFAULT_PRINT_SETTINGS, GENERIC_RECEIPT_58.id)],
    ['80 mm', applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'xprinter-xp-80')],
  ])('sends a %s printer the same bytes as the desktop, once', async (_, settings) => {
    const { queue, sent, shown } = phone({ ...settings, receiptPrinter: BLUETOOTH });
    const options = receiptOptionsFor(settings);
    const job = queue.enqueue(receipt, options);
    await queue.idle();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.printer).toMatchObject({ kind: 'bluetooth', address: '66:32:0A:B1:C2:D3' });
    expect(sent[0]?.bytes).toEqual(formatEscPosReceipt(receipt, options));
    expect(shown).toHaveLength(0);
    expect(phoneJobWords(job)).toBe('sent to the printer');
  });

  it('opens the drawer for cash and for part cash, never for mobile money alone', async () => {
    const drawer = async (payments: ReceiptDocument['payments']) => {
      const { queue, sent } = phone({ receiptPrinter: BLUETOOTH });
      queue.enqueue({ ...receipt, payments }, { dose: 'none', drawer: 'pin2' });
      await queue.idle();
      return /drawer/i.test(describeEscPos(sent[0]?.bytes ?? new Uint8Array()));
    };
    expect(await drawer(receipt.payments)).toBe(true);
    expect(await drawer([{ method: 'cash', amountUgx: 1000 }, momo(1500)])).toBe(true);
    expect(await drawer([momo(2500)])).toBe(false);
  });

  it('sends labels and stickers to the label printer, in its language and resolution', async () => {
    const { queue, sent, change } = phone({
      receiptPrinter: BLUETOOTH,
      labelPrinter: 'network:192.168.1.50',
      labelDpi: 300,
    });
    const labels = labelDocumentsFromReceipt(receipt);
    const stickers = [{ name: 'Panadol 500mg', code: '2000000000015', copies: 2 }];
    queue.enqueueLabels(labels, '50x30', 'RCP-1');
    queue.enqueueStickers(stickers, '60x40');
    await queue.idle();
    expect(sent.map((s) => s.printer.address)).toEqual(['192.168.1.50', '192.168.1.50']);
    expect(sent[0]?.bytes).toEqual(formatTsplLabels(labels, '50x30', { dpi: 300 }));
    expect(sent[1]?.bytes).toEqual(formatTsplBarcodeStickers(stickers, '60x40', { dpi: 300 }));
    // Print setup counts from the next job on, without a restart.
    change({ labelPrinter: '' });
    const next = queue.enqueueLabels(labels, '50x30', 'RCP-2');
    await queue.idle();
    expect(sent).toHaveLength(2);
    expect(phoneJobWords(next)).toBe('preview only');
  });
});

describe('a printer that does not finish', () => {
  const stopped = phonePrintProblem('uncertain', 'stalled');

  it('is asked once, shows the document with the reason, and stays failed', async () => {
    const { queue, sent, shown } = phone({ receiptPrinter: BLUETOOTH }, () =>
      Promise.reject(new Error(stopped)),
    );
    const job = queue.enqueue(receipt, { drawer: 'pin2' });
    const second = queue.enqueue({ ...receipt, receiptNumber: 'RCP-2' }, {});
    await queue.idle();
    expect(sent).toHaveLength(2);
    expect(shown.map((s) => s.problem)).toEqual([stopped, stopped]);
    expect(job).toMatchObject({ status: 'failed', error: stopped, onScreen: false });
    expect(second.status).toBe('failed');
    expect(phoneJobWords(job)).toBe('not finished');
    expect(stopped).toContain('Check the paper before you print again');
  });

  it('prints again only when asked, with the drawer shut', async () => {
    let on = false;
    const { queue, sent } = phone({ receiptPrinter: BLUETOOTH }, () =>
      on ? Promise.resolve() : Promise.reject(new Error(stopped)),
    );
    const job = queue.enqueue(receipt, { dose: 'none', drawer: 'pin2' });
    await queue.idle();
    on = true;
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    queue.retry(job.id);
    await queue.idle();
    expect(sent).toHaveLength(2);
    expect(describeEscPos(sent[0]?.bytes ?? new Uint8Array())).toMatch(/drawer/i);
    expect(describeEscPos(sent[1]?.bytes ?? new Uint8Array())).not.toMatch(/drawer/i);
    expect(job.status).toBe('printed');
  });

  it('is not given up on while the phone is still sending', async () => {
    vi.useFakeTimers();
    let finish: () => void = () => undefined;
    const { queue } = phone(
      { receiptPrinter: BLUETOOTH },
      () => new Promise((resolve) => (finish = resolve)),
    );
    const job = queue.enqueue(receipt, {});
    // The shell stops a job after 14 minutes at the latest (phone_print.rs, BluetoothPrinters.kt).
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(job.status).toBe('printing');
    expect(queue.retry(job.id)).toBeNull();
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(job.status).toBe('printed');
  });

  it('marks the job failed even when the till is locked and nothing can be shown', async () => {
    const queue: BackgroundPrintQueue = new BackgroundPrintQueue(
      new PhonePrintTransport(
        undefined,
        () => ({ ...DEFAULT_PRINT_SETTINGS, receiptPrinter: BLUETOOTH }),
        () => Promise.reject(new Error(stopped)),
        () => Promise.reject(new Error('Sign in to view this document.')),
      ),
    );
    const job = queue.enqueue(receipt, {});
    await queue.idle();
    expect(job).toMatchObject({ status: 'failed', error: stopped });
  });
});

describe('the shell', () => {
  function shell(invoke: ReturnType<typeof vi.fn>, settings: Partial<PrintSettings> = {}) {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    vi.stubGlobal('navigator', { userAgent: 'Linux; Android 14' });
    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify({ ...DEFAULT_PRINT_SETTINGS, ...settings }),
    });
  }

  it('opens a failed receipt only for the person whose sale it was', async () => {
    const person = (id: string) =>
      setCurrentUser({ id, displayName: id, role: 'cashier' } as Parameters<
        typeof setCurrentUser
      >[0]);
    const make = vi.fn(() => {
      throw new Error('no screen in this test');
    });
    vi.stubGlobal('document', { createElement: make });
    let answer: (report: unknown) => void = () => undefined;
    const invoke = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    shell(invoke, { receiptPrinter: 'network:192.168.1.50' });
    const queue = createPrintQueue();
    const failed = { outcome: 'notSent', reason: 'unreachable' };

    // The second receipt waits behind the first while someone else signs in.
    person('first');
    const jobs = [queue.enqueue(receipt, {}), queue.enqueue(receipt, {})];
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    person('second');
    answer(failed);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    answer(failed);
    await queue.idle();
    expect(jobs.map((j) => j.status)).toEqual(['failed', 'failed']);
    expect(make).not.toHaveBeenCalled();

    // Their own reprint of it does open.
    queue.retry(jobs[0]?.id ?? '');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    answer(failed);
    await queue.idle();
    expect(make).toHaveBeenCalled();
  });

  it.each([
    [{ outcome: 'notSent', reason: 'unreachable' }, false],
    [{ outcome: 'uncertain', reason: 'stalled' }, true],
  ])('after %j, says whether some of it may be on paper (%s)', async (answer, printed) => {
    shell(vi.fn().mockResolvedValue(answer));
    const show = vi.fn().mockResolvedValue(undefined);
    const queue = new BackgroundPrintQueue(
      new PhonePrintTransport(
        undefined,
        () => ({ ...DEFAULT_PRINT_SETTINGS, receiptPrinter: BLUETOOTH }),
        undefined,
        show,
      ),
    );
    queue.enqueue(receipt, {});
    await queue.idle();
    expect(show).toHaveBeenCalledOnce();
    expect(show.mock.calls[0]?.[3]).toBe(printed);
  });

  it('gets the job from the real queue of the phone app', async () => {
    const invoke = vi.fn().mockResolvedValue({ outcome: 'sent', reason: null });
    shell(invoke, { receiptPrinter: 'network:192.168.1.50' });
    const queue = createPrintQueue();
    const job = queue.enqueue(receipt, { dose: 'none' });
    await queue.idle();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('phone_print', {
      printer: { kind: 'network', address: '192.168.1.50' },
      bytes: Array.from(formatEscPosReceipt(receipt, { dose: 'none' })),
    });
    expect(phoneJobWords(job)).toBe('sent to the printer');
  });

  it.each([
    [{ outcome: 'notSent', reason: 'unreachable' }, /^Nothing was printed\. The printer did not/],
    [{ outcome: 'notSent', reason: 'permission' }, /Nearby devices/],
    [{ outcome: 'notSent', reason: 'bluetoothOff' }, /Bluetooth is off/],
    [{ outcome: 'notSent', reason: 'notPaired' }, /not paired with this phone/],
    [{ outcome: 'notSent', reason: 'usbGone' }, /^Nothing was printed\. .+ not plugged in/],
    [{ outcome: 'notSent', reason: 'usbOther' }, /different printer is plugged in/],
    [{ outcome: 'notSent', reason: 'usbPermission' }, /^Nothing was printed\. Tap OK/],
    [{ outcome: 'notSent', reason: 'something new' }, /^Nothing was printed\./],
    [{ outcome: 'uncertain', reason: 'lost' }, /some of it may be printed/],
    [{}, /some of it may be printed/],
  ])('answer %j is told in plain words', async (answer, words) => {
    shell(vi.fn().mockResolvedValue(answer), { receiptPrinter: BLUETOOTH });
    const queue = createPrintQueue();
    const job = queue.enqueue(receipt, {});
    await queue.idle();
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(words);
  });

  it('refusing a job means nothing was printed', async () => {
    shell(vi.fn().mockRejectedValue('Print fewer at a time.'), { receiptPrinter: BLUETOOTH });
    const queue = createPrintQueue();
    const job = queue.enqueue(receipt, {});
    await queue.idle();
    expect(job.error).toBe('Nothing was printed. Print fewer at a time.');
  });

  it('lists paired printers, or says why not', async () => {
    const paired = { name: 'MTP-II', address: '66:32:0A:B1:C2:D3' };
    shell(vi.fn().mockResolvedValue({ printers: [paired] }));
    expect(await listBluetoothPrinters()).toEqual({
      printers: [{ kind: 'bluetooth', ...paired }],
      problem: null,
    });
    shell(vi.fn().mockResolvedValue({ printers: [] }));
    expect((await listBluetoothPrinters()).problem).toContain('Pair the printer');
    shell(vi.fn().mockResolvedValue({ reason: 'permission' }));
    expect((await listBluetoothPrinters()).problem).toContain('Nearby devices');
  });

  it('lists printers on a USB cable, or says why not', async () => {
    const plugged = { name: 'TM-T20III', address: '04b8:0e28' };
    const invoke = vi.fn().mockResolvedValue({ printers: [plugged] });
    shell(invoke);
    expect(await listUsbPrinters()).toEqual({
      printers: [{ kind: 'usb', ...plugged }],
      problem: null,
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('phone_usb_printers');
    // Two of the same: a receipt could come out of the wrong one.
    shell(vi.fn().mockResolvedValue({ printers: [plugged, plugged] }));
    expect(await listUsbPrinters()).toEqual({
      printers: [],
      problem: expect.stringContaining('Unplug one') as string,
    });
    // The same numbers with another name: two kinds of printer from one maker.
    const labels = { ...plugged, name: 'Label printer' };
    shell(vi.fn().mockResolvedValue({ printers: [plugged, labels] }));
    const both = (await listUsbPrinters()).printers;
    expect(both).toHaveLength(2);
    expect(samePhonePrinter(both[0] ?? null, both[1] ?? null)).toBe(false);
    expect(samePhonePrinter(both[0] ?? null, parsePhonePrinter('usb:04b8:0e28 TM-T20III'))).toBe(
      true,
    );
    shell(vi.fn().mockResolvedValue({ printers: [] }));
    expect((await listUsbPrinters()).problem).toContain('No USB printer found');
    shell(vi.fn().mockResolvedValue({ reason: 'noUsb' }));
    expect((await listUsbPrinters()).problem).toContain('cannot use a printer on a USB cable');
  });

  it('sends a job to the printer on the cable', async () => {
    const invoke = vi.fn().mockResolvedValue({ outcome: 'sent', reason: null });
    shell(invoke, { receiptPrinter: 'usb:04b8:0e28 TM-T20III' });
    const queue = createPrintQueue();
    queue.enqueue(receipt, { dose: 'none' });
    await queue.idle();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('phone_print', {
      printer: { kind: 'usb', address: '04b8:0e28', name: 'TM-T20III' },
      bytes: Array.from(formatEscPosReceipt(receipt, { dose: 'none' })),
    });
  });
});

describe('a test print', () => {
  const settings = { ...DEFAULT_PRINT_SETTINGS, cashDrawer: 'pin2', receiptCols: 32 } as const;

  it('never opens the drawer on the phone; the desktop test still does', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    await sendPhoneTest('receipt', { ...settings, receiptPrinter: BLUETOOTH }, send);
    const bytes = send.mock.calls[0]?.[1] as Uint8Array;
    expect(describeEscPos(bytes)).not.toMatch(/drawer/i);
    expect(describeEscPos(bytes)).toContain('32 characters per line');
    expect(describeEscPos(testReceiptBytes(settings))).toMatch(/drawer/i);
  });

  it('prints the outlined test label at 300 dpi, and needs a printer', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    await sendPhoneTest(
      'label',
      { ...settings, labelPrinter: BLUETOOTH, labelSize: '60x40', labelDpi: 300 },
      send,
    );
    const text = new TextDecoder().decode(send.mock.calls[0]?.[1] as Uint8Array);
    expect(text).toContain('SIZE 60 mm,40 mm');
    expect(text).toMatch(/PRINT 1,1/);
    await expect(sendPhoneTest('label', settings, send)).rejects.toThrow('Choose a printer');
    expect(send).toHaveBeenCalledOnce();
  });
});
