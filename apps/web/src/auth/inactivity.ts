/** True when the till has been idle for at least `minutes` (PLAN §13: lock after N minutes). */
export function isIdleTooLong(lastActivityMs: number, nowMs: number, minutes: number): boolean {
  if (!Number.isFinite(minutes) || minutes <= 0) return false;
  return nowMs - lastActivityMs >= minutes * 60_000;
}
