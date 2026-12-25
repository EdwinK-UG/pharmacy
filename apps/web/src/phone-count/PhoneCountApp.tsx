import { SpeakLine } from '../label-capture/SpeakLine.js';
import { lineValues, type StockReading } from '../label-capture/stock-speech.js';
import { exchange, readTicket, type Ticket } from '@dawa/sync/count-link';
import { batchOK } from '../label-capture/fields.js';
import { LabelButton } from '../label-capture/LabelCapture.js';
import {
  batchNosEqual,
  buildCountFile,
  buildCountPack,
  countFileName,
  generateUlid,
  isNonMedicine,
  parseCountPack,
  toKampalaIsoDate,
  type CountLine,
  type CountPackProduct,
} from '@dawa/core';
import { ndaEntryDetail, ndaEntryLabel, type NdaEntry } from '@dawa/core/reference';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { barcodeFromScan, packFieldsFromScan, type PackFields } from '../products/scan-code.js';
import { loadNdaDictionary, searchNda } from '../reference/nda-client.js';
import { useServiceWorker } from '../pwa.js';
import { CountLineFields, type CountLineValues } from '../stock/CountLineFields.js';
import {
  confirmedCountFields,
  editableExpiry,
  expiryLabel,
  readExpiry,
} from '../stock/opening-model.js';
import { CameraScanButton } from '../ui/CameraScanner.js';
import { Banner, Button, GlassPanel, Input, Pill, Modal } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { buildLine, signatures, unsentLines, type DraftItem } from './line-model.js';
import { buildPackIndex, packProductLabel, searchPack } from './pack-search.js';
import { jsonFile, shareOrDownload } from './share.js';
import { emptyState, keepStorage, loadState, saveState, type PhoneState } from './storage.js';

/**
 * Phone counting mode (P1d). A separate, much smaller app inside the same page: it opens no ledger
 * and asks for no licence, because it has nothing to protect and nothing to sell. It imports a count
 * pack, scans and counts, keeps every line on the phone, and sends a count file. See
 * docs/adr/019-phone-count.md.
 */

const NEW_UNITS = [
  { level: 'pack', name: 'Pack / box' },
  { level: 'piece', name: 'Single piece' },
];
const EMPTY_VALUES: CountLineValues = {
  qty: '',
  unitLevel: '',
  expiry: '',
  noExpiry: false,
  batch: '',
  cost: '',
};

interface Draft {
  item: DraftItem;
  title: string;
  subtitle: string;
  units: ReadonlyArray<{ level: string; name: string; baseQty?: number }>;
  values: CountLineValues;
  countedAt: string;
  editingLineId: string | null;
}

