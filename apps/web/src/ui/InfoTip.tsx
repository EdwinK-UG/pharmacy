import type { ReactNode } from 'react';
import { PopoverButton } from './Popover.js';

/**
 * Explanatory text behind a small "?" next to a page title, instead of a paragraph that is always on
 * screen. It opens on tap or click and closes on Escape or an outside click. The words are the same
 * ones the paragraph used to show.
 */
export function InfoTip({
  children,
  label = 'About this screen',
  testId,
}: {
  children: ReactNode;
  label?: string;
  testId?: string;
}) {
  return (
    <PopoverButton icon="help" label={label} align="left" {...(testId ? { testId } : {})}>
      <p className="max-w-xs p-1 text-sm text-fg-2">{children}</p>
    </PopoverButton>
  );
}
