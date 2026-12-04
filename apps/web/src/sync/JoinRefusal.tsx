import { useState } from 'react';
import { Banner, Button } from '../ui/components.js';
import { clearJoinRefusal, joinRefusal, requestEraseAndJoin } from './sync-key.js';

/**
 * Why a join code was not followed on this device (ADR-025 §6, #88), with "Erase this device and
 * join" only when it holds nothing but set-up data. Shown until dismissed.
 */
export function JoinRefusalBanner() {
  const [refusal, setRefusal] = useState(() => joinRefusal());
  const [confirming, setConfirming] = useState(false);
  if (!refusal) return null;
  const dismiss = () => {
    clearJoinRefusal();
    setRefusal(null);
  };
  return (
    // Above everything (the sign-in screen included): it explains what just did not happen.
    <div
      className="fixed inset-x-0 top-0 z-[70] mx-auto max-w-3xl p-3"
      data-testid="join-refused"
      role="alert"
    >
      <Banner tone="low">
        <p>{refusal.message}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {refusal.canErase && refusal.join && !confirming && (
            <Button size="sm" variant="secondary" onClick={() => setConfirming(true)}>
              Erase this device and join
            </Button>
          )}
          {confirming && refusal.join && (
            <>
              <span className="text-sm">
                Everything on this device is deleted, then it joins{' '}
                {refusal.join.pharmacy || 'the pharmacy'} and downloads its data.
              </span>
              <Button
                size="sm"
                variant="danger"
                data-testid="join-erase-confirm"
                onClick={() => {
                  if (!refusal.join) return;
                  requestEraseAndJoin(refusal.join);
                  clearJoinRefusal();
                  window.location.reload();
                }}
              >
                Yes, erase this device
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" data-testid="join-refused-ok" onClick={dismiss}>
            OK
          </Button>
        </div>
      </Banner>
    </div>
  );
}
