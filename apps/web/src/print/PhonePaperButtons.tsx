import { useEffect, useRef, useState } from 'react';
import { sendPaper, type Paper } from './phone-documents.js';

const button =
  'min-h-11 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium disabled:opacity-50';

/** Print and Share as PDF for an A4 document in the Android phone app. A secret is never shared. */
export function PhonePaperButtons({
  name,
  paper,
  secret = false,
  testId,
  printLabel = 'Print',
}: {
  name: string;
  paper: () => Paper | null;
  secret?: boolean;
  testId: string;
  printLabel?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const go = async (action: 'print' | 'share') => {
    const source = paper();
    if (!source) return;
    setBusy(true);
    setProblem(null);
    try {
      await sendPaper(action, name, source, { secret, still: () => open.current });
    } catch {
      setProblem(
        action === 'print'
          ? 'Could not open printing. Try again.'
          : 'Could not share it. Try again.',
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="flex flex-wrap items-center gap-2 print:hidden">
      <button
        type="button"
        data-testid={`${testId}-print`}
        disabled={busy}
        onClick={() => void go('print')}
        className={button}
      >
        {printLabel}
      </button>
      {!secret && (
        <button
          type="button"
          data-testid={`${testId}-share`}
          disabled={busy}
          onClick={() => void go('share')}
          className={button}
        >
          Share as PDF
        </button>
      )}
      {(busy || problem) && (
        <span role={problem ? 'alert' : 'status'} className="text-xs">
          {problem ?? 'Preparing…'}
        </span>
      )}
    </span>
  );
}
