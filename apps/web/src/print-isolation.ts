import { useEffect } from 'react';

/**
 * While a component that is meant for paper is on screen (the recovery key sheet, a wholesale
 * invoice or delivery note), `<html>` carries `print-isolate`, and the print rule in index.css puts
 * only that component's `.print-target` element on the page. When none is on screen the rule does
 * nothing, so every other screen prints as it is (review R4-M2: the old, unscoped rule blanked the
 * invoice). Receipts and labels print through their own iframe document and are not affected.
 *
 * Tied to mounting, not to `beforeprint`: Ctrl+P and the browser's own Print menu behave the same
 * as the Print button.
 */
let mounted = 0;

export function usePrintIsolation(): void {
  useEffect(() => {
    mounted += 1;
    document.documentElement.classList.add('print-isolate');
    return () => {
      mounted -= 1;
      if (mounted === 0) document.documentElement.classList.remove('print-isolate');
    };
  }, []);
}
