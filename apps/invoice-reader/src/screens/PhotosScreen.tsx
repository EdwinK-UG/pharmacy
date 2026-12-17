import { useEffect, useMemo, type ChangeEvent } from 'react';
import { INVOICE_READER_CONFIG } from '../config.js';

export interface ActivePrompt {
  kind: 'offline' | 'upgrade' | 'firstUse';
  detail?: string;
  resolve: (choice: 'continue' | 'offline' | 'cancel') => void;
}

interface PhotosScreenProps {
  files: readonly File[];
  busy: boolean;
  progress: string | null;
  error: string | null;
  prompt: ActivePrompt | null;
  onAddFiles: (added: File[]) => void;
  onMoveFile: (index: number, delta: -1 | 1) => void;
  onRemoveFile: (index: number) => void;
  onReadInvoice: () => void;
  onBack: () => void;
}

export function PhotosScreen(props: PhotosScreenProps) {
  const {
    files,
    busy,
    progress,
    error,
    prompt,
    onAddFiles,
    onMoveFile,
    onRemoveFile,
    onReadInvoice,
    onBack,
  } = props;

  const previews = useMemo(
    () => files.map((file) => ({ file, url: URL.createObjectURL(file) })),
    [files],
  );

  useEffect(() => {
    return () => {
      for (const p of previews) URL.revokeObjectURL(p.url);
    };
  }, [previews]);

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (list.length > 0) onAddFiles(list);
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8 space-y-6">
      <div className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div>
          <button
            type="button"
            onClick={onBack}
            disabled={busy}
            className="text-xs font-medium text-slate-600 hover:text-slate-900"
          >
            ← Back to Start
          </button>
          <h1 className="mt-1 text-xl font-bold text-slate-900">Add invoice photos</h1>
          <p className="text-sm text-slate-600">
            Add one photo per page. Put pages in order before pressing Read invoice.
          </p>
        </div>
        <button
          type="button"
          onClick={onReadInvoice}
          disabled={files.length === 0 || busy}
          className="rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-teal-800 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          {busy ? 'Reading...' : 'Read invoice'}
        </button>
      </div>

      <div className="rounded-xl border-2 border-dashed border-slate-300 bg-white p-6 text-center space-y-3">
        <p className="text-sm text-slate-700">
          Choose clear photos of the supplier invoice (up to 8 pages).
        </p>
        <label className="inline-block cursor-pointer rounded-lg border border-teal-700 bg-teal-50 px-4 py-2 text-sm font-semibold text-teal-800 hover:bg-teal-100">
          Add photos
          <input
            type="file"
            accept="image/*"
            multiple
            disabled={busy}
            onChange={handleFileChange}
            className="sr-only"
          />
        </label>
      </div>

      {progress && (
        <div className="rounded-lg border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-900">
          {progress}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {prompt && (
        <div
          role="dialog"
          aria-modal="true"
          className="rounded-xl border border-amber-300 bg-amber-50 p-5 space-y-3 shadow-sm"
        >
          {prompt.kind === 'firstUse' && (
            <>
              <h2 className="text-base font-semibold text-slate-900">
                Send invoice photos to cloud reading?
              </h2>
              <p className="text-sm text-slate-700">
                Cloud reading sends a resized copy of your invoice photo to DawaTill&apos;s reader
                service to read lines faster and more accurately. The photo is not kept after
                reading.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => prompt.resolve('continue')}
                  className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
                >
                  Continue with cloud reading
                </button>
                <button
                  type="button"
                  onClick={() => prompt.resolve('offline')}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50"
                >
                  Read on this computer instead
                </button>
                <button
                  type="button"
                  onClick={() => prompt.resolve('cancel')}
                  className="rounded-lg px-3 py-2 text-sm text-slate-600 hover:text-slate-900"
                >
                  Cancel
                </button>
              </div>
            </>
          )}

          {prompt.kind === 'offline' && (
            <>
              <h2 className="text-base font-semibold text-slate-900">No internet connection</h2>
              <p className="text-sm text-slate-700">
                Cloud reading needs internet. You can read these photos on this computer right now
                instead.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => prompt.resolve('offline')}
                  className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
                >
                  Read on this computer
                </button>
                <button
                  type="button"
                  onClick={() => prompt.resolve('cancel')}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm text-slate-700"
                >
                  Cancel
                </button>
              </div>
            </>
          )}

          {prompt.kind === 'upgrade' && (
            <>
              <h2 className="text-base font-semibold text-slate-900">
                Cloud reading is part of DawaTill Plus
              </h2>
              <p className="text-sm text-slate-700">
                {prompt.detail ||
                  `To keep using cloud reading, contact ${INVOICE_READER_CONFIG.supportContact}. You can still read this invoice on this computer right now.`}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => prompt.resolve('offline')}
                  className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
                >
                  Read on this computer
                </button>
                <button
                  type="button"
                  onClick={() => prompt.resolve('cancel')}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm text-slate-700"
                >
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {previews.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {previews.map((item, idx) => (
            <div
              key={`${item.file.name}-${idx}`}
              className="rounded-xl border border-slate-200 bg-white p-3 space-y-2 shadow-sm"
            >
              <div className="flex items-center justify-between text-xs font-medium text-slate-700">
                <span>Page {idx + 1}</span>
                <span className="truncate max-w-[140px] text-slate-500">{item.file.name}</span>
              </div>
              <img
                src={item.url}
                alt={`Invoice page ${idx + 1}`}
                className="h-44 w-full rounded-lg border border-slate-100 object-contain bg-slate-50"
              />
              <div className="flex items-center justify-between gap-1 text-xs">
                <div className="flex gap-1">
                  <button
                    type="button"
                    disabled={idx === 0 || busy}
                    onClick={() => onMoveFile(idx, -1)}
                    className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
                  >
                    Move up
                  </button>
                  <button
                    type="button"
                    disabled={idx === previews.length - 1 || busy}
                    onClick={() => onMoveFile(idx, 1)}
                    className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
                  >
                    Move down
                  </button>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRemoveFile(idx)}
                  className="rounded border border-red-200 px-2 py-1 text-red-700 hover:bg-red-50 disabled:opacity-40"
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
