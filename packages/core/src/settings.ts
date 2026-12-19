import type { LedgerDatabase } from '@dawa/db';
import {
  BUYER_CLASS_KEYS,
  type ComplianceRuleMode,
  DEFAULT_BUYER_LICENCE_SETTINGS,
  DEFAULT_PHARMACIST_DUTY_SCOPE,
  type BuyerClassKey,
  type BuyerLicenceSettings,
  type PharmacistDutyScope,
  type SignedOrderMode,
} from '@dawa/rules';
import type { Kysely } from 'kysely';
import { z } from 'zod';

/**
 * Owner-controlled settings (PLAN §10.5, HANDOFF §7).
 *
 * Every regulatory rule defaults to `off`: with a rule off there is no prompt and nothing is
 * recorded. Settings are changed only through the typed `setting.changed` op, so they are
 * synced, hash-chained and rebuilt like every other projection.
 */

export const BuyerCheckModeSchema = z.enum(['off', 'warn', 'require']);
export const SignedOrderModeSchema = z.enum(['off', 'follow_up', 'require']);
export const CreditLimitModeSchema = z.enum(['block', 'warn', 'pin']);
export type CreditLimitMode = z.infer<typeof CreditLimitModeSchema>;
export const ComplianceRuleModeSchema = z.enum(['off', 'warn', 'block']);
export const PharmacistDutyScopeSchema = z.enum(['classes_a_b', 'classes_a_b_c']);
/**
 * How invoice and pack photos are read (ADR-022). `cloud` (default): the DawaTill cloud reader,
 * online, most accurate. `offline`: the reader on this computer. One device can override it
 * (`dawa.reading.device` in that device's own storage; it is not a ledger setting).
 */
export const ReadingModeSchema = z.enum(['cloud', 'offline']);
export type ReadingMode = z.infer<typeof ReadingModeSchema>;
/** Q23: `pay_back` (default) returns the excess in cash or the original method; `account_credit` keeps it on the account. */
export const ReturnExcessSchema = z.enum(['pay_back', 'account_credit']);
export type ReturnExcess = z.infer<typeof ReturnExcessSchema>;
/**
 * Guided sale (experimental, docs/design/guided-sale/PLAN.md). How strongly the counter guide shows
 * for one person: `always` full, `taper` full for `taperDays` then light (never off by itself),
 * `light` a one-line strip, `off` nothing.
 */
export const GuidedSaleUserModeSchema = z.enum(['always', 'taper', 'light', 'off']);
export type GuidedSaleUserMode = z.infer<typeof GuidedSaleUserModeSchema>;
/**
 * The unit the till adds when a product is searched or picked without a unit (ADR-032). `strip`
 * (default): the product's strip, the level between a single unit and the whole pack, or the
 * whole pack when it has no strip. `pack`: the whole pack. `single`: one tablet, capsule ... when
 * it can be sold singly. A barcode on a unit, or a unit chosen on the line, always wins.
 */
export const DefaultSaleUnitSchema = z.enum(['strip', 'pack', 'single']);
export type DefaultSaleUnit = z.infer<typeof DefaultSaleUnitSchema>;
/** JSON text settings are bounded so one setting op stays small. */
export const GUIDED_SALE_USER_MODES_MAX = 8_000;
export const GUIDED_SALE_RULE_LIBRARY_MAX = 24_000;
/** Minutes of inactivity before a till locks (PLAN §13). */
export const DEFAULT_AUTO_LOCK_MINUTES = 5;

const buyerKey = (c: BuyerClassKey) => `wholesale.buyerLicenceCheck.${c}` as const;

