import type { VoiceSaleFlag } from '@dawa/core';
import {
  buildWorkingText,
  equivalentVoiceProducts,
  formatBaseUnitBreakdown,
  SOUND_ALIKE_STATUS,
  type VoiceMatchProduct,
} from '@dawa/core/voice-sale';
import { Button, Input, Pill } from '../ui/components.js';

import {
  canSellUnitAlone,
  conflictsWithOrder,
  displayUnit,
  rowNeedsContextTick,
  rowParsedQty,
  rowSelectedUnit,
  type ConfirmRowState,
} from './confirm-row.js';

function flagLabel(flag: VoiceSaleFlag): string {
  switch (flag) {
    case 'quantity_unclear':
      return 'Quantity or unit unclear';
    case 'no_quantity':
      return 'No quantity heard';
    case 'close_match':
      return 'Close matches found';
    case 'sound_alike':
      return 'Sound-alike — check carefully';
    case 'context_child':
      return 'Child / infant mentioned';
    case 'context_pregnant':
      return 'Pregnancy mentioned';
    case 'context_breastfeeding':
      return 'Breastfeeding mentioned';
    case 'context_elderly':
      return 'Elderly patient mentioned';
    case 'duration_without_regimen':
      return 'Duration without regimen';
    case 'fraction_not_allowed':
      return 'Whole units only';
    case 'unit_unavailable':
      return 'Unit not on this product';
    case 'non_splittable':
      return 'Cannot split pack';
    case 'rx_only':
      return 'Rx only (pharmacist approval)';
    case 'regimen_parsed':
      return 'Regimen parsed';
  }
}

function productDetail(product: VoiceMatchProduct) {
  return [
    product.genericName !== product.brandName ? product.genericName : '',
    product.strengthValue + product.strengthUnit,
    product.dosageForm,
  ]
    .filter(Boolean)
    .join(' · ');
}

function alternativeName(
  selected: VoiceMatchProduct,
  rival: VoiceMatchProduct,
  pair: string | null,
) {
  const names = pair?.toLowerCase().split(' / ') ?? [];
  if (names.includes(rival.genericName.toLowerCase())) return rival.genericName;
  if (rival.brandName !== selected.brandName) return rival.brandName;
  return [rival.brandName, rival.strengthValue + rival.strengthUnit, rival.dosageForm]
    .filter(Boolean)
    .join(' ');
}

interface VoiceSaleRowProps {
  row: ConfirmRowState;
  product: VoiceMatchProduct | null;
  problem: string | null;
  update: (change: Partial<ConfirmRowState>) => void;
  pick: (product: VoiceMatchProduct, rank: ConfirmRowState['selectedRank']) => void;
  search: (query: string, phonetic?: boolean) => void;
  remove: () => void;
}

