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
  isEligibleVoiceProduct,
  isProtectedVoiceName,
  phoneticCandidates,
  VOICE_SALE_RECORD_MAX_LINES,
  parseVoiceOrder,
  buildSpeechHints,
  resolveSpokenQuantity,
  resolveVoiceLineMatch,
  voiceDirectionsCarryOver,
  voiceNameRelation,
  type VoiceMatchProduct,
  type VoiceSearchHit,
} from '@dawa/core/voice-sale';
import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalOutcome, ApprovalRequest } from '../auth/ApprovalPrompt.js';
import { getAppLedger } from '../db/client.js';
import type { PosProductRecord } from '../pos/RetailPos.js';
import { Banner, Button, Modal } from '../ui/components.js';
import { peekVoiceDraft, recordPendingVoiceDraft } from './draft-store.js';
import {
  learnedBareUnitFor,
  learnedProductsFor,
  recordVoiceChoices,
  type VoiceLearningEntry,
} from './learning.js';
import { VoiceSaleRow } from './VoiceSaleRow.js';
import {
  buildRowFromMatch,
  rowSelectedProduct,
  rowSelectedUnit,
  rowParsedQty,
  rowNeedsContextTick,
  rowProblem,
  combinedStockProblems,
  type ConfirmRowState,
  displayUnit,
} from './confirm-row.js';
import { browserWhisperOn } from '../guided-sale/flag.js';
import { SpeechPackPrompt } from './SpeechPackPrompt.js';
import {
  CLOUD_SPEECH_EVENT,
  CLOUD_SPEECH_NOTICE,
  cloudSpeechChosen,
  cloudSpeechNoticeSeen,
  markCloudSpeechNoticeSeen,
} from './cloud-speech.js';
import { loadCloudIdentity } from '../reading/identity.js';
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

// Voice sale no longer needs NDA numbers (Edwin, 19 Dec 2026): stock is ready at once.
const STOCK_READY: ReadonlySet<string> = new Set();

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

/**
 * What this sale teaches Voice sale: heard name -> product for misheard, partial, learned or
 * changed picks, and the unit used for a bare count. Lines that mention a patient are skipped.
 */
