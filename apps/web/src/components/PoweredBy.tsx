/**
 * "Powered by DawaTill · dawatill.app". Every client build is branded for its pharmacy, and every
 * one says it is powered by DawaTill. It is not a setting and not a licence option: it is always shown.
 */
export function PoweredBy({
  className = '',
  testId = 'powered-by',
}: {
  className?: string;
  testId?: string;
}) {
  return (
    <p data-testid={testId} className={`text-center text-xs text-fg-3 ${className}`}>
      Powered by DawaTill &middot; dawatill.app
    </p>
  );
}
