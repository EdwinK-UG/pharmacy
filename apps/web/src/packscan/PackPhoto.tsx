import { useRef } from 'react';
import { ReadingToggle } from '../reading/ReadingToggle.js';
import { PhoneLinkButton } from '../phone-link/PhoneLinkButton.js';
import { Button } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { confidenceBand, type DateSuggestion, type OcrLine } from './pack-extract.js';
import type { ProductSuggestion } from './pack-product.js';
import type { PackPhotoState } from './use-pack-photo.js';

/**
 * "Read batch & expiry from a photo": the clerk snaps the side of the pack where they are printed;
 * the offline OCR reads it on this device; the suggestions are shown with how sure it is, and
 * NOTHING is filled in or saved until the clerk taps one. With cloud reading the photo is sent to the DawaTill cloud reader (not stored); offline reading never sends it.
 */

const BAND_TEXT = { high: 'sure', medium: 'check it', low: 'check this' } as const;

export function PackPhotoButton({
  onFile,
  busy,
  testId = 'pp',
  label = 'Read batch & expiry from a photo',
  reading = 'full',
  onUsePhone,
}: {
  onFile: (file: File) => void;
  busy: boolean;
  testId?: string;
  label?: string;
  /** The reading choice beside the button: the full control, only its status, or none. */
  reading?: 'full' | 'chip' | 'none';
  /** Offers to send a pack photo from a phone and prepares this screen to receive it. */
  onUsePhone?: () => void;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  const onChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) onFile(f);
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        data-testid={`${testId}-camera`}
        disabled={busy}
        onClick={() => camera.current?.click()}
      >
        <Icon name="camera" /> {busy ? 'Reading the photo…' : label}
      </Button>
      <button
        type="button"
        className="text-xs text-fg-3 underline"
        data-testid={`${testId}-choose`}
        disabled={busy}
        onClick={() => pick.current?.click()}
      >
        or choose a picture file
      </button>
      {onUsePhone && (
        <PhoneLinkButton
          size="sm"
          label="Send pack photo from phone"
          testId={`${testId}-phone`}
          onOpen={onUsePhone}
        />
      )}
      {reading !== 'none' && (
        <ReadingToggle testId={`${testId}-reading`} chipOnly={reading === 'chip'} />
      )}
      <input
        ref={camera}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        data-testid={`${testId}-input`}
        onChange={onChange}
      />
      <input
        ref={pick}
        type="file"
        accept="image/*"
        className="hidden"
        data-testid={`${testId}-file`}
        onChange={onChange}
      />
    </span>
  );
}

function Chip({
  testId,
  text,
  band,
  note,
  onUse,
  useLabel = 'Use',
}: {
  testId: string;
  text: string;
  band: 'high' | 'medium' | 'low';
  note?: string;
  onUse?: (() => void) | undefined;
  useLabel?: string;
}) {
  return (
    <span
      data-band={band}
      className={`inline-flex items-center gap-2 rounded-md border px-2 py-1 text-sm ${
        band === 'low' ? 'border-amber-500 bg-amber-50 text-amber-900' : 'border-hairline'
      }`}
    >
      <span className="font-mono font-semibold" data-testid={`${testId}-value`}>
        {text}
      </span>
      <span
        className={`text-[11px] ${band === 'low' ? 'font-semibold text-amber-800' : 'text-fg-3'}`}
        data-band={band}
        data-testid={`${testId}-conf`}
        title="How sure the reader is. It can misread dots and curved print: check it against the pack."
      >
        {BAND_TEXT[band]}
        {note ? ` · ${note}` : ''}
      </span>
      {onUse && (
        <Button size="sm" variant="primary" data-testid={`${testId}-use`} onClick={onUse}>
          {useLabel}
        </Button>
      )}
    </span>
  );
}

