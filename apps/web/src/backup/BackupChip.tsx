import { useEffect, useState } from 'react';
import { readBackupSettings, readLastBackups } from './actions.js';
import { ago } from './format.js';
import { useBackupStatus } from './status.js';
import { Pill } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';

/** "Last backup" in the header, always visible; red when overdue (the alert says it in words). */
export function BackupChip({ onOpen, refreshKey }: { onOpen: () => void; refreshKey: number }) {
  const status = useBackupStatus();
  const [label, setLabel] = useState<{ text: string; overdue: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    const run = async () => {
      try {
        const [last, settings] = await Promise.all([readLastBackups(), readBackupSettings()]);
        const newest = [last.file?.at, last.gdrive?.at]
          .filter((x): x is string => !!x)
          .sort()
          .pop();
        const overdue =
          !newest || Date.now() - Date.parse(newest) > settings.overdueAfterHours * 3_600_000;
        if (alive) {
          setLabel({ text: newest ? `Backup ${ago(newest)}` : 'No backup yet', overdue });
        }
      } catch {
        // The ledger is not open yet; the next tick shows it.
      }
    };
    void run();
    const id = window.setInterval(() => void run(), 60_000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [refreshKey, status.changed]);

  if (!label) return null;
  return (
    <Pill
      as="button"
      tone={label.overdue ? 'solid-alert' : 'stock'}
      dot={!label.overdue}
      data-testid="backup-chip"
      data-overdue={label.overdue ? 'true' : 'false'}
      // `bg-red-600` is the long-standing marker for "overdue" (e2e/backup.spec.ts reads it); the
      // pill's own gradient (ds.css) is what is painted.
      className={label.overdue ? 'bg-red-600' : undefined}
      onClick={onOpen}
    >
      <Icon name="cloud" size={14} />
      {label.text}
    </Pill>
  );
}
