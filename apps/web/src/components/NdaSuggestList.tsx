import {
  describePack,
  ndaEntryDetail,
  ndaEntryLabel,
  type NdaEntry,
} from '@dawa/core/nda-dictionary';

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
  results: readonly NdaEntry[];
  highlighted: number;
  onPick: (entry: NdaEntry) => void;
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
        From the NDA register (offline). Pick one to fill the form.
      </li>
      {results.map((e, i) => (
        <li
          key={e.nda}
          role="option"
          aria-selected={i === highlighted}
          data-testid="nda-suggestion"
          data-nda={e.nda}
          onMouseEnter={() => onHover(i)}
          // mousedown, not click: the field must not lose focus (and close the list) first.
          onMouseDown={(ev) => {
            ev.preventDefault();
            onPick(e);
          }}
          className={`cursor-pointer px-3 py-1.5 ${i === highlighted ? 'bg-slate-100' : ''}`}
        >
          <div className="font-medium text-slate-900">{ndaEntryLabel(e)}</div>
          <div className="text-xs text-slate-600">
            {ndaEntryDetail(e)}
            {e.packs[0] ? ` · ${describePack(e.packs[0])}` : ''}
          </div>
        </li>
      ))}
    </ul>
  );
}
