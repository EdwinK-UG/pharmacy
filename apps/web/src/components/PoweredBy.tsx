import { attributionVisible, useLicenceStatus } from '../licence/store.js';

/**
 * "Powered by DawaTill · dawatill.app". Every client build is branded for its pharmacy and says it
 * is powered by DawaTill by default. Only a licence the vendor deliberately issued with
 * `showAttribution: false` hides it (Q14); no licence, test and demo builds always show it.
 */
export function PoweredBy({
  className = '',
  testId = 'powered-by',
}: {
  className?: string;
  testId?: string;
}) {
  const status = useLicenceStatus();
  if (!attributionVisible(status, __DAWA_TEST_MODE__)) return null;
  return (
    <p data-testid={testId} className={`text-center text-xs text-fg-3 ${className}`}>
      Powered by DawaTill &middot; dawatill.app
    </p>
  );
}
