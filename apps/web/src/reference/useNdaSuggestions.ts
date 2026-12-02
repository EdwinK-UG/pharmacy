import {
  looksLikeConsumable,
  searchNonDrug,
  type NdaEntry,
  type NonDrugItem,
} from '@dawa/core/reference';
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  loadNdaDictionary,
  ndaStatus,
  searchNda,
  subscribeNda,
  type NdaStatus,
} from './nda-client.js';

/** One suggestion, and where it comes from (the screen says so). */
export type RefSuggestion =
  | { source: 'nda'; entry: NdaEntry }
  | { source: 'non_drug'; item: NonDrugItem };

/**
 * Suggestions from the NDA dictionary for what is being typed. `active` is true while the field
 * is in use (focused): the dictionary starts loading then, not before. A failed or slow load only
 * means no suggestions; the form keeps working by hand.
 */
export function useNdaSuggestions(
  query: string,
  active: boolean,
  limit = 8,
): { results: RefSuggestion[]; status: NdaStatus } {
  const status = useSyncExternalStore(subscribeNda, ndaStatus, ndaStatus);
  const [results, setResults] = useState<RefSuggestion[]>([]);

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
      const common = searchNonDrug(query, 4).map((h) => ({
        source: 'non_drug' as const,
        item: h.item,
      }));
      // A line that is plainly a consumable is never matched to a drug (the same rule as the invoice reader's).
      if (looksLikeConsumable(query)) {
        setResults(common);
        return;
      }
      searchNda(query, limit).then(
        (r) => {
          if (alive) {
            setResults(
              [...r.map((entry) => ({ source: 'nda' as const, entry })), ...common].slice(0, limit),
            );
          }
        },
        () => {
          if (alive) setResults(common);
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
