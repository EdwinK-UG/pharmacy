import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { AuthContext } from '../auth/context.js';
import { Button, Modal } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { record, transcribe } from './readers.js';
import { quantityUnit, parseQuantity, type CountUnit, type SpokenCount } from './quantity.js';

interface Props {
  units: readonly CountUnit[];
  target: string;
  revision: object | string;
  disabled?: boolean;
  allowZero?: boolean;
  addToSection?: boolean;
  delivery?: boolean;
  onCount: (result: SpokenCount) => string | undefined;
}

/** One utterance replaces the draft quantity. It never submits the parent form.
 * A row edit, lock, backgrounded page or unmount discards an outstanding take. */
export function SpeakQuantity({
  units,
  target,
  revision,
  disabled,
  allowZero,
  addToSection,
  delivery,
  onCount,
}: Props) {
  const auth = useContext(AuthContext);
  const locked = auth !== null && (auth.locked || !auth.user);
  const [phase, setPhase] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const applied = useRef(false);
  const key = JSON.stringify([target, units, auth?.user?.id]);
  function cancel() {
    pending.current?.abort();
    pending.current = null;
    stop.current = null;
    setPhase('');
  }
  useLayoutEffect(() => {
    setPhase('');
    if (!applied.current || locked || disabled) setMessage(null);
    applied.current = false;
    return () => {
      pending.current?.abort();
      pending.current = null;
      stop.current = null;
    };
  }, [revision, key, locked, disabled]);
  useLayoutEffect(() => {
    applied.current = false;
  });
  const names = units
    .map((u) => u.name + (u.baseQty && u.baseQty > 1 ? ' × ' + String(u.baseQty) : ''))
    .join(' · ');
  const missing = units.some((u) => u.baseQty === undefined);
  const hasBox = units.some((u) => u.baseQty !== undefined && quantityUnit(u.name) === 'box');
  const hasTablets = units.some((u) => u.baseQty === 1 && quantityUnit(u.name) === 'tablet');
  async function speak(example: boolean) {
    if (pending.current || disabled || locked) return;
    const controller = new AbortController();
    const signal = controller.signal;
    pending.current = controller;
    const hide = () => {
      if (document.hidden) cancel();
    };
    document.addEventListener('visibilitychange', hide, { signal });
    setMessage(null);
    setPhase(example ? 'Reading sample speech…' : 'Allow microphone access…');
    let pcm: Float32Array | undefined;
    try {
      if (example && __DAWA_DEMO__) {
        const file = delivery ? 'delivery-quantity.pcm' : 'quantity.pcm';
        const res = await fetch('/label-examples/' + file, { signal });
        if (!res.ok) throw new Error('Sample unavailable. Try the microphone.');
        pcm = Float32Array.from(new Int16Array(await res.arrayBuffer()), (x) => x / 32768);
      } else {
        pcm = await record(signal, (finish) => {
          stop.current = finish;
          setPhase('Listening…');
        });
      }
      signal.throwIfAborted();
      stop.current = null;
      setPhase('Calculating on this device…');
      const words = await transcribe('quantity', pcm, signal);
      if (signal.aborted || document.hidden) return;
      const count = parseQuantity(words, units);
      if (!count) {
        throw new Error(
          (words ? 'Heard “' + words + '”. ' : '') +
            'Quantity unchanged. ' +
            (missing
              ? 'Load a count pack to combine boxes and loose units.'
              : 'Repeat the full count using the listed units.'),
        );
      }
      if (!allowZero && count.line.count === 0)
        throw new Error('Quantity unchanged. This line needs a positive count.');
      const note = onCount(count);
      applied.current = true;
      setMessage({
        ok: true,
        text: 'Heard “' + words + '” · ' + count.calculation + (note ? ' · ' + note : ''),
      });
    } catch (error) {
      if (!signal.aborted)
        setMessage({
          ok: false,
          text: error instanceof Error ? error.message : 'Try again. Quantity unchanged.',
        });
    } finally {
      controller.abort();
      pcm?.fill(0);
      if (pending.current === controller) {
        pending.current = null;
        stop.current = null;
        setPhase('');
      }
    }
  }
  return (
    <div className="min-w-0 space-y-1 whitespace-normal text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="tonal"
          data-testid="speak-quantity"
          disabled={disabled || locked || !!phase}
          aria-haspopup="dialog"
          onClick={() => void speak(false)}
        >
          <Icon name="mic" size={16} />
          {addToSection ? 'Speak quantity & add' : 'Speak quantity'}
        </Button>
        {__DAWA_DEMO__ && hasBox && (delivery || hasTablets) && (
          <button
            type="button"
            className="py-2 font-semibold underline"
            disabled={disabled || locked || !!phase}
            data-testid="sample-quantity"
            onClick={() => void speak(true)}
          >
            {addToSection ? 'Try sample & add' : 'Try sample quantity'}
          </button>
        )}
      </div>
      {message && (
        <div
          data-testid="spoken-quantity-result"
          role={message.ok ? 'status' : 'alert'}
          className={
            message.ok
              ? 'rounded bg-glass-1 p-2 text-sm font-semibold text-fg-1'
              : 'text-sm text-red-800'
          }
        >
          {message.text}
        </div>
      )}
      {phase && !locked && (
        <Modal
          size="sm"
          label="Speak quantity"
          data-testid="quantity-dialog"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              cancel();
            }
          }}
        >
          <div className="space-y-3">
            <h3 className="flex items-center gap-2 text-lg font-bold">
              <Icon name="mic" size={22} />
              {phase}
            </h3>
            <p className="font-semibold">{target}</p>
            <p className="text-sm">{names}</p>
            {stop.current && (
              <p>
                {hasBox && hasTablets
                  ? 'Say “three boxes and ten loose tablets”.'
                  : 'Say the number and unit for this line.'}{' '}
                {addToSection
                  ? 'Tap Stop to add this count to the phone.'
                  : 'Tap Stop after the full count.'}
              </p>
            )}
            {missing && (
              <p className="text-sm">
                For a new item, say boxes or pieces separately. Load a catalogue for mixed counts.
              </p>
            )}
            <div className="flex gap-2">
              {stop.current && (
                <Button
                  variant="primary"
                  data-testid="stop-quantity"
                  onClick={() => stop.current?.()}
                >
                  Stop
                </Button>
              )}
              <Button onClick={cancel}>Cancel</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
