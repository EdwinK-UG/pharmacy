import { useStableCallback } from './use-stable-callback.js';
import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '../ui/components.js';
import type { PosProductRecord as Product } from './RetailPos.js';
import { orders, ranked, unitFor, label } from './voice-match.js';
import { installed, install, warm, recognize } from './voice-engine.js';
export type PickLine = { id: string; qty: number; level: string };
type Row = PickLine & { name: string; unit: string; choices: Product[] };
type Props = {
  products: ReadonlyMap<string, Product>;
  close: () => void;
  apply: (rows: PickLine[], pay: boolean) => string;
};
export function VoiceOrder({ products, close, apply }: Props) {
  const [phase, set] = useState('Starting…'),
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
    set('Ready');
  }
  async function record() {
    if (starting.current) return;
    starting.current = true;
    fail('');
    set('Starting…');
    let stream: MediaStream | undefined;
    try {
      if (!(await installed())) {
        set('Install');
        return;
      }
      if (!alive.current) return;
      if (document.hidden) {
        set('Ready');
        return;
      }
      const loading = warm().catch(() => undefined);
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, noiseSuppression: true },
      });
      if (!alive.current || document.hidden) {
        if (alive.current) set('Ready');
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const rec = new MediaRecorder(stream);
      recorder.current = rec;
      const parts: Blob[] = [];
      rec.ondataavailable = (e) => parts.push(e.data);
      rec.onstop = () => {
        clearTimeout(limit);
        rec.stream.getTracks().forEach((t) => t.stop());
        recorder.current = null;
        if (!alive.current) return;
        set('Reading locally…');
        void loading
          .then(() => recognize(new Blob(parts, { type: rec.mimeType })))
          .then((result) => {
            if (!alive.current) return;
            heard(result);
            select(-1);
            search('');
            change(
              orders(result).map((line) => {
                const choices = ranked(products, line.name, line.unit);
                const first = choices[0];
                const exact = choices.filter(
                  (p) => p.brandName.toLowerCase() === line.name.toLowerCase(),
                );
                const match =
                  first && exact.length === 1 && first === exact[0] && unitFor(first, line.unit)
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
      rec.start();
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
  const begin = useStableCallback(record);
  useEffect(() => {
    alive.current = true;
    const start = window.setTimeout(() => void begin(), 0);
    function stop() {
      if (recorder.current?.state === 'recording') recorder.current.stop();
    }
    function hidden() {
      if (document.hidden) stop();
    }
    document.addEventListener('visibilitychange', hidden);
    return () => {
      alive.current = false;
      clearTimeout(start);
      document.removeEventListener('visibilitychange', hidden);
      stop();
    };
  }, [begin]);
  const patch = (i: number, v: Partial<Row>) =>
    change(rows.map((r, j) => (i === j ? { ...r, ...v } : r)));
  function submit(pay: boolean) {
    const message = apply(rows, pay);
    if (message) fail(message);
    else close();
  }
  const ready =
    rows.length > 0 &&
    rows.every((r) => r.id && r.level && Number.isInteger(r.qty) && r.qty > 0 && r.qty <= 999);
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
        : recent.current;
  return (
    <Modal
      label="Voice sale"
      size="md"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (edit >= 0) select(-1);
          else close();
        }
      }}
    >
      <div className="flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between">
          <strong>Voice sale · Offline</strong>
          <Button size="sm" variant="ghost" onClick={close}>
            Cancel
          </Button>
        </div>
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
        ) : phase === 'Listening' ? (
          <>
            <span role="status">Listening… Say the whole order, then stop.</span>
            <Button
              variant="primary"
              autoFocus
              onClick={() => {
                if (recorder.current?.state === 'recording') recorder.current.stop();
              }}
            >
              Stop & review
            </Button>
          </>
        ) : phase !== 'Ready' ? (
          <span role="status">{phase}</span>
        ) : (
          <>
            {text && (
              <details className="text-sm">
                <summary className="cursor-pointer">
                  {rows.length} lines · Check products and quantities
                </summary>
                “{text}”
              </details>
            )}
            {rows.map((r, i) => {
              const p = products.get(r.id);
              return (
                <div key={i}>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className="w-16 rounded border p-2"
                      type="number"
                      min={1}
                      max={999}
                      aria-label={'Quantity ' + String(i + 1)}
                      value={r.qty || ''}
                      onChange={(e) => patch(i, { qty: Number(e.target.value) })}
                    />
                    <select
                      className="max-w-32 rounded border p-2"
                      aria-label={'Unit ' + String(i + 1)}
                      value={r.level}
                      onChange={(e) => patch(i, { level: e.target.value })}
                    >
                      <option value="">{r.unit || 'Unit'} ?</option>
                      {p?.units.map((u) => (
                        <option key={u.level} value={u.level}>
                          {u.name}
                        </option>
                      ))}
                    </select>
                    <Button
                      className="min-w-32 flex-1 whitespace-normal"
                      variant={p ? 'secondary' : 'warm'}
                      onClick={() => {
                        select(edit === i ? -1 : i);
                        search('');
                      }}
                    >
                      {p ? label(p) : r.choices[0] ? label(r.choices[0]) + ' ?' : 'Choose product'}{' '}
                      ▾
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
                              ? 'Recently selected'
                              : 'Type a name to search inventory'}
                      </small>
                      <div className="max-h-52 overflow-auto">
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
                            {label(o)} · {o.genericName} · {o.totalSellableBase} in stock
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            <div className="flex flex-wrap items-center gap-2">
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
        {error && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
