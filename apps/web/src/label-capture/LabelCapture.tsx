import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AuthContext } from '../auth/context.js';
import { Button, Modal } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import {
  batchOK,
  parseDate,
  parseSpeech,
  type Field,
  type ConfirmedPair,
  type Pair,
  type InputSource,
} from './fields.js';
import { bounded, inspectLabel, prepareLocal, record, transcribe } from './readers.js';
import './label.css';

type Props = {
  product: string;
  receiving?: boolean;
  action?: string;
  existing: Pair;
  onApply: (pair: ConfirmedPair) => void;
};
type Example = { image: string; audio: Record<Field, string> };
const names = { batch: 'Batch', expiry: 'Expiry' };
const hints = {
  batch: 'Say “Papa four eight”. Use a word for each letter, then individual digits.',
  expiry: 'Say “October twenty twenty eight”. Include the day first if printed.',
};
const empty = { batch: '', expiry: '' };

export function LabelButton(props: Props & { revision: object; compact?: boolean }) {
  const [selected, select] = useState<object | null>(null);
  // A different product or line revision invalidates even a partially read carton.
  useLayoutEffect(() => {
    select(null);
  }, [props.revision]);
  return (
    <>
      <Button
        data-testid="read-pack-label"
        variant="tonal"
        size={props.compact ? 'sm' : 'md'}
        aria-haspopup="dialog"
        title="Read batch and expiry offline with camera and voice"
        onClick={() => select(props.revision)}
      >
        <Icon name="camera" size={17} />
        {props.compact ? 'Read label' : 'Read label · Camera + voice'}
      </Button>
      {selected === props.revision && <LabelDialog {...props} close={() => select(null)} />}
    </>
  );
}

// Use the till layer host, focus management and lock boundary, including inside
// Adjust stock. Phone Count has no AuthProvider and uses the same local readers.
export function LabelDialog({ close, ...props }: Props & { close: () => void }) {
  const auth = useContext(AuthContext);
  const locked = auth !== null && (auth.user === null || auth.locked);
  useEffect(() => {
    if (locked) close();
  }, [locked, close]);
  if (locked) return null;
  return (
    <Modal
      label="Read a pack label"
      data-testid="pack-label-dialog"
      className="lc-dialog"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="lc-top">
        <div className="flex items-center gap-2">
          <Icon name="camera" size={21} />
          <strong>{props.receiving ? 'Receive stock' : 'Count stock'}</strong>
        </div>
        <Button size="sm" variant="ghost" onClick={close}>
          Close
        </Button>
      </div>
      <LabelCapture
        {...props}
        onApply={(value) => {
          props.onApply(value);
          close();
        }}
      />
    </Modal>
  );
}

