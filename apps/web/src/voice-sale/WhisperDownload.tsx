import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/components.js';
import { downloadModel, MODEL_BYTES } from './whisper-cache.js';

const size = Math.round(MODEL_BYTES / 1e6);

export default function WhisperDownload({
  onChanged,
  repair,
}: {
  onChanged: () => void;
  repair: boolean;
}) {
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<number>();
  const [failed, setFailed] = useState(false);
  useEffect(() => () => active.current?.abort(), []);

  const download = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setFailed(false);
    setProgress(0);
    try {
      await downloadModel(
        (bytes) => setProgress(Math.floor(bytes / 1e6)),
        controller.signal,
        repair,
      );
      if (!controller.signal.aborted) onChanged();
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setProgress(undefined);
    }
  };

  return (
    <div className="space-y-2">
      <Button variant="tonal" disabled={progress !== undefined} onClick={() => void download()}>
        {repair ? 'Reinstall' : 'Download'} Whisper speech model (about {size} MB)
      </Button>
      {progress !== undefined && (
        <div role="status">
          <progress className="w-full" aria-label="Whisper download" max={size} value={progress} />
          {progress} of {size} MB
        </div>
      )}
      {failed && (
        <p role="alert">Download failed. Check your connection and free space, then try again.</p>
      )}
    </div>
  );
}
