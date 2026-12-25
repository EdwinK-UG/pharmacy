import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { AuthContext } from '../auth/context.js';
import { Button, Input, Modal } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { batchOK, parseDate } from './fields.js';
import { prepareSpeech, record, transcribe } from './readers.js';
import {
  lineCount,
  readStockSpeech,
  resolveStockLine,
  stockGrammar,
  type Proposal,
  type StockProduct,
  type StockReading,
  type TypedCount,
} from './stock-speech.js';

interface Props {
  products: readonly StockProduct[];
  /** Reads the products when a take starts, for a screen that has no use for them before that. */
  load?: () => Promise<readonly StockProduct[]>;
  /** A larger model on this device, tried first. Null: it is not there, use the small one. */
  engine?: (
    pcm: Float32Array,
    signal: AbortSignal,
  ) => Promise<{ heard: string; words: string } | null>;
  revision: string | object;
  disabled?: boolean;
  action: string;
  /** What happens after the button, in one sentence. */
  next: string;
  blockReason?: (reading: StockReading) => string;
  example?: boolean;
  setup?: boolean;
  reviewReason?: (reading: StockReading) => string;
  onUse: (reading: StockReading) => void;
}
const instructions =
  'Say the medicine, strength, quantity, batch and expiry. For letters like P, you can say “Papa”.';
function label(p: StockProduct) {
  return [p.name, p.strength, p.form].filter(Boolean).join(' · ');
}

/** One press starts a take. The only commit point is the review button,
 * after checking the product, physical pack size, printed code and date. */
