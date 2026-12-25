import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { AuthContext } from '../auth/context.js';
import { Button, Input, Modal } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { batchOK, parseDate } from './fields.js';
import { parseQuantity } from './quantity.js';
import { prepareSpeech, record, transcribe } from './readers.js';
import {
  readStockSpeech,
  resolveStockLine,
  stockGrammar,
  type Proposal,
  type StockProduct,
  type StockReading,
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
    select('');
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
      if (next.candidates.length === 1 && !next.near) select(next.candidates[0]?.id ?? '');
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
  const qty = item && proposal ? parseQuantity(proposal.quantity, item.units) : null;
  const reading = proposal && resolveStockLine(proposal, selected);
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
                    <div className="max-h-40 space-y-1 overflow-y-auto">
                      {proposal.candidates.map((p) => (
                        <button
                          type="button"
                          key={p.id}
                          data-testid="line-choice"
                          className="block w-full rounded-lg border border-hairline p-2 text-left text-sm aria-pressed:font-bold"
                          aria-pressed={p.id === selected}
                          onClick={() => select(p.id)}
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
                    <p className="text-sm">{proposal.quantity}</p>
                    {qty?.total ? (
                      <strong className="block text-lg">{qty.calculation}</strong>
                    ) : (
                      <p role="alert">
                        Check the count and pack size. Repeat using the catalogue units.
                      </p>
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
                <p className="text-sm text-fg-2">
                  {!batchOK(proposal.batch) || !parseDate(proposal.expiry)
                    ? 'Check the missing or invalid details on the carton.'
                    : 'Compare the strength, count, batch letters and date with the pack before confirming.'}
                </p>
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
