import { PRODUCT_KIND_LABELS } from '@dawa/core';
import {
  describePack,
  NDA_SOURCE_LABELS,
  ndaEntryDetail,
  ndaEntryLabel,
} from '@dawa/core/nda-dictionary';
import type { RefSuggestion } from '../reference/useNdaSuggestions.js';

/**
 * The drop-down of NDA register matches under a product-name field. Picking one only FILLS the
 * form (the person still checks every field and sets the price): it creates nothing by itself.
 */
export function NdaSuggestList({
  results,
  highlighted,
  onPick,
  onHover,
}: {
  results: readonly RefSuggestion[];
  highlighted: number;
  onPick: (s: RefSuggestion) => void;
  onHover: (index: number) => void;
}) {
  if (results.length === 0) return null;
  return (
    <ul
      role="listbox"
      aria-label="Matches in the NDA register"
      data-testid="nda-suggestions"
      className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-auto rounded-lg border border-slate-200 bg-white text-sm shadow-lg"
    >
      <li
        className="px-3 pt-2 text-[11px] uppercase tracking-wide text-slate-500"
        aria-hidden="true"
      >
        Offline suggestions. Pick one to fill the form.
      </li>
      {results.map((r, i) => (
        <li
          key={r.source === 'nda' ? r.entry.nda : r.item.id}
          role="option"
          aria-selected={i === highlighted}
          data-testid={r.source === 'nda' ? 'nda-suggestion' : 'non-drug-suggestion'}
          {...(r.source === 'nda' ? { 'data-nda': r.entry.nda } : { 'data-item': r.item.id })}
          onMouseEnter={() => onHover(i)}
          // mousedown, not click: the field must not lose focus (and close the list) first.
          onMouseDown={(ev) => {
            ev.preventDefault();
            onPick(r);
          }}
          className={`flex cursor-pointer items-start justify-between gap-3 px-3 py-1.5 ${i === highlighted ? 'bg-slate-100' : ''}`}
        >
          {r.source === 'nda' ? (
            <>
              <span>
                <span className="block font-medium text-slate-900">{ndaEntryLabel(r.entry)}</span>
                <span className="block text-xs text-slate-600">
                  {ndaEntryDetail(r.entry)}
                  {r.entry.packs[0] ? ` · ${describePack(r.entry.packs[0])}` : ''}
                </span>
                {!r.entry.inCurrentRegister && (
                  <span data-testid="nda-not-current" className="block text-[11px] text-amber-800">
                    Not in the current NDA register. You may still hold stock of it.
                  </span>
                )}
              </span>
              <span className="shrink-0 rounded bg-sky-50 px-1.5 text-[11px] text-sky-800">
                {NDA_SOURCE_LABELS[r.entry.source]}
              </span>
            </>
          ) : (
            <>
              <span>
                <span className="block font-medium text-slate-900">{r.item.name}</span>
                <span className="block text-xs text-slate-600">
                  {PRODUCT_KIND_LABELS[r.item.kind]} · sold by the {r.item.units.join(' / ')}
                </span>
              </span>
              <span className="shrink-0 rounded bg-emerald-50 px-1.5 text-[11px] text-emerald-800">
                Common non-drug item
              </span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
