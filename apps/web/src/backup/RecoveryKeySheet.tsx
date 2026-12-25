import { renderSVG } from 'uqr';
import { useRef, useState } from 'react';
import { usePrintIsolation } from '../print-isolation.js';
import { PhonePaperButtons } from '../print/PhonePaperButtons.js';
import { LOSS_WARNING } from './wording.js';
import { isAndroidShell } from '../android-shell.js';

/**
 * The recovery key, shown once, to print and keep somewhere safe: 24 words and the same text as a
 * QR code. Printing uses the browser's print dialog with only this sheet on the page (index.css,
 * usePrintIsolation): not the warning, the buttons or the app around it.
 */
export function RecoveryKeySheet({
  words,
  qrText,
  rkid,
  pharmacyName,
  onConfirmed,
}: {
  words: readonly string[];
  qrText: string;
  rkid: string;
  pharmacyName: string;
  onConfirmed: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  usePrintIsolation();
  const svg = renderSVG(qrText, { ecc: 'M', border: 2 });
  return (
    <div className="space-y-4" data-testid="recovery-key-step">
      <div
        role="alert"
        className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-900"
        data-testid="loss-warning"
      >
        {LOSS_WARNING}
      </div>
      <div
        ref={sheet}
        className="recovery-sheet print-target rounded-xl border-2 border-slate-800 bg-white p-4"
        data-testid="recovery-sheet"
      >
        <h3 className="text-base font-bold">Recovery key for {pharmacyName}</h3>
        <p className="text-xs text-slate-600">
          Keep this sheet somewhere safe, away from this computer (a locked drawer, a safe). Anyone
          who has it and your backup file can read your data. Key id: <strong>{rkid}</strong>
        </p>
        <ol
          className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 font-mono text-sm sm:grid-cols-3"
          data-testid="recovery-words"
        >
          {words.map((w, i) => (
            <li key={`${String(i)}-${w}`}>
              <span className="inline-block w-6 text-right text-slate-500">{i + 1}.</span> {w}
            </li>
          ))}
        </ol>
        <div className="mt-4 flex items-center gap-4">
          <div
            className="h-36 w-36 shrink-0"
            aria-label="Recovery key as a QR code"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
          <p className="text-xs text-slate-600">
            The QR code holds the same 24 words. Scan it with a phone and paste the text into the
            restore screen, or type the words.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {/* Android phone app: Android's own print screen. The key is never offered for sharing. */}
        {isAndroidShell() ? (
          <PhonePaperButtons
            name="Recovery key"
            paper={() => (sheet.current ? { element: sheet.current } : null)}
            secret
            testId="recovery"
            printLabel="Print this sheet"
          />
        ) : (
          <button
            type="button"
            data-testid="recovery-print"
            onClick={() => window.print()}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium"
          >
            Print this sheet
          </button>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="recovery-saved"
            checked={saved}
            onChange={(e) => setSaved(e.target.checked)}
          />
          I have printed or written down all 24 words and put them somewhere safe
        </label>
        <button
          type="button"
          data-testid="recovery-continue"
          disabled={!saved}
          onClick={onConfirmed}
          className="rounded-lg bg-teal-700 px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
        >
          Continue
        </button>
      </div>
    </div>
  );
}
