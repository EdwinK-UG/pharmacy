import { describe, expect, it } from 'vitest';
import {
  describeTemplate,
  parseSetupTemplate,
  serializeSetupTemplate,
  SetupTemplateError,
  type SetupTemplate,
} from './setup-template.js';
import { applyReceiptPreset, DEFAULT_PRINT_SETTINGS } from '../print/print-settings.js';

const good = (): SetupTemplate => ({
  format: 'dawatill-setup',
  version: 1,
  printer: {
    receiptModel: 'xprinter-xp-80',
    labelModel: 'xprinter-xp-365b',
    receiptCols: 48,
    receiptCodePage: 'cp437',
    receiptCut: 'partial',
    cashDrawer: 'pin2',
    labelSize: '50x30',
    labelLanguage: 'tspl',
    labelDpi: 203,
    receiptFooter: 'Open Mon to Sat',
  },
  alerts: [
    {
      kind: 'expiry',
      scopeType: 'global',
      scopeId: null,
      active: true,
      params: {
        leads: [
          { days: 180, severity: 'info' },
          { days: 90, severity: 'warning' },
        ],
      },
    },
    {
      kind: 'stock',
      scopeType: 'category',
      scopeId: 'Analgesics',
      active: true,
      params: { minQty: 5, unitLevel: 'box' },
    },
  ],
  roles: [{ role: 'cashier', allow: ['sale.create', 'shift.manage'], request: ['sale.discount'] }],
});

describe('setup template file', () => {
  it('round-trips through its text form', () => {
    const t = good();
    const back = parseSetupTemplate(serializeSetupTemplate(t));
    expect(back.printer).toEqual(t.printer);
    expect(back.alerts).toHaveLength(2);
    expect(back.roles).toEqual(t.roles);
    expect(describeTemplate(back).join(' ')).toContain('2 alert rule(s)');
  });

  it('carries no personal or identity data: only the listed top-level keys and printer fields', () => {
    const text = serializeSetupTemplate(good());
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual([
      'alerts',
      'format',
      'printer',
      'roles',
      'version',
    ]);
    for (const secret of [
      'receiptPrinter',
      'labelPrinter',
      'dispenserInitials',
      'licence',
      'tin',
      'phone',
      'userId',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('a hand-edited file cannot store nonsense: the printer part is sanitised', () => {
    const t = good() as unknown as Record<string, unknown>;
    (t['printer'] as Record<string, unknown>)['receiptCols'] = 5000;
    (t['printer'] as Record<string, unknown>)['receiptPrinter'] = 'Smuggled Printer';
    const back = parseSetupTemplate(JSON.stringify(t));
    expect(back.printer.receiptCols).toBe(64);
    expect(JSON.stringify(back)).not.toContain('Smuggled');
  });

  it.each([
    ['not json', 'this is not json', /not readable/],
    ['another file type', JSON.stringify({ hello: 1 }), /not a DawaTill setup template/],
    ['a newer version', JSON.stringify({ ...good(), version: 9 }), /different version/],
  ])('refuses %s with a plain message', (_n, text, re) => {
    expect(() => parseSetupTemplate(text)).toThrow(SetupTemplateError);
    expect(() => parseSetupTemplate(text)).toThrow(re);
  });

  it('refuses a product-scoped alert rule, an invalid rule, a duplicate role and an owner role', () => {
    const withProduct = good();
    withProduct.alerts.push({
      kind: 'stock',
      scopeType: 'product',
      scopeId: 'p-1',
      active: true,
      params: { minQty: 1, unitLevel: 'box' },
    });
    expect(() => parseSetupTemplate(JSON.stringify(withProduct))).toThrow(/Alert rule 3/);
    const bad = good() as unknown as { alerts: unknown[] };
    bad.alerts[0] = {
      kind: 'expiry',
      scopeType: 'global',
      scopeId: 'x',
      active: true,
      params: { leads: [] },
    };
    expect(() => parseSetupTemplate(JSON.stringify(bad))).toThrow(/Alert rule 1/);
    const dup = good();
    dup.roles.push({ role: 'cashier', allow: [], request: [] });
    expect(() => parseSetupTemplate(JSON.stringify(dup))).toThrow(/appears twice/);
    const owner = good() as unknown as { roles: unknown[] };
    owner.roles = [{ role: 'owner', allow: [], request: [] }];
    expect(() => parseSetupTemplate(JSON.stringify(owner))).toThrow(/Role 1/);
  });

  it('refuses a huge file', () => {
    expect(() => parseSetupTemplate('x'.repeat(200_000))).toThrow(/too large/);
  });

  it('a template made from preset settings applies the same preset values', () => {
    const s = applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'xprinter-xp-80');
    expect(s.receiptCols).toBe(good().printer.receiptCols);
  });
});

describe('what a template would change for the roles', () => {
  it('lists gained and lost permissions per role and marks the sensitive ones', async () => {
    const { resolveRolePermissions } = await import('@dawa/core');
    const { describeRoleChanges } = await import('./setup-template.js');
    const table = resolveRolePermissions(undefined);
    const t = good();
    t.roles = [
      {
        role: 'cashier',
        allow: ['sale.create', 'shift.manage', 'users.manage', 'wholesale.payment'],
        request: ['sale.discount'],
      },
      {
        role: 'stock_clerk',
        allow: ['catalogue.edit', 'stock.receive', 'stock.adjust', 'alerts.use'],
        request: ['stock.writeoff', 'stock.release'],
      },
    ];
    const lines = describeRoleChanges(t, table);
    expect(lines[0]).toContain('cashier: may now:');
    expect(lines[0]).toContain('Manage users and PINs (SENSITIVE)');
    expect(lines[0]).toContain('loses:'); // the default cashier had alerts.use, sale.void by request ...
    expect(lines[1]).toBe('stock_clerk: no change from now');
    // moving something from "allowed" to "needs approval" is a change too
    const down = good();
    down.roles = [{ role: 'dispenser', allow: ['sale.create'], request: ['stock.receive'] }];
    expect(describeRoleChanges(down, table)[0]).toContain('now needs approval for: Receive stock');
  });
});