function LabelCapture({ product, existing, onApply, receiving, action }: Props) {
  const demo = receiving ? 'receive' : 'count';
  const example: Example | undefined = __DAWA_DEMO__
    ? {
        image: '/label-examples/' + demo + '.png',
        audio: {
          batch: '/label-examples/' + demo + '-batch.pcm',
          expiry: '/label-examples/' + demo + '-expiry.pcm',
        },
      }
    : undefined;
  const [pair, setPair] = useState<Pair>(empty);
  const [source, setSource] = useState<Record<Field, InputSource>>({
    batch: 'typed',
    expiry: 'typed',
  });
  const [checked, check] = useState(false);
  const [picture, setPicture] = useState('');
  const [message, tell] = useState('');
  const [job, setJob] = useState('');
  const [listening, setListening] = useState<Field | null>(null);
  const [camera, setCamera] = useState(false);
  const [hold, setHold] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stop = useRef<(() => void) | null>(null);
  const ongoing = useRef<AbortController | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const busy = !!job || camera;
  const date = parseDate(pair.expiry);
  const valid = batchOK(pair.batch) && !!date && !hold;
  const differs = !!(
    (existing.batch && existing.batch !== pair.batch) ||
    (existing.expiry && parseDate(existing.expiry)?.iso !== date?.iso)
  );

  useEffect(
    () => () => {
      if (picture) URL.revokeObjectURL(picture);
    },
    [picture],
  );
  function release() {
    ongoing.current?.abort();
    ongoing.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    stop.current = null;
  }
  function resetJob() {
    setCamera(false);
    setJob('');
    setListening(null);
    stop.current = null;
  }
  const interrupt = useCallback(() => {
    release();
    resetJob();
    check(false);
    tell('Interrupted. Check the same pack and try again.');
  }, []);
  useLayoutEffect(() => {
    const hidden = () => {
      if (document.hidden) {
        check(false);
        if (ongoing.current) interrupt();
      }
    };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', hidden);
      release();
    };
  }, [interrupt]);
  function begin(label: string) {
    release();
    resetJob();
    check(false);
    tell('');
    const controller = new AbortController();
    ongoing.current = controller;
    setJob(label);
    return controller.signal;
  }
  function done(signal: AbortSignal) {
    if (!signal.aborted) {
      release();
      resetJob();
    }
  }
  function fail(e: unknown, signal: AbortSignal) {
    if (signal.aborted) return;
    tell(
      e instanceof DOMException
        ? 'Permission or hardware unavailable. Use a photo or the keyboard.'
        : e instanceof Error && e.message.length < 125
          ? e.message
          : 'Reader unavailable. Prepare offline tools or enter the print manually.',
    );
  }
  async function startCamera() {
    const signal = begin('Opening camera…');
    try {
      if (!navigator.mediaDevices?.getUserMedia)
        throw new Error('Use a saved photo or type the printed values.');
      const request = navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1600 } },
        audio: false,
      });
      void request.then(
        (s) => {
          if (signal.aborted) s.getTracks().forEach((t) => t.stop());
          else stream.current = s;
        },
        () => {},
      );
      await bounded(request, signal, 25000);
      if (signal.aborted) return;
      setCamera(true);
      setJob('');
    } catch (e) {
      fail(e, signal);
      done(signal);
    }
  }
  useEffect(() => {
    if (camera && video.current) video.current.srcObject = stream.current;
  }, [camera]);
  useEffect(() => {
    if (listening) feedback.current?.scrollIntoView({ block: 'center' });
  }, [listening]);
  async function takePhoto() {
    const el = video.current;
    const signal = ongoing.current?.signal;
    if (!signal || !el?.videoWidth) return;
    const frame = document.createElement('canvas');
    frame.width = el.videoWidth;
    frame.height = el.videoHeight;
    const context = frame.getContext('2d');
    if (!context) {
      interrupt();
      return;
    }
    context.drawImage(el, 0, 0);
    const photo = await new Promise<Blob | null>((resolve) =>
      frame.toBlob(resolve, 'image/jpeg', 0.95),
    );
    if (!signal.aborted) {
      if (photo) void read(photo);
      else interrupt();
    }
  }
  async function read(file?: File | Blob) {
    const signal = begin('Reading the printed panel…');
    setPair(empty);
    setPicture('');
    try {
      const blob =
        file ??
        (example ? await fetch(example.image, { signal }).then((res) => res.blob()) : undefined);
      if (signal.aborted) return;
      if (!blob || blob.size > 20 * 1024 * 1024 || !/^image\/(png|jpeg|webp|bmp)$/i.test(blob.type))
        throw new Error('Use a JPG, PNG or WebP under 20 MB.');
      setPicture(URL.createObjectURL(blob));
      const fields = await inspectLabel(blob, signal);
      if (signal.aborted) return;
      setPair({ ...empty, ...fields });
      setSource({
        batch: fields.batch ? 'photo' : 'typed',
        expiry: fields.expiry ? 'photo' : 'typed',
      });
      tell(
        fields.batch && fields.expiry
          ? 'Compare both suggestions with the carton.'
          : fields.batch
            ? 'Expiry unclear. Check EXP, then speak or enter the date.'
            : fields.expiry
              ? 'Batch unclear. Read LOT and speak or enter the code.'
              : 'No clear labelled fields. Retake or speak the details you can read.',
      );
    } catch (e) {
      fail(e, signal);
    } finally {
      done(signal);
    }
  }
  function change(field: Field, value: string, by: InputSource) {
    check(false);
    setPair((prev) => ({ ...prev, [field]: value }));
    setSource((prev) => ({ ...prev, [field]: by }));
    tell('');
  }
  async function speak(field: Field, sample = false) {
    const signal = begin(sample ? 'Loading sample…' : 'Allow microphone access…');
    // A retry invalidates the old value even if the new take is unclear.
    change(field, '', 'typed');
    try {
      let pcm: Float32Array;
      if (sample && example) {
        const data = await fetch(example.audio[field], { signal }).then((res) => res.arrayBuffer());
        pcm = Float32Array.from(new Int16Array(data), (v) => v / 32768);
      } else
        pcm = await record(signal, (finish) => {
          setListening(field);
          setJob('Listening…');
          stop.current = finish;
        });
      if (signal.aborted) return;
      setListening(null);
      setJob('Reading speech on this device…');
      let words = '';
      try {
        words = await transcribe(field, pcm, signal);
      } finally {
        pcm.fill(0);
      }
      if (signal.aborted) return;
      const result = parseSpeech(field, words);
      if (result) {
        change(field, result, 'voice');
        tell('Heard “' + words + '”. Check the ' + field + ' against the print.');
      } else tell('Unclear ' + field + '. Repeat just this field or type the printed value.');
    } catch (e) {
      fail(e, signal);
    } finally {
      done(signal);
    }
  }
  async function prepare() {
    const signal = begin('Loading local readers…');
    try {
      await prepareLocal(signal);
      if (!signal.aborted)
        tell('Both readers loaded. Test again with internet off before the shift.');
    } catch (e) {
      fail(e, signal);
    } finally {
      done(signal);
    }
  }
  return (
    <div
      className="lc"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.type === 'text')
          e.preventDefault();
      }}
    >
      <div className="lc-product">{product}</div>
      <p className="lc-info">
        Read the printed batch and expiry on this device. No internet needed after setup.
      </p>
      {example && (
        <div className="lc-example-info">
          <strong>Sample carton</strong>
          <span>{receiving ? 'LOT P47 · EXP 10/28' : 'LOT P48 · EXP 12/28'}</span>
          <span>
            Read the sample photo, then try sample speech for the missing{' '}
            {receiving ? 'expiry' : 'batch'}.
          </span>
        </div>
      )}
      <div className="lc-grid">
        <div>
          <div className="lc-view">
            {camera ? (
              <video autoPlay playsInline muted ref={video} />
            ) : picture ? (
              <img alt="Photographed printed panel" src={picture} />
            ) : (
              <div className="lc-empty">
                <svg
                  width="48"
                  height="48"
                  viewBox="0 0 48 48"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.6"
                >
                  <path d="M5 16V6h11m16 0h11v10m0 16v10H32m-16 0H5V32M12 17h24m-24 7h15m-15 7h21" />
                </svg>
                <strong>Frame LOT and EXP</strong>
                <span>One carton at a time</span>
              </div>
            )}
          </div>
          <div className="lc-tools">
            {camera ? (
              <>
                <button type="button" className="lc-primary" onClick={() => void takePhoto()}>
                  Take photo
                </button>
                <button type="button" onClick={interrupt}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="lc-primary"
                  disabled={busy || hold}
                  onClick={() => void startCamera()}
                >
                  Camera
                </button>
                <button
                  type="button"
                  disabled={busy || hold}
                  onClick={() => input.current?.click()}
                >
                  Choose photo
                </button>
              </>
            )}
            <input
              ref={input}
              hidden
              type="file"
              accept="image/jpeg,image/png,image/webp,image/bmp"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void read(f);
              }}
            />
          </div>
          {example && (
            <button
              type="button"
              disabled={busy || hold}
              className="lc-example"
              onClick={() => void read()}
            >
              Read sample photo
            </button>
          )}
          <p>Keep MFG out of the expiry field. A new photo clears both suggestions.</p>
        </div>
        <div>
          {(['batch', 'expiry'] as const).map((f) => (
            <div key={f} className="lc-field">
              <div className="lc-name">
                <strong>{names[f]}</strong>
                {pair[f] && <span>{source[f]}</span>}
              </div>
              <div className="lc-tools">
                <input
                  aria-label={names[f]}
                  type="text"
                  autoComplete="off"
                  disabled={busy || hold}
                  value={pair[f]}
                  maxLength={f === 'batch' ? 100 : 10}
                  placeholder={f === 'batch' ? 'As printed' : 'MM/YYYY'}
                  onChange={(e) => change(f, e.target.value, 'typed')}
                />
                <button type="button" disabled={busy || hold} onClick={() => void speak(f)}>
                  Speak {f}
                </button>
              </div>
              {f === 'expiry' && <small>{date?.display ?? 'MM/YYYY or DD/MM/YYYY'}</small>}
              {pair[f] && !(f === 'batch' ? batchOK(pair.batch) : date) && (
                <small className="lc-bad">Check the printed {f}.</small>
              )}
              {example && (
                <button
                  type="button"
                  className="lc-link"
                  disabled={busy || hold}
                  onClick={() => void speak(f, true)}
                >
                  Try sample speech · {f}
                </button>
              )}
            </div>
          ))}
          <div ref={feedback} role="status" className="lc-status">
            {listening
              ? hints[listening]
              : camera
                ? 'Centre the batch and expiry in the frame.'
                : job || message || 'Read a photo or speak either field. Check every character.'}
          </div>
          {busy && !camera && (
            <div className="lc-tools">
              {listening && (
                <button type="button" className="lc-primary" onClick={() => stop.current?.()}>
                  Stop
                </button>
              )}
              <button type="button" onClick={interrupt}>
                Cancel
              </button>
            </div>
          )}
          {(existing.batch || existing.expiry) && (
            <p>
              Current line · {existing.batch || '—'} / {existing.expiry || '—'}
              {differs ? ' · Check the change before replacing.' : ''}
            </p>
          )}
          <label className="lc-check">
            <input
              type="checkbox"
              disabled={!valid || busy}
              checked={checked}
              onChange={(e) => check(e.target.checked)}
            />
            {differs
              ? 'I checked the print and want to replace the current values'
              : 'Both match the print, including any day shown'}
          </label>
          <button
            type="button"
            disabled={!valid || !checked || busy}
            className="lc-primary lc-wide"
            onClick={() => {
              if (date && valid && checked && !busy)
                onApply({ batch: pair.batch, expiry: date.label, iso: date.iso, source });
            }}
          >
            {action ?? 'Apply to line'}
          </button>
        </div>
      </div>
      <div className="lc-foot">
        <button
          type="button"
          className="lc-link"
          disabled={busy}
          onClick={() => {
            check(false);
            setPair(empty);
            setPicture('');
            setHold(!hold);
            tell(hold ? '' : 'Set aside for pharmacist review. Do not copy a nearby lot.');
          }}
        >
          {hold ? 'Restart check' : 'Print unreadable?'}
        </button>
        <button
          type="button"
          className="lc-link"
          disabled={busy || hold}
          onClick={() => void prepare()}
        >
          Prepare offline tools
        </button>
      </div>
      <details>
        <summary>Speaking tips</summary>
        <p>
          {hints.batch} Say “zero” for 0 and “Oscar” for O. Say “dash” or “slash” where printed.{' '}
          {hints.expiry} Say only the value. Tap Stop after speaking.
        </p>
      </details>
    </div>
  );
}