export function PackPhotoPanel({
  photo,
  onUseBatch,
  onUseExpiry,
  onPickProduct,
  testId = 'pp',
}: {
  photo: PackPhotoState;
  /** Omit while no line is open: the suggestions are then only shown. */
  onUseBatch?: (value: string) => void;
  onUseExpiry?: (label: string) => void;
  onPickProduct?: (s: ProductSuggestion) => void;
  testId?: string;
}) {
  if (photo.error)
    return (
      <p className="mt-2 text-xs text-warn" role="alert" data-testid={`${testId}-error`}>
        {photo.error}
      </p>
    );
  const r = photo.reading;
  if (!r) return null;
  const { batch, expiry, mfg } = r.fields;
  const nothing = batch.length === 0 && expiry.length === 0 && photo.products.length === 0;
  const dateNote = (d: DateSuggestion): string | undefined =>
    d.source === 'code_text'
      ? 'from the 2D code'
      : d.source === 'unlabelled'
        ? 'date found, label unclear'
        : undefined;
  return (
    <div
      className="mt-2 rounded-lg border border-hairline p-3 text-sm"
      data-testid={`${testId}-panel`}
    >
      {r.fellBack && (
        <p className="mb-2 text-xs text-amber-800" data-testid={`${testId}-fellback`}>
          {r.fellBack}
        </p>
      )}
      <p className="mb-2 text-xs text-fg-3" data-testid={`${testId}-source`}>
        {r.source === 'cloud'
          ? 'Read by the cloud reader. Nothing is filled in until you tap Use.'
          : r.source === 'code'
            ? "Read from the pack's 2D code. Nothing is filled in until you tap Use."
            : 'Read from the photo on this device. Nothing is filled in until you tap Use.'}
      </p>
      {(r.notes ?? []).map((n) => (
        <p
          key={n}
          className="mb-2 text-xs font-semibold text-amber-800"
          data-testid={`${testId}-note`}
        >
          {n}
        </p>
      ))}
      {nothing && (
        <p data-testid={`${testId}-nothing`}>
          Nothing readable. Try again closer, straight on, with the printing lit evenly, or type it
          from the pack.
        </p>
      )}
      {batch.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="w-16 text-xs text-fg-3">Batch</span>
          {batch.map((b, i) => (
            <Chip
              key={b.value}
              testId={`${testId}-batch-${String(i)}`}
              text={b.value}
              band={confidenceBand(b.confidence)}
              note={
                b.source === 'code_text'
                  ? 'from the 2D code'
                  : b.source === 'unlabelled'
                    ? 'no label found'
                    : undefined
              }
              onUse={onUseBatch ? () => onUseBatch(b.value) : undefined}
            />
          ))}
        </div>
      )}
      {expiry.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="w-16 text-xs text-fg-3">Expiry</span>
          {expiry.map((d, i) => (
            <Chip
              key={d.iso}
              testId={`${testId}-expiry-${String(i)}`}
              text={d.label}
              band={confidenceBand(d.confidence)}
              note={dateNote(d)}
              onUse={onUseExpiry ? () => onUseExpiry(d.label) : undefined}
              useLabel={d.source === 'unlabelled' ? "It's the expiry" : 'Use'}
            />
          ))}
        </div>
      )}
      {mfg.length > 0 && (
        <p className="mb-2 text-xs text-fg-3" data-testid={`${testId}-mfg`}>
          Made: {mfg.map((d) => d.label).join(', ')} (never used as the expiry)
        </p>
      )}
      {photo.products.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-16 text-xs text-fg-3">Item?</span>
          {photo.products.map((p, i) => (
            <Chip
              key={`${p.kind}:${p.id}`}
              testId={`${testId}-product-${String(i)}`}
              text={`${p.brand}${p.strengthText ? ` ${p.strengthText}` : ''}`}
              band={confidenceBand(p.score)}
              note={p.kind === 'nda' ? 'NDA register' : 'your catalogue'}
              onUse={onPickProduct ? () => onPickProduct(p) : undefined}
            />
          ))}
        </div>
      )}
      <details className="mt-2 text-xs text-fg-3">
        <summary>Text the reader saw</summary>
        <pre className="whitespace-pre-wrap" data-testid={`${testId}-lines`}>
          {linesText(r.lines)}
        </pre>
      </details>
    </div>
  );
}

function linesText(lines: readonly OcrLine[]): string {
  return lines.map((l) => l.text).join('\n');
}
