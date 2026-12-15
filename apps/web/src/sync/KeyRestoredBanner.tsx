/**
 * Someone set a new password straight after a backup was restored on a till (ADR-035). Every till
 * accepts it, so every owner sees this on every screen until they mark it seen on that till.
 */
import { useEffect, useState } from 'react';
import { useAuth } from '../auth/context.js';
import { Banner, Button } from '../ui/components.js';
import {
  markSeen,
  unseenKeyRestoredNotices,
  type KeyRestoredNotice as Notice,
} from './key-restored.js';
import { useSyncStatus } from './service.js';

export function KeyRestoredNotice({
  text,
  more,
  onSeen,
}: {
  text: string;
  more: number;
  onSeen: () => void;
}) {
  return (
    <Banner tone="expired" data-testid="key-restored-banner">
      <span>
        {text}
        {more > 0 ? ` (${String(more)} more like this under Devices & sync.)` : ''}
      </span>
      <Button size="sm" className="ml-2" data-testid="key-restored-seen" onClick={onSeen}>
        Seen
      </Button>
    </Banner>
  );
}

export function KeyRestoredBanner() {
  const { user } = useAuth();
  const sync = useSyncStatus();
  const [notices, setNotices] = useState<Notice[]>([]);
  const owner = user?.role === 'owner';
  useEffect(() => {
    if (!owner) return;
    let live = true;
    void unseenKeyRestoredNotices()
      .then((n) => {
        if (live) setNotices(n);
      })
      .catch(() => {
        // Read again after the next sync round.
      });
    return () => {
      live = false;
    };
    // Read again when sync brought or showed something new, and for each person signing in.
  }, [owner, user?.id, sync.lastSyncedAt, sync.replaying]);
  const first = notices[0];
  if (!owner || !first) return null;
  return (
    <KeyRestoredNotice
      text={first.text}
      more={notices.length - 1}
      onSeen={() => {
        markSeen(notices.map((n) => n.id));
        setNotices([]);
      }}
    />
  );
}