export const SETTING_SCHEMAS = {
  'wholesale.buyerLicenceCheck.classA': BuyerCheckModeSchema,
  'wholesale.buyerLicenceCheck.classB': BuyerCheckModeSchema,
  'wholesale.buyerLicenceCheck.classC2': BuyerCheckModeSchema,
  'wholesale.buyerLicenceCheck.pom': BuyerCheckModeSchema,
  'wholesale.buyerLicenceCheck.otc': BuyerCheckModeSchema,
  'wholesale.signedOrder': SignedOrderModeSchema,
  'wholesale.creditLimitMode': CreditLimitModeSchema,
  'wholesale.minShelfLifeMonths': z.number().int().min(0).max(120),
  'wholesale.minMarginPercent': z.number().int().min(0).max(100),
  'compliance.logOverrides': z.boolean(),
  'compliance.pharmacistOnDuty': ComplianceRuleModeSchema,
  /** Q41: which classes need a pharmacist when the rule is on. */
  'compliance.pharmacistOnDutyScope': PharmacistDutyScopeSchema,
  /** Q23: what a wholesale return does with the amount beyond what the invoice still owes. */
  'wholesale.returnExcess': ReturnExcessSchema,
  'security.autoLockMinutes': z.number().int().min(1).max(240),
  'compliance.preset': z.enum(['off', 'compliance']),
  'stock.separateWholesalePool': z.boolean(),
  /**
   * Receive and the opening count may make up a batch number (`NB-<supplier>-<yyyymmdd>-<n>`) when
   * the invoice and the pack have none. On by default; the batch is flagged as automatic, and a
   * recall cannot match it by number. Expiry is still required.
   */
  'receiving.autoBatchId': z.boolean(),
  /** Shop-wide reading choice (ADR-022); owner/admin only (`settings.manage`). */
  'reading.mode': ReadingModeSchema,
  /** Alert when the newest backup (file or Drive) is older than this many hours. */
  'backup.overdueAfterHours': z
    .number()
    .int()
    .min(6)
    .max(24 * 60),
  /** Google Drive backups are an opt-in integration (HANDOFF §4 rule 7); nothing leaves otherwise. */
  'backup.drive.enabled': z.boolean(),
  /** The pharmacy's own Google OAuth client id (public). Empty until the owner enters one. */
  'backup.drive.clientId': z.string().trim().max(200),
  /** How often new ledger ops are uploaded as an encrypted segment while Drive is on. */
  'backup.drive.segmentMinutes': z.number().int().min(5).max(240),
  /** How often a full encrypted snapshot is uploaded (and old ones pruned). */
  'backup.drive.snapshotHours': z
    .number()
    .int()
    .min(1)
    .max(24 * 7),
  /** Guided sale (experimental). Off by default: nothing shows and nothing is recorded. */
  'guidedSale.enabled': z.boolean(),
  /** Mode for a person with no entry of their own. `off`: switching on changes nobody yet. */
  'guidedSale.defaultMode': GuidedSaleUserModeSchema,
  /** Days of full guide before `taper` turns light (the conversation's "a hundred days"). */
  'guidedSale.taperDays': z.number().int().min(7).max(365),
  /** JSON text `{ [userId]: { mode, since } }`, checked by `parseGuidedSaleUserModes`. */
  'guidedSale.userModes': z.string().max(GUIDED_SALE_USER_MODES_MAX),
  /** JSON text of the pharmacy's rule library state, checked by `parseRuleLibrary`. */
  'guidedSale.ruleLibrary': z.string().max(GUIDED_SALE_RULE_LIBRARY_MAX),
  /** Voice sale (experimental, ADR-038). Off by default: nothing shows and nothing is recorded. */
  'voiceSale.enabled': z.boolean(),
  /** ADR-032: the unit the till sells by default. Strip unless the owner chooses otherwise. */
  'pos.defaultSaleUnit': DefaultSaleUnitSchema,
} as const;

export type SettingKey = keyof typeof SETTING_SCHEMAS;
export const SETTING_KEYS = Object.keys(SETTING_SCHEMAS) as SettingKey[];

export function isSettingKey(key: string): key is SettingKey {
  return Object.prototype.hasOwnProperty.call(SETTING_SCHEMAS, key);
}

export type SettingValue = string | number | boolean;

/** Validates a setting value for its key. Throws a descriptive error on invalid values. */
export function parseSettingValue(key: string, value: unknown): SettingValue {
  if (!isSettingKey(key)) {
    throw new Error(`Unknown setting key: ${key}`);
  }
  return SETTING_SCHEMAS[key].parse(value) as SettingValue;
}

