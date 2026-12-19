/**
 * Experimental Voice Sale panel for the Sell screen (docs/design/voice-sale/PLAN.md, ADR-038).
 *
 * Loaded lazily ONLY when `voiceSale.enabled` is true and the dispenser opens Voice sale.
 * - Always has a plain text box (typing or OS keyboard voice typing).
 * - Shows a push-to-talk microphone ONLY when strictly on-device (`processLocally = true`)
 *   speech recognition is available. Never falls back to online speech.
 * - Nothing ever reaches the cart without passing through the Confirm screen.
 * - Transcript lives in memory only and is cleared on close, after Add to cart, on sign-out,
 *   or on lock. Never opens tender, pays, or prints.
 */
import {
  isPomRegClass,
  type Role,
  type VoiceSaleDraftLine,
  type VoiceSaleFlag,
  type VoiceSaleInput,
} from '@dawa/core';
import {
  detectSoundAlike,
  exactVoiceIdentity,
  isEligibleVoiceProduct,
  isProtectedVoiceName,
  phoneticCandidates,
  voiceStrengthMatches,
  VOICE_SALE_RECORD_MAX_LINES,
  SOUND_ALIKE_STATUS,
  buildWorkingText,
  formatBaseUnitBreakdown,
  parseVoiceOrder,
  buildSpeechHints,
  resolveSpokenQuantity,
  resolveVoiceLineMatch,
  type ParsedVoiceLine,
  type VoiceMatchProduct,
  type VoiceMatchedCandidate,
  type VoiceMatchedLine,
  type VoiceSearchHit,
} from '@dawa/core/voice-sale';
import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { getAppLedger } from '../db/client.js';
import type { PosProductRecord } from '../pos/RetailPos.js';
import { Banner, Button, Input, Modal, Pill } from '../ui/components.js';
import { peekVoiceDraft, recordPendingVoiceDraft } from './draft-store.js';
import { SpeechPackPrompt } from './SpeechPackPrompt.js';
import { TALK_KEY_EVENT, readTalkKey, talkKeyApplies, talkKeyLabel } from './talk-key.js';
import {
  VOICE_UNAVAILABLE_MESSAGE,
  chooseSpeechEngine,
  startOnDeviceSpeech,
  type OnDeviceSpeechAvailability,
  type SpeechEngine,
  type SpeechSessionHandle,
} from './speech.js';

const NOTICE_SEEN_KEY = 'dawa.voice_sale.notice_seen';

/** Hold-to-talk keyboard shortcut (F2, F4, F8, F9, F10 are already taken on the Sell screen). */
export const VOICE_HOLD_TO_TALK_KEY = 'F6';
/** A press held at least this long is a hold: releasing it stops listening. */
export const VOICE_HOLD_MS = 500;

export interface VoiceSaleCartAddition {
  productId: string;
  qty: number;
  targetUnitLevel: string;
  dosageShorthand?: string;
  /** In-memory only. Includes a qualified cashier reviewing their own order. */
  reviewedBy?: string;
}

export interface VoiceSalePanelProps {
  open: boolean;
  userId: string | null;
  userRole: Role | null;
  canDutySignIn: boolean;
  dutyScope?: Parameters<typeof isPomRegClass>[1];
  locked: boolean;
  productsById: ReadonlyMap<string, PosProductRecord>;
  catalogVersion: number;
  searchCatalogue: (
    query: string,
    limit: number,
  ) => readonly VoiceSearchHit[] | Promise<readonly VoiceSearchHit[]>;
  defaultUnitChoice?: 'strip' | 'pack' | 'single';
  onAddLines: (lines: readonly VoiceSaleCartAddition[]) => void;
  onClose: () => void;
  requestApproval: (req: ApprovalRequest) => Promise<ApprovalOutcome | null>;
  /** Optional test hook to supply NDA-registered product IDs without touching IndexedDB/OPFS. */
  ndaRegisteredOverride?: ReadonlySet<string> | null;
  /** Optional test hook to bypass async browser capability probing. */
  speechAvailabilityOverride?: OnDeviceSpeechAvailability;
  /** Optional test hook to pass a custom global object to the speech module. */
  speechGlobalOverride?: unknown;
}

async function loadNdaRegisteredIds(): Promise<ReadonlySet<string>> {
  const { db } = await getAppLedger();
  const rows = await db
    .selectFrom('products')
    .select(['id', 'nda_reg_no'])
    .where('active', '=', 1)
    .where('nda_reg_no', 'is not', null)
    .execute();
  return new Set(rows.filter((row) => row.nda_reg_no?.trim()).map((row) => row.id));
}

function displayUnit(name: string) {
  return name.replace(/blister/gi, 'strip');
}

function toVoiceMatchProduct(p: PosProductRecord): VoiceMatchProduct {
  return {
    id: p.id,
    brandName: p.brandName,
    genericName: p.genericName,
    strengthValue: p.strengthValue,
    strengthUnit: p.strengthUnit,
    dosageForm: p.dosageForm,
    kind: p.kind,
    regClass: p.regClass,
    active: true,
    totalSellableBase: p.totalSellableBase,
    units: p.units,
  };
}

function canSellUnitAlone(
  unit: { baseQty: number; splittable: boolean },
  all: readonly { baseQty: number; splittable: boolean }[],
): boolean {
  return all.every(
    (l) => !(l.baseQty > unit.baseQty && !l.splittable && l.baseQty % unit.baseQty === 0),
  );
}

interface ConfirmRowState {
  rowId: string;
  matched: VoiceMatchedLine;
  selectedProductId: string | null;
  selectedRank: 1 | 2 | 3 | null;
  productChanged: boolean;
  unitLevel: string | null;
  qtyText: string;
  qtyChanged: boolean;
  /** Dispenser ticked to accept default 1 strip when no quantity was heard. */
  defaultQtyConfirmed: boolean;
  /** Dispenser ticked to acknowledge patient context flag (child, pregnant, elderly, etc.). */
  contextChecked: boolean;
  /** Compact inline manual search query for swapping product. */
  manualSearchOpen: boolean;
  manualSearchQuery: string;
  manualSearchHits: VoiceMatchProduct[];
}