function learningEntries(
  rows: readonly ConfirmRowState[],
  productsById: ReadonlyMap<string, VoiceMatchProduct>,
): VoiceLearningEntry[] {
  const entries: VoiceLearningEntry[] = [];
  for (const row of rows) {
    const { parsed, matchKind, learned } = row.matched;
    const product = rowSelectedProduct(row, productsById);
    const unit = rowSelectedUnit(row, product);
    if (!product || !unit || !parsed.productPhrase || parsed.contextKinds.length) continue;
    entries.push({
      phrase: parsed.productPhrase,
      productId: product.id,
      learnName: row.productChanged || learned || matchKind !== 'exact',
      bareCountUnit:
        parsed.qty !== null && parsed.unitKind === null && !parsed.regimen ? unit.level : null,
    });
  }
  return entries;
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
  const browserTest = browserWhisperOn(userRole);
  const [seconds, setSeconds] = useState<number>();
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [engine, setEngine] = useState<SpeechEngine>({
    source: speechAvailabilityOverride === 'available' ? 'on_device' : 'typed',
    browser: speechAvailabilityOverride ?? 'unavailable',
    model: { state: 'unavailable' },
  });
  const cloudOn = engine.source === 'on_device_whisper' && !!engine.cloud;
  // First use of cloud speech on this computer: the notice must be read before anything is sent.
  const [cloudNoticeOk, setCloudNoticeOk] = useState(cloudSpeechNoticeSeen);
  const [speechNote, setSpeechNote] = useState<string | null>(null);
  const heardLocallyRef = useRef(false);
  const canSpeak =
    engine.source !== 'typed' &&
    !(engine.source === 'on_device_whisper' && engine.browserWhisper && !browserTest) &&
    !(cloudOn && !cloudNoticeOk);
  const browserAvailability = engine.source === 'on_device_whisper' ? null : engine.browser;
  const [showNotice, setShowNotice] = useState(() => !noticeAlreadySeen());
  // Test hook only: null keeps the panel in its loading state.
  const ndaIds = ndaRegisteredOverride === undefined ? STOCK_READY : ndaRegisteredOverride;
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
    setSeconds(undefined);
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
  const [cloudChoice, setCloudChoice] = useState(cloudSpeechChosen);
  useEffect(() => {
    const refresh = () => setCloudChoice(cloudSpeechChosen());
    window.addEventListener(CLOUD_SPEECH_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(CLOUD_SPEECH_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);
  useEffect(() => {
    if (!open || locked || !userId) return;
    let live = true;
    const lifetime = new AbortController();
    if (browserTest)
      setEngine({
        source: 'typed',
        browser: 'unavailable',
        model: { state: 'unavailable' },
        notice: 'Checking Whisper on this device…',
      });
    void (async () => {
      // Cloud speech needs this computer's licence to sign each recording.
      const identity = cloudChoice ? await loadCloudIdentity().catch(() => null) : null;
      if (cloudChoice && !identity && live)
        setSpeechNote('Cloud speech needs an activated licence. Using this computer.');
      const choice = await chooseSpeechEngine(speechGlobalOverride, speechAvailabilityOverride, {
        browserTest: browserTest ? lifetime.signal : undefined,
        ...(identity
          ? {
              cloud: {
                options: { identity },
                onFallback: (line: string) => {
                  heardLocallyRef.current = true;
                  setSpeechNote(line);
                },
              },
            }
          : {}),
      });
      if (live) setEngine(choice);
    })();
    return () => {
      live = false;
      lifetime.abort();
    };
  }, [
    open,
    locked,
    userId,
    speechAvailabilityOverride,
    speechGlobalOverride,
    speechCheck,
    browserTest,
    cloudChoice,
  ]);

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
      if (!ndaIds || p.totalSellableBase <= 0) continue;
      map.set(id, toVoiceMatchProduct(p));
    }
    return map;
  }, [productsById, ndaIds]);
  // Every product, eligible or not, so an empty line can say why.
  const allMatchProductsById = useMemo(() => {
    const map = new Map<string, VoiceMatchProduct>();
    for (const [id, p] of productsById) map.set(id, toVoiceMatchProduct(p));
    return map;
  }, [productsById]);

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
              ndaRegistered: true,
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
      !canSpeak ||
      engine.source === 'typed'
    )
      return;
    setSpeechError(null);
    setSpeechNote(null);
    heardLocallyRef.current = false;
    setSeconds(undefined);
    let started: number | undefined;
    const timeStart = () => {
      if (browserTest || cloudOn) started = performance.now();
    };
    invalidate();
    const seq = understandSeqRef.current;
    const onError = (message: string, engineFailed = false) => {
      if (seq !== understandSeqRef.current) return;
      setSpeechError(message);
      if (usingWhisper && engineFailed) {
        setEngine({ source: 'typed', browser: 'unavailable', model: { state: 'invalid' } });
        void chooseSpeechEngine(speechGlobalOverride, speechAvailabilityOverride, {
          skipWhisper: true,
        }).then((next) => {
          if (seq === understandSeqRef.current) {
            setEngine(next);
            if (browserTest || cloudOn)
              setSpeechError(
                next.source === 'on_device'
                  ? `${cloudOn ? 'Cloud speech' : 'Whisper'} failed. Try again with local browser speech.`
                  : `${cloudOn ? 'Cloud speech' : 'Whisper'} failed. Type the order instead.`,
              );
          }
        });
      }
    };
    const baseText = text.trim();
    const onTranscript = (spoken: string) => {
      if (seq !== understandSeqRef.current) return;
      if (started !== undefined) setSeconds((performance.now() - started) / 1000);
      setInputMode(cloudOn && !heardLocallyRef.current ? 'cloud_speech' : 'on_device_speech');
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
              timeStart();
              setListening(false);
              setTranscribing(true);
            },
          })
        : startOnDeviceSpeech({
            lang: 'en-US',
            globalObj: speechGlobalOverride,
            onProcessing: timeStart,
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
    canSpeak,
    cloudOn,
    browserTest,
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
    const onVisibility = () => {
      if (document.hidden) stopListening();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', stopListening);
    window.addEventListener('blur', stopListening);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', stopListening);
      window.removeEventListener('blur', stopListening);
    };
  }, [open, locked, userId, canSpeak, pressTalk, releaseTalk, stopListening, talkKey]);

  const handleUnderstand = useCallback(async () => {
    stopListening();
    setAddError(null);
    const seq = ++understandSeqRef.current;
    if (!ndaIds) return;
    setSpeechError(null);
    const order = parseVoiceOrder(text, { protectedNames });
    setConfirmActive(false);
    setRows([]);
    const hitsPerLine = await Promise.all(
      order.lines.map(async (line) =>
        line.productPhrase ? searchCatalogue(line.searchQuery, 48) : [],
      ),
    ).catch(() => null);
    if (understandSeqRef.current !== seq) return;
    if (!hitsPerLine) {
      setSpeechError('Stock search failed. Check the order again.');
      return;
    }
    let stockNames: { id: string; names: string[] }[] | null = null;
    const soundsLikeStock = (phrase: string) => {
      stockNames ??= [...matchProductsById.values()].map((p) => ({
        id: p.id,
        names: [p.brandName, p.genericName],
      }));
      return phoneticCandidates(phrase, stockNames, 5);
    };
    const nextRows = order.lines.map((line, i) => {
      const hits = hitsPerLine[i] ?? [];
      // Look for close-sounding stock names ("banado" for Panadol) only when the search found
      // no product with the heard name or a longer brand of it.
      const named = hits.some((h) => {
        const p = matchProductsById.get(h.productId);
        const relation = p ? voiceNameRelation(line, p) : null;
        return relation === 'exact' || relation === 'family';
      });
      const matched = resolveVoiceLineMatch({
        parsed: line,
        hits,
        productsById: matchProductsById,
        allProductsById: allMatchProductsById,
        defaultUnitChoice,
        dutyScope,
        soundsLikeIds: named || !line.productPhrase ? [] : soundsLikeStock(line.productPhrase),
        learnedIds:
          userId && line.productPhrase ? learnedProductsFor(userId, line.productPhrase) : [],
        learnedBareUnit: (productId) => (userId ? learnedBareUnitFor(userId, productId) : null),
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
    allMatchProductsById,
    ndaIds,
    defaultUnitChoice,
    dutyScope,
    protectedNames,
    userId,
  ]);

  const runManualSearch = useCallback(
    async (rowId: string, query: string, phonetic = false) => {
      const trimmed = query.trim();
      const searchId = ++understandSeqRef.current;
      // Each row owns its pending result. Editing another row must not discard it.
      setRows((prev) =>
        prev.map((r) =>
          r.rowId === rowId
            ? {
                ...r,
                manualSearchQuery: query,
                manualSearchHits: [],
                searchId: trimmed ? searchId : null,
              }
            : r,
        ),
      );
      if (!trimmed) return;
      // A manual search is independent of the order. Only show spelling suggestions
      // when the dispenser requests them. Sell's synonym expansion can cross brands.
      const hits = phonetic
        ? phoneticCandidates(
            trimmed,
            [...matchProductsById.values()].map((p) => ({
              id: p.id,
              names: [p.brandName, p.genericName],
            })),
          ).map((productId) => ({ productId }))
        : await Promise.resolve()
            .then(() => searchCatalogue(trimmed, 48))
            .catch(() => []);
      const terms = trimmed
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      const matched = hits
        .map((h) => matchProductsById.get(h.productId))
        .filter((p): p is VoiceMatchProduct => {
          if (!p || !isEligibleVoiceProduct(p, ndaIds)) return false;
          const name = [p.brandName, p.genericName, p.strengthValue + p.strengthUnit, p.dosageForm]
            .join(' ')
            .toLowerCase();
          return phonetic || (terms.length > 0 && terms.every((term) => name.includes(term)));
        });
      setRows((prev) =>
        prev.map((r) =>
          r.rowId === rowId && r.searchId === searchId
            ? { ...r, searchId: null, manualSearchHits: matched }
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
        const resolvedQty = resolveSpokenQuantity(
          row.matched.parsed,
          prod,
          defaultUnitChoice,
          userId ? learnedBareUnitFor(userId, prod.id) : null,
        );
        const warning = rank === null ? null : row.matched.soundAlikeLabel;
        // Only the ranked dropdown contains compatible alternatives. Keep fresh
        // entry for manual replacements and mismatches shown for correction.
        const reset =
          (rank === null || !row.matched.selectedProduct) &&
          !resolvedQty.usedDefaultQty &&
          !voiceDirectionsCarryOver(row.matched.parsed, prod);
        const topId = row.matched.candidates[0]?.product.id ?? null;
        return {
          ...row,
          matched: {
            ...row.matched,
            selectedProduct: prod,
            soundAlikeLabel: warning,
            selectedRank: rank,
            quantity: resolvedQty,
            flags: [
              ...new Set<VoiceSaleFlag>([
                ...row.matched.parsed.flags,
                ...row.matched.flags.filter((f) => f === 'close_match' || f === 'sound_alike'),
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
          qtyText:
            !reset && !resolvedQty.usedDefaultQty && resolvedQty.qtyInUnit !== null
              ? String(resolvedQty.qtyInUnit)
              : '',
          defaultQtyConfirmed: !resolvedQty.usedDefaultQty,
          manualSearchOpen: false,
          searchId: null,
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

  const problems = useMemo(() => {
    const own = rows.map((r) => rowProblem(r, rowSelectedProduct(r, matchProductsById)));
    // The same product on several rows must fit the stock together.
    const combined = combinedStockProblems(rows, matchProductsById);
    return own.map((problem, i) => problem ?? combined[i] ?? null);
  }, [rows, matchProductsById]);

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
    problems.every((problem) => problem === null) &&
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
            String(qty) +
              ' ' +
              displayUnit(unit.name) +
              ' (' +
              String(qty * unit.baseQty) +
              ' base units)',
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
      recordVoiceChoices(userId, learningEntries(rows, matchProductsById));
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

  const cancel = () => {
    wipeMemory();
    onClose();
  };

  return (
    <Modal label="Voice sale (experimental)" size="md">
      <fieldset
        hidden={locked || !userId}
        disabled={adding || locked || !userId}
        className="min-w-0 space-y-2 text-sm"
        data-testid="voice-sale-panel"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Voice sale</h2>
          {text.trim() && (
            <Button
              size="sm"
              variant="ghost"
              onClick={wipeMemory}
              data-testid="voice-sale-clear-btn"
            >
              Clear
            </Button>
          )}
        </div>
        {showNotice && (
          <Banner tone="low" data-testid="voice-sale-privacy-notice">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Keep patient names and illnesses private. Say only medicines and quantities. Speech
                stays on this computer.
              </span>
              <Button
                size="sm"
                onClick={() => {
                  markNoticeSeen();
                  setShowNotice(false);
                }}
                data-testid="voice-sale-notice-ok"
              >
                Got it
              </Button>
            </div>
          </Banner>
        )}

        <div className="space-y-2">
          {canSpeak && (
            <Button
              size="xl"
              className="w-full touch-none select-none"
              style={{ whiteSpace: 'normal' }}
              aria-pressed={listening}
              variant={listening ? 'danger' : 'tonal'}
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
          {canSpeak && (listening || transcribing) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={stopListening}
              data-testid="voice-sale-mic-cancel-btn"
            >
              Discard recording
            </Button>
          )}

          {browserTest && engine.source !== 'on_device_whisper' && engine.notice && (
            <p role="status" className="text-xs text-fg-2">
              {engine.notice}
            </p>
          )}
          {cloudOn && !cloudNoticeOk && (
            <Banner tone="low" data-testid="voice-sale-cloud-notice">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{CLOUD_SPEECH_NOTICE}</span>
                <Button
                  size="sm"
                  onClick={() => {
                    markCloudSpeechNoticeSeen();
                    setCloudNoticeOk(true);
                  }}
                  data-testid="voice-sale-cloud-notice-ok"
                >
                  OK
                </Button>
              </div>
            </Banner>
          )}
          {speechNote && (
            <p className="text-xs text-fg-2" role="status" data-testid="voice-sale-speech-note">
              {speechNote}
            </p>
          )}
          {browserTest &&
            !cloudOn &&
            engine.source === 'on_device_whisper' &&
            seconds === undefined && (
              <p className="text-xs text-fg-2">Whisper medium.en · WebGPU</p>
            )}
          {cloudOn && seconds === undefined && (
            <p className="text-xs text-fg-2">Cloud speech · Whisper large v3 turbo</p>
          )}
          {(browserTest || cloudOn) && seconds !== undefined && (
            <p className="text-xs text-fg-2" role="status" data-testid="voice-sale-seconds">
              {cloudOn && !heardLocallyRef.current
                ? 'Cloud speech'
                : usingWhisper
                  ? 'Whisper'
                  : 'Local browser speech'}{' '}
              · Transcribed in {seconds.toFixed(2)} s
            </p>
          )}
          {!ndaIds && <span>Checking stock registration…</span>}
          {(browserAvailability === 'downloadable' || browserAvailability === 'downloading') && (
            <SpeechPackPrompt
              status={browserAvailability}
              globalObj={speechGlobalOverride}
              onChanged={recheckSpeech}
            />
          )}
          <textarea
            autoComplete="off"
            spellCheck={false}
            autoCorrect="off"
            rows={2}
            aria-label="Speak or type the order"
            value={locked || !userId ? '' : text}
            onChange={(e) => {
              invalidate();
              stopListening();
              setText(e.target.value);
              setInputMode('typed');
            }}
            placeholder="Type an order, e.g. Panadol 3 tablets"
            className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm"
            data-testid="voice-sale-input"
          />
          {!browserTest && browserAvailability === 'unavailable' && (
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

        {confirmActive && (
          <div className="space-y-2" data-testid="voice-sale-confirm">
            {rows.length === 0 && <p>Say or type a medicine and quantity above.</p>}
            {rows.map((row, i) => (
              <VoiceSaleRow
                key={row.rowId}
                row={row}
                product={rowSelectedProduct(row, matchProductsById)}
                problem={problems[i] ?? null}
                update={(change) => updateRow(row.rowId, (r) => ({ ...r, ...change }))}
                pick={(product, rank) => pickProductForRow(row.rowId, product, rank)}
                search={(query, phonetic) => void runManualSearch(row.rowId, query, phonetic)}
                remove={() => removeRow(row.rowId)}
              />
            ))}
            {(needsPharmacistContextCheck || rxProductsInRows.length > 0) && (
              <p className="text-xs font-medium" data-testid="voice-sale-context-banner">
                {needsPharmacistContextCheck
                  ? 'Pharmacist check required for patient details.'
                  : 'Pharmacist check required for prescription items.'}
              </p>
            )}
            {addError && (
              <Banner tone="expired" role="alert">
                {addError}
              </Banner>
            )}
          </div>
        )}

        <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t border-slate-200 bg-white pt-2">
          <Button variant="ghost" onClick={cancel} data-testid="voice-sale-close">
            Cancel
          </Button>
          {confirmActive ? (
            <Button
              variant="primary"
              disabled={!canAdd}
              onClick={() => void handleAddToCart()}
              data-testid="voice-sale-add-btn"
            >
              {adding ? 'Adding…' : `Add ${String(rows.length)} to cart`}
            </Button>
          ) : (
            <Button
              variant="primary"
              onClick={() => void handleUnderstand()}
              disabled={!ndaIds || !text.trim() || listening || transcribing}
              data-testid="voice-sale-understand-btn"
            >
              Check order
            </Button>
          )}
        </div>
      </fieldset>
    </Modal>
  );
}
