/**
 * Rule pack `UG-wholesale-cap206-v1` (PLAN §10.2–§10.3, §11.1).
 *
 * Pure functions only: no database, no UI. The owner's settings decide whether a rule runs
 * (`off` / `warn` / `require`); with a rule `off` it produces NO finding, so nothing is prompted
 * and nothing is recorded (PLAN §3.1 principle 6, HANDOFF §4 rule 6).
 *
 * [VALIDATE] The mapping from catalogue regulatory classes to the wholesale buyer classes and the
 * full wholesale part of the 2014 Licences Regulations still need sign-off by the product owner.
 */

export const WHOLESALE_RULE_PACK_ID = 'UG-wholesale-cap206-v1';

export type BuyerCheckMode = 'off' | 'warn' | 'require';
export type SignedOrderMode = 'off' | 'follow_up' | 'require';

/** Buyer-licence check classes (PLAN §10.3). */
export const BUYER_CLASS_KEYS = ['classA', 'classB', 'classC2', 'pom', 'otc'] as const;
export type BuyerClassKey = (typeof BUYER_CLASS_KEYS)[number];

export type BuyerLicenceSettings = Record<BuyerClassKey, BuyerCheckMode>;

export const DEFAULT_BUYER_LICENCE_SETTINGS: BuyerLicenceSettings = {
  classA: 'off',
  classB: 'off',
  classC2: 'off',
  pom: 'off',
  otc: 'off',
};

export const DEFAULT_SIGNED_ORDER_MODE: SignedOrderMode = 'off';

export const RULE_CITATIONS = {
  buyerLicence: 'Cap. 206 s.22 (proper recipient), s.24(3), s.27(1)',
  signedOrder: 'Cap. 206 s.24(3) (signed written order; emergency follow-up within 24 h)',
} as const;

/** Classes whose supply to a business needs a signed written order (s.24(3): A, B, C Group II). */
const SIGNED_ORDER_CLASSES: ReadonlySet<BuyerClassKey> = new Set(['classA', 'classB', 'classC2']);

/**
 * Maps the catalogue `products.reg_class` value to a wholesale buyer class.
 * Returns `null` for unclassified products (never checked).
 */
export function mapRegClassToBuyerClass(regClass: string): BuyerClassKey | null {
  switch (regClass) {
    case 'ClassA':
      return 'classA';
    case 'ClassB':
      return 'classB';
    case 'Controlled':
      return 'classC2';
    case 'ClassC':
      return 'pom';
    case 'OTC':
      return 'otc';
    default:
      return null;
  }
}

export interface RuleLineInput {
  productId: string;
  regClass: string;
}

export interface BuyerAccountInput {
  licenceNo: string | null;
  /** ISO date (YYYY-MM-DD) or null when no expiry was captured. */
  licenceExpiry: string | null;
}

export interface RuleFinding {
  ruleId: string;
  /** Buyer class the finding applies to. */
  buyerClass: BuyerClassKey;
  mode: 'warn' | 'require';
  message: string;
  cite: string;
  productIds: string[];
}

/** A licence is valid when a number is on file and (if an expiry was captured) it is not past. */
export function hasValidBuyerLicence(
  buyer: BuyerAccountInput | null,
  asOfDateIso: string,
): boolean {
  if (!buyer) return false;
  if (!buyer.licenceNo || buyer.licenceNo.trim() === '') return false;
  if (buyer.licenceExpiry && buyer.licenceExpiry < asOfDateIso) return false;
  return true;
}

export interface BuyerLicenceEvaluation {
  /** `require`-mode findings: the sale must not complete. */
  blocks: RuleFinding[];
  /** `warn`-mode findings: one-key acknowledgement, nothing recorded unless logOverrides is on. */
  warnings: RuleFinding[];
}

/**
 * Evaluates the owner's per-class buyer-licence settings against a wholesale document.
 * Classes whose mode is `off` produce no finding at all.
 */
export function evaluateBuyerLicenceChecks(input: {
  settings: BuyerLicenceSettings;
  lines: readonly RuleLineInput[];
  buyer: BuyerAccountInput | null;
  asOfDateIso: string;
}): BuyerLicenceEvaluation {
  const byClass = new Map<BuyerClassKey, string[]>();
  for (const line of input.lines) {
    const cls = mapRegClassToBuyerClass(line.regClass);
    if (!cls) continue;
    const list = byClass.get(cls) ?? [];
    list.push(line.productId);
    byClass.set(cls, list);
  }

  const result: BuyerLicenceEvaluation = { blocks: [], warnings: [] };
  if (hasValidBuyerLicence(input.buyer, input.asOfDateIso)) return result;

  for (const key of BUYER_CLASS_KEYS) {
    const mode = input.settings[key];
    if (mode === 'off') continue;
    const productIds = byClass.get(key);
    if (!productIds) continue;
    const finding: RuleFinding = {
      ruleId: `${WHOLESALE_RULE_PACK_ID}/buyer-licence/${key}`,
      buyerClass: key,
      mode,
      message: `No valid buyer licence on file for ${key} items`,
      cite: RULE_CITATIONS.buyerLicence,
      productIds: [...new Set(productIds)],
    };
    (mode === 'require' ? result.blocks : result.warnings).push(finding);
  }
  return result;
}

export interface SignedOrderEvaluation {
  mode: SignedOrderMode;
  /** True when at least one line is A / B / C-II and the setting is not `off`. */
  applies: boolean;
  /** `require`: the document needs a signed order before completion. */
  required: boolean;
  /** `follow_up`: the document completes and a 24 h follow-up task is created. */
  followUp: boolean;
  productIds: string[];
}

export function evaluateSignedOrder(input: {
  mode: SignedOrderMode;
  lines: readonly RuleLineInput[];
}): SignedOrderEvaluation {
  if (input.mode === 'off') {
    return { mode: 'off', applies: false, required: false, followUp: false, productIds: [] };
  }
  const productIds = new Set<string>();
  for (const line of input.lines) {
    const cls = mapRegClassToBuyerClass(line.regClass);
    if (cls && SIGNED_ORDER_CLASSES.has(cls)) productIds.add(line.productId);
  }
  const applies = productIds.size > 0;
  return {
    mode: input.mode,
    applies,
    required: applies && input.mode === 'require',
    followUp: applies && input.mode === 'follow_up',
    productIds: [...productIds],
  };
}

/** s.24(3): the written order may follow within 24 hours in an emergency. */
export const SIGNED_ORDER_FOLLOW_UP_HOURS = 24;
