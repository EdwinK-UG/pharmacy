import { useEffect, useState } from 'react';
import { Banner, Button } from '../ui/components.js';
import {
  candidatesFor,
  confirmedMatches,
  preselected,
  type ConfirmedMatch,
  type MatchCandidate,
  type MatchProduct,
} from './rx-match.js';
import type { RxCartRequest } from './rx-form.js';

type Decision = 'open' | 'use' | 'skip';

interface LineState {
  cands: MatchCandidate[] | null;
  picked: string | null;
  unit: string;
  decision: Decision;
}

/**
 * "Add items to cart" (PT1 part B, ADR-024 section 10): each prescription line is matched to a
 * product by the pharmacist. The search only suggests; a candidate is preselected only when its
 * strength and form equal the line's, the unit is chosen (never assumed to be the smallest), and
 * nothing reaches the cart until every line is confirmed or skipped.
 */
export function RxMatchStep({
  requests,
  search,
  products,
  onConfirm,
  onBack,
}: {
  requests: readonly RxCartRequest[];
  search: (query: string, limit: number) => Promise<ReadonlyArray<{ productId: string }>>;
  products: ReadonlyMap<string, MatchProduct>;
  onConfirm: (matches: ConfirmedMatch[]) => void;
  onBack: () => void;
}) {
  const [lines, setLines] = useState<LineState[]>(() =>
    requests.map(() => ({ cands: null, picked: null, unit: '', decision: 'open' })),
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      const next: LineState[] = [];
      for (const r of requests) {
        let found: ReadonlyArray<{ productId: string }> = [];
        try {
          found = await search(r.query, 8);
        } catch {
          found = [];
        }
        const cands = candidatesFor(r, found, products, 5);
        const pre = preselected(cands);
        next.push({
          cands,
          picked: pre?.productId ?? null,
          unit: pre?.unitLevel ?? '',
          decision: 'open',
        });
      }
      if (alive) setLines(next);
    })();
    return () => {
      alive = false;
    };
  }, [requests, search, products]);

  const patch = (i: number, p: Partial<LineState>) =>
    setLines((all) => all.map((l, idx) => (idx === i ? { ...l, ...p } : l)));

  const decided = lines.every((l) => l.decision !== 'open');
  const matches = confirmedMatches(
    requests.map((r, i) => {
      const l = lines[i];
      return {
        lineNo: r.lineNo,
        qty: r.qty,
        label: r.label,
        state:
          l?.decision === 'use' && l.picked
            ? { kind: 'chosen' as const, productId: l.picked, unitLevel: l.unit || null }
            : l?.decision === 'skip'
              ? { kind: 'skipped' as const }
              : { kind: 'pending' as const },
      };
    }),
  );

  return (
    <div className="space-y-3" data-testid="rx-match">
      <h4 className="font-semibold">Match each medicine to a product</h4>
      <Banner tone="brand">
        Check the strength and form of each suggestion against the prescription, choose the unit
        (tablet, strip, box…), then confirm or skip the line. Nothing is added to the cart until
        every line is decided.
      </Banner>
      {requests.map((r, i) => {
        const l = lines[i];
        if (!l) return null;
        return (
          <fieldset
            key={r.lineNo}
            className="space-y-2 rounded border p-3"
            data-testid={`rx-match-line-${String(i)}`}
            data-decision={l.decision}
          >
            <legend className="px-1 text-sm font-semibold">
              {r.label} × {r.qty}
              {r.form ? ` (${r.form})` : ''}
            </legend>
            {l.cands === null && <p className="text-xs text-fg-3">Looking in your products…</p>}
            {l.cands?.length === 0 && (
              <p className="text-sm" data-testid={`rx-match-none-${String(i)}`}>
                Nothing in your products looks like this. Skip it and add it by hand.
              </p>
            )}
            {l.cands?.map((c) => (
              <label key={c.productId} className="flex flex-wrap items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={`rx-match-${String(i)}`}
                  data-testid={`rx-match-${String(i)}-${c.productId}`}
                  checked={l.picked === c.productId}
                  disabled={l.decision !== 'open'}
                  onChange={() => patch(i, { picked: c.productId, unit: c.unitLevel ?? '' })}
                />
                <span className="font-medium">{c.label}</span>
                <span>
                  {c.strength} · {c.form || 'form not set'}
                </span>
                <span className="text-xs text-fg-3">units: {c.unitNames.join(', ')}</span>
                {c.exact ? (
                  <span className="text-xs text-[var(--st-ok-ink,inherit)]">
                    same strength and form
                  </span>
                ) : (
                  <span className="text-xs text-[var(--st-low-ink)]">
                    different strength or form: check
                  </span>
                )}
              </label>
            ))}
            {l.picked && (
              <label className="flex items-center gap-2 text-sm">
                Unit
                <select
                  className="ds-input"
                  data-testid={`rx-match-unit-${String(i)}`}
                  value={l.unit}
                  disabled={l.decision !== 'open'}
                  onChange={(e) => patch(i, { unit: e.target.value })}
                >
                  <option value="">Choose a unit</option>
                  {(products.get(l.picked)?.units ?? []).map((u) => (
                    <option key={u.level} value={u.level}>
                      {u.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={l.decision === 'use' ? 'primary' : 'secondary'}
                data-testid={`rx-match-use-${String(i)}`}
                disabled={!l.picked || !l.unit}
                onClick={() => patch(i, { decision: 'use' })}
              >
                {l.decision === 'use' ? 'Confirmed' : 'Use this'}
              </Button>
              <Button
                size="sm"
                data-testid={`rx-match-skip-${String(i)}`}
                onClick={() => patch(i, { decision: 'skip' })}
              >
                {l.decision === 'skip' ? 'Skipped' : 'Skip this line'}
              </Button>
              {l.decision !== 'open' && (
                <Button size="sm" variant="ghost" onClick={() => patch(i, { decision: 'open' })}>
                  Change
                </Button>
              )}
            </div>
          </fieldset>
        );
      })}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          data-testid="rx-match-add"
          disabled={!decided || matches.length === 0}
          onClick={() => onConfirm(matches)}
        >
          Add confirmed items to cart
        </Button>
        <Button onClick={onBack}>Back</Button>
      </div>
    </div>
  );
}