export interface AppSettings {
  wholesale: {
    buyerLicenceCheck: BuyerLicenceSettings;
    signedOrder: SignedOrderMode;
    creditLimitMode: CreditLimitMode;
    /** Minimum remaining shelf life (months) for wholesale picking; 0 disables the guard. */
    minShelfLifeMonths: number;
    /** Minimum margin over batch cost, in whole percent; 0 disables the guard. */
    minMarginPercent: number;
    /** Q23: default for the part of a return that exceeds the invoice balance. Default pay back. */
    returnExcess: ReturnExcess;
  };
  compliance: {
    preset: 'off' | 'compliance';
    /** Default false: no override logging unless the owner asks (REVIEW_GUIDE §2). */
    logOverrides: boolean;
    /** POM sales need a pharmacist signed in on duty (PLAN §4.4). Default off: no prompt, no record. */
    pharmacistOnDuty: ComplianceRuleMode;
    /** Q41: which classes need a pharmacist when the rule is on. Default Class A and B. */
    pharmacistOnDutyScope: PharmacistDutyScope;
  };
  security: {
    /** Lock the till after this many idle minutes; PIN to unlock (PLAN §13). */
    autoLockMinutes: number;
  };
  stock: {
    separateWholesalePool: boolean;
  };
  receiving: {
    /** Allow an automatic batch id when there is no batch number anywhere. Default on. */
    autoBatchId: boolean;
  };
  reading: {
    /** Cloud reading for every device unless a device chooses offline. Default cloud. */
    mode: ReadingMode;
  };
  backup: {
    overdueAfterHours: number;
    drive: {
      enabled: boolean;
      clientId: string;
      segmentMinutes: number;
      snapshotHours: number;
    };
  };
  /** Guided sale (experimental). JSON settings are kept as text; the guided-sale module parses them. */
  guidedSale: GuidedSaleSettings;
  /** Voice sale (experimental, ADR-038). Off by default. */
  voiceSale: VoiceSaleSettings;
  pos: {
    /** ADR-032: the unit a search or pick adds. Default the strip. */
    defaultSaleUnit: DefaultSaleUnit;
  };
}

export interface GuidedSaleSettings {
  enabled: boolean;
  defaultMode: GuidedSaleUserMode;
  taperDays: number;
  userModesJson: string;
  ruleLibraryJson: string;
}

export interface VoiceSaleSettings {
  enabled: boolean;
}

/** Defaults: every compliance check is off (REVIEW_GUIDE §2); Q07 for the business guards. */
export const DEFAULT_APP_SETTINGS: AppSettings = {
  wholesale: {
    buyerLicenceCheck: { ...DEFAULT_BUYER_LICENCE_SETTINGS },
    signedOrder: 'off',
    creditLimitMode: 'pin',
    minShelfLifeMonths: 6,
    minMarginPercent: 5,
    returnExcess: 'pay_back',
  },
  compliance: {
    preset: 'off',
    logOverrides: false,
    pharmacistOnDuty: 'off',
    pharmacistOnDutyScope: DEFAULT_PHARMACIST_DUTY_SCOPE,
  },
  security: { autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES },
  stock: { separateWholesalePool: false },
  receiving: { autoBatchId: true },
  reading: { mode: 'cloud' },
  backup: {
    overdueAfterHours: 48,
    drive: { enabled: false, clientId: '', segmentMinutes: 15, snapshotHours: 24 },
  },
  guidedSale: {
    enabled: false,
    defaultMode: 'off',
    taperDays: 100,
    userModesJson: '',
    ruleLibraryJson: '',
  },
  voiceSale: {
    enabled: false,
  },
  pos: { defaultSaleUnit: 'strip' },
};

export function cloneDefaultSettings(): AppSettings {
  return {
    wholesale: {
      ...DEFAULT_APP_SETTINGS.wholesale,
      buyerLicenceCheck: { ...DEFAULT_APP_SETTINGS.wholesale.buyerLicenceCheck },
    },
    compliance: { ...DEFAULT_APP_SETTINGS.compliance },
    security: { ...DEFAULT_APP_SETTINGS.security },
    stock: { ...DEFAULT_APP_SETTINGS.stock },
    receiving: { ...DEFAULT_APP_SETTINGS.receiving },
    reading: { ...DEFAULT_APP_SETTINGS.reading },
    backup: {
      ...DEFAULT_APP_SETTINGS.backup,
      drive: { ...DEFAULT_APP_SETTINGS.backup.drive },
    },
    guidedSale: { ...DEFAULT_APP_SETTINGS.guidedSale },
    voiceSale: { ...DEFAULT_APP_SETTINGS.voiceSale },
    pos: { ...DEFAULT_APP_SETTINGS.pos },
  };
}

/** Builds typed settings from stored `settings` rows; unknown or invalid rows are ignored. */
export function settingsFromRows(
  rows: readonly { key: string; value_json: string }[],
): AppSettings {
  const settings = cloneDefaultSettings();
  for (const row of rows) {
    if (!isSettingKey(row.key)) continue;
    let value: SettingValue;
    try {
      value = parseSettingValue(row.key, JSON.parse(row.value_json) as unknown);
    } catch {
      continue;
    }
    applySettingValue(settings, row.key, value);
  }
  return settings;
}

