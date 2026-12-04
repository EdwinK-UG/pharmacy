import { useEffect, useState } from 'react';
import { StatusDot } from '../ui/Shell.js';
import { describeSyncStatus, useSyncStatus } from './service.js';

/** The header dot: "Synced 10 s ago", "Offline, 12 changes waiting", "Sync stopped: …". */
export function SyncChip({ onOpen }: { onOpen: () => void }) {
  const s = useSyncStatus();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);
  if (s.state === 'off') return null;
  const d = describeSyncStatus(s, now);
  const tone = d.tone === 'bad' ? 'expired' : d.tone === 'off' ? 'neutral' : d.tone;
  return (
    <StatusDot
      tone={tone}
      pulse={s.state === 'syncing' || d.tone === 'bad'}
      testId="sync-chip"
      label={d.label}
      onClick={onOpen}
    />
  );
}
