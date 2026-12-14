import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFS,
  inQuietHours,
  kampalaInstant,
  kampalaParts,
  latestDigestSlot,
  releaseTime,
  renderAlertEmail,
  resolvePrefs,
  UnavailableEmailTransport,
  type NotificationPrefs,
} from './index.js';

// 2026-11-28 is a Saturday. 19:30Z = 22:30 in Kampala (UTC+3).
const SAT_2230 = Date.UTC(2026, 10, 28, 19, 30);
const quiet: NotificationPrefs = {
  ...DEFAULT_PREFS,
  quietStart: '22:00',
  quietEnd: '06:00',
};

describe('Kampala time', () => {
  it('converts to local parts and back', () => {
    expect(kampalaParts(SAT_2230)).toEqual({
      date: '2026-11-28',
      minutes: 22 * 60 + 30,
      weekday: 6,
    });
    expect(kampalaInstant('2026-11-29', 6 * 60)).toBe(Date.UTC(2026, 10, 29, 3, 0));
    // just after local midnight is already the next Kampala day
    expect(kampalaParts(Date.UTC(2026, 10, 28, 21, 5)).date).toBe('2026-11-29');
  });
});

describe('quiet hours', () => {
  it('detects a window that wraps midnight', () => {
    expect(inQuietHours(quiet, SAT_2230)).toBe(true);
    expect(inQuietHours(quiet, kampalaInstant('2026-11-29', 3 * 60))).toBe(true);
    expect(inQuietHours(quiet, kampalaInstant('2026-11-28', 12 * 60))).toBe(false);
    expect(inQuietHours(DEFAULT_PREFS, SAT_2230)).toBe(false);
    expect(inQuietHours({ ...quiet, quietEnd: '22:00' }, SAT_2230)).toBe(false);
  });

  it('holds a message until quiet hours end, on the right day', () => {
    // 22:30 Saturday -> 06:00 Sunday
    expect(releaseTime(quiet, 'warning', SAT_2230)).toBe(kampalaInstant('2026-11-29', 360));
    // 03:00 Sunday -> 06:00 the same Sunday
    const early = kampalaInstant('2026-11-29', 180);
    expect(releaseTime(quiet, 'warning', early)).toBe(kampalaInstant('2026-11-29', 360));
    // daytime: now
    const noon = kampalaInstant('2026-11-28', 720);
    expect(releaseTime(quiet, 'info', noon)).toBe(noon);
  });

  it('lets critical alerts through only when the user allows it', () => {
    expect(releaseTime(quiet, 'critical', SAT_2230)).toBe(kampalaInstant('2026-11-29', 360));
    expect(releaseTime({ ...quiet, quietAllowCritical: true }, 'critical', SAT_2230)).toBe(
      SAT_2230,
    );
  });
});

describe('digest slots', () => {
  const prefs = { ...DEFAULT_PREFS, digestTime: '08:00', digestWeekday: 1 }; // Monday
  it('picks today at 08:00 once it has passed, else yesterday', () => {
    const after = kampalaInstant('2026-11-28', 9 * 60);
    expect(latestDigestSlot(prefs, 'daily', after)).toEqual({
      key: 'daily:2026-11-28',
      dueAtMs: kampalaInstant('2026-11-28', 480),
    });
    const before = kampalaInstant('2026-11-28', 7 * 60);
    expect(latestDigestSlot(prefs, 'daily', before).key).toBe('daily:2026-11-27');
  });
  it('picks the latest configured weekday for weekly', () => {
    // Saturday 2026-11-28 -> latest Monday is 2026-11-23
    const sat = kampalaInstant('2026-11-28', 9 * 60);
    expect(latestDigestSlot(prefs, 'weekly', sat).key).toBe('weekly:2026-11-23');
    // Monday before 08:00 -> the previous Monday
    const monEarly = kampalaInstant('2026-11-30', 7 * 60);
    expect(latestDigestSlot(prefs, 'weekly', monEarly).key).toBe('weekly:2026-11-23');
    const monLate = kampalaInstant('2026-11-30', 9 * 60);
    expect(latestDigestSlot(prefs, 'weekly', monLate).key).toBe('weekly:2026-11-30');
  });
});