export function applySettingValue(
  settings: AppSettings,
  key: SettingKey,
  value: SettingValue,
): void {
  for (const cls of BUYER_CLASS_KEYS) {
    if (key === buyerKey(cls)) {
      settings.wholesale.buyerLicenceCheck[cls] = value as BuyerLicenceSettings[BuyerClassKey];
      return;
    }
  }
  switch (key) {
    case 'wholesale.signedOrder':
      settings.wholesale.signedOrder = value as SignedOrderMode;
      return;
    case 'wholesale.creditLimitMode':
      settings.wholesale.creditLimitMode = value as CreditLimitMode;
      return;
    case 'wholesale.minShelfLifeMonths':
      settings.wholesale.minShelfLifeMonths = value as number;
      return;
    case 'wholesale.minMarginPercent':
      settings.wholesale.minMarginPercent = value as number;
      return;
    case 'compliance.logOverrides':
      settings.compliance.logOverrides = value as boolean;
      return;
    case 'compliance.pharmacistOnDuty':
      settings.compliance.pharmacistOnDuty = value as ComplianceRuleMode;
      return;
    case 'compliance.pharmacistOnDutyScope':
      settings.compliance.pharmacistOnDutyScope = value as PharmacistDutyScope;
      return;
    case 'wholesale.returnExcess':
      settings.wholesale.returnExcess = value as ReturnExcess;
      return;
    case 'security.autoLockMinutes':
      settings.security.autoLockMinutes = value as number;
      return;
    case 'compliance.preset':
      settings.compliance.preset = value as 'off' | 'compliance';
      return;
    case 'stock.separateWholesalePool':
      settings.stock.separateWholesalePool = value as boolean;
      return;
    case 'receiving.autoBatchId':
      settings.receiving.autoBatchId = value as boolean;
      return;
    case 'reading.mode':
      settings.reading.mode = value as ReadingMode;
      return;
    case 'backup.overdueAfterHours':
      settings.backup.overdueAfterHours = value as number;
      return;
    case 'backup.drive.enabled':
      settings.backup.drive.enabled = value as boolean;
      return;
    case 'backup.drive.clientId':
      settings.backup.drive.clientId = value as string;
      return;
    case 'backup.drive.segmentMinutes':
      settings.backup.drive.segmentMinutes = value as number;
      return;
    case 'backup.drive.snapshotHours':
      settings.backup.drive.snapshotHours = value as number;
      return;
    case 'guidedSale.enabled':
      settings.guidedSale.enabled = value as boolean;
      return;
    case 'guidedSale.defaultMode':
      settings.guidedSale.defaultMode = value as GuidedSaleUserMode;
      return;
    case 'guidedSale.taperDays':
      settings.guidedSale.taperDays = value as number;
      return;
    case 'guidedSale.userModes':
      settings.guidedSale.userModesJson = value as string;
      return;
    case 'guidedSale.ruleLibrary':
      settings.guidedSale.ruleLibraryJson = value as string;
      return;
    case 'voiceSale.enabled':
      settings.voiceSale.enabled = value as boolean;
      return;
    case 'pos.defaultSaleUnit':
      settings.pos.defaultSaleUnit = value as DefaultSaleUnit;
      return;
    default:
      return;
  }
}

type SettingsReader = Pick<Kysely<LedgerDatabase>, 'selectFrom'>;

export async function loadSettings(db: SettingsReader): Promise<AppSettings> {
  const rows = await db.selectFrom('settings').select(['key', 'value_json']).execute();
  return settingsFromRows(rows);
}

export interface SettingChange {
  key: SettingKey;
  value: SettingValue;
}

/**
 * The wholesale part of the "Compliance mode" preset (PLAN §4.4). It switches on a sensible set
 * of checks as `warn` / `follow_up` (never `require`) so the owner stays in control; turning the
 * preset off returns every wholesale check to `off`. Other rules (books, class restrictions,
 * pharmacist-on-duty joined in M10) arrive with their own milestones.
 */
export function compliancePresetChanges(on: boolean): SettingChange[] {
  const checked: readonly BuyerClassKey[] = ['classA', 'classB', 'classC2'];
  const changes: SettingChange[] = BUYER_CLASS_KEYS.map((cls) => ({
    key: buyerKey(cls) as SettingKey,
    value: on && checked.includes(cls) ? 'warn' : 'off',
  }));
  changes.push({ key: 'wholesale.signedOrder', value: on ? 'follow_up' : 'off' });
  changes.push({ key: 'compliance.pharmacistOnDuty', value: on ? 'warn' : 'off' });
  changes.push({ key: 'compliance.preset', value: on ? 'compliance' : 'off' });
  return changes;
}