function renameNewItem(draft: Draft, name: string): Draft {
  if (!draft.item.newItem) return draft;
  return {
    ...draft,
    title: name,
    item: { ...draft.item, newItem: { ...draft.item.newItem, name } },
  };
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function demoTablets(): CountPackProduct {
  return {
    id: 'demo-paracetamol-500',
    name: 'Paracetamol',
    strength: '500 mg',
    form: 'tablet',
    kind: 'medicine',
    barcodes: [],
    units: [
      { level: 'piece', name: 'Tablet', baseQty: 1 },
      { level: 'strip', name: 'Strip', baseQty: 10 },
      { level: 'box', name: 'Box', baseQty: 100 },
    ],
  };
}
export function PhoneCountApp() {
  const [state, setState] = useState<PhoneState | null>(null);
  const [counting, setCounting] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [ticket, showTicket] = useState<Ticket | null>(null);
  const transfer = useRef<AbortController | null>(null);
  useEffect(() => () => transfer.current?.abort(), []);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [query, setQuery] = useState('');
  const [ndaHits, setNdaHits] = useState<NdaEntry[]>([]);
  const [online, setOnline] = useState(() => navigator.onLine);
  const qtyRef = useRef<HTMLInputElement>(null);
  const stateRef = useRef<PhoneState | null>(null);
  const today = toKampalaIsoDate(Date.now());

  // The page works offline once it has been opened once online: keep its service worker running.
  useServiceWorker(draft === null && !ticket);

  useEffect(() => {
    let alive = true;
    void loadState().then((saved) => {
      if (!alive) return;
      const s = saved ?? emptyState(generateUlid());
      stateRef.current = s;
      setState(s);
      setCounting(Boolean(saved?.startedAt));
    });
    keepStorage();
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      alive = false;
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  // While there is a connection, warm up what the camera and the name suggestions need, so they
  // still work later in a back store with no signal. Both are local files served by this site.
  useEffect(() => {
    if (!online) return;
    void import('../pos/zxing-scanner.js').then(async (m) => {
      try {
        await m.decodeBarcodeFromImageData(new ImageData(2, 2));
      } catch {
        // Only the warm-up: a failure here changes nothing.
      }
    });
    void loadNdaDictionary().catch(() => undefined);
  }, [online]);

  const update = useCallback((next: PhoneState) => {
    stateRef.current = next;
    setState(next);
    void saveState(next).then((ok) => setSaveFailed(!ok));
  }, []);

  // Offer the example to returning demo users without replacing their saved counts.
  const legacyDemo =
    __DAWA_DEMO__ &&
    state?.pack?.products.length === 1 &&
    state.pack.products[0]?.id === 'sample-tabs-500' &&
    state.pack.products[0]?.barcodes[0] === '2900000000018';
  const index = useMemo(() => buildPackIndex(state?.pack ?? null), [state?.pack]);

  // ---- searching ----------------------------------------------------------------------------
  const typed = query.trim();
  const packHits = useMemo(
    () => (typed.length >= 2 ? searchPack(index, typed, 6) : []),
    [index, typed],
  );
  useEffect(() => {
    let alive = true;
    if (typed.length < 3 || /^\d+$/.test(typed)) {
      setNdaHits([]);
      return;
    }
    const id = window.setTimeout(() => {
      void searchNda(typed, 4).then(
        (hits) => alive && setNdaHits(hits),
        () => alive && setNdaHits([]),
      );
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [typed]);

  /** Batch and expiry a GS1 pack code carries, as form values (marked "from the pack code"). */
  function packValues(pack: PackFields | null): Partial<CountLineValues> {
    return {
      ...(pack?.expiryField ? { expiry: pack.expiryField, expiryFromPack: true } : {}),
      ...(pack?.batchNo ? { batch: pack.batchNo, batchFromPack: true } : {}),
      ...(pack?.guessed ? { packGuessed: true } : {}),
    };
  }

  function startDraftForProduct(
    p: CountPackProduct,
    barcode: string,
    pack: PackFields | null = null,
  ) {
    const top = [...p.units].sort((a, b) => b.baseQty - a.baseQty)[0];
    setDraft({
      item: { productId: p.id, barcode, mayHaveNoExpiry: isNonMedicine(p.kind) },
      title: p.name,
      subtitle: [p.strength, p.form].filter(Boolean).join(' · '),
      units: p.units,
      values: {
        ...EMPTY_VALUES,
        unitLevel: top?.level ?? p.units[0]?.level ?? '',
        ...packValues(pack),
      },
      countedAt: new Date().toISOString(),
      editingLineId: null,
    });
    setQuery('');
    setError(null);
    window.setTimeout(() => qtyRef.current?.focus(), 0);
  }

  function startDraftForNew(
    name: string,
    barcode: string,
    nda?: NdaEntry,
    pack: PackFields | null = null,
  ) {
    setDraft({
      item: {
        newItem: {
          name,
          ...(nda?.strengthText ? { strength: nda.strengthText } : {}),
          ...(nda?.form ? { form: nda.form } : {}),
          ...(nda ? { ndaNo: nda.nda } : {}),
        },
        barcode,
        mayHaveNoExpiry: true,
      },
      title: name,
      subtitle: barcode ? `New item · barcode ${barcode}` : 'New item',
      units: NEW_UNITS,
      values: { ...EMPTY_VALUES, unitLevel: 'pack', ...packValues(pack) },
      countedAt: new Date().toISOString(),
      editingLineId: null,
    });
    setQuery('');
    setError(null);
    window.setTimeout(() => qtyRef.current?.focus(), 0);
  }

  /** A scan or Enter in the box: a barcode goes straight to its product, else to a new item. */
  function handleCode(raw: string) {
    const code = barcodeFromScan(raw);
    if (!code) return;
    const pack = packFieldsFromScan(raw);
    const hit = index.byBarcode.get(code);
    if (hit) return startDraftForProduct(hit, code, pack);
    if (/^\d{6,14}$/.test(code)) {
      setNotice(`The barcode ${code} is not in the count pack: it will be recorded as a new item.`);
      return startDraftForNew('', code, undefined, pack);
    }
    setQuery(code);
  }

  // ---- lines --------------------------------------------------------------------------------
  function saveLine(values = draft?.values, spoken?: string, source = draft) {
    if (!source || !state || !values || stateRef.current !== state) return;
    const res = buildLine({
      item: source.item,
      values,
      lineId: source.editingLineId ?? generateUlid(),
      countedAt: source.countedAt,
      todayIso: today,
    });
    if (!res.ok) return setError(res.error);
    const others = state.lines.filter((l) => l.lineId !== source.editingLineId);
    update({ ...state, lines: [...others, res.line] });
    setNotice(
      spoken
        ? [
            source.title,
            res.line.batchNo,
            spoken,
            'Added to this phone. Edit the line to correct it.',
          ].join(' · ')
        : `${source.title}: ${res.line.unitQty} counted${res.expired ? ' (expired)' : ''}`,
    );
    setDraft(null);
    setError(null);
  }

  function editLine(line: CountLine) {
    if (!state) return;
    const p = line.productId ? index.byId.get(line.productId) : undefined;
    const units = p ? p.units : NEW_UNITS;
    setDraft({
      item: {
        ...(line.productId ? { productId: line.productId } : {}),
        ...(line.newItem ? { newItem: line.newItem } : {}),
        barcode: line.barcode,
        mayHaveNoExpiry: p ? isNonMedicine(p.kind) : true,
      },
      title: p ? p.name : (line.newItem?.name ?? 'Item'),
      subtitle: p ? [p.strength, p.form].filter(Boolean).join(' · ') : 'New item',
      units,
      values: {
        qty: String(line.unitQty),
        quantityBoundToUnit: true,
        unitLevel: line.unitLevel,
        expiry: line.expiry === '9999-12-31' ? '' : editableExpiry(line.expiry),
        noExpiry: line.expiry === '9999-12-31',
        batch: line.batchNo,
        cost: line.costPerUnitUgx ? String(line.costPerUnitUgx) : '',
      },
      countedAt: line.countedAt,
      editingLineId: line.lineId,
    });
  }

  function deleteLine(lineId: string) {
    if (!state) return;
    // A line already sent is in the computer's file: deleting it here does not take it back there.
    if (state.sent?.[lineId] !== undefined) {
      const ok = window.confirm(
        'This line was already sent. Deleting it here does not remove it on the computer: tell the owner to remove it with a stock adjustment. Delete it from this phone anyway?',
      );
      if (!ok) return;
    }
    update({ ...state, lines: state.lines.filter((l) => l.lineId !== lineId) });
  }

  // ---- setup --------------------------------------------------------------------------------
  async function openPack(file: File | null) {
    if (!file || !state) return;
    setError(null);
    try {
      const parsed = await parseCountPack(await file.text());
      if (!parsed.ok) return setError(parsed.error);
      update({ ...state, pack: parsed.value });
      setNotice(`Count pack loaded: ${String(parsed.value.products.length)} products.`);
    } catch (e) {
      setError(errText(e));
    }
  }

  function startCounting() {
    if (!state) return;
    if (!state.counter.trim()) return setError('Type your name first.');
    setError(null);
    setNotice(null);
    update({ ...state, startedAt: state.startedAt ?? new Date().toISOString() });
    setCounting(true);
  }

  function newSection() {
    if (!state) return;
    const unsent = unsentLines(state.lines, state.sent);
    const msg =
      unsent.length > 0
        ? `${String(unsent.length)} line${unsent.length === 1 ? ' has' : 's have'} not been sent (new, or changed since you sent). Start a new section anyway? They will be removed from this phone.`
        : 'Start a new section? The lines already sent are removed from this phone.';
    if (
      state.wifiReviewPending &&
      !window.confirm(
        'Has the owner confirmed that these lines were imported on the PC? Wi-Fi only delivered a copy for review. Cancel to keep this section.',
      )
    )
      return;
    if (!window.confirm(msg)) return;
    update({ ...emptyState(generateUlid()), pack: state.pack, counter: state.counter });
    setCounting(false);
    setDraft(null);
  }

  function scanned(raw: string) {
    const t = readTicket(raw, counting ? 'count' : 'pack');
    if (!t) {
      window.alert('Scan the one-time transfer code on the Windows computer for this step.');
      return;
    }
    setError(null);
    showTicket(t);
  }

  async function transferFile() {
    if (!ticket || !state || busy || transfer.current) return;
    const controller = new AbortController();
    transfer.current = controller;
    setBusy(true);
    setError(null);
    try {
      const data = ticket.direction === 'count' ? JSON.stringify(await makeFile(state)) : null;
      const reply = await exchange(ticket, data, controller.signal);
      if (controller.signal.aborted || stateRef.current !== state) return;
      if (ticket.direction === 'pack') {
        const parsed = await parseCountPack(reply);
        if (controller.signal.aborted || stateRef.current !== state) return;
        if (!parsed.ok) throw new Error(parsed.error);
        update({ ...state, pack: parsed.value });
        setNotice(
          'Count pack loaded over Wi-Fi · ' + String(parsed.value.products.length) + ' products.',
        );
      } else {
        update({
          ...state,
          wifiReviewPending: true,
          lastSentAt: new Date().toISOString(),
          sent: signatures(state.lines),
        });
        setNotice('On the PC for review. Keep this section until the owner confirms import.');
      }
    } catch {
      if (!controller.signal.aborted)
        setError(
          'Transfer unconfirmed. Keep this section. Check the PC, join the same Wi-Fi and scan a fresh code, or use a file.',
        );
    } finally {
      transfer.current = null;
      setBusy(false);
      showTicket(null);
      window.scrollTo(0, 0);
    }
  }

  function makeFile(state: PhoneState) {
    return buildCountFile({
      fileId: state.fileId,
      packId: state.pack?.packId ?? null,
      packCreatedAt: state.pack?.createdAt ?? null,
      counter: state.counter,
      section: state.section,
      startedAt: state.startedAt ?? new Date().toISOString(),
      exportedAt: new Date().toISOString(),
      lines: state.lines,
    });
  }

  async function sendCount() {
    if (!state || busy) return;
    setBusy(true);
    setError(null);
    try {
      const file = await makeFile(state);
      const name = countFileName(file);
      const outcome = await shareOrDownload(
        jsonFile(JSON.stringify(file), name),
        `Count: ${state.section || 'stock'}`,
      );
      if (outcome === 'cancelled') return;
      update({ ...state, lastSentAt: new Date().toISOString(), sent: signatures(state.lines) });
      setNotice(
        outcome === 'shared'
          ? `Shared ${name}. If it reached the computer, you are done with this section.`
          : `Saved ${name} in this phone's Downloads. Send it to the computer (WhatsApp, Bluetooth or a cable).`,
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  if (!state) return <div className="ds-fullscreen text-sm text-fg-3">Opening…</div>;

  const expiry = draft
    ? readExpiry(draft.values.expiry, today, draft.item.mayHaveNoExpiry && draft.values.noExpiry)
    : null;
  const lineOf = (l: CountLine) => {
    const p = l.productId ? index.byId.get(l.productId) : undefined;
    return {
      name: p ? packProductLabel(p) : (l.newItem?.name ?? 'Item'),
      isNew: l.newItem !== undefined,
      unit: (p ? p.units : NEW_UNITS).find((u) => u.level === l.unitLevel)?.name ?? l.unitLevel,
    };
  };
  const alreadyHere = draft?.item.productId
    ? state.lines.filter(
        (l) => l.productId === draft.item.productId && l.lineId !== draft.editingLineId,
      )
    : [];

  // Only a new, identified lot can be added directly to the local section.
  // Corrections, possible duplicates, costs and expiry exceptions keep manual review.
  function checkSpoken(reading: StockReading) {
    if (reading.iso < today) return 'Expired stock. Check the printed date before counting.';
    if (
      state?.lines.some(
        (l) => l.productId === reading.product.id && batchNosEqual(l.batchNo, reading.batch),
      )
    )
      return 'A similar batch is already on this phone. Check the existing count first.';
    return '';
  }
  function applySpoken(reading: StockReading) {
    const p = index.byId.get(reading.product.id);
    if (!p || p !== reading.product || !state || stateRef.current !== state || draft) return;
    const values = lineValues(reading);
    const line: Draft = {
      item: { productId: p.id, barcode: '', mayHaveNoExpiry: isNonMedicine(p.kind) },
      title: p.name,
      subtitle: [p.strength, p.form].filter(Boolean).join(' · '),
      units: p.units,
      values,
      countedAt: new Date().toISOString(),
      editingLineId: null,
    };
    setQuery('');
    setError(null);
    if (checkSpoken(reading)) setDraft(line);
    else saveLine(values, reading.count.calculation, line);
  }
  const quickAdd =
    draft &&
    draft.item.productId &&
    !draft.editingLineId &&
    !draft.values.qty &&
    !draft.values.cost &&
    !draft.values.noExpiry &&
    !draft.values.packGuessed &&
    expiry?.iso &&
    !expiry.expired &&
    batchOK(draft.values.batch.trim()) &&
    !alreadyHere.some((line) => batchNosEqual(line.batchNo, draft.values.batch));
  return (
    <main className="mx-auto max-w-xl space-y-4 px-4 py-4" data-testid="phone-count">
      <header className="space-y-1">
        <h1 className="text-xl font-bold">DawaTill · Phone count</h1>
        <p className="text-sm text-fg-3">
          This phone only counts stock. It cannot sell, print receipts or change prices.
          {!online && ' You are offline: counting still works.'}
        </p>
      </header>

      {ticket && (
        <Modal label="Transfer on local Wi-Fi" size="sm">
          <h2 className="font-bold">
            {ticket.direction === 'count'
              ? 'Send ' + String(state.lines.length) + ' lines for review?'
              : 'Get the count pack?'}
          </h2>
          <p className="my-3">
            Only continue if you scanned the Windows till in front of you.{' '}
            {ticket.direction === 'count'
              ? 'The file includes your name, section, counts and any costs you entered.'
              : 'This replaces any earlier product list.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              data-testid="pc-wifi-confirm"
              disabled={busy}
              onClick={() => void transferFile()}
            >
              {busy
                ? 'Transferring…'
                : ticket.direction === 'count'
                  ? 'Send to this PC'
                  : 'Get pack'}
            </Button>
            <Button
              onClick={() => {
                transfer.current?.abort();
                showTicket(null);
                if (busy) setError('Transfer stopped. Check the computer before retrying.');
              }}
            >
              Cancel
            </Button>
          </div>
        </Modal>
      )}
      {saveFailed && (
        <Banner tone="expired" role="alert" data-testid="pc-save-failed">
          This phone could not save your count. Send what you have now, and free some space.
        </Banner>
      )}
      {error && (
        <Banner tone="expired" role="alert" data-testid="pc-error">
          {error}
        </Banner>
      )}
      {notice && !error && (
        <Banner tone="ok" data-testid="pc-notice">
          {notice}
        </Banner>
      )}

      {!counting && (
        <GlassPanel area="stock" className="space-y-4 p-4" data-testid="pc-setup">
          <div>
            <label htmlFor="pc-pack" className="ds-field-label">
              1. Count pack from the computer
            </label>
            <p className="mb-2 text-sm text-fg-3" data-testid="pc-pack-status">
              {state.pack
                ? `Loaded: ${String(state.pack.products.length)} products (made ${state.pack.createdAt.slice(0, 10)}).`
                : 'Not loaded. Without it every item is recorded as a new item.'}
            </p>
            {__DAWA_DEMO__ && !state.pack && (
              <Button
                data-testid="pc-example-pack"
                onClick={async () => {
                  const pack = await buildCountPack({
                    packId: generateUlid(),
                    createdAt: new Date().toISOString(),
                    products: [
                      demoTablets(),
                      {
                        id: 'sample-tabs-500',
                        name: 'Sample tablets',
                        strength: '500 mg',
                        form: 'tablet',
                        kind: 'medicine',
                        barcodes: ['2900000000018'],
                        units: [
                          { level: 'piece', name: 'Tablet', baseQty: 1 },
                          { level: 'strip', name: 'Strip', baseQty: 10 },
                          { level: 'box', name: 'Box', baseQty: 100 },
                        ],
                      },
                    ],
                  });
                  if (stateRef.current === state) {
                    update({ ...state, pack });
                    setNotice(
                      'Demo loaded. Start counting to speak a full line or search for Sample tablets.',
                    );
                  }
                }}
              >
                Load demo catalogue · tablets
              </Button>
            )}
            <div className="mb-2">
              <CameraScanButton
                testId="pc-wifi-pack"
                onDetected={scanned}
                label="Get pack over Wi-Fi"
              />
            </div>
            <label className="ds-btn cursor-pointer" data-variant="secondary" data-size="md">
              <Icon name="plus" size={16} />
              {state.pack ? 'Load a different count pack' : 'Open the count pack file'}
              <input
                id="pc-pack"
                type="file"
                className="hidden"
                data-testid="pc-pack-file"
                onChange={(e) => {
                  void openPack(e.target.files?.[0] ?? null);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <div>
            <label htmlFor="pc-counter" className="ds-field-label">
              2. Your name *
            </label>
            <Input
              id="pc-counter"
              data-testid="pc-counter"
              autoComplete="name"
              value={state.counter}
              onChange={(e) => update({ ...state, counter: e.target.value.slice(0, 60) })}
            />
          </div>
          <div>
            <label htmlFor="pc-section" className="ds-field-label">
              3. Shelf or section (optional)
            </label>
            <Input
              id="pc-section"
              data-testid="pc-section"
              placeholder="e.g. Shelf A, Fridge, Back store"
              value={state.section}
              onChange={(e) => update({ ...state, section: e.target.value.slice(0, 60) })}
            />
          </div>
          <Button variant="primary" size="lg" data-testid="pc-start" onClick={startCounting}>
            Start counting
          </Button>
        </GlassPanel>
      )}

      {counting && (
        <>
          <GlassPanel area="stock" className="space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone="stock" dot data-testid="pc-who">
                {state.counter} · {state.section || 'No section'}
              </Pill>
              <span className="text-sm text-fg-3" data-testid="pc-line-count">
                {String(state.lines.length)} line{state.lines.length === 1 ? '' : 's'}
              </span>
            </div>

            {!draft && (
              <div className="space-y-2">
                {__DAWA_DEMO__ && legacyDemo && (
                  <Button
                    onClick={async () => {
                      if (!state.pack) return;
                      const pack = await buildCountPack({
                        ...state.pack,
                        packId: generateUlid(),
                        createdAt: new Date().toISOString(),
                        products: [...state.pack.products, demoTablets()],
                      });
                      if (stateRef.current === state) update({ ...state, pack });
                    }}
                  >
                    Add Paracetamol demo
                  </Button>
                )}
                {state.pack?.products.length ? (
                  <SpeakLine
                    setup
                    products={state.pack.products}
                    revision={state}
                    example={state.pack.products.some((p) => p.id === 'demo-paracetamol-500')}
                    action="Confirm & add"
                    next="Next, this is added to your list on this phone."
                    reviewReason={checkSpoken}
                    onUse={applySpoken}
                  />
                ) : (
                  <p className="text-sm text-fg-2">
                    Load a count pack from the till to speak a complete line.
                  </p>
                )}
                <div className="flex gap-2">
                  <div className="min-w-0 flex-1">
                    <Input
                      large
                      icon="scan"
                      type="search"
                      autoComplete="off"
                      data-testid="pc-search"
                      aria-label="Find the item"
                      placeholder="Scan, or type a name or barcode"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (/^\d{6,}$/.test(typed) || packFieldsFromScan(typed))
                            handleCode(typed);
                          else if (packHits[0]) startDraftForProduct(packHits[0], '');
                        }
                      }}
                    />
                  </div>
                  <CameraScanButton
                    size="lg"
                    label="Scan"
                    testId="pc-scan"
                    onDetected={(text) => handleCode(text)}
                  />
                </div>
                {typed.length >= 2 && (
                  <ul
                    className="divide-y divide-hairline rounded-lg border border-hairline text-sm"
                    data-testid="pc-suggestions"
                  >
                    {packHits.map((p) => (
                      <li key={p.id}>
                        <button
                          type="button"
                          data-testid="pc-suggestion-product"
                          className="flex w-full items-center justify-between gap-3 px-3 py-3 text-left"
                          onClick={() => startDraftForProduct(p, p.barcodes[0] ?? '')}
                        >
                          <span className="font-semibold text-fg-1">{packProductLabel(p)}</span>
                          <Pill tone="brand">In pack</Pill>
                        </button>
                      </li>
                    ))}
                    {ndaHits.map((n) => (
                      <li key={n.nda}>
                        <button
                          type="button"
                          data-testid="pc-suggestion-nda"
                          className="block w-full px-3 py-3 text-left"
                          onClick={() =>
                            startDraftForNew(
                              ndaEntryLabel(n),
                              /^\d{6,14}$/.test(typed) ? typed : '',
                              n,
                            )
                          }
                        >
                          <span className="font-semibold text-fg-1">{ndaEntryLabel(n)}</span>
                          <span className="block text-xs text-fg-3">
                            New item · {ndaEntryDetail(n)}
                          </span>
                        </button>
                      </li>
                    ))}
                    <li>
                      <button
                        type="button"
                        data-testid="pc-new-item"
                        className="block w-full px-3 py-3 text-left text-fg-2"
                        onClick={() => startDraftForNew(typed, '')}
                      >
                        New item: “{typed}”
                      </button>
                    </li>
                  </ul>
                )}
              </div>
            )}

            {draft && (
              <form
                data-testid="pc-form"
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  saveLine();
                }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    {draft.item.newItem ? (
                      <Input
                        data-testid="pc-new-name"
                        aria-label="Name of the item"
                        placeholder="Name of the item"
                        value={draft.item.newItem.name}
                        onChange={(e) => setDraft(renameNewItem(draft, e.target.value))}
                      />
                    ) : (
                      <span className="text-lg font-bold text-fg-1">{draft.title}</span>
                    )}
                    <div className="mt-1 text-xs text-fg-3">{draft.subtitle}</div>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => setDraft(null)}>
                    Cancel
                  </Button>
                </div>
                {alreadyHere.length > 0 && (
                  <Banner tone="low" data-testid="pc-double-warning">
                    Already counted on this phone:{' '}
                    {alreadyHere.map((l) => `${String(l.unitQty)} ${lineOf(l).unit}`).join(', ')}.
                    Add this only if it is a different shelf, batch or expiry.
                  </Banner>
                )}
                <LabelButton
                  product={
                    [draft.title, draft.subtitle].filter(Boolean).join(' · ') || 'New count line'
                  }
                  revision={draft}
                  existing={draft.values}
                  onApply={(pair) =>
                    setDraft((current) =>
                      current === draft
                        ? {
                            ...current,
                            values: { ...current.values, ...confirmedCountFields(pair) },
                          }
                        : current,
                    )
                  }
                />
                <CountLineFields
                  {...(quickAdd ? { addSpoken: saveLine } : {})}
                  product={[draft.item.newItem?.name || draft.title, draft.subtitle]
                    .filter(Boolean)
                    .join(' · ')}
                  values={draft.values}
                  onChange={(patch) =>
                    setDraft({ ...draft, values: { ...draft.values, ...patch } })
                  }
                  units={draft.units}
                  unitName={draft.units.find((u) => u.level === draft.values.unitLevel)?.name}
                  nonMedicine={draft.item.mayHaveNoExpiry}
                  autoBatchAllowed
                  expired={Boolean(expiry?.expired)}
                  qtyRef={qtyRef}
                />
                <Button type="submit" variant="primary" size="lg" data-testid="pc-save">
                  {draft.editingLineId ? 'Save correction' : 'Add line'}
                </Button>
              </form>
            )}
          </GlassPanel>

          <GlassPanel area="stock" className="p-4">
            <h2 className="mb-2 text-sm font-semibold text-fg-2">Counted on this phone</h2>
            {state.lines.length === 0 ? (
              <p className="text-sm text-fg-3" data-testid="pc-empty">
                Speak a full line, scan a pack or search for the first item.
              </p>
            ) : (
              <ul className="divide-y divide-hairline text-sm" data-testid="pc-lines">
                {[...state.lines].reverse().map((l) => {
                  const v = lineOf(l);
                  return (
                    <li
                      key={l.lineId}
                      className="flex items-center justify-between gap-2 py-2"
                      data-testid="pc-line"
                    >
                      <div className="min-w-0">
                        <span className="font-semibold text-fg-1">{v.name}</span>
                        {v.isNew && (
                          <span
                            className="ml-2 rounded bg-amber-100 px-1 text-xs text-amber-900"
                            data-testid="pc-new-badge"
                          >
                            new item
                          </span>
                        )}
                        <div className="text-xs text-fg-3">
                          {String(l.unitQty)} {v.unit} · exp {expiryLabel(l.expiry)}
                          {l.batchNo ? ` · batch ${l.batchNo}` : ''}
                          {l.barcode ? ` · ${l.barcode}` : ''}
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid="pc-edit"
                          onClick={() => editLine(l)}
                        >
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid="pc-delete"
                          onClick={() => deleteLine(l.lineId)}
                        >
                          Delete
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </GlassPanel>

          <GlassPanel area="stock" className="space-y-3 p-4">
            <Button
              variant="primary"
              size="lg"
              data-testid="pc-send"
              disabled={busy || state.lines.length === 0}
              onClick={() => void sendCount()}
            >
              <Icon name="check" size={16} />
              Send count
            </Button>
            {!busy && state.lines.length > 0 && (
              <div>
                <CameraScanButton
                  testId="pc-wifi-count"
                  onDetected={scanned}
                  label="Send over Wi-Fi"
                />
              </div>
            )}
            <p className="text-xs text-fg-3">
              For Wi-Fi, scan the one-time code under Import a phone count on the Windows PC. Send
              count opens the share sheet (WhatsApp, Bluetooth, Drive) or saves it to Downloads.
              Your count stays on this phone until you start a new section.
              {state.lastSentAt && ` Last sent ${new Date(state.lastSentAt).toLocaleString()}.`}
              {state.lines.length > 0 &&
                ` ${String(unsentLines(state.lines, state.sent).length)} line(s) not sent yet.`}
            </p>
            {state.wifiReviewPending && (
              <p role="status" className="text-sm font-bold">
                Wi-Fi copy sent for review. Keep this section until the owner confirms import.
              </p>
            )}
            <Button variant="ghost" data-testid="pc-new-section" onClick={newSection}>
              Start a new section
            </Button>
          </GlassPanel>
        </>
      )}
    </main>
  );
}
