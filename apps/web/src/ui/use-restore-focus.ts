import { useEffect, useState, type RefObject } from 'react';

/**
 * For a dialog that is not the shared `Modal`: remember the element that had focus when it opened
 * (read once, during the first render) and give focus back to it when the dialog closes, unless a
 * caller has put focus somewhere else on purpose.
 */
export function useRestoreFocus(dialog: RefObject<HTMLElement | null>): void {
  const [opener] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  useEffect(() => {
    const node = dialog.current;
    return () => {
      const active = document.activeElement;
      const lost = !active || active === document.body || (node?.contains(active) ?? false);
      if (opener?.isConnected && lost) opener.focus({ preventScroll: true });
    };
  }, [opener, dialog]);
}
