import { countOwedErasures, finishPendingErasures } from '@dawa/core';
import { useCallback, useEffect, useState } from 'react';
import { getAppLedger } from '../db/client.js';
import { Banner, Button } from '../ui/components.js';

/**
 * A lasting warning while any erasure is owed: a restore brought back a patient this computer had
 * erased and the erasure could not be applied yet (ADR-024 section 6). It is retried every time the
 * app starts; "Retry now" tries again at once. Shown on the Patients and Backups screens.
 */
export function OwedErasuresBanner() {
  const [owed, setOwed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const { db } = await getAppLedger();
    setOwed(await countOwedErasures(db));
  }, []);

  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [refresh]);

  if (owed === 0) return null;
  const retry = async () => {
    setBusy(true);
    setNote(null);
    try {
      const { db, bus, deviceId } = await getAppLedger();
      const r = await finishPendingErasures(db, bus, {
        tenantId: 'ten-local',
        branchId: 'br-main',
        deviceId,
        nowMs: Date.now(),
      });
      if (r.failed.length > 0) setNote(`Still not done: ${r.failed.join(', ')}.`);
      await refresh();
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Banner tone="expired" role="alert" data-testid="owed-erasures">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {String(owed)} patient{owed === 1 ? '' : 's'} erased on this computer came back with a
          backup restore and could not be erased again yet, so their details are visible. It is
          retried every time the app starts.
          {note ? ` ${note}` : ''}
        </span>
        <Button
          size="sm"
          data-testid="owed-erasures-retry"
          disabled={busy}
          onClick={() => void retry()}
        >
          Retry now
        </Button>
      </div>
    </Banner>
  );
}
