import {
  customerBalanceUgx,
  deriveWholesaleOrder,
  effectiveMinShelfLifeMonths,
  evaluateCreditLimit,
  evaluateWholesaleCompliance,
  formatExpiryMmYyyy,
  formatUgx,
  generateUlid,
  AUTO_DOCUMENT_NUMBER,
  parseQtyPrefixedSearch,
  resolveUnitPrice,
  toKampalaIsoDate,
  ugx,
  type AppSettings,
  type OrderItemInput,
  type OrderProductInput,
  type PriceBreak,
} from '@dawa/core';
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { useClearApproverOnUserChange, usableCarriedApprover } from '../auth/approver.js';
import { useAuth } from '../auth/context.js';
import { actorId } from '../auth/session.js';
import { runWithApproval } from '../auth/with-approval.js';
import { getAppLedger } from '../db/client.js';
import { WHOLESALE_DRAFT_CART_ID } from '../db/draft-ids.js';
import { phoneHub } from '../phone-link/hub.js';
import { barcodeFromScan } from '../products/scan-code.js';
import {
  loadPriceBreaks,
  productsByBarcode,
  searchProducts,
  type WsCustomer,
  type WsProduct,
} from './data.js';
import { DocumentPreview } from './DocumentPreview.js';
import { deskContext, errorMessage } from './ledger-ctx.js';
import { parseWholeNumber } from './whole-number.js';

const DRAFT_ID = WHOLESALE_DRAFT_CART_ID;

/**
 * The order as the builder opens it, before the clerk touches anything. The customer and the items
 * are one order: a saved draft is taken whole only while the order is still this very object, and
 * once the clerk has changed anything (added, removed, cleared, picked a customer) the clerk's
 * order is kept whole and saved, emptied too (T54, PR #186 review).
 */
const UNTOUCHED: { customerId: string | null; items: OrderItemInput[] } = {
  customerId: null,
  items: [],
};

type PayMode = 'paid' | 'credit' | 'part';
/** The number boxes on an order row. */
type RowField = 'qty' | 'price' | 'discount';
type PayMethod = 'cash' | 'momo_mtn' | 'momo_airtel' | 'card';

function addDaysIso(days: number): string {
  return toKampalaIsoDate(Date.now() + days * 86_400_000);
}

export interface InvoiceBuilderProps {
  settings: AppSettings;
  products: readonly WsProduct[];
  customers: readonly WsCustomer[];
  onLedgerChanged: () => void;
  onActiveChange: (active: boolean) => void;
}