function rowSelectedProduct(
  row: ConfirmRowState,
  productsById: ReadonlyMap<string, VoiceMatchProduct>,
): VoiceMatchProduct | null {
  return row.selectedProductId ? (productsById.get(row.selectedProductId) ?? null) : null;
}

function rowParsedQty(row: ConfirmRowState): number | null {
  const trimmed = row.qtyText.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function rowSelectedUnit(row: ConfirmRowState, prod: VoiceMatchProduct | null) {
  if (!prod || !row.unitLevel) return null;
  const found = prod.units.find((u) => u.level === row.unitLevel) ?? null;
  if (!found) return null;
  return canSellUnitAlone(found, prod.units) ? found : null;
}

function rowNeedsContextTick(parsed: ParsedVoiceLine): boolean {
  return (
    parsed.contextKinds.length > 0 ||
    (parsed.flags.includes('duration_without_regimen') && parsed.qty !== null)
  );
}

/** Directions cannot be transferred to a different medicine. */
function conflictsWithOrder(row: ConfirmRowState, prod: VoiceMatchProduct): boolean {
  const parsed = row.matched.parsed;
  return (
    !voiceStrengthMatches(parsed, prod) || (!!parsed.regimen && !exactVoiceIdentity(parsed, prod))
  );
}

function isRowAmber(
  row: ConfirmRowState,
  productsById: ReadonlyMap<string, VoiceMatchProduct>,
): boolean {
  const prod = rowSelectedProduct(row, productsById);
  if (!prod || row.manualSearchQuery.trim() || conflictsWithOrder(row, prod)) return true;
  const unit = rowSelectedUnit(row, prod);
  if (!unit) return true;
  const qty = rowParsedQty(row);
  if (qty === null || qty * unit.baseQty > prod.totalSellableBase || qty * unit.baseQty > 1_000_000)
    return true;
  if (
    row.matched.parsed.regimen &&
    (row.matched.quantity.qtyBase === null || qty * unit.baseQty !== row.matched.quantity.qtyBase)
  )
    return true;
  if (row.matched.quantity.usedDefaultQty && !row.defaultQtyConfirmed && !row.qtyChanged) {
    return true;
  }
  if (rowNeedsContextTick(row.matched.parsed) && !row.contextChecked) {
    return true;
  }
  return false;
}

function buildRowFromMatch(matched: VoiceMatchedLine): ConfirmRowState {
  const selectedProductId = matched.selectedProduct?.id ?? null;
  const unitLevel = matched.quantity.unitLevel;
  const qtyText = matched.quantity.qtyInUnit !== null ? String(matched.quantity.qtyInUnit) : '';
  return {
    rowId: `vrow-${String(matched.parsed.index)}`,
    matched,
    selectedProductId,
    selectedRank: matched.selectedRank,
    productChanged: false,
    unitLevel,
    qtyText,
    qtyChanged: false,
    defaultQtyConfirmed: !matched.quantity.usedDefaultQty,
    contextChecked: !rowNeedsContextTick(matched.parsed),
    manualSearchOpen: false,
    manualSearchQuery: '',
    manualSearchHits: [],
  };
}

function flagLabel(flag: VoiceSaleFlag): string {
  switch (flag) {
    case 'quantity_unclear':
      return 'Check quantity and unit manually';
    case 'no_quantity':
      return 'No quantity heard';
    case 'close_match':
      return 'Close match — choose';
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

function noticeAlreadySeen(): boolean {
  try {
    return window.localStorage.getItem(NOTICE_SEEN_KEY) === '1';
  } catch {
    return true;
  }
}

function markNoticeSeen(): void {
  try {
    window.localStorage.setItem(NOTICE_SEEN_KEY, '1');
  } catch {
    // ignore
  }
}

export default function VoiceSalePanel(props: VoiceSalePanelProps) {
  const {
    open,
    userId,
    userRole,
    canDutySignIn,
    dutyScope,
    locked,
    productsById,
    catalogVersion,
    searchCatalogue,
    defaultUnitChoice = 'strip',
    onAddLines,
    onClose,
    requestApproval,
    ndaRegisteredOverride,
    speechAvailabilityOverride,
    speechGlobalOverride,
  } = props;

  // Transcript lives in React state (memory only), never persisted anywhere.
  const [text, setText] = useState('');
  const [inputMode, setInputMode] = useState<VoiceSaleInput>('typed');
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [engine, setEngine] = useState<SpeechEngine>({
    source: speechAvailabilityOverride === 'available' ? 'on_device' : 'typed',
    browser: speechAvailabilityOverride ?? 'unavailable',
    model: { state: 'unavailable' },
  });
  const canSpeak = engine.source !== 'typed';
  const browserAvailability = engine.source === 'on_device_whisper' ? null : engine.browser;
  const [showNotice, setShowNotice] = useState(() => !noticeAlreadySeen());
  const [registration, setRegistration] = useState<{
    version: number;
    products: typeof productsById;
    ids: ReadonlySet<string>;
  }>();
  const ndaIds =
    ndaRegisteredOverride !== undefined
      ? ndaRegisteredOverride
      : registration?.version === catalogVersion && registration.products === productsById
        ? registration.ids
        : null;
  const [rows, setRows] = useState<ConfirmRowState[]>([]);
  const [needsPharmacistContextCheck, setNeedsPharmacistContextCheck] = useState(false);
  const [confirmActive, setConfirmActive] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const sessionRef = useRef<SpeechSessionHandle | null>(null);
  const prevUserIdRef = useRef<string | null>(userId);
  const understandSeqRef = useRef(0);

  const invalidate = useCallback(() => {
    understandSeqRef.current++;
    setRows([]);
    setNeedsPharmacistContextCheck(false);
    setConfirmActive(false);
    setAddError(null);
  }, []);
  const stopListening = useCallback(() => {
    if (sessionRef.current) {
      sessionRef.current.stop();
      sessionRef.current = null;
    }
    setListening(false);
    setTranscribing(false);
  }, []);

  const finishListening = useCallback(() => {
    sessionRef.current?.finish();
  }, []);

  // Tap to start and tap again to stop, or hold and release. A press shorter than this is a tap.
  const pressStartRef = useRef<number | null>(null);
  const stopOnReleaseRef = useRef(false);
  const [talkKey, setTalkKey] = useState(readTalkKey);
  useEffect(() => {
    const refresh = () => setTalkKey(readTalkKey());
    window.addEventListener(TALK_KEY_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(TALK_KEY_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);

  /** Stops any active microphone session and wipes all transcript & confirm state from memory. */
  const wipeMemory = useCallback(() => {
    stopListening();
    understandSeqRef.current += 1;
    setText('');
    setInputMode('typed');
    setSpeechError(null);
    setRows([]);
    setNeedsPharmacistContextCheck(false);
    setConfirmActive(false);
    setAddError(null);
  }, [stopListening]);

  // Wipe transcript and stop listening on close, lock, or sign-out / user change.
  useEffect(() => {
    if (!open || locked || !userId) {
      wipeMemory();
    }
  }, [open, locked, userId, wipeMemory]);

  useEffect(() => {
    if (prevUserIdRef.current !== userId) {
      prevUserIdRef.current = userId;
      wipeMemory();
    }
  }, [userId, wipeMemory]);

  useLayoutEffect(() => {
    invalidate();
    return () => {
      understandSeqRef.current++;
      stopListening();
    };
  }, [
    open,
    locked,
    userId,
    userRole,
    canDutySignIn,
    dutyScope,
    catalogVersion,
    productsById,
    ndaIds,
    invalidate,
    stopListening,
  ]);

  const [speechCheck, setSpeechCheck] = useState(0);
  const recheckSpeech = useCallback(() => setSpeechCheck((n) => n + 1), []);
  useEffect(() => {
    if (!open || locked || !userId) return;
    let live = true;
    void chooseSpeechEngine(speechGlobalOverride, speechAvailabilityOverride).then((choice) => {
      if (live) setEngine(choice);
    });
    return () => {
      live = false;
    };
  }, [open, locked, userId, speechAvailabilityOverride, speechGlobalOverride, speechCheck]);

  // Load NDA-registered product IDs once per catalogue version
  useEffect(() => {
    if (!open) return;
    if (ndaRegisteredOverride !== undefined) return;
    let live = true;
    setRegistration(undefined);
    void loadNdaRegisteredIds()
      .then((ids) => {
        if (live) setRegistration({ version: catalogVersion, products: productsById, ids });
      })
      .catch(() => {
        if (live)
          setSpeechError('Could not verify stock registration. Close and reopen Voice sale.');
      });
    return () => {
      live = false;
    };
  }, [open, catalogVersion, productsById, ndaRegisteredOverride]);

  // Stocked names such as "Day and Night Nurse" stay whole when an order is split.
  const protectedNames = useMemo(
    () =>
      [...productsById.values()]
        .flatMap((p) => [p.brandName, p.genericName])
        .filter((n) => isProtectedVoiceName(n)),
    [productsById],
  );
  const matchProductsById = useMemo(() => {
    const map = new Map<string, VoiceMatchProduct>();
    for (const [id, p] of productsById) {
      if (
        !ndaIds ||
        p.totalSellableBase <= 0 ||
        ((p.kind ?? 'medicine') === 'medicine' && !ndaIds.has(id))
      )
        continue;
      map.set(id, toVoiceMatchProduct(p));
    }
    return map;
  }, [productsById, ndaIds]);

  const usingWhisper = engine.source === 'on_device_whisper';
  const [salesHistory, setSalesHistory] = useState<ReadonlyMap<string, number>>();
  useEffect(() => {
    if (!usingWhisper || !open || locked || !userId) return;
    let live = true;
    const until = new Date();
    const since = new Date(until.getTime() - 90 * 24 * 60 * 60 * 1000);
    void getAppLedger()
      .then(({ db }) =>
        db
          .selectFrom('sales as s')
          .innerJoin('sale_lines as sl', 'sl.sale_id', 's.id')
          .select(({ fn }) => ['sl.product_id', fn.sum<number>('sl.qty_base').as('units')])
          .where('s.status', '=', 'completed')
          .where('s.created_at', '>=', since.toISOString())
          .where('s.created_at', '<=', until.toISOString())
          .groupBy('sl.product_id')
          .execute(),
      )
      .then((sales) => {
        if (live)
          setSalesHistory(new Map(sales.map(({ product_id, units }) => [product_id, units])));
      })
      .catch(() => {
        if (live) setSalesHistory(undefined);
      });
    return () => {
      live = false;
    };
  }, [usingWhisper, open, locked, userId, catalogVersion, productsById]);

  const hints = useMemo(
    () =>
      usingWhisper && open && !locked && userId && ndaIds
        ? buildSpeechHints(
            [...matchProductsById.values()].map((product) => ({
              ...product,
              ndaRegistered: ndaIds.has(product.id),
            })),
            salesHistory,
          )
        : '',
    [usingWhisper, open, locked, userId, ndaIds, matchProductsById, salesHistory],
  );

  const startPushToTalk = useCallback(() => {
    if (
      adding ||
      (usingWhisper && !ndaIds) ||
      sessionRef.current ||
      !open ||
      locked ||
      !userId ||
      engine.source === 'typed'
    )
      return;
    setSpeechError(null);
    invalidate();
    const seq = understandSeqRef.current;
    const onError = (message: string, engineFailed = false) => {
      if (seq !== understandSeqRef.current) return;
      setSpeechError(message);
      if (usingWhisper && engineFailed) {
        setEngine({ source: 'typed', browser: 'unavailable', model: { state: 'invalid' } });
        void chooseSpeechEngine(speechGlobalOverride, speechAvailabilityOverride, true).then(
          (next) => {
            if (seq === understandSeqRef.current) setEngine(next);
          },
        );
      }
    };
    const baseText = text.trim();
    const onTranscript = (spoken: string) => {
      if (seq !== understandSeqRef.current) return;
      setInputMode('on_device_speech');
      setText(baseText ? `${baseText}, ${spoken}` : spoken);
    };
    const onEnd = () => {
      sessionRef.current = null;
      setListening(false);
      setTranscribing(false);
    };
    const handle =
      engine.source === 'on_device_whisper'
        ? engine.start({
            prompt: hints,
            onTranscript,
            onEnd,
            onError,
            onProcessing: () => {
              setListening(false);
              setTranscribing(true);
            },
          })
        : startOnDeviceSpeech({
            lang: 'en-US',
            globalObj: speechGlobalOverride,
            onTranscript,
            onEnd,
            onError,
          });
    if (handle) {
      sessionRef.current = handle;
      setListening(true);
    }
  }, [
    engine,
    hints,
    locked,
    open,
    speechGlobalOverride,
    text,
    userId,
    adding,
    usingWhisper,
    ndaIds,
    invalidate,
    speechAvailabilityOverride,
  ]);

  /** A press of the screen button or talk key: starts listening, or stops it when on. */
  const pressTalk = useCallback(() => {
    if (sessionRef.current) {
      stopOnReleaseRef.current = true;
      pressStartRef.current = null;
      finishListening();
      return;
    }
    stopOnReleaseRef.current = false;
    pressStartRef.current = Date.now();
    startPushToTalk();
  }, [finishListening, startPushToTalk]);
  /** Releasing after a long press stops listening; after a tap, listening goes on. */
  const releaseTalk = useCallback(() => {
    const started = pressStartRef.current;
    pressStartRef.current = null;
    if (stopOnReleaseRef.current) {
      stopOnReleaseRef.current = false;
      return;
    }
    if (started !== null && Date.now() - started >= VOICE_HOLD_MS) finishListening();
  }, [finishListening]);

  useEffect(() => {
    if (!open || locked || !userId || !canSpeak) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (talkKeyApplies(e, talkKey) && !e.repeat) {
        e.preventDefault();
        pressTalk();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (talkKeyApplies(e, talkKey)) {
        e.preventDefault();
        releaseTalk();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', stopListening);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', stopListening);
    };
  }, [open, locked, userId, canSpeak, pressTalk, releaseTalk, stopListening, talkKey]);

  const handleUnderstand = useCallback(async () => {
    stopListening();
    setAddError(null);
    const seq = ++understandSeqRef.current;
    if (!ndaIds) return;
    const order = parseVoiceOrder(text, { protectedNames });
    setConfirmActive(false);
    setRows([]);
    const hitsPerLine = await Promise.all(
      order.lines.map((line) =>
        line.searchQuery
          ? Promise.resolve(searchCatalogue(line.searchQuery, 48))
          : Promise.resolve([]),
      ),
    ).catch(() => null);
    if (understandSeqRef.current !== seq) return;
    if (!hitsPerLine) {
      setSpeechError('Stock search failed. Check the order again.');
      return;
    }
    let stockNames: { id: string; names: string[] }[] | null = null;
    const soundsLikeStock = (phrase: string) => {
      stockNames ??= [...matchProductsById.values()]
        .filter((p) => isEligibleVoiceProduct(p, ndaIds))
        .map((p) => ({ id: p.id, names: [p.brandName, p.genericName] }));
      return phoneticCandidates(phrase, stockNames);
    };
    const nextRows = order.lines.map((line, i) => {
      const hits = hitsPerLine[i] ?? [];
      // Offer close-sounding stock names ("banado" for Panadol) only when the search found no
      // product with the spoken name. They are choices, never an automatic pick.
      const named = hits.some((h) => {
        const p = matchProductsById.get(h.productId);
        return !!p && isEligibleVoiceProduct(p, ndaIds) && exactVoiceIdentity(line, p);
      });
      const matched = resolveVoiceLineMatch({
        parsed: line,
        hits,
        productsById: matchProductsById,
        ndaRegistered: ndaIds,
        defaultUnitChoice,
        dutyScope,
        soundsLikeIds: named || !line.productPhrase ? [] : soundsLikeStock(line.productPhrase),
      });
      return buildRowFromMatch(matched);
    });
    setRows(nextRows);
    setNeedsPharmacistContextCheck(order.needsPharmacistContextCheck);
    setConfirmActive(true);
  }, [
    stopListening,
    text,
    searchCatalogue,
    matchProductsById,
    ndaIds,
    defaultUnitChoice,
    dutyScope,
    protectedNames,
  ]);

  const runManualSearch = useCallback(
    async (rowId: string, query: string) => {
      const seq = understandSeqRef.current;
      const trimmed = query.trim();
      if (!trimmed) {
        setRows((prev) =>
          prev.map((r) => (r.rowId === rowId ? { ...r, manualSearchHits: [] } : r)),
        );
        return;
      }
      const hits = await Promise.resolve(searchCatalogue(trimmed, 48)).catch(() => []);
      if (seq !== understandSeqRef.current) return;
      const eligible = (p: VoiceMatchProduct | undefined): p is VoiceMatchProduct =>
        p !== undefined && isEligibleVoiceProduct(p, ndaIds ?? null);
      const found = hits.map((h) => matchProductsById.get(h.productId)).filter(eligible);
      // A typed or heard spelling such as "banado" also offers close-sounding stock names.
      const sounds = phoneticCandidates(
        trimmed,
        [...matchProductsById.values()]
          .filter(eligible)
          .map((p) => ({ id: p.id, names: [p.brandName, p.genericName] })),
      )
        .map((id) => matchProductsById.get(id))
        .filter(eligible)
        .filter((p) => !found.includes(p));
      const matched = [...found, ...sounds];
      setRows((prev) =>
        prev.map((r) =>
          r.rowId === rowId && r.manualSearchQuery === query
            ? { ...r, manualSearchHits: matched }
            : r,
        ),
      );
    },
    [searchCatalogue, matchProductsById, ndaIds],
  );

  const pickProductForRow = (rowId: string, prod: VoiceMatchProduct, rank: 1 | 2 | 3 | null) => {
    understandSeqRef.current++;
    setRows((prev) =>
      prev.map((row) => {
        if (row.rowId !== rowId) return row;
        const resolvedQty = resolveSpokenQuantity(row.matched.parsed, prod, defaultUnitChoice);
        const warning = detectSoundAlike(row.matched.parsed.productPhrase, [
          prod.brandName,
          prod.genericName,
        ]);
        const reset = !resolvedQty.usedDefaultQty && !exactVoiceIdentity(row.matched.parsed, prod);
        const topId = row.matched.candidates[0]?.product.id ?? null;
        return {
          ...row,
          matched: {
            ...row.matched,
            selectedProduct: prod,
            soundAlikeLabel: warning?.label ?? null,
            selectedRank: rank,
            quantity: resolvedQty,
            flags: [
              ...new Set<VoiceSaleFlag>([
                ...row.matched.parsed.flags,
                ...row.matched.flags.filter((f) => f === 'close_match'),
                ...(warning ? ['sound_alike' as const] : []),
                ...resolvedQty.flags,
                ...(isPomRegClass(prod.regClass, dutyScope) ? ['rx_only' as const] : []),
              ]),
            ],
          },
          qtyChanged: false,
          contextChecked: !rowNeedsContextTick(row.matched.parsed),
          selectedProductId: prod.id,
          selectedRank: rank,
          productChanged: prod.id !== topId,
          unitLevel: reset ? null : resolvedQty.unitLevel,
          qtyText: !reset && resolvedQty.qtyInUnit !== null ? String(resolvedQty.qtyInUnit) : '',
          defaultQtyConfirmed: !resolvedQty.usedDefaultQty,
          manualSearchOpen: false,
          manualSearchQuery: '',
          manualSearchHits: [],
        };
      }),
    );
  };

  const updateRow = (rowId: string, fn: (row: ConfirmRowState) => ConfirmRowState) => {
    understandSeqRef.current++;
    setRows((prev) => prev.map((r) => (r.rowId === rowId ? fn(r) : r)));
  };

  const removeRow = (rowId: string) => {
    understandSeqRef.current++;
    setRows((prev) => prev.filter((r) => r.rowId !== rowId));
  };

  const amberCount = useMemo(
    () => rows.filter((r) => isRowAmber(r, matchProductsById)).length,
    [rows, matchProductsById],
  );

  const rxProductsInRows = useMemo(() => {
    const list: VoiceMatchProduct[] = [];
    for (const r of rows) {
      const prod = rowSelectedProduct(r, matchProductsById);
      if (prod && isPomRegClass(prod.regClass, dutyScope)) list.push(prod);
    }
    return list;
  }, [rows, matchProductsById, dutyScope]);

  const canAdd =
    !!ndaIds &&
    confirmActive &&
    !listening &&
    !transcribing &&
    !locked &&
    rows.length > 0 &&
    amberCount === 0 &&
    !adding;
  const isPharmacistSignedIn = (userRole === 'owner' || userRole === 'pharmacist') && canDutySignIn;

  const handleAddToCart = async () => {
    if (!canAdd || !userId) return;
    const seq = understandSeqRef.current;
    setAdding(true);
    setAddError(null);
    try {
      let approverUserId: string | null = null;

      if (rows.length + (peekVoiceDraft()?.lines.length ?? 0) > VOICE_SALE_RECORD_MAX_LINES) {
        setAddError(
          'A sale can include up to 40 voice lines. Review the remaining products in Sell.',
        );
        return;
      }
      if ((needsPharmacistContextCheck || rxProductsInRows.length) && !isPharmacistSignedIn) {
        const items = rows.map((row) => {
          const product = rowSelectedProduct(row, matchProductsById);
          const unit = rowSelectedUnit(row, product);
          const qty = rowParsedQty(row);
          if (!product || !unit || !qty) throw new Error('Check every line again.');
          return [
            product.brandName,
            product.genericName,
            product.strengthValue + product.strengthUnit,
            product.dosageForm,
            product.regClass,
            String(qty) + ' ' + unit.name + ' (' + String(qty * unit.baseQty) + ' base units)',
            row.matched.parsed.regimen?.shorthand,
          ]
            .filter(Boolean)
            .join(' · ');
        });
        const approval = await requestApproval({
          permission: 'duty.sign_in',
          roles: ['owner', 'pharmacist'],
          title: needsPharmacistContextCheck
            ? 'Pharmacist check needed'
            : 'Prescription-only medicine',
          detail: [
            needsPharmacistContextCheck
              ? 'Verify age, pregnancy or breastfeeding as applicable.'
              : '',
            rxProductsInRows.length ? 'Check the prescription.' : '',
            ...items,
          ]
            .filter(Boolean)
            .join('\n'),
          confirmLabel: 'Approve',
        });
        if (!approval?.approverUserId) return;
        approverUserId = approval.approverUserId;
      }

      const additions: VoiceSaleCartAddition[] = [];
      const draftLines: VoiceSaleDraftLine[] = [];

      for (const row of rows) {
        const prod = rowSelectedProduct(row, matchProductsById);
        const unit = rowSelectedUnit(row, prod);
        const qty = rowParsedQty(row);
        if (!prod || !unit || qty === null) continue;

        const finalQtyBase = qty * unit.baseQty;
        const heardQtyBase =
          row.productChanged || row.matched.quantity.usedDefaultQty
            ? null
            : row.matched.quantity.qtyBase;
        const rowFlags = new Set<VoiceSaleFlag>(row.matched.flags);
        if (isPomRegClass(prod.regClass, dutyScope)) rowFlags.add('rx_only');

        additions.push({
          productId: prod.id,
          qty,
          targetUnitLevel: unit.level,
          ...(needsPharmacistContextCheck || isPomRegClass(prod.regClass, dutyScope)
            ? { reviewedBy: approverUserId ?? userId }
            : {}),
          ...(row.matched.parsed.regimen?.shorthand
            ? { dosageShorthand: row.matched.parsed.regimen.shorthand }
            : {}),
        });

        draftLines.push({
          productId: prod.id,
          heardQtyBase,
          finalQtyBase,
          finalUnitLevel: unit.level,
          productChanged: row.productChanged,
          qtyChanged: row.qtyChanged || (heardQtyBase !== null && heardQtyBase !== finalQtyBase),
          matchRank: row.selectedRank,
          flags: [...rowFlags].filter((flag) => !flag.startsWith('context_')),
          approverUserId:
            needsPharmacistContextCheck || isPomRegClass(prod.regClass, dutyScope)
              ? approverUserId
              : null,
        });
      }

      if (
        seq !== understandSeqRef.current ||
        additions.length !== rows.length ||
        additions.length === 0
      )
        return;

      onAddLines(additions);
      recordPendingVoiceDraft(userId, {
        input: inputMode,
        lines: draftLines,
      });
      wipeMemory();
      onClose();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  };

  if (!open) return null;

  return (
    <Modal label="Voice sale (experimental)" size="md">
      <fieldset
        hidden={locked || !userId}
        disabled={adding || locked || !userId}
        className="max-h-[85vh] space-y-4 overflow-y-auto p-4 text-sm"
        data-testid="voice-sale-panel"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold">Voice sale</h2>
            <Pill tone="neutral">Experimental</Pill>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              wipeMemory();
              onClose();
            }}
            data-testid="voice-sale-close"
          >
            Close
          </Button>
        </div>

        {showNotice && (
          <Banner tone="low" data-testid="voice-sale-privacy-notice">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Say medicine names and quantities only — not the patient&rsquo;s name or illness.
                Speech stays on this computer.
              </span>
              <Button
                size="sm"
                onClick={() => {
                  markNoticeSeen();
                  setShowNotice(false);
                }}
                data-testid="voice-sale-notice-ok"
              >
                OK, got it
              </Button>
            </div>
          </Banner>
        )}

        {/* Input section: always-available text box + strictly on-device push-to-talk */}
        <div className="space-y-2">
          <label className="block space-y-1">
            <span className="font-medium">Speak or type the order</span>
            <textarea
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              rows={3}
              value={locked || !userId ? '' : text}
              onChange={(e) => {
                invalidate();
                stopListening();
                setText(e.target.value);
                setInputMode('typed');
              }}
              placeholder="e.g. Panadol 30 tablets, cetirizine one strip and hydrochlorothiazide two strips"
              className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm"
              data-testid="voice-sale-input"
            />
          </label>

          <div className="flex flex-wrap items-center gap-2">
            {canSpeak && (
              <Button
                variant={listening ? 'danger' : 'secondary'}
                disabled={transcribing || locked || (usingWhisper && !ndaIds)}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.currentTarget.setPointerCapture?.(event.pointerId);
                  pressTalk();
                }}
                onPointerUp={releaseTalk}
                onPointerCancel={stopListening}
                onKeyDown={(event) => {
                  if (event.key === ' ' || event.key === 'Enter') {
                    event.preventDefault();
                    if (!event.repeat) pressTalk();
                  }
                }}
                onKeyUp={(event) => {
                  if (event.key === ' ' || event.key === 'Enter') {
                    event.preventDefault();
                    releaseTalk();
                  }
                }}
                onBlur={() => {
                  if (listening) stopListening();
                }}
                data-testid="voice-sale-mic-btn"
              >
                {transcribing
                  ? 'Transcribing on this computer…'
                  : listening
                    ? `Listening… tap to stop (${talkKeyLabel(talkKey)})`
                    : `Tap or hold to talk (${talkKeyLabel(talkKey)})`}
              </Button>
            )}
            {canSpeak && listening && (
              <Button
                size="sm"
                variant="ghost"
                onClick={stopListening}
                data-testid="voice-sale-mic-cancel-btn"
              >
                Cancel
              </Button>
            )}

            {!ndaIds && <span>Checking stock registration…</span>}
            {(browserAvailability === 'downloadable' || browserAvailability === 'downloading') && (
              <SpeechPackPrompt
                status={browserAvailability}
                globalObj={speechGlobalOverride}
                onChanged={recheckSpeech}
              />
            )}
            <Button
              variant="primary"
              onClick={() => void handleUnderstand()}
              disabled={!ndaIds || !text.trim() || listening || transcribing}
              data-testid="voice-sale-understand-btn"
            >
              Check order
            </Button>

            {text.trim() && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  wipeMemory();
                }}
                data-testid="voice-sale-clear-btn"
              >
                Clear
              </Button>
            )}
          </div>

          {browserAvailability === 'unavailable' && (
            <p className="text-xs text-fg-3" data-testid="voice-sale-unavailable-msg">
              {VOICE_UNAVAILABLE_MESSAGE}
            </p>
          )}

          {speechError && (
            <Banner tone="low" role="alert" data-testid="voice-sale-speech-error">
              {speechError}
            </Banner>
          )}
        </div>

        {/* Confirm screen: nothing reaches the cart without passing through here */}
        {confirmActive && (
          <div
            className="space-y-3 border-t border-slate-200 pt-3"
            data-testid="voice-sale-confirm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">Confirm items ({String(rows.length)})</h3>
              {amberCount > 0 && (
                <Pill tone="low" data-testid="voice-sale-amber-count">
                  {String(amberCount)} {amberCount === 1 ? 'line needs' : 'lines need'} checking
                </Pill>
              )}
            </div>

            {needsPharmacistContextCheck && (
              <Banner tone="low" data-testid="voice-sale-context-banner">
                A pharmacist must check the order. Verify age, pregnancy or breastfeeding as
                applicable.
              </Banner>
            )}

            {rows.length === 0 && (
              <p className="text-fg-3">
                Nothing understood yet. Say or type a medicine name and quantity above.
              </p>
            )}

            {rows.map((row) => {
              const prod = rowSelectedProduct(row, matchProductsById);
              const unit = rowSelectedUnit(row, prod);
              const qtyNum = rowParsedQty(row);
              const amber = isRowAmber(row, matchProductsById);
              const sellableUnits = prod
                ? prod.units.filter((u) => canSellUnitAlone(u, prod.units))
                : [];
              const liveQtyBase = prod && unit && qtyNum !== null ? qtyNum * unit.baseQty : null;
              const liveWorking =
                prod && liveQtyBase !== null
                  ? row.matched.parsed.regimen &&
                    liveQtyBase === row.matched.quantity.qtyBase &&
                    unit?.level === row.matched.quantity.unitLevel
                    ? buildWorkingText(row.matched.parsed, prod, row.matched.quantity)
                    : `${String(qtyNum)} ${displayUnit(unit?.name.toLowerCase() ?? 'unit')} = ${formatBaseUnitBreakdown(liveQtyBase, prod.units) || `${String(liveQtyBase)} base units`}`
                  : null;
              const manualHits = row.manualSearchHits;

              return (
                <div
                  key={row.rowId}
                  data-testid={`voice-row-${String(row.matched.parsed.index)}`}
                  data-amber={amber ? 'true' : 'false'}
                  className={`space-y-2 rounded-lg border p-3 ${
                    amber ? 'border-amber-400 bg-amber-50/70' : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="text-xs text-fg-3">
                        Heard:{' '}
                        <span className="font-mono text-fg-1">
                          &ldquo;{row.matched.parsed.rawText}&rdquo;
                        </span>
                      </div>
                      <div
                        className="flex flex-wrap gap-1"
                        data-testid={`voice-tokens-${String(row.matched.parsed.index)}`}
                      >
                        {row.matched.parsed.tokens.map((tok, idx) => (
                          <span
                            key={`${row.rowId}-t-${String(idx)}`}
                            className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-700"
                            title={tok.note ?? tok.role}
                          >
                            {tok.text} <span className="text-slate-400">[{tok.role}]</span>
                          </span>
                        ))}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => removeRow(row.rowId)}
                      data-testid={`voice-remove-${String(row.matched.parsed.index)}`}
                    >
                      Remove
                    </Button>
                  </div>

                  {/* Flags */}
                  {row.matched.flags.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {row.matched.flags.map((f) => (
                        <Pill
                          key={f}
                          tone={f === 'rx_only' ? 'expired' : f === 'regimen_parsed' ? 'ok' : 'low'}
                        >
                          {flagLabel(f)}
                        </Pill>
                      ))}
                    </div>
                  )}

                  {row.matched.soundAlikeLabel && (
                    <p
                      className="text-xs font-medium text-amber-900"
                      data-testid={`voice-sound-alike-${String(row.matched.parsed.index)}`}
                    >
                      Similar names ({row.matched.soundAlikeLabel}) — choose the exact medicine
                      below ({SOUND_ALIKE_STATUS}).
                    </p>
                  )}

                  {row.matched.parsed.promptNote && (
                    <p
                      className="text-xs font-medium text-amber-900"
                      data-testid={`voice-prompt-note-${String(row.matched.parsed.index)}`}
                    >
                      {row.matched.parsed.promptNote}
                    </p>
                  )}

                  {row.matched.quantity.note && !row.matched.parsed.promptNote && (
                    <p className="text-xs text-amber-900">{row.matched.quantity.note}</p>
                  )}

                  {/* Selected product + alternatives */}
                  <div className="space-y-1.5">
                    {prod && conflictsWithOrder(row, prod) && (
                      <p role="alert">
                        Strength or directions do not match. Correct the order and check again.
                      </p>
                    )}
                    {prod && row.manualSearchQuery.trim() && (
                      <p>Choose a replacement or clear the search to keep this product.</p>
                    )}
                    {prod ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="font-semibold"
                          data-testid={`voice-picked-${String(row.matched.parsed.index)}`}
                        >
                          {prod.brandName}
                        </span>
                        <span className="text-fg-2">
                          {prod.genericName} {prod.strengthValue}
                          {prod.strengthUnit} · {prod.dosageForm}
                        </span>
                        <Pill
                          tone={isPomRegClass(prod.regClass, dutyScope) ? 'expired' : 'neutral'}
                        >
                          {prod.regClass}
                        </Pill>
                      </div>
                    ) : (
                      <p className="text-xs font-medium text-amber-900">
                        {row.matched.candidates.length > 0
                          ? 'Pick one of the matching products below:'
                          : 'No matching in-stock NDA-registered product found. Search below or remove this line.'}
                      </p>
                    )}

                    {/* Candidate buttons (up to 3) */}
                    {row.matched.candidates.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {row.matched.candidates.map((cand: VoiceMatchedCandidate) => {
                          const active = cand.product.id === row.selectedProductId;
                          return (
                            <Button
                              key={cand.product.id}
                              size="sm"
                              variant={active ? 'primary' : 'secondary'}
                              onClick={() => pickProductForRow(row.rowId, cand.product, cand.rank)}
                              data-testid={`voice-cand-${String(row.matched.parsed.index)}-${String(cand.rank)}`}
                            >
                              {cand.product.brandName} ({cand.product.genericName}{' '}
                              {cand.product.strengthValue}
                              {cand.product.strengthUnit} · {cand.product.dosageForm})
                            </Button>
                          );
                        })}
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            updateRow(row.rowId, (r) => ({
                              ...r,
                              manualSearchOpen: !r.manualSearchOpen,
                              manualSearchHits: [],
                              manualSearchQuery: '',
                            }))
                          }
                        >
                          {row.manualSearchOpen ? 'Hide search' : 'Other product…'}
                        </Button>
                      </div>
                    )}

                    {(row.matched.candidates.length === 0 || row.manualSearchOpen) && (
                      <div className="space-y-1">
                        <Input
                          value={row.manualSearchQuery}
                          onChange={(e) => {
                            const nextQ = e.target.value;
                            updateRow(row.rowId, (r) => ({
                              ...r,
                              manualSearchOpen: true,
                              manualSearchQuery: nextQ,
                              manualSearchHits: [],
                            }));
                            void runManualSearch(row.rowId, nextQ);
                          }}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="Search stock by brand or generic…"
                          className="max-w-xs"
                        />
                        {manualHits.length > 0 && (
                          <div className="flex max-h-48 flex-wrap gap-1 overflow-auto">
                            {manualHits.map((mp) => (
                              <Button
                                key={mp.id}
                                size="sm"
                                variant="secondary"
                                onClick={() => pickProductForRow(row.rowId, mp, null)}
                              >
                                {mp.brandName} ({mp.genericName} {mp.strengthValue}
                                {mp.strengthUnit} · {mp.dosageForm})
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Quantity & unit editor */}
                  {prod && (
                    <div className="flex flex-wrap items-end gap-3">
                      <label className="space-y-0.5">
                        <span className="block text-xs text-fg-2">Quantity</span>
                        <Input
                          type="number"
                          min={1}
                          step={1}
                          value={row.qtyText}
                          onChange={(e) =>
                            updateRow(row.rowId, (r) => ({
                              ...r,
                              qtyText: e.target.value,
                              contextChecked: !rowNeedsContextTick(r.matched.parsed),
                              qtyChanged: true,
                              defaultQtyConfirmed: true,
                            }))
                          }
                          className="w-24"
                          data-testid={`voice-qty-${String(row.matched.parsed.index)}`}
                        />
                      </label>

                      <label className="space-y-0.5">
                        <span className="block text-xs text-fg-2">Unit</span>
                        <select
                          value={row.unitLevel ?? ''}
                          onChange={(e) =>
                            updateRow(row.rowId, (r) => ({
                              ...r,
                              unitLevel: e.target.value,
                              qtyText: '',
                              contextChecked: !rowNeedsContextTick(r.matched.parsed),
                              qtyChanged: true,
                              defaultQtyConfirmed: false,
                            }))
                          }
                          className="rounded border border-slate-300 bg-white px-2 py-1.5 text-sm"
                          data-testid={`voice-unit-${String(row.matched.parsed.index)}`}
                        >
                          {!row.unitLevel && <option value="">Pick unit…</option>}
                          {sellableUnits.map((u) => (
                            <option key={u.level} value={u.level}>
                              {displayUnit(u.name)}
                            </option>
                          ))}
                        </select>
                      </label>

                      {row.matched.quantity.usedDefaultQty &&
                        !row.defaultQtyConfirmed &&
                        !row.qtyChanged && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              updateRow(row.rowId, (r) => ({ ...r, defaultQtyConfirmed: true }))
                            }
                            data-testid={`voice-confirm-default-${String(row.matched.parsed.index)}`}
                          >
                            Confirm 1 {displayUnit(unit?.name.toLowerCase() ?? 'strip')}
                          </Button>
                        )}
                    </div>
                  )}

                  {liveQtyBase !== null && prod && liveQtyBase > prod.totalSellableBase && (
                    <p>Insufficient stock. Check the quantity.</p>
                  )}
                  {row.matched.parsed.regimen &&
                    (row.matched.quantity.qtyBase === null ||
                      liveQtyBase !== row.matched.quantity.qtyBase) && (
                      <p>
                        Quantity or unit does not match the regimen. Correct the order and check
                        again.
                      </p>
                    )}
                  {/* Working explanation */}
                  {liveWorking && (
                    <p
                      className="text-xs text-fg-2"
                      data-testid={`voice-working-${String(row.matched.parsed.index)}`}
                    >
                      Working: {liveWorking}
                    </p>
                  )}

                  {/* Version 2 clinical rule suggestion slot (always null in Version 1) */}
                  {row.matched.parsed.suggestedByRule && (
                    <p className="text-xs text-fg-2">
                      Suggested by approved rule {row.matched.parsed.suggestedByRule.ruleId} (
                      {row.matched.parsed.suggestedByRule.citation}):{' '}
                      {row.matched.parsed.suggestedByRule.working}
                    </p>
                  )}

                  {/* Context word acknowledgement checkbox */}
                  {rowNeedsContextTick(row.matched.parsed) && (
                    <label className="flex items-center gap-2 text-xs font-medium text-amber-900">
                      <input
                        type="checkbox"
                        checked={row.contextChecked}
                        onChange={(e) =>
                          updateRow(row.rowId, (r) => ({ ...r, contextChecked: e.target.checked }))
                        }
                        data-testid={`voice-context-check-${String(row.matched.parsed.index)}`}
                      />
                      <span>
                        {row.matched.parsed.contextKinds.length > 0
                          ? 'Patient context noted (' +
                            row.matched.parsed.contextKinds.join(', ') +
                            ') — quantity verified manually'
                          : 'Duration noted. I checked the quantity.'}
                      </span>
                    </label>
                  )}
                </div>
              );
            })}

            {addError && (
              <Banner tone="expired" role="alert">
                {addError}
              </Banner>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <Button
                variant="ghost"
                onClick={() => {
                  wipeMemory();
                  onClose();
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={!canAdd}
                onClick={() => void handleAddToCart()}
                data-testid="voice-sale-add-btn"
              >
                {adding
                  ? 'Adding…'
                  : `Add ${String(rows.length)} ${rows.length === 1 ? 'item' : 'items'} to cart`}
              </Button>
            </div>
          </div>
        )}
      </fieldset>
    </Modal>
  );
}