describe('preference resolution', () => {
  it('falls back from the exact type to * to the defaults, sharing the e-mail address', () => {
    const star = {
      ...DEFAULT_PREFS,
      channels: ['in_app', 'email'] as const,
      emailAddress: 'o@x.ug',
    };
    const exact = { ...DEFAULT_PREFS, minSeverity: 'critical' as const };
    expect(resolvePrefs([], 'expiry')).toEqual(DEFAULT_PREFS);
    expect(
      resolvePrefs(
        [{ alertType: '*', prefs: { ...star, channels: [...star.channels] } }],
        'low_stock',
      ).emailAddress,
    ).toBe('o@x.ug');
    const mixed = resolvePrefs(
      [
        { alertType: '*', prefs: { ...star, channels: [...star.channels] } },
        { alertType: 'expiry', prefs: exact },
      ],
      'expiry',
    );
    expect(mixed.minSeverity).toBe('critical');
    expect(mixed.emailAddress).toBe('o@x.ug');
  });
});

describe('email rendering', () => {
  const items = [
    {
      id: 'a1',
      kind: 'expiry' as const,
      severity: 'critical' as const,
      title: 'x',
      body: '',
      data: {
        productName: 'Amox <500>',
        batchNo: 'B1',
        expiryDate: '2027-02-28',
        daysLeft: 12,
        qtyLabel: '3 box',
        valueUgx: 1_200_000,
        returnBy: '2026-12-15',
      },
    },
    {
      id: 'a2',
      kind: 'low_stock' as const,
      severity: 'warning' as const,
      title: 'y',
      body: '',
      data: {
        productName: 'Panadol',
        onHandLabel: '2 box',
        minimumLabel: '5 box',
        suggestedOrderLabel: '8 box',
      },
    },
  ];
  it('renders tables, escapes HTML and formats integer UGX', () => {
    const r = renderAlertEmail({
      pharmacyName: 'Sample Ridge',
      kind: 'alert',
      items,
      nowMs: SAT_2230,
      showCosts: true,
    });
    expect(r.subject).toBe('[Sample Ridge] Alert: 1 batch expiring, 1 item low');
    expect(r.text).toContain('UGX 1,200,000');
    expect(r.text).toContain('02/2027');
    expect(r.text).toContain('by 15/12/2026');
    expect(r.text).toContain('Suggested order');
    expect(r.html).toContain('Amox &lt;500&gt;');
    expect(r.html).not.toContain('Amox <500>');
  });
  it('leaves the value at cost out unless the recipient may see costs (costs.view)', () => {
    for (const showCosts of [undefined, false]) {
      const r = renderAlertEmail({
        pharmacyName: 'Sample Ridge',
        kind: 'alert',
        items,
        nowMs: SAT_2230,
        ...(showCosts === undefined ? {} : { showCosts }),
      });
      expect(r.text).not.toContain('UGX');
      expect(r.text).not.toContain('1,200,000');
      expect(r.text).not.toMatch(/Value/);
      expect(r.html).not.toContain('UGX');
      // everything else is still there
      expect(r.text).toContain('02/2027');
      expect(r.text).toContain('Suggested order');
    }
  });
  it('labels digests and handles an empty list', () => {
    const d = renderAlertEmail({
      pharmacyName: 'T',
      kind: 'digest',
      period: 'weekly',
      items: [],
      nowMs: SAT_2230,
    });
    expect(d.subject).toBe('[T] Weekly digest: no open alerts');
  });
});

describe('transports', () => {
  it('the PWA transport is unavailable with a clear reason', async () => {
    const t = new UnavailableEmailTransport();
    const s = await t.status();
    expect(s.available).toBe(false);
    expect(s.reason).toMatch(/Desktop app required/);
    expect((await t.send()).ok).toBe(false);
  });
});
