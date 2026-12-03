import {
  PERMISSION_LABELS,
  ROLES,
  validateOpPayload,
  type CommandContext,
  type LedgerOpPayloadMap,
  type RolePermissionTable,
} from '@dawa/core';
import { getAppLedger } from '../db/client.js';
import {
  loadPrintSettings,
  sanitizePrintSettings,
  savePrintSettings,
  type PrintSettings,
} from '../print/print-settings.js';

/**
 * The SETUP TEMPLATE (PRINT1): one small file that configures a new client install in one step.
 * It carries only configuration a vendor sets the same way for every pharmacy:
 *   - printer model, paper width, code page, cut, cash drawer, label resolution and the receipt
 *     footer (the pharmacy's own words: check it before sending the file to another pharmacy);
 *   - the alert levels (global and per-category rules);
 *   - the role defaults the owner customised.
 * It never carries people, sales, products, stock, customers, printer names, dispenser initials,
 * licence or identity, so it can be e-mailed. Importing runs through the normal commands (alert
 * rules and roles are ledger ops, signed and permission-checked like any change); the printer part
 * is this device's own setting.
 */

export const SETUP_TEMPLATE_FORMAT = 'dawatill-setup';
export const SETUP_TEMPLATE_VERSION = 1;
export const MAX_TEMPLATE_BYTES = 100_000;

export type TemplatePrinter = Pick<
  PrintSettings,
  | 'receiptModel'
  | 'labelModel'
  | 'receiptCols'
  | 'receiptCodePage'
  | 'receiptCut'
  | 'cashDrawer'
  | 'labelSize'
  | 'labelLanguage'
  | 'labelDpi'
  | 'receiptFooter'
>;

type AlertRule = LedgerOpPayloadMap['alert_rule.set'];
type RoleSet = LedgerOpPayloadMap['role.permissions_set'];

export interface SetupTemplate {
  format: typeof SETUP_TEMPLATE_FORMAT;
  version: typeof SETUP_TEMPLATE_VERSION;
  printer: TemplatePrinter;
  alerts: AlertRule[];
  roles: RoleSet[];
}

export class SetupTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupTemplateError';
  }
}

function printerPart(s: PrintSettings): TemplatePrinter {
  return {
    receiptModel: s.receiptModel,
    labelModel: s.labelModel,
    receiptCols: s.receiptCols,
    receiptCodePage: s.receiptCodePage,
    receiptCut: s.receiptCut,
    cashDrawer: s.cashDrawer,
    labelSize: s.labelSize,
    labelLanguage: s.labelLanguage,
    labelDpi: s.labelDpi,
    receiptFooter: s.receiptFooter,
  };
}

/** Reads this install's configuration into a template. */
export async function buildSetupTemplate(
  settings: PrintSettings = loadPrintSettings(),
): Promise<SetupTemplate> {
  const { db } = await getAppLedger();
  const ruleRows = await db
    .selectFrom('alert_rules')
    // Product rules name this shop's own products: not part of a template.
    .where('scope_type', 'in', ['global', 'category'])
    .selectAll()
    .orderBy('kind')
    .orderBy('scope_type')
    .orderBy('scope_id')
    .execute();
  const alerts: AlertRule[] = [];
  for (const r of ruleRows) {
    try {
      alerts.push(
        validateOpPayload('alert_rule.set', {
          kind: r.kind,
          scopeType: r.scope_type,
          scopeId: r.scope_type === 'global' ? null : r.scope_id,
          active: r.active === 1,
          params: JSON.parse(r.params_json),
        }) as AlertRule,
      );
    } catch {
      // A row this version cannot describe is left out rather than exported wrongly.
    }
  }
  const roleRows = await db.selectFrom('role_permissions').selectAll().orderBy('role').execute();
  const roles: RoleSet[] = [];
  for (const r of roleRows) {
    if (r.role === 'owner') continue;
    try {
      roles.push(
        validateOpPayload('role.permissions_set', {
          role: r.role,
          allow: JSON.parse(r.allow_json),
          request: JSON.parse(r.request_json),
        }) as RoleSet,
      );
    } catch {
      // see above
    }
  }
  return {
    format: SETUP_TEMPLATE_FORMAT,
    version: SETUP_TEMPLATE_VERSION,
    printer: printerPart(settings),
    alerts,
    roles,
  };
}

export function serializeSetupTemplate(t: SetupTemplate): string {
  return `${JSON.stringify(t, null, 2)}\n`;
}

