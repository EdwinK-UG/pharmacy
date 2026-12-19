import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { LedgerOpenError } from './LedgerOpenError.js';

it('shows private-window guidance and preserves the storage error as smaller details', () => {
  const error = 'The operation failed for an unknown transient reason (e.g. out of memory)';
  const html = renderToStaticMarkup(<LedgerOpenError detail={error} />).replaceAll('&#x27;', "'");
  expect(html).toContain('role="alert"');
  expect(html).toContain(
    "DawaTill could not store data in this window. Private or Incognito windows can't keep the pharmacy's data. Open DawaTill in a normal window.",
  );
  expect(html).toContain(`<p class="text-xs text-fg-3">${error}</p>`);
});

it('another DawaTill already has the data open: says so plainly, with a Try again button (PR #169 review)', () => {
  const error =
    'DawaTill is already open on this computer. Use the window that is already open, or close it first.';
  const html = renderToStaticMarkup(<LedgerOpenError detail={error} />).replaceAll('&#x27;', "'");
  expect(html).toContain('role="alert"');
  expect(html).toContain(error);
  expect(html).not.toContain('Incognito');
  expect(html).toContain('data-testid="ledger-open-retry"');
  expect(html).toContain('Try again');
});
