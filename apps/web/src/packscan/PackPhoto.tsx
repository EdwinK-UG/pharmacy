import { useRef } from 'react';
import { Button } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { confidenceBand, type DateSuggestion, type OcrLine } from './pack-extract.js';
import type { ProductSuggestion } from './pack-product.js';
import type { PackPhotoState } from './use-pack-photo.js';

/**
 * "Read batch & expiry from a photo": the clerk snaps the side of the pack where they are printed;
 * the offline OCR reads it on this device; the suggestions are shown with how sure it is, and
 * NOTHING is filled in or saved until the clerk taps one. The photo is never stored or sent.
 */

const BAND_TEXT = { high: 'sure', medium: 'check it', low: 'not sure' } as const;

export function PackPhotoButton({
  onFile,
  busy,
  testId = 'pp',
  label = 'Read batch & expiry from a photo',
}: {
  onFile: (file: File) => void;
  busy: boolean;
  testId?: string;
  label?: string;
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
}: {
  testId: string;
  text: string;
  band: 'high' | 'medium' | 'low';
  note?: string;
  onUse?: (() => void) | undefined;
}) {
  return (
    <span className="inline-flex items-center gap-2 rounded-md border border-hairline px-2 py-1 text-sm">
      <span className="font-mono font-semibold" data-testid={`${testId}-value`}>
        {text}
      </span>
      <span
        className="text-[11px] text-fg-3"
        data-band={band}
        data-testid={`${testId}-conf`}
        title="How sure the reader is. It can misread dots and curved print: check it against the pack."
      >
        {BAND_TEXT[band]}
        {note ? ` · ${note}` : ''}
      </span>
      {onUse && (
        <Button size="sm" variant="primary" data-testid={`${testId}-use`} onClick={onUse}>
          Use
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
    d.source === 'unlabelled' ? 'no label on the pack text' : undefined;
  return (
    <div
      className="mt-2 rounded-lg border border-hairline p-3 text-sm"
      data-testid={`${testId}-panel`}
    >
      <p className="mb-2 text-xs text-fg-3">
        Read from the photo on this device. Nothing is filled in until you tap Use.
      </p>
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
              note={b.source === 'unlabelled' ? 'no label found' : undefined}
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