export function InvoiceBuilder({
  settings,
  products,
  customers,
  onLedgerChanged,
  onActiveChange,
}: InvoiceBuilderProps) {
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [order, setOrder] = useState(UNTOUCHED);
  const { customerId, items } = order;
  /** Set by the clerk's own changes (these two setters), never by loading the draft. */
  const touched = useRef(false);
  const setItems = useCallback((u: SetStateAction<OrderItemInput[]>) => {
    touched.current = true;
    setOrder((o) => ({ ...o, items: typeof u === 'function' ? u(o.items) : u }));
  }, []);
  const setCustomerId = useCallback((id: string | null) => {
    touched.current = true;
    setOrder((o) => ({ ...o, customerId: id }));
  }, []);
  /** A saved draft arrived after the clerk had started a new order, which was saved over it. */
  const [draftSetAside, setDraftSetAside] = useState(false);
  const [query, setQuery] = useState('');
  const [hitIdx, setHitIdx] = useState(0);
  const [breaks, setBreaks] = useState<Map<string, PriceBreak[]>>(new Map());
  const [balanceUgx, setBalanceUgx] = useState(0);
  const [payMode, setPayMode] = useState<PayMode>('paid');
  const [payMethod, setPayMethod] = useState<PayMethod>('cash');
  const [partPaid, setPartPaid] = useState('');
  const [payRef, setPayRef] = useState('');
  const [dueDate, setDueDate] = useState(addDaysIso(0));
  const [ackWarn, setAckWarn] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [shortReasons, setShortReasons] = useState<Record<string, string>>({});
  // What was typed in a row's number box while it is NOT a whole number (R4-N2): the box shows it
  // in red and the invoice waits, instead of the number being quietly changed.
  const [badInputs, setBadInputs] = useState<Record<string, string>>({});
  const { can, requestApproval, user: signedInUser } = useAuth();
  // Credit over the limit: the signed-in user may hold the right themselves, or a second person
  // with it approves (their id goes on the op as the approver).
  const [creditApprover, setCreditApprover] = useState<string | null>(null);
  const [pinApproved, setPinApproved] = useState(false);
  // A credit-limit approval belongs to one person's session: a user switch or lock drops it.
  useClearApproverOnUserChange(signedInUser?.id ?? null, () => {
    setCreditApprover(null);
    setPinApproved(false);
  });
  const [signed, setSigned] = useState({
    ref: '',
    name: '',
    address: '',
    occupation: '',
    purpose: '',
  });
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [issuedDocId, setIssuedDocId] = useState<string | null>(null);
  const [draftLoaded, setDraftLoaded] = useState(false);

  const customer = customers.find((c) => c.id === customerId) ?? null;
  const todayIso = toKampalaIsoDate(Date.now());

  // --- draft persistence: an in-progress order survives a restart (HANDOFF §4 rule 10) -----
  useEffect(() => {
    void (async () => {
      try {
        const { db } = await getAppLedger();
        const row = await db
          .selectFrom('parked_carts')
          .selectAll()
          .where('id', '=', DRAFT_ID)
          .executeTakeFirst();
        if (row) {
          const parsed = JSON.parse(row.payload_json) as {
            customerId: string | null;
            items: OrderItemInput[];
          };
          // On a slow computer the clerk may already have started an order: that wins, whole
          // (T54): never the draft's customer with the clerk's items, or the other way round.
          if (touched.current) {
            setDraftSetAside(true);
          } else {
            setOrder((cur) =>
              cur === UNTOUCHED ? { customerId: parsed.customerId, items: parsed.items } : cur,
            );
          }
        }
      } catch {
        // ignore a corrupt draft
      }
      setDraftLoaded(true);
    })();
  }, []);

  useEffect(() => {
    // Before the saved draft is read, the untouched order must not be written (it would delete
    // the draft unread). Once the clerk has touched the order, what is on screen is saved at once,
    // an emptied order too, so leaving straight away loses nothing and brings nothing back (T54).
    if (!draftLoaded && order === UNTOUCHED) return;
    void (async () => {
      try {
        const { db, deviceId } = await getAppLedger();
        if (items.length === 0) {
          await db.deleteFrom('parked_carts').where('id', '=', DRAFT_ID).execute();
          return;
        }
        const payload = JSON.stringify({ customerId, items });
        const nowIso = new Date().toISOString();
        await db
          .insertInto('parked_carts')
          .values({
            id: DRAFT_ID,
            label: 'Wholesale draft',
            branch_id: 'br-main',
            device_id: deviceId,
            payload_json: payload,
            updated_at: nowIso,
          })
          .onConflict((oc) =>
            oc.column('id').doUpdateSet({ payload_json: payload, updated_at: nowIso }),
          )
          .execute();
      } catch {
        // non-fatal
      }
    })();
  }, [order, items, customerId, draftLoaded]);

  useEffect(() => {
    onActiveChange(items.length > 0 || issuedDocId !== null);
  }, [items.length, issuedDocId, onActiveChange]);

  // --- customer-dependent data ------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    void loadPriceBreaks(customer?.price_list_id ?? null).then((m) => {
      if (!cancelled) setBreaks(m);
    });
    return () => {
      cancelled = true;
    };
  }, [customer?.price_list_id]);

  useEffect(() => {
    let cancelled = false;
    if (!customerId) {
      setBalanceUgx(0);
      return;
    }
    void getAppLedger().then(({ db }) =>
      customerBalanceUgx(db, customerId).then((b) => {
        if (!cancelled) setBalanceUgx(b);
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [customerId, issuedDocId]);

  useEffect(() => {
    setDueDate(addDaysIso(customer?.terms_days ?? 0));
  }, [customer?.id, customer?.terms_days]);

  // --- derived order ----------------------------------------------------------------------
  const productMap = useMemo(() => {
    const m = new Map<string, OrderProductInput>();
    for (const p of products) {
      m.set(p.id, { ...p, priceBreaks: breaks.get(p.id) ?? [] });
    }
    return m;
  }, [products, breaks]);
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const minShelf = effectiveMinShelfLifeMonths(
    customer?.min_shelf_life_months,
    settings.wholesale.minShelfLifeMonths,
  );
  const derived = useMemo(
    () =>
      deriveWholesaleOrder({
        items,
        products: productMap,
        asOfDateIso: todayIso,
        minShelfLifeMonths: minShelf,
        minMarginPercent: settings.wholesale.minMarginPercent,
      }),
    [items, productMap, todayIso, minShelf, settings.wholesale.minMarginPercent],
  );

  const subtotal = derived.lines.reduce((a, l) => a + l.qty * l.unitPriceUgx, 0);
  const discount = derived.lines.reduce((a, l) => a + l.discountUgx, 0);
  const total = subtotal - discount;
  const partPaidUgx = parseWholeNumber(partPaid, { max: total });
  const partPaidBad = payMode === 'part' && partPaid.trim() !== '' && partPaidUgx === null;
  const paidNow =
    payMode === 'paid' ? total : payMode === 'credit' ? 0 : partPaidBad ? 0 : (partPaidUgx ?? 0);
  const creditUgx = total - paidNow;

  const compliance = useMemo(
    () =>
      evaluateWholesaleCompliance({
        settings,
        customer: customer
          ? { licenceNo: customer.licence_no, licenceExpiry: customer.licence_expiry }
          : null,
        lines: derived.lines.map((l) => ({ productId: l.productId, regClass: l.regClass })),
        asOfDateIso: todayIso,
      }),
    [settings, customer, derived.lines, todayIso],
  );
  const warnKey = compliance.warnings.map((w) => w.ruleId).join('|');
  useEffect(() => {
    setAckWarn(false);
  }, [warnKey]);

  const creditEval = evaluateCreditLimit({
    mode: settings.wholesale.creditLimitMode,
    limitUgx: customer?.credit_limit ?? null,
    outstandingUgx: balanceUgx,
    newCreditUgx: creditUgx,
  });
  useEffect(() => {
    setPinApproved(false);
    setCreditApprover(null);
  }, [creditUgx, customerId]);

  const shortItems = [...new Set(derived.lines.filter((l) => l.shortDated).map((l) => l.itemKey))];
  const shortReasonsMissing = shortItems.some((k) => !(shortReasons[k] ?? '').trim());
  const signedRequired = compliance.signedOrder.required;
  const signedMissing = signedRequired && signed.ref.trim() === '';

  const badFields = Object.keys(badInputs).filter((id) =>
    items.some((i) => id.startsWith(`${i.key}:`)),
  );
  // A price below the usual price, or below the minimum margin, is a discount: whoever may not give
  // discounts is asked for a manager PIN when they issue (R4-M1; the command layer decides).
  const usualPrice = (item: OrderItemInput): number | null => {
    const unit = productMap.get(item.productId)?.units.find((u) => u.level === item.unitLevel);
    if (!unit || !Number.isSafeInteger(item.qty) || item.qty <= 0) return null;
    return resolveUnitPrice(
      productMap.get(item.productId)?.priceBreaks ?? [],
      item.unitLevel,
      item.qty,
      unit.sellPriceUgx,
    ).priceUgx as number;
  };
  const priceCut =
    items.some((i) => {
      const usual = usualPrice(i);
      return (
        i.priceOverrideUgx !== undefined &&
        i.priceOverrideUgx !== null &&
        usual !== null &&
        i.priceOverrideUgx < usual
      );
    }) || derived.lines.some((l) => l.belowMargin);
  const pricePinNeeded = priceCut && !can('sale.discount');

  const blockers: string[] = [];
  if (items.length === 0) blockers.push('Add at least one item');
  if (derived.errors.length > 0) blockers.push('Fix the items marked in red');
  if (badFields.length > 0) blockers.push('Use whole numbers in the boxes marked in red');
  if (partPaidBad) blockers.push('Amount paid now must be a whole number, no more than the total');
  if (compliance.blocks.length > 0) blockers.push('Blocked by owner setting (buyer licence)');
  if (signedMissing) blockers.push('Signed order reference required');
  if (compliance.warnings.length > 0 && !ackWarn) blockers.push('Acknowledge the warning');
  if (shortReasonsMissing) blockers.push('Reason needed for short-dated stock');
  if (creditUgx > 0 && !customerId) blockers.push('Choose a customer for credit');
  if (creditUgx > 0 && !dueDate) blockers.push('Set a due date');
  if (creditEval.outcome === 'block')
    blockers.push('Credit limit exceeded (blocked by owner setting)');
  const creditCleared = pinApproved || can('wholesale.credit_override');
  if (creditEval.outcome === 'pin' && !creditCleared)
    blockers.push('Manager PIN needed: credit limit exceeded');
  const canIssue = blockers.length === 0 && !submitting;

  // --- actions ----------------------------------------------------------------------------
  const hits = useMemo(() => {
    const { query: q } = parseQtyPrefixedSearch(query);
    return searchProducts(products, q);
  }, [products, query]);

  const addProduct = useCallback(
    (p: WsProduct, qty: number) => {
      const unit = p.units[0];
      if (!unit) {
        setError(`${p.brandName} has no selling units`);
        return;
      }
      setError(null);
      setItems((prev) => {
        const existing = prev.find((i) => i.productId === p.id && i.unitLevel === unit.level);
        if (existing) {
          return prev.map((i) => (i.key === existing.key ? { ...i, qty: i.qty + qty } : i));
        }
        return [
          ...prev,
          {
            key: `it-${generateUlid()}`,
            productId: p.id,
            unitLevel: unit.level,
            qty,
            discountUgx: 0,
          },
        ];
      });
      setQuery('');
      setHitIdx(0);
      searchRef.current?.focus();
    },
    [setItems],
  );

  // Phone link (ADR-023): a barcode scanned on the phone adds its product, like a USB scanner
  // typing it into the search and pressing Enter (review R4-S4).
  const productsRef = useRef(products);
  productsRef.current = products;
  useEffect(
    () =>
      phoneHub.register({
        barcode: (text) => {
          const found = productsByBarcode(productsRef.current, text);
          if (found.length === 1 && found[0]) addProduct(found[0], 1);
          else if (found.length > 1) {
            // Two products share the code: show both and let the clerk pick.
            setQuery(barcodeFromScan(text));
            setHitIdx(0);
          } else setError(`No product has the barcode ${barcodeFromScan(text)}`);
        },
      }),
    [addProduct],
  );

  const patchItem = (key: string, patch: Partial<OrderItemInput>) =>
    setItems((prev) => prev.map((i) => (i.key === key ? { ...i, ...patch } : i)));

  /**
   * A row's number box. A whole number goes on the order at once; anything else ("2.5", "1e6.5",
   * an empty quantity) stays in the box, in red, and the invoice waits until it is fixed.
   * An empty price means the usual price again; an empty discount means none.
   */
  const setRowNumber = (key: string, field: RowField, text: string) => {
    const empty = text.trim() === '';
    const n = parseWholeNumber(text, field === 'qty' ? { min: 1 } : {});
    const ok = n !== null || (empty && field !== 'qty');
    const id = `${key}:${field}`;
    setBadInputs((prev) =>
      ok
        ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id))
        : { ...prev, [id]: text },
    );
    if (!ok) return;
    if (field === 'qty' && n !== null) patchItem(key, { qty: n });
    if (field === 'price') patchItem(key, { priceOverrideUgx: n });
    if (field === 'discount') patchItem(key, { discountUgx: n ?? 0 });
  };
  const rowBox = (key: string, field: RowField, value: string | number) => {
    const bad = badInputs[`${key}:${field}`];
    return {
      value: bad ?? value,
      'aria-invalid': bad !== undefined,
      className: `w-full rounded border px-1 py-1 text-right${field === 'qty' ? '' : ' font-mono'} ${
        bad !== undefined ? 'border-red-500 bg-red-50' : 'border-slate-300'
      }`,
    };
  };

  const repeatLastOrder = async () => {
    if (!customerId) return;
    const { db } = await getAppLedger();
    const last = await db
      .selectFrom('sales_documents')
      .select(['sale_id'])
      .where('customer_id', '=', customerId)
      .where('kind', '=', 'invoice')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!last?.sale_id) {
      setError('No previous order for this customer');
      return;
    }
    const lines = await db
      .selectFrom('sale_lines')
      .selectAll()
      .where('sale_id', '=', last.sale_id)
      .execute();
    const grouped = new Map<string, OrderItemInput>();
    for (const l of lines) {
      const k = `${l.product_id}:${l.unit_level}`;
      const prev = grouped.get(k);
      if (prev) prev.qty += l.qty;
      else
        grouped.set(k, {
          key: `it-${generateUlid()}`,
          productId: l.product_id,
          unitLevel: l.unit_level,
          qty: l.qty,
          discountUgx: 0,
        });
    }
    setItems([...grouped.values()]);
    setError(null);
  };

  const resetAfterIssue = () => {
    setItems([]);
    // The note was about the order just issued; the next order starts without it.
    setDraftSetAside(false);
    setIssuedDocId(null);
    setShortReasons({});
    setBadInputs({});
    setSigned({ ref: '', name: '', address: '', occupation: '', purpose: '' });
    setPartPaid('');
    setPayRef('');
    setPayMode('paid');
    setOverrideReason('');
    onLedgerChanged();
    searchRef.current?.focus();
  };

  const issue = useCallback(async () => {
    if (!canIssue) return;
    setSubmitting(true);
    setError(null);
    try {
      const { handle, ctx } = await deskContext(
        creditEval.outcome === 'pin' &&
          usableCarriedApprover(creditApprover, signedInUser?.id ?? null)
          ? { approverUserId: creditApprover as string }
          : {},
      );
      const { db, bus } = handle;
      const nowMs = Date.now();
      const createdAt = new Date(nowMs).toISOString();
      const documentId = `doc-${generateUlid(nowMs)}`;
      // Cash goes into a till, and a drawer belongs to the device it sits at (R4-M3): the invoice
      // joins THIS device's open shift, never another till's that arrived by sync.
      const openShift = await db
        .selectFrom('shifts')
        .select('id')
        .where('status', '=', 'open')
        .where('device_id', '=', handle.deviceId)
        .orderBy('opened_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (paidNow > 0 && payMethod === 'cash' && !openShift) {
        setError(
          'Cash must go into an open shift on this computer. Open a shift on the Retail POS first, or take mobile money or card.',
        );
        return;
      }
      // The numbers are taken as the invoice is written, so two quick invoices never share one.
      const number = AUTO_DOCUMENT_NUMBER;
      const deliveryNoteNo = AUTO_DOCUMENT_NUMBER;

      const signedOrder =
        compliance.signedOrder.applies && signed.ref.trim() !== ''
          ? {
              signedOrderId: `so-${documentId}`,
              mode: 'reference' as const,
              ref: signed.ref.trim(),
              purchaserName: signed.name.trim() || null,
              purchaserAddress: signed.address.trim() || null,
              occupation: signed.occupation.trim() || null,
              purpose: signed.purpose.trim() || null,
            }
          : undefined;
      const overrides =
        settings.compliance.logOverrides && compliance.warnings.length > 0
          ? compliance.warnings.map((w) => ({
              ruleId: w.ruleId,
              reason: overrideReason.trim() || null,
            }))
          : undefined;

      const issued = await runWithApproval(
        requestApproval,
        (approverUserId) =>
          bus.dispatch(
            {
              type: 'wholesale.invoice_issued',
              payload: {
                documentId,
                saleId: `sale-${generateUlid(nowMs)}`,
                number,
                deliveryNoteNo,
                customerId,
                customerName: customer?.name ?? 'Walk-in',
                cashierId: actorId(),
                shiftId: openShift?.id ?? null,
                subtotalUgx: subtotal,
                discountUgx: discount,
                taxUgx: 0,
                totalUgx: total,
                createdAt,
                dueDate: creditUgx > 0 ? dueDate : null,
                lines: derived.lines.map((l) => ({
                  lineId: `sl-${generateUlid(nowMs)}`,
                  productId: l.productId,
                  batchId: l.batchId,
                  batchNo: l.batchNo,
                  expiryDate: l.expiryDate,
                  movementId: `mov-${generateUlid(nowMs)}`,
                  unitLevel: l.unitLevel,
                  qty: l.qty,
                  qtyBase: l.qtyBase,
                  unitPriceUgx: l.unitPriceUgx,
                  discountUgx: l.discountUgx,
                  costBaseUgx: l.costBaseUgx,
                  shelfLifeOverrideReason: l.shortDated
                    ? (shortReasons[l.itemKey]?.trim() ?? null)
                    : null,
                })),
                payments:
                  paidNow > 0
                    ? [
                        {
                          paymentId: `pay-${generateUlid(nowMs)}`,
                          method: payMethod,
                          amountUgx: paidNow,
                          ref: payRef.trim() || null,
                        },
                      ]
                    : [],
                creditUgx,
                ...(signedOrder ? { signedOrder } : {}),
                ...(overrides ? { complianceOverrides: overrides } : {}),
              },
            },
            { ...ctx, nowMs, ...(approverUserId ? { approverUserId } : {}) },
          ),
        ctx.approverUserId ?? null,
      );
      if (!issued) {
        setSubmitting(false);
        return;
      }
      setIssuedDocId(documentId);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }, [
    canIssue,
    creditEval.outcome,
    creditApprover,
    signedInUser?.id,
    requestApproval,
    compliance,
    signed,
    settings.compliance.logOverrides,
    overrideReason,
    customerId,
    customer?.name,
    subtotal,
    discount,
    total,
    creditUgx,
    dueDate,
    derived.lines,
    shortReasons,
    paidNow,
    payMethod,
    payRef,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === 'Enter') {
        e.preventDefault();
        void issue();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [issue]);

  if (issuedDocId) {
    return <DocumentPreview documentId={issuedDocId} onClose={resetAfterIssue} />;
  }

  const errorByItem = new Map(derived.errors.map((e) => [e.itemKey, e.message]));

  return (
    <div className="space-y-4" data-testid="ws-invoice-builder">
      {draftSetAside && (
        <p className="text-sm text-slate-600" data-testid="ws-draft-set-aside">
          A saved order was replaced because you had already started a new one.
        </p>
      )}
      <div className="grid gap-3 md:grid-cols-3">
        <label className="text-sm">
          <span className="text-xs uppercase tracking-wider text-slate-500">Customer</span>
          <select
            data-testid="ws-customer-select"
            value={customerId ?? ''}
            onChange={(e) => setCustomerId(e.target.value || null)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-2"
          >
            <option value="">Walk-in (cash)</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <div className="text-sm">
          <div className="text-xs uppercase tracking-wider text-slate-500">Account</div>
          <div className="mt-1 py-2" data-testid="ws-customer-balance">
            {customer
              ? `Owes ${formatUgx(ugx(Math.max(0, balanceUgx)))}${
                  customer.credit_limit !== null
                    ? ` · limit ${formatUgx(ugx(customer.credit_limit))}`
                    : ''
                }`
              : 'No account'}
          </div>
        </div>
        <div className="flex items-end">
          <button
            type="button"
            data-testid="ws-repeat-last"
            disabled={!customerId}
            onClick={() => void repeatLastOrder()}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:opacity-40"
          >
            Repeat last order
          </button>
        </div>
      </div>

      <div className="relative">
        <input
          ref={searchRef}
          data-testid="ws-search-input"
          value={query}
          placeholder="Type product, Enter to add · e.g. 5*amox (cartons/boxes by default)"
          onChange={(e) => {
            setQuery(e.target.value);
            setHitIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setHitIdx((i) => Math.min(i + 1, hits.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setHitIdx((i) => Math.max(i - 1, 0));
            } else if (e.key === 'Enter' && !e.ctrlKey) {
              e.preventDefault();
              const hit = hits[hitIdx];
              if (hit) addProduct(hit, parseQtyPrefixedSearch(query).qty);
            }
          }}
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
        {hits.length > 0 && (
          <ul
            data-testid="ws-search-hits"
            className="absolute z-10 mt-1 w-full rounded-lg border border-slate-200 bg-white shadow-lg"
          >
            {hits.map((h, i) => (
              <li key={h.id}>
                <button
                  type="button"
                  onClick={() => addProduct(h, parseQtyPrefixedSearch(query).qty)}
                  className={`flex w-full justify-between px-3 py-1.5 text-left text-sm ${
                    i === hitIdx ? 'bg-teal-50' : ''
                  }`}
                >
                  <span>
                    {h.brandName} {h.strengthLabel}{' '}
                    <span className="text-xs text-slate-500">
                      {h.dosageForm} · {h.regClass}
                    </span>
                  </span>
                  <span className="text-xs text-slate-500">
                    {h.sellableBase > 0 ? `${h.sellableBase} in stock` : 'no sellable stock'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {error && (
        <div
          data-testid="ws-error"
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          {error}
        </div>
      )}

      <table className="w-full text-sm" data-testid="ws-order-grid">
        <thead>
          <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
            <th className="py-1">Item</th>
            <th>Unit</th>
            <th className="w-20">Qty</th>
            <th className="w-28">Price</th>
            <th className="w-24">Discount</th>
            <th className="text-right">Line total</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const prod = productById.get(item.productId);
            const itemLines = derived.lines.filter((l) => l.itemKey === item.key);
            const itemTotal = itemLines.reduce(
              (a, l) => a + l.qty * l.unitPriceUgx - l.discountUgx,
              0,
            );
            const itemError = errorByItem.get(item.key);
            return (
              <tr
                key={item.key}
                data-testid="ws-order-row"
                className="border-b border-slate-100 align-top"
              >
                <td className="py-1.5">
                  <div className="font-medium">
                    {prod?.brandName} {prod?.strengthLabel}
                  </div>
                  {itemError && (
                    <div data-testid="ws-item-error" className="text-xs text-red-600">
                      {itemError}
                    </div>
                  )}
                  {itemLines.map((l, i) => (
                    <div
                      key={i}
                      data-testid="ws-line-batch"
                      className="font-mono text-xs text-slate-600"
                    >
                      {l.qty} {l.unitName} · batch {l.batchNo} · exp{' '}
                      {formatExpiryMmYyyy(l.expiryDate)}
                      {l.shortDated && (
                        <span
                          className="ml-1 rounded bg-amber-100 px-1 text-amber-800"
                          data-testid="ws-short-dated"
                        >
                          short-dated
                        </span>
                      )}
                      {l.belowMargin && (
                        <span
                          className="ml-1 rounded bg-red-100 px-1 text-red-800"
                          data-testid="ws-below-margin"
                        >
                          below min margin
                        </span>
                      )}
                    </div>
                  ))}
                  {itemLines.some((l) => l.shortDated) && (
                    <input
                      data-testid="ws-short-reason"
                      placeholder={`Reason for sending stock with < ${String(minShelf)} months`}
                      value={shortReasons[item.key] ?? ''}
                      onChange={(e) =>
                        setShortReasons((r) => ({ ...r, [item.key]: e.target.value }))
                      }
                      className="mt-1 w-full rounded border border-amber-300 px-2 py-1 text-xs"
                    />
                  )}
                </td>
                <td>
                  <select
                    value={item.unitLevel}
                    onChange={(e) => patchItem(item.key, { unitLevel: e.target.value })}
                    className="rounded border border-slate-300 px-1 py-1"
                  >
                    {prod?.units.map((u) => (
                      <option key={u.level} value={u.level}>
                        {u.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    data-testid="ws-qty-input"
                    type="number"
                    min={1}
                    {...rowBox(item.key, 'qty', item.qty)}
                    onChange={(e) => setRowNumber(item.key, 'qty', e.target.value)}
                  />
                </td>
                <td>
                  <input
                    data-testid="ws-price-input"
                    type="number"
                    min={0}
                    {...rowBox(
                      item.key,
                      'price',
                      item.priceOverrideUgx ?? itemLines[0]?.unitPriceUgx ?? '',
                    )}
                    onChange={(e) => setRowNumber(item.key, 'price', e.target.value)}
                  />
                  {itemLines[0]?.priceSource === 'price_list' && (
                    <div className="text-[10px] text-teal-700">price list</div>
                  )}
                </td>
                <td>
                  <input
                    data-testid="ws-discount-input"
                    type="number"
                    min={0}
                    {...rowBox(item.key, 'discount', item.discountUgx)}
                    onChange={(e) => setRowNumber(item.key, 'discount', e.target.value)}
                  />
                </td>
                <td className="text-right font-mono">{formatUgx(ugx(itemTotal))}</td>
                <td>
                  <button
                    type="button"
                    aria-label="Remove item"
                    onClick={() => setItems((prev) => prev.filter((i) => i.key !== item.key))}
                    className="px-2 text-slate-400 hover:text-red-600"
                  >
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {/* Owner-controlled compliance prompts: rendered ONLY when a setting produces a finding. */}
      {compliance.blocks.length > 0 && (
        <div
          data-testid="ws-compliance-block"
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800"
        >
          {compliance.blocks.map((b) => (
            <div key={b.ruleId}>
              {b.message}. <span className="text-xs">{b.cite}</span>
            </div>
          ))}
        </div>
      )}
      {compliance.warnings.length > 0 && (
        <label
          data-testid="ws-compliance-warn"
          className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
        >
          <input
            data-testid="ws-ack-warn"
            type="checkbox"
            checked={ackWarn}
            onChange={(e) => setAckWarn(e.target.checked)}
            className="mt-1"
          />
          <span>
            {compliance.warnings.map((w) => w.message).join('; ')}. Continue anyway.
            {settings.compliance.logOverrides && (
              <input
                placeholder="Reason (logged: compliance.logOverrides is on)"
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                className="ml-2 rounded border border-amber-300 px-2 py-0.5 text-xs"
              />
            )}
          </span>
        </label>
      )}
      {compliance.signedOrder.applies && (
        <div
          data-testid="ws-signed-order"
          className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
        >
          <div className="font-medium">
            {signedRequired
              ? 'Signed order required (Class A/B/C-II)'
              : 'Signed order to follow within 24 h (a follow-up task is created)'}
          </div>
          <div className="mt-2 grid gap-2 md:grid-cols-5">
            {(
              [
                ['ref', 'LPO / order reference'],
                ['name', 'Purchaser name'],
                ['address', 'Address'],
                ['occupation', 'Occupation'],
                ['purpose', 'Purpose'],
              ] as const
            ).map(([k, label]) => (
              <input
                key={k}
                data-testid={`ws-signed-${k}`}
                placeholder={label}
                value={signed[k]}
                onChange={(e) => setSigned((s) => ({ ...s, [k]: e.target.value }))}
                className="rounded border border-slate-300 px-2 py-1 text-xs"
              />
            ))}
          </div>
        </div>
      )}

      <section className="grid gap-3 rounded-xl border border-slate-200 p-3 md:grid-cols-[1fr_auto]">
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            {(
              [
                ['paid', 'Paid now'],
                ['credit', 'On credit'],
                ['part', 'Part payment'],
              ] as const
            ).map(([m, label]) => (
              <label key={m} className="flex items-center gap-1">
                <input
                  type="radio"
                  name="ws-pay-mode"
                  data-testid={`ws-pay-${m}`}
                  checked={payMode === m}
                  onChange={() => setPayMode(m)}
                />
                {label}
              </label>
            ))}
            {payMode !== 'credit' && (
              <select
                data-testid="ws-pay-method"
                value={payMethod}
                onChange={(e) => setPayMethod(e.target.value as PayMethod)}
                className="rounded border border-slate-300 px-1 py-1"
              >
                <option value="cash">Cash</option>
                <option value="momo_mtn">MTN MoMo</option>
                <option value="momo_airtel">Airtel Money</option>
                <option value="card">Card</option>
              </select>
            )}
            {payMode === 'part' && (
              <input
                data-testid="ws-part-paid"
                type="number"
                min={0}
                placeholder="Amount paid now"
                value={partPaid}
                aria-invalid={partPaidBad}
                onChange={(e) => setPartPaid(e.target.value)}
                className={`w-36 rounded border px-2 py-1 text-right font-mono ${
                  partPaidBad ? 'border-red-500 bg-red-50' : 'border-slate-300'
                }`}
              />
            )}
            {payMode !== 'credit' && payMethod !== 'cash' && (
              <input
                placeholder="Payment ref"
                value={payRef}
                onChange={(e) => setPayRef(e.target.value)}
                className="w-32 rounded border border-slate-300 px-2 py-1"
              />
            )}
          </div>
          {creditUgx > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1">
                Due
                <input
                  data-testid="ws-due-date"
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="rounded border border-slate-300 px-2 py-1"
                />
              </label>
              <span data-testid="ws-credit-amount" className="font-mono">
                On account {formatUgx(ugx(creditUgx))}
              </span>
              {creditEval.outcome !== 'ok' && (
                <span
                  data-testid="ws-credit-limit-alert"
                  className={`rounded px-2 py-0.5 text-xs ${
                    creditEval.outcome === 'warn'
                      ? 'bg-amber-100 text-amber-900'
                      : 'bg-red-100 text-red-800'
                  }`}
                >
                  Credit limit exceeded: would owe {formatUgx(ugx(creditEval.projectedUgx))}
                  {creditEval.outcome === 'block' && ' (blocked)'}
                  {creditEval.outcome === 'pin' && !creditCleared && ' (manager PIN needed)'}
                </span>
              )}
              {creditEval.outcome === 'pin' && !creditCleared && (
                <button
                  type="button"
                  data-testid="ws-credit-pin-btn"
                  onClick={() => {
                    void requestApproval({
                      permission: 'wholesale.credit_override',
                      title: 'Approve credit over the limit',
                      detail: `This sale takes the account to ${formatUgx(ugx(creditEval.projectedUgx))}, over its credit limit.`,
                    }).then((o) => {
                      if (!o) return;
                      setCreditApprover(o.approverUserId);
                      setPinApproved(true);
                      setError(null);
                    });
                  }}
                  className="rounded border border-slate-400 px-2 py-0.5 text-xs"
                >
                  Manager PIN
                </button>
              )}
              {creditEval.outcome === 'pin' && creditCleared && (
                <span className="text-xs text-teal-700">Credit approved</span>
              )}
            </div>
          )}
        </div>
        <div className="text-right">
          <div className="text-xs uppercase tracking-wider text-slate-500">Invoice total</div>
          <div data-testid="ws-total" className="text-2xl font-bold font-mono">
            {formatUgx(ugx(total))}
          </div>
          {discount > 0 && (
            <div className="text-xs text-slate-500">after {formatUgx(ugx(discount))} discount</div>
          )}
          <button
            type="button"
            data-testid="ws-issue-btn"
            disabled={!canIssue}
            onClick={() => void issue()}
            className="mt-2 rounded-lg bg-[var(--brand-primary-700)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
          >
            Issue invoice + delivery note (Ctrl+Enter)
          </button>
          {pricePinNeeded && (
            <p data-testid="ws-price-pin-note" className="mt-1 text-xs text-amber-800">
              A price is below the usual price or the minimum margin: a manager PIN may be asked.
            </p>
          )}
          {blockers.length > 0 && items.length > 0 && (
            <ul data-testid="ws-blockers" className="mt-1 text-xs text-slate-500">
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