/** Reads and checks a template file's text. Anything not understood is refused with a plain message. */
export function parseSetupTemplate(text: string): SetupTemplate {
  if (text.length > MAX_TEMPLATE_BYTES)
    throw new SetupTemplateError('That file is too large to be a setup template.');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SetupTemplateError(
      'That file is not a DawaTill setup template (it is not readable).',
    );
  }
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r['format'] !== SETUP_TEMPLATE_FORMAT) {
    throw new SetupTemplateError('That file is not a DawaTill setup template.');
  }
  if (r['version'] !== SETUP_TEMPLATE_VERSION) {
    throw new SetupTemplateError(
      'That setup template is from a different version of DawaTill. Make it again with this version.',
    );
  }
  // Printer: the same sanitiser as the live settings, so a hand-edited file cannot store nonsense.
  const p = sanitizePrintSettings((r['printer'] ?? {}) as Record<string, unknown>);
  const alertsIn = Array.isArray(r['alerts']) ? (r['alerts'] as unknown[]) : [];
  const rolesIn = Array.isArray(r['roles']) ? (r['roles'] as unknown[]) : [];
  if (alertsIn.length > 100 || rolesIn.length > ROLES.length) {
    throw new SetupTemplateError('That setup template has more entries than a setup can hold.');
  }
  const alerts: AlertRule[] = alertsIn.map((a, i) => {
    try {
      const v = validateOpPayload('alert_rule.set', a) as AlertRule;
      if (v.scopeType === 'product') throw new Error('product rules are not part of a template');
      return v;
    } catch (e) {
      throw new SetupTemplateError(
        `Alert rule ${String(i + 1)} is not valid: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  });
  const seen = new Set<string>();
  const roles: RoleSet[] = rolesIn.map((a, i) => {
    let v: RoleSet;
    try {
      v = validateOpPayload('role.permissions_set', a) as RoleSet;
    } catch (e) {
      throw new SetupTemplateError(
        `Role ${String(i + 1)} is not valid: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (seen.has(v.role)) throw new SetupTemplateError(`The role "${v.role}" appears twice.`);
    seen.add(v.role);
    return v;
  });
  return {
    format: SETUP_TEMPLATE_FORMAT,
    version: SETUP_TEMPLATE_VERSION,
    printer: printerPart(p),
    alerts,
    roles,
  };
}

export interface ApplyResult {
  printerApplied: boolean;
  alertsApplied: number;
  rolesApplied: number;
  /** Plain-words reasons for anything that could not be applied (the rest still was). */
  problems: string[];
}

/**
 * Applies a template. The printer part is kept on this device (its Windows printer names and the
 * dispenser initials stay as they are); alert rules and roles go through the command bus as the
 * signed-in person, so each needs that person's permission and is recorded in the audit trail.
 */
export async function applySetupTemplate(
  t: SetupTemplate,
  context: () => Promise<CommandContext>,
): Promise<ApplyResult> {
  const result: ApplyResult = {
    printerApplied: false,
    alertsApplied: 0,
    rolesApplied: 0,
    problems: [],
  };
  const { bus } = await getAppLedger();
  for (const rule of t.alerts) {
    try {
      await bus.dispatch({ type: 'alert_rule.set', payload: rule }, await context());
      result.alertsApplied += 1;
    } catch (e) {
      result.problems.push(
        `Alert rule (${rule.kind}, ${rule.scopeType}): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  for (const role of t.roles) {
    try {
      await bus.dispatch({ type: 'role.permissions_set', payload: role }, await context());
      result.rolesApplied += 1;
    } catch (e) {
      result.problems.push(`Role ${role.role}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const current = loadPrintSettings();
  savePrintSettings({ ...current, ...t.printer });
  result.printerApplied = true;
  return result;
}

/** Permissions that give real control over people, money records or recalled stock: flagged in the preview. */
export const SENSITIVE_PERMISSIONS: readonly string[] = [
  'users.manage',
  'roles.manage',
  'settings.manage',
  'backup.manage',
  'data.export',
  'stock.release',
  'stock.negative_override',
  'sale.void',
  'sale.refund',
  'wholesale.credit_override',
  'costs.view',
  'audit.view',
];

/**
 * What loading the template would change for each role, against the roles as they are now: every
 * permission gained (allowed outright or by approval) or lost, sensitive ones marked. A template can
 * come from anywhere, so the owner must see what it grants BEFORE pressing Load.
 */
export function describeRoleChanges(t: SetupTemplate, current: RolePermissionTable): string[] {
  const out: string[] = [];
  const label = (p: string) =>
    `${(PERMISSION_LABELS as Record<string, string>)[p] ?? p}${SENSITIVE_PERMISSIONS.includes(p) ? ' (SENSITIVE)' : ''}`;
  for (const r of t.roles) {
    const now = current[r.role as keyof RolePermissionTable];
    const nowAllow = new Set<string>(now?.allow ?? []);
    const nowReq = new Set<string>(now?.request ?? []);
    const newAllow = new Set<string>(r.allow);
    const newReq = new Set<string>(r.request);
    const gainAllow = [...newAllow].filter((p) => !nowAllow.has(p));
    const gainReq = [...newReq].filter((p) => !nowReq.has(p) && !nowAllow.has(p));
    const downgraded = [...newReq].filter((p) => nowAllow.has(p));
    const lost = [...nowAllow, ...nowReq].filter((p) => !newAllow.has(p) && !newReq.has(p));
    const parts: string[] = [];
    if (gainAllow.length > 0) parts.push(`may now: ${gainAllow.map(label).join('; ')}`);
    if (gainReq.length > 0) parts.push(`may ask for approval to: ${gainReq.map(label).join('; ')}`);
    if (downgraded.length > 0) {
      parts.push(`now needs approval for: ${downgraded.map(label).join('; ')}`);
    }
    if (lost.length > 0) parts.push(`loses: ${lost.map(label).join('; ')}`);
    out.push(`${r.role}: ${parts.length > 0 ? parts.join(' | ') : 'no change from now'}`);
  }
  return out;
}

/** A short plain-words summary of what a template holds, shown before it is applied. */
export function describeTemplate(t: SetupTemplate): string[] {
  const lines: string[] = [];
  lines.push(
    `Printers: ${t.printer.receiptModel || 'receipt printer not chosen'}, ${t.printer.labelModel || 'label printer not chosen'}`,
  );
  lines.push(`${String(t.alerts.length)} alert rule(s)`);
  lines.push(
    t.roles.length === 0 ? 'No role changes' : `Roles: ${t.roles.map((r) => r.role).join(', ')}`,
  );
  return lines;
}
