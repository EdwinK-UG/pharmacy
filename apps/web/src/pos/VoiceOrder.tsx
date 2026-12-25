import './voice-order.css';

import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '../ui/components.js';
import type { PosProductRecord as Product } from './RetailPos.js';
import { matchesStrength } from './voice-strength.js';
import { matchList, missingType, reviewByName, unclearName } from './voice-recovery-match.js';
import { unitFor, label } from './voice-match.js';
import { heardText, withoutLookalikes, withUnlisted } from './voice-reread.js';
import { nativeReady, installed, install, warm, recognize, readAhead } from './voice-engine.js';
import { openMicrophone } from './voice-microphone.js';
import { onPauses } from './voice-pause.js';
export type PickLine = { id: string; qty: number; level: string };
type Row = PickLine & {
  name: string;
  unit: string;
  choices: Product[];
  strength?: string;
  uncertain?: boolean;
  /** Nothing in stock is close enough to suggest. Choices are only possible matches. */
  unsure?: boolean;
  /** The strength as first heard, when another one fits the recording better. */
  heard?: string;
  /** The name is in stock, but no strength is recorded for it. */
  unlisted?: boolean;
  /** The name is in stock, but only in these strengths. */
  listed?: { name: string; strengths: string[] };
  /** Another medicine was named, and stock has nothing by that name. */
  absent?: boolean;
  known?: string;
  /** Two medicines with nearly the same name that both fit. The dispenser has to choose. */
  either?: string[];
  /** The quantity was not clear and was worked out from the recording. */
  guessed?: boolean;
  /** Taken back while speaking, as in "cancel that". It stays in sight and is not sold. */
  cancelled?: boolean;
  /** A kind of product was asked for, such as "cough syrup". */
  kind?: string;
  /** Nothing that fits has only this medicine in it. The choices are mixtures. */
  mixed?: string;
};
type Props = {
  products: ReadonlyMap<string, Product>;
  close: () => void;
  reset: () => void;
  beginTake: () => void;
  pay: () => void;
  notice: string | null;
  total: string;
  cart: { key: string; label: string; qty: number; unit: string }[];
  apply: (rows: PickLine[], pay: boolean) => string;
};
/** What the dispenser still has to do on a row without a confirmed product. */
function hint(r: Row) {
  if (r.absent)
    return `${r.known ? r.known + ' is not in this stock' : 'Not in this stock by that name'} · choose or search`;
  if (r.either) return `${r.either.join(' or ')}? · choose`;
  if (r.kind) return 'Several in stock · choose one';
  if (r.mixed) return `No plain ${r.mixed} that fits · choose or search`;
  if (r.listed)
    return `No ${r.listed.name} ${r.strength ?? ''} listed, only ${r.listed.strengths.join(', ')} · choose or search`;
  if (r.unsure) return 'No close match · choose or search';
  if (r.unlisted) return 'Strength not listed in stock · check the pack';
  if (!r.choices.length) return r.strength ? 'Check product, strength and unit' : 'Select product';
  return r.unit && r.choices[0] && !unitFor(r.choices[0], r.unit)
    ? 'Check selling unit before choosing'
    : 'Confirm product and strength';
}
export function VoiceOrder({
  products,
  close,
  apply,
  reset,
  beginTake,
  cart,
  total,
  pay,
  notice,
}: Props) {
  const [nativeMode, setNativeMode] = useState(false);
  const [phase, set] = useState('Idle'),
    [error, fail] = useState(''),
    [text, heard] = useState('');
  const [rows, change] = useState<Row[]>([]),
    [edit, select] = useState(-1),
    [query, search] = useState('');
  const recorder = useRef<MediaRecorder | null>(null),
    alive = useRef(false);
  const recent = useRef<Product[]>([]);
  const starting = useRef(false);
  function report(e: unknown) {
    fail(e instanceof Error ? e.message : 'Could not read the order.');
    set(rows.length || text ? 'Ready' : 'Idle');
  }
  async function record() {
    if (
      !alive.current ||
      document.hidden ||
      starting.current ||
      recorder.current?.state === 'recording'
    )
      return;
    beginTake();
    starting.current = true;
    fail('');
    set('Starting…');
    let stream: MediaStream | undefined;
    try {
      const native = await nativeReady();
      setNativeMode(native);
      if (!native && !(await installed())) {
        set('Install');
        return;
      }
      if (!alive.current) return;
      if (document.hidden) {
        set('Idle');
        return;
      }
      const loading = native ? Promise.resolve() : warm().catch(() => undefined);
      stream = await openMicrophone();
      if (!alive.current || document.hidden) {
        if (alive.current) set(rows.length ? 'Ready' : 'Idle');
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const rec = new MediaRecorder(stream);
      recorder.current = rec;
      const parts: Blob[] = [];
      const began = performance.now();
      // Only for this take. A new one replaces the recorder.
      let stopped = false;
      const ahead = native
        ? readAhead(products, () => alive.current && (stopped || recorder.current === rec))
        : undefined;
      let paused = false;
      rec.ondataavailable = (e) => {
        parts.push(e.data);
        if (rec.state === 'recording')
          ahead?.heard(
            new Blob(parts, { type: rec.mimeType }),
            (performance.now() - began) / 1000,
            paused,
          );
        paused = false;
      };
      const ignorePauses = ahead
        ? onPauses(stream, () => {
            if (rec.state !== 'recording') return;
            paused = true;
            rec.requestData();
          })
        : undefined;
      rec.onstop = () => {
        stopped = true;
        clearTimeout(limit);
        ignorePauses?.();
        rec.stream.getTracks().forEach((t) => t.stop());
        recorder.current = null;
        if (!alive.current) return;
        set('Reading locally…');
        void loading
          .then(async () => {
            const blob = new Blob(parts, { type: rec.mimeType });
            const readBrowser = async () => {
              const transcript = await recognize(blob, false);
              return {
                lines: withoutLookalikes(products, matchList(products, transcript)),
                transcript,
                retry: false,
                recheckFailed: false,
              };
            };
            const read = ahead ? await ahead.finish(blob) : await readBrowser();
            const { lines, transcript, retry, recheckFailed } = read;
            if (!alive.current) return;
            if (recheckFailed) fail('Could not recheck. Verify the first reading.');
            else if ('missed' in read && read.missed)
              fail('Some speech was not understood. Check that every order is here.');
            heard(transcript);
            select(-1);
            search('');
            change(
              lines.map((read) => {
                const line = withUnlisted(products, read);
                const choices = line.choices;
                const first = choices[0];
                const exact = choices.filter(
                  (p) => p.brandName.toLowerCase() === line.name.toLowerCase(),
                );
                const match =
                  !retry &&
                  !line.strength &&
                  !line.uncertain &&
                  !line.inferred &&
                  !line.ambiguous &&
                  line.gap >= 0.075 &&
                  first &&
                  exact.length === 1 &&
                  first === exact[0] &&
                  unitFor(first, line.unit)
                    ? first
                    : null;
                return {
                  ...line,
                  choices,
                  id: match?.id ?? '',
                  level: match ? unitFor(match, line.unit) : '',
                };
              }),
            );
            set('Ready');
          })
          .catch(report);
      };
      rec.start(1000);
      const limit = window.setTimeout(() => {
        if (rec.state === 'recording') rec.stop();
      }, 90000);
      set('Listening');
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop());
      report(e);
    } finally {
      starting.current = false;
    }
  }

  useEffect(() => {
    alive.current = true;

    function stop() {
      if (recorder.current?.state === 'recording') recorder.current.stop();
    }
    function hidden() {
      if (document.hidden) stop();
    }
    document.addEventListener('visibilitychange', hidden);
    return () => {
      alive.current = false;

      document.removeEventListener('visibilitychange', hidden);
      stop();
    };
  }, []);
  const patch = (i: number, v: Partial<Row>) =>
    change(rows.map((r, j) => (i === j ? { ...r, ...v } : r)));
  const sold = rows.filter((r) => !r.cancelled);
  function submit(pay: boolean) {
    const message = apply(sold, pay);
    if (message) fail(message);
    else reset();
  }
  const ready =
    sold.length > 0 &&
    sold.every((r) => r.id && r.level && Number.isInteger(r.qty) && r.qty > 0 && r.qty <= 999);
  const picking = rows[edit];
  const terms = query.toLowerCase().trim().split(/\s+/);
  const options =
    picking && query.trim()
      ? [...products.values()]
          .filter((p) =>
            terms.every((t) =>
              [label(p), p.genericName, ...p.synonyms].join(' ').toLowerCase().includes(t),
            ),
          )
          .slice(0, 30)
      : picking?.choices.length
        ? picking.choices
        : picking?.uncertain
          ? []
          : picking?.strength
            ? reviewByName(products, picking.name, picking.strength, picking.unit)
            : recent.current;
  const listening = phase === 'Listening';
  const idle = phase === 'Idle';
  function toggle() {
    if (listening) {
      if (recorder.current?.state === 'recording') recorder.current.stop();
    } else if (idle) void record();
  }
  return (
    <Modal
      label="Voice sale"
      className="voice-panel"
      size="md"
      onKeyDown={(e) => {
        if (
          (listening || idle) &&
          (e.code === 'Space' || e.key === 'F6') &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing &&
          !(e.target as HTMLElement).closest('input,select,textarea,[contenteditable=true]')
        ) {
          if (
            idle &&
            e.code === 'Space' &&
            (e.target as HTMLElement).closest('button:not(.voice-mic)')
          )
            return;
          e.stopPropagation();
          e.preventDefault();
          if (!e.repeat) toggle();
          return;
        }
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (edit >= 0) select(-1);
          else if (!idle) reset();
        }
      }}
    >
      <div className="voice-workspace">
        <header className="voice-head">
          <Button size="sm" variant="ghost" onClick={close}>
            Exit voice
          </Button>
          <strong>Voice sale</strong>
          {idle ? (
            <span className="voice-local">Offline</span>
          ) : (
            <Button size="sm" variant="ghost" onClick={reset}>
              Cancel
            </Button>
          )}
        </header>
        {!idle && (
          <span className="voice-local">
            {nativeMode ? 'Native · Offline' : 'Browser · Offline'}
          </span>
        )}
        {phase === 'Install' ? (
          <label>
            Choose ggml-small.en-q5_0.bin once to enable offline voice orders.
            <input
              type="file"
              accept=".bin"
              className="block my-3"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  set('Installing…');
                  void install(file)
                    .then(() => record())
                    .catch((e: unknown) => {
                      report(e);
                      set('Install');
                    });
                }
              }}
            />
          </label>
        ) : idle || listening ? (
          <div className="voice-stage" data-live={listening}>
            <button
              type="button"
              className="voice-mic"
              autoFocus
              aria-keyshortcuts="Space F6"
              aria-label={listening ? 'Stop & review' : 'Start recording'}
              onClick={toggle}
            >
              <svg
                width="52"
                height="52"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden="true"
              >
                {listening ? (
                  <rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" />
                ) : (
                  <>
                    <rect x="9" y="2" width="6" height="13" rx="3" />
                    <path d="M5 10v2a7 7 0 0014 0v-2M12 19v3" />
                  </>
                )}
              </svg>
            </button>
            <h2 role="status">{listening ? 'Listening…' : 'Speak your order'}</h2>
            <p>
              {listening
                ? 'Say all the items in one go.'
                : '“Two strips of Panadol, ten tablets of metformin 500 mg…”'}
            </p>
            <div className="voice-keys">
              <kbd>Space</kbd> or <kbd>F6</kbd> to {listening ? 'stop and review' : 'start'}
            </div>
            <div className="voice-touch">
              {listening ? 'Tap to stop and review' : 'Tap the microphone to start'}
            </div>
            {error && <p role="alert">{error}</p>}
          </div>
        ) : phase !== 'Ready' ? (
          <div className="voice-listen" role="status">
            <strong>{phase}</strong>
          </div>
        ) : (
          <>
            <h2 className="voice-review">Review order</h2>
            {text && (
              <details className="text-sm">
                <summary className="cursor-pointer">
                  {rows.length} {rows.length === 1 ? 'item' : 'items'} · Show transcript
                </summary>
                “{text}”
              </details>
            )}
            {rows.map((r, i) => {
              if (r.cancelled)
                return (
                  <div className="voice-item" key={i}>
                    <small>Cancelled while speaking</small>
                    <div className="voice-line">
                      <s className="voice-cancelled">
                        {heardText(r.name || 'Item ' + String(i + 1), r.strength ?? '')}
                      </s>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => patch(i, { cancelled: false })}
                      >
                        Put back
                      </Button>
                    </div>
                  </div>
                );
              const p = products.get(r.id);
              const shown = p ?? (r.unsure ? undefined : r.choices[0]);
              const missing = shown && r.name ? missingType(shown, r.name) : '';
              const notes = [
                (r.strength || r.uncertain) &&
                  [
                    r.uncertain ? 'Verify the recording and strength' : 'Heard',
                    heardText(r.name, r.heard === 'unclear' ? '' : (r.heard ?? r.strength ?? '')),
                  ].join(' · '),
                !p && shown && unclearName(shown, r.name) && 'Name was unclear, check it',
                r.heard && 'Check strength ' + (r.strength ?? ''),
                p &&
                  r.strength &&
                  !matchesStrength(p, r.strength) &&
                  (r.unlisted ? 'Strength not confirmed' : 'Manually changed'),
                r.guessed && 'Quantity was unclear, check it',
                !r.qty && 'Enter the quantity',
                missing && `Heard ${missing}, check the pack`,
                p && r.unit && !unitFor(p, r.unit) && `Asked for ${r.unit}, check the quantity`,
                shown && shown.totalSellableBase <= 0 && 'Out of stock',
              ].filter(Boolean);
              return (
                <div className="voice-item" key={i}>
                  {notes.length > 0 && <small>{notes.join(' · ')}</small>}
                  <div className="voice-line">
                    <input
                      className="w-16 rounded border p-2"
                      type="number"
                      min={1}
                      max={999}
                      aria-label={'Quantity ' + String(i + 1)}
                      value={r.qty || ''}
                      onChange={(e) => patch(i, { qty: Number(e.target.value), guessed: false })}
                    />
                    <select
                      className="rounded border p-2"
                      aria-label={'Unit ' + String(i + 1)}
                      disabled={!p}
                      value={r.level}
                      onChange={(e) => patch(i, { level: e.target.value })}
                    >
                      <option value="">{p ? 'Select unit' : r.unit || 'Unit'}</option>
                      {p?.units.map((u) => (
                        <option key={u.level} value={u.level}>
                          {u.name}
                        </option>
                      ))}
                    </select>
                    <Button
                      className="voice-choice"
                      variant="secondary"
                      data-review={!p}
                      onClick={() => {
                        select(edit === i ? -1 : i);
                        search('');
                      }}
                    >
                      <span>
                        {!p && <small>{hint(r)}</small>}
                        {p
                          ? label(p)
                          : r.choices[0] && !r.unsure
                            ? label(r.choices[0])
                            : r.name || 'Search inventory'}
                      </span>
                      <span aria-hidden="true">▾</span>
                    </Button>
                    <Button
                      variant="ghost"
                      aria-label={'Remove line ' + String(i + 1)}
                      onClick={() => {
                        change(rows.filter((_, j) => i !== j));
                        select(-1);
                      }}
                    >
                      ×
                    </Button>
                  </div>
                  {edit === i && (
                    <div className="my-2 flex flex-col gap-1">
                      <input
                        autoFocus
                        className="rounded border p-2"
                        placeholder="Search products"
                        value={query}
                        onChange={(e) => search(e.target.value)}
                      />
                      <small>
                        {query
                          ? 'Search results'
                          : r.choices.length
                            ? 'Possible matches for ' + r.name
                            : options.length
                              ? r.strength
                                ? 'Name matches · verify before choosing'
                                : 'Recently selected'
                              : 'Type a name to search inventory'}
                      </small>
                      <div className="voice-options max-h-52 overflow-auto">
                        {options.map((o) => (
                          <button
                            type="button"
                            key={o.id}
                            className="block w-full border-b p-2 text-left hover:underline"
                            onClick={() => {
                              recent.current = [
                                o,
                                ...recent.current.filter((x) => x.id !== o.id),
                              ].slice(0, 8);
                              patch(i, { id: o.id, level: unitFor(o, r.unit) });
                              select(-1);
                            }}
                          >
                            {r.unit && !unitFor(o, r.unit) && (
                              <strong className="block">
                                No matching selling unit for {r.unit} · check quantity
                              </strong>
                            )}
                            {r.strength && !matchesStrength(o, r.strength) && (
                              <strong className="block">
                                Different or unknown strength · manual correction
                              </strong>
                            )}
                            {label(o)} · {o.genericName} · {o.totalSellableBase} in stock
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            <div className="voice-actions">
              <Button size="sm" onClick={() => void record()}>
                {rows.length ? 'Retake' : 'Record'}
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  select(rows.length);
                  search('');
                  change([...rows, { qty: 1, id: '', name: '', unit: '', level: '', choices: [] }]);
                }}
              >
                + Item
              </Button>
              <Button size="sm" disabled={!ready} onClick={() => submit(false)}>
                Add to cart
              </Button>
              <Button variant="primary" disabled={!ready} onClick={() => submit(true)}>
                Review payment
              </Button>
            </div>
          </>
        )}
        {idle && notice && <p role="status">{notice}</p>}
        {idle && cart.length > 0 && (
          <div className="voice-basket">
            <details>
              <summary>
                Cart ({cart.length}) · {total}
              </summary>
              <ul>
                {cart.map((item) => (
                  <li key={item.key}>
                    {item.qty} × {item.unit} · {item.label}
                  </li>
                ))}
              </ul>
            </details>
            <Button variant="primary" onClick={pay}>
              Review payment
            </Button>
          </div>
        )}
        {!idle && !listening && error && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