export function VoiceSaleRow({
  row,
  product,
  problem,
  update,
  pick,
  search,
  remove,
}: VoiceSaleRowProps) {
  const { parsed, quantity, candidates, soundAlikeLabel, flags, matchKind, learned } = row.matched;
  const index = String(parsed.index);
  const unit = rowSelectedUnit(row, product);
  const qty = rowParsedQty(row);
  const total = unit && qty ? unit.baseQty * qty : null;
  const working =
    product && total && unit
      ? parsed.regimen && total === quantity.qtyBase
        ? buildWorkingText(parsed, product, quantity)
        : formatBaseUnitBreakdown(total, product.units)
      : null;
  const heardQty =
    parsed.qty && parsed.unitKind
      ? `${String(parsed.qty)} ${parsed.unitKind}${parsed.qty === 1 ? '' : parsed.unitKind === 'box' ? 'es' : 's'}`
      : parsed.qty
        ? String(parsed.qty)
        : '';
  const name = product?.brandName ?? (parsed.productPhrase || 'Medicine');
  const missing = !product && !candidates.length;
  const showSearch = missing || row.manualSearchOpen;
  const needsCheck = rowNeedsContextTick(parsed);
  const alternatives = candidates.filter((c) => c.product.id !== product?.id);
  const selected = candidates.find((c) => c.product.id === product?.id);
  // Interchangeable brands (same generic, strength and form) are never named as a rival.
  const rival =
    alternatives.find((c) => c.product.id === row.matched.rivalProductId)?.product ??
    alternatives.find((c) => product && !equivalentVoiceProducts(c.product, product))?.product;
  const similar = flags.includes('sound_alike');
  const rivalText =
    selected && rival && (similar || flags.includes('close_match'))
      ? `${similar ? 'Also sounds like' : 'Also matches'} ${alternativeName(selected.product, rival, soundAlikeLabel)}`
      : null;
  const heard = `Heard "${parsed.productPhrase}"`;
  // A misheard name or a learned pick is always shown amber, with or without a rival.
  const checkHeard = selected && similar && (matchKind === 'sounds_like' || learned);
  const advisory = !selected
    ? null
    : checkHeard
      ? [
          learned ? 'Learned from earlier choices' : null,
          matchKind === 'sounds_like' ? heard : null,
          rivalText ?? (soundAlikeLabel ? `also sounds like ${soundAlikeLabel}` : null),
        ]
          .filter(Boolean)
          .join(' · ')
      : rivalText;
  // A quiet note when the pick is a brand of the heard name or a learned brand choice.
  const quietNote =
    selected && !advisory
      ? learned
        ? 'Learned from earlier choices'
        : matchKind === 'family'
          ? heard
          : null
      : null;
  const amber = !!(problem || advisory);
  const option = (p: VoiceMatchProduct, rank: ConfirmRowState['selectedRank']) => (
    <Button
      key={p.id}
      variant="secondary"
      className="max-w-full text-left"
      style={{ whiteSpace: 'normal', height: 'auto', paddingBlock: 8 }}
      onClick={() => pick(p, rank)}
      data-testid={rank ? `voice-cand-${index}-${String(rank)}` : `voice-result-${index}`}
    >
      <span>
        {p.brandName} <span className="font-normal">{productDetail(p)}</span>
      </span>
    </Button>
  );

  return (
    <section
      aria-label={name}
      data-testid={`voice-row-${index}`}
      data-amber={amber}
      className={`min-w-0 space-y-1.5 rounded-xl border px-3 py-2 [overflow-wrap:anywhere] ${amber ? 'border-amber-300 bg-amber-50' : 'border-emerald-200 bg-emerald-50'}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {selected && alternatives.length ? (
            <select
              aria-label={`Medicine for line ${String(parsed.index + 1)}`}
              data-testid={`voice-product-${index}`}
              className="w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2 py-1 font-semibold"
              value={selected.product.id}
              onChange={(event) => {
                const choice = candidates.find((c) => c.product.id === event.target.value);
                if (choice) pick(choice.product, choice.rank);
              }}
            >
              {[...alternatives, selected].map((c) => (
                <option key={c.product.id} value={c.product.id}>
                  {c.product.id === selected.product.id
                    ? c.product.brandName
                    : `${c.product.brandName} · ${productDetail(c.product)}`}
                </option>
              ))}
            </select>
          ) : (
            <h3
              className="font-semibold"
              data-testid={product ? `voice-picked-${index}` : undefined}
            >
              {name}
            </h3>
          )}
          <p className="text-xs text-fg-2">
            {product
              ? [productDetail(product), parsed.regimen?.shorthand].filter(Boolean).join(' · ')
              : [parsed.strengthHint, heardQty].filter(Boolean).join(' · ')}
          </p>
        </div>
        <Pill tone={amber ? 'low' : 'ok'} dot>
          {problem ? 'Needs a choice' : advisory ? 'Check match' : 'Ready'}
        </Pill>
      </div>

      {(problem || advisory) && (
        <p className="font-medium text-amber-900" data-testid={`voice-reason-${index}`}>
          {problem ?? advisory}
        </p>
      )}
      {!problem && quietNote && (
        <p className="text-xs text-fg-2" data-testid={`voice-note-${index}`}>
          {quietNote}
        </p>
      )}

      {!product && !showSearch && (
        <div className="flex flex-wrap gap-2">
          {candidates.map((c) => option(c.product, c.rank))}
        </div>
      )}
      {showSearch && (
        <div className="space-y-1">
          <Input
            type="search"
            aria-label={`Search stock for ${name}`}
            value={row.manualSearchQuery}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Search stock…"
            onChange={(event) => {
              const query = event.target.value;
              search(query);
            }}
          />
          {row.manualSearchQuery.trim().length >= 4 && (
            <Button size="sm" variant="ghost" onClick={() => search(row.manualSearchQuery, true)}>
              Sounds like…
            </Button>
          )}
          {row.manualSearchHits.length > 0 && (
            <div className="flex max-h-44 flex-wrap gap-2 overflow-auto">
              {row.manualSearchHits.map((p) => option(p, null))}
            </div>
          )}
        </div>
      )}

      {product && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-20">
            <Input
              aria-label={`Quantity for ${name}`}
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              placeholder="Qty"
              value={row.qtyText}
              data-testid={`voice-qty-${index}`}
              onChange={(event) =>
                update({
                  qtyText: event.target.value,
                  qtyChanged: true,
                  defaultQtyConfirmed: true,
                  contextChecked: !needsCheck,
                })
              }
            />
          </div>
          <select
            aria-label={`Unit for ${name}`}
            value={row.unitLevel ?? ''}
            data-testid={`voice-unit-${index}`}
            className="min-w-0 max-w-full flex-1 rounded-lg border border-slate-300 bg-white px-2 py-2 text-sm"
            onChange={(event) =>
              update({
                unitLevel: event.target.value,
                qtyText: '',
                qtyChanged: true,
                defaultQtyConfirmed: false,
                contextChecked: !needsCheck,
              })
            }
          >
            {!row.unitLevel && <option value="">Pick unit…</option>}
            {product.units
              .filter((u) => canSellUnitAlone(u, product.units))
              .map((u) => (
                <option key={u.level} value={u.level}>
                  {displayUnit(u.name)}
                </option>
              ))}
          </select>
          {unit && quantity.usedDefaultQty && !row.defaultQtyConfirmed && !row.qtyChanged && (
            <Button
              size="sm"
              data-testid={`voice-confirm-default-${index}`}
              onClick={() =>
                update({ qtyText: '1', defaultQtyConfirmed: true, contextChecked: !needsCheck })
              }
            >
              Use 1 {displayUnit(unit.name.toLowerCase())}
            </Button>
          )}
        </div>
      )}

      {product && needsCheck && (
        <label className="flex items-center gap-2 text-xs font-medium">
          <input
            type="checkbox"
            checked={row.contextChecked}
            onChange={(event) => update({ contextChecked: event.target.checked })}
            data-testid={`voice-context-check-${index}`}
          />
          {parsed.contextKinds.length
            ? `I checked the quantity (${parsed.contextKinds.join(', ')})`
            : 'I checked the quantity and duration'}
        </label>
      )}

      <div className="flex flex-wrap items-center justify-end gap-x-1">
        <details className="mr-auto open:mb-1 open:w-full">
          <summary className="w-fit cursor-pointer py-1.5 text-xs font-medium text-fg-2">
            Why?
          </summary>
          <div className="space-y-1 text-xs text-fg-2">
            <p>“{parsed.rawText}”</p>
            {product && <p>{product.regClass}</p>}
            {row.manualSearchQuery.trim() && <p>Select a result or clear the search.</p>}
            {soundAlikeLabel && (
              <p data-testid={`voice-sound-alike-${index}`}>
                {soundAlikeLabel} · {SOUND_ALIKE_STATUS}
              </p>
            )}
            {flags.length > 0 && (
              <p>
                {flags
                  .filter((f) => f !== 'sound_alike')
                  .map(flagLabel)
                  .join(' · ')}
              </p>
            )}
            {parsed.promptNote && (
              <p data-testid={`voice-prompt-note-${index}`}>{parsed.promptNote}</p>
            )}
            {quantity.note && !parsed.promptNote && !quantity.usedDefaultQty && (
              <p>{quantity.note}</p>
            )}
            {working && <p data-testid={`voice-working-${index}`}>{working}</p>}
            {product && conflictsWithOrder(row, product) && (
              <p>Correct the order and check again.</p>
            )}
            {missing && <p>Search your stock or remove this line.</p>}
          </div>
        </details>
        {!missing && (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={showSearch}
            onClick={() =>
              update({
                manualSearchOpen: !row.manualSearchOpen,
                searchId: null,
                manualSearchQuery: '',
                manualSearchHits: [],
              })
            }
          >
            {showSearch ? 'Hide search' : 'Other product…'}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={remove} data-testid={`voice-remove-${index}`}>
          Remove
        </Button>
      </div>
    </section>
  );
}
