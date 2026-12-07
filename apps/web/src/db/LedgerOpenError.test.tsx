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
