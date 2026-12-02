import type { NdaEntry } from '@dawa/core/nda-dictionary';
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  loadNdaDictionary,
  ndaStatus,
  searchNda,
  subscribeNda,
  type NdaStatus,
} from './nda-client.js';

/**
 * Suggestions from the NDA dictionary for what is being typed. `active` is true while the field
 * is in use (focused): the dictionary starts loading then, not before. A failed or slow load only
 * means no suggestions; the form keeps working by hand.
 */
export function useNdaSuggestions(
  query: string,
  active: boolean,
  limit = 8,
): { results: NdaEntry[]; status: NdaStatus } {
  const status = useSyncExternalStore(subscribeNda, ndaStatus, ndaStatus);
  const [results, setResults] = useState<NdaEntry[]>([]);

  useEffect(() => {
    if (active) void loadNdaDictionary().catch(() => undefined);
  }, [active]);

  useEffect(() => {
    let alive = true;
    if (!active || query.trim().length < 2) {
      setResults([]);
      return;
    }
    const id = window.setTimeout(() => {
      searchNda(query, limit).then(
        (r) => {
          if (alive) setResults(r);
        },
        () => {
          if (alive) setResults([]);
        },
      );
    }, 60);
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [query, active, limit]);

  return { results, status };
}