export function SpeakLine({
  products,
  load,
  engine,
  revision,
  disabled,
  action,
  next: after,
  example,
  setup,
  reviewReason,
  blockReason,
  onUse,
}: Props) {
  const auth = useContext(AuthContext);
  const locked = auth !== null && (auth.locked || !auth.user);
  const [phase, setPhase] = useState('');
  const [heard, setHeard] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [selected, select] = useState('');
  const [typed, setTyped] = useState<TypedCount | null>(null);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const stop = useRef<(() => void) | null>(null);
  function close() {
    pending.current?.abort();
    pending.current = null;
    stop.current = null;
    setError('');
    setHeard('');
    setPhase('');
    setProposal(null);
    choose('');
  }
  function choose(id: string) {
    select(id);
    // The units belong to one product.
    setTyped(null);
  }
  useLayoutEffect(() => {
    close();
    const hide = () => {
      if (document.hidden) close();
    };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      pending.current?.abort();
      pending.current = null;
      stop.current = null;
    };
  }, [revision, products, locked, disabled, auth?.user?.id]);

  async function begin(mode: 'mic' | 'demo' | 'prepare') {
    if (locked || disabled || pending.current) return;
    close();
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    let pcm: Float32Array | undefined;
    // Read while the counter speaks. A failure is reported when the products are needed.
    const loading = mode === 'prepare' ? undefined : load?.();
    loading?.catch(() => undefined);
    try {
      if (mode === 'prepare') {
        setPhase('Preparing speech on this device…');
        await prepareSpeech(signal);
        if (!signal.aborted) setPhase('Speech loaded. Test with internet off before your shift.');
        return;
      }
      if (mode === 'demo' && __DAWA_DEMO__) {
        setPhase('Loading sample voice…');
        const res = await fetch('/label-examples/stock-line.pcm', { signal });
        if (!res.ok) throw new Error('Sample unavailable. Use the microphone.');
        pcm = Float32Array.from(new Int16Array(await res.arrayBuffer()), (n) => n / 32768);
      } else {
        setPhase('Allow microphone access…');
        pcm = await record(
          signal,
          (finish) => {
            stop.current = finish;
            setPhase('Listening…');
          },
          true,
        );
      }
      signal.throwIfAborted();
      stop.current = null;
      setPhase('Checking against this catalogue…');
      const items = loading ? await loading : products;
      signal.throwIfAborted();
      if (!items.length) throw new Error('Add a product before counting.');
      const free = (await engine?.(pcm, signal)) ?? null;
      signal.throwIfAborted();
      const words = free?.words ?? (await transcribe(stockGrammar(items), pcm, signal));
      if (signal.aborted || document.hidden) return;
      setHeard(free?.heard ?? words);
      const next = readStockSpeech(words, items, !!free);
      setProposal(next);
      if (next.candidates.length === 1 && !next.near) choose(next.candidates[0]?.id ?? '');
      setPhase('Check the pack');
    } catch (e) {
      if (!signal.aborted) {
        setError(e instanceof Error ? e.message : 'Try speaking again.');
        setPhase('Nothing saved');
      }
    } finally {
      pcm?.fill(0);
      if (pending.current === controller) {
        pending.current = null;
        stop.current = null;
      }
    }
  }

  const item = proposal?.candidates.find((c) => c.id === selected);
  const qty = item && proposal ? lineCount(proposal, item, typed) : null;
  const reading = proposal && resolveStockLine(proposal, selected, typed);
  const only = item?.units.length === 1 ? item.units[0] : undefined;
  const unit = typed?.level ?? only?.level ?? '';
  const missing = !proposal
    ? []
    : [
        !item && 'choose the product',
        item && !qty?.total && 'enter the count',
        !batchOK(proposal.batch) && 'enter the batch from the pack',
        !parseDate(proposal.expiry) && 'enter the expiry as MM/YYYY',
      ].filter((step): step is string => !!step);
  const blocked = reading && blockReason?.(reading);
  const reason = reading && reviewReason?.(reading);
  const invalid = (!load && !products.length) || locked || disabled;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="tonal"
        data-testid="speak-line"
        disabled={invalid}
        aria-haspopup="dialog"
        onClick={() => void begin('mic')}
      >
        <Icon name="mic" size={18} /> Speak full line
      </Button>
      {setup && (
        <>
          {__DAWA_DEMO__ && example && (
            <button
              className="py-2 text-sm font-semibold underline"
              type="button"
              disabled={invalid}
              data-testid="example-line"
              onClick={() => void begin('demo')}
            >
              Try example
            </button>
          )}
          <button
            className="py-2 text-xs underline"
            type="button"
            disabled={invalid}
            data-testid="prepare-line"
            onClick={() => void begin('prepare')}
          >
            Prepare offline speech
          </button>
        </>
      )}
      {phase && !locked && (
        <Modal
          label="Speak full line"
          size="sm"
          data-testid="line-dialog"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              close();
            }
          }}
        >
          <div className="space-y-3">
            <h3 role="status" className="flex items-center gap-2 text-lg font-bold">
              <Icon name="mic" size={20} />
              {phase}
            </h3>
            {stop.current && (
              <>
                <p className="text-sm">{instructions}</p>
                <p className="rounded-xl bg-glass-1 p-3 text-base font-semibold">
                  “Paracetamol five hundred milligrams, three boxes and ten loose tablets, batch P
                  four eight, expiry December twenty twenty eight.”
                </p>
              </>
            )}
            {error && (
              <p role="alert" className="text-sm text-red-800">
                {error}
              </p>
            )}
            {proposal && (
              <>
                {(proposal.candidates.length > 1 || proposal.near) && (
                  <div>
                    <p className="mb-1 font-semibold">
                      {proposal.near
                        ? `Heard “${proposal.near}”. Which one is it?`
                        : 'Which pack are you counting?'}
                    </p>
                    <div className="max-h-40 space-y-1 overflow-y-auto p-1">
                      {proposal.candidates.map((p) => (
                        <button
                          type="button"
                          key={p.id}
                          data-testid="line-choice"
                          className="block w-full rounded-lg border border-hairline p-2 text-left text-sm aria-pressed:border-2 aria-pressed:border-accent aria-pressed:font-bold"
                          aria-pressed={p.id === selected}
                          onClick={() => choose(p.id)}
                        >
                          {label(p)}
                          <br />
                          {p.units.map((u) => u.name + ' × ' + String(u.baseQty)).join(' · ')}{' '}
                          {p.barcodes[0]}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {item && (
                  <div data-testid="line-math" className="space-y-1 rounded-xl bg-glass-1 p-3">
                    <div className="font-bold">{label(item)}</div>
                    {proposal.quantity && <p className="text-sm">You said “{proposal.quantity}”</p>}
                    {!!qty?.total && <strong className="block text-lg">{qty.calculation}</strong>}
                    {!qty?.total || typed ? (
                      <div className="space-y-1">
                        <p className="text-sm">
                          {only
                            ? `This product is counted in “${only.name}”. How many did you count?`
                            : 'How many did you count, and in which unit?'}
                        </p>
                        <div className="flex gap-2">
                          <Input
                            className="max-w-28"
                            inputMode="numeric"
                            autoComplete="off"
                            aria-label="Count"
                            data-testid="line-count"
                            value={typed?.count ?? ''}
                            onChange={(e) => setTyped({ level: unit, count: e.target.value })}
                          />
                          {only ? (
                            <span className="self-center text-sm">{only.name}</span>
                          ) : (
                            <select
                              className="ds-input"
                              aria-label="Counting unit"
                              data-testid="line-unit"
                              value={unit}
                              onChange={(e) =>
                                setTyped({ level: e.target.value, count: typed?.count ?? '' })
                              }
                            >
                              <option value="">Unit…</option>
                              {item.units.map((u) => (
                                <option key={u.level} value={u.level}>
                                  {u.name}
                                  {u.baseQty && u.baseQty > 1 ? ' × ' + String(u.baseQty) : ''}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="py-1 text-sm underline"
                        data-testid="line-change-count"
                        onClick={() =>
                          setTyped({
                            level: qty.line.unit.level,
                            count: String(qty.line.count),
                          })
                        }
                      >
                        Change count
                      </button>
                    )}
                    {item.barcodes[0] && (
                      <p className="text-xs text-fg-2">Barcode {item.barcodes[0]}</p>
                    )}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <label className="text-sm font-semibold">
                    Batch
                    <Input
                      value={proposal.batch}
                      data-testid="line-batch"
                      autoComplete="off"
                      onChange={(e) => setProposal({ ...proposal, batch: e.target.value })}
                    />
                  </label>
                  <label className="text-sm font-semibold">
                    Expiry
                    <Input
                      value={proposal.expiry}
                      placeholder="MM/YYYY"
                      data-testid="line-expiry"
                      autoComplete="off"
                      onChange={(e) => setProposal({ ...proposal, expiry: e.target.value })}
                    />
                  </label>
                </div>
                {missing.length ? (
                  <p className="text-sm font-semibold" data-testid="line-missing">
                    To continue: {missing.join(', ')}.
                  </p>
                ) : (
                  <p className="text-sm text-fg-2">
                    Compare the strength, count, batch and date with the pack. {after}
                  </p>
                )}
                {(blocked || reason) && (
                  <p role="alert" className="text-sm font-semibold">
                    {blocked || reason}
                  </p>
                )}
              </>
            )}
            {heard && (
              <details className="text-xs text-fg-2" open={!!error}>
                <summary>What I heard</summary>
                {heard}
              </details>
            )}
            <div className="flex flex-wrap gap-2">
              {stop.current && (
                <Button variant="primary" data-testid="stop-line" onClick={() => stop.current?.()}>
                  Stop
                </Button>
              )}
              {proposal && (
                <Button
                  variant="primary"
                  disabled={!reading || !!blocked}
                  data-testid="apply-line"
                  onClick={() => {
                    if (reading && !blockReason?.(reading)) {
                      onUse(reading);
                      close();
                    }
                  }}
                >
                  {reason ? 'Review line' : action}
                </Button>
              )}
              {(proposal || error) && <Button onClick={() => void begin('mic')}>Repeat</Button>}
              <Button onClick={close}>
                {phase.startsWith('Speech loaded') ? 'Done' : 'Cancel'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
