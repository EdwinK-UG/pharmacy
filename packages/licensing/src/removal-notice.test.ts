import { describe, expect, it } from 'vitest';
import { generateKeyPair } from './keys.js';
import { verifyLicence } from './licence.js';
import {
  mayRemoveDevice,
  signRemovalAsk,
  signRemovalNotice,
  verifyRemovalAsk,
  verifyRemovalNotice,
  type RemovalNoticeBody,
  signRemovalRequest,
  type RemovalRequestBody,
} from './removal-notice.js';
import { issueTestLicenceForDevice, issueTestLicenceWithoutDevice } from './test-issuer.js';
import { TEST_PUBLIC_KEY_HEX } from './test-markers.js';

const NOW = Date.UTC(2026, 11, 1, 9, 0, 0);
const pcKeys = generateKeyPair();
const phoneKeys = generateKeyPair();
const tabKeys = generateKeyPair();
const pc = { deviceId: 'dev-pc', pubKey: pcKeys.publicKeyHex, fingerprintHash: '0'.repeat(64) };
const phone = {
  deviceId: 'dev-phone',
  pubKey: phoneKeys.publicKeyHex,
  fingerprintHash: '0'.repeat(64),
};
const tab = { deviceId: 'dev-tab', pubKey: tabKeys.publicKeyHex, fingerprintHash: '0'.repeat(64) };
// The PC joined first, then the phone, then the tablet.
const licence = issueTestLicenceForDevice(
  tab,
  NOW + 2,
  issueTestLicenceForDevice(phone, NOW + 1, issueTestLicenceForDevice(pc, NOW)),
);

/** The phone's signed request to remove the PC (made when the wait began). */
function requestBy(over: Partial<RemovalRequestBody> = {}, secret = phoneKeys.secretKeyHex) {
  return signRemovalRequest(
    {
      v: 1,
      kind: 'request',
      licenceId: licence.licenceId,
      deviceId: pc.deviceId,
      pubKey: pc.pubKey,
      reason: 'broken',
      by: phone.deviceId,
      at: new Date(NOW + 10).toISOString(),
      ...over,
    },
    secret,
  );
}

function body(over: Partial<RemovalNoticeBody> = {}): RemovalNoticeBody {
  return {
    v: 1,
    licenceId: licence.licenceId,
    deviceId: phone.deviceId,
    pubKey: phone.pubKey,
    lastSeq: 7,
    lastHash: 'c'.repeat(64),
    reason: 'lost',
    by: pc.deviceId,
    at: new Date(NOW + 10).toISOString(),
    ...over,
  };
}

describe('owner removal notices (ADR-026)', () => {
  it('verifies a notice the older device signed against the licence', () => {
    const n = signRemovalNotice(body(), pcKeys.secretKeyHex);
    expect(verifyRemovalNotice(n, licence)).toEqual({ ok: true, notice: n });
    // It survives a round trip as JSON (the relay stores and serves it as text).
    expect(verifyRemovalNotice(JSON.parse(JSON.stringify(n)), licence).ok).toBe(true);
  });

  it('refuses a changed notice, another key, another licence, or a malformed one', () => {
    const n = signRemovalNotice(body(), pcKeys.secretKeyHex);
    expect(verifyRemovalNotice({ ...n, lastSeq: 6 }, licence)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifyRemovalNotice(signRemovalNotice(body(), tabKeys.secretKeyHex), licence)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifyRemovalNotice({ ...n, licenceId: 'lic_OTHER' }, licence)).toEqual({
      ok: false,
      reason: 'wrong_licence',
    });
    expect(verifyRemovalNotice({ ...n, extra: 1 }, licence)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(verifyRemovalNotice(null, licence)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('lets a device remove only a NEWER device, or retire itself (a stolen phone cannot remove the PC)', () => {
    expect(mayRemoveDevice(licence, pc.deviceId, phone, 'lost').ok).toBe(true);
    expect(mayRemoveDevice(licence, phone.deviceId, tab, 'broken').ok).toBe(true);
    expect(mayRemoveDevice(licence, phone.deviceId, pc, 'lost')).toEqual({
      ok: false,
      reason: 'signer_is_newer',
    });
    expect(mayRemoveDevice(licence, phone.deviceId, phone, 'retired').ok).toBe(true);
    expect(mayRemoveDevice(licence, phone.deviceId, phone, 'lost')).toEqual({
      ok: false,
      reason: 'self_not_retired',
    });
    expect(mayRemoveDevice(licence, pc.deviceId, phone, 'retired')).toEqual({
      ok: false,
      reason: 'retired_by_other',
    });
    expect(
      mayRemoveDevice(licence, pc.deviceId, { ...phone, pubKey: 'd'.repeat(64) }, 'lost'),
    ).toEqual({ ok: false, reason: 'target_not_listed' });
    // A correctly signed notice breaking the rule is refused too (a till does not trust the relay).
    const fromPhone = signRemovalNotice(
      body({ deviceId: pc.deviceId, pubKey: pc.pubKey, by: phone.deviceId }),
      phoneKeys.secretKeyHex,
    );
    expect(verifyRemovalNotice(fromPhone, licence)).toEqual({
      ok: false,
      reason: 'signer_is_newer',
    });
  });

  it('a newer device removes an older one only after the 24-hour wait; a tie goes by list order', () => {
    const at = new Date(NOW + 10 + 24 * 3600_000).toISOString();
    const waitFrom = new Date(NOW + 10).toISOString();
    const pcTarget = { deviceId: pc.deviceId, pubKey: pc.pubKey };
    const request = requestBy();
    expect(
      mayRemoveDevice(licence, phone.deviceId, pcTarget, 'broken', { waitFrom, at, request }),
    ).toEqual({ ok: true });
    const early = new Date(NOW + 10 + 24 * 3600_000 - 1).toISOString();
    expect(
      mayRemoveDevice(licence, phone.deviceId, pcTarget, 'broken', {
        waitFrom,
        at: early,
        request,
      }),
    ).toEqual({ ok: false, reason: 'wait_not_over' });
    // The wait is in the signed notice: a till refuses one that did not wait.
    const waited = signRemovalNotice(
      body({
        deviceId: pc.deviceId,
        pubKey: pc.pubKey,
        reason: 'broken',
        by: phone.deviceId,
        waitFrom,
        at,
        request,
      }),
      phoneKeys.secretKeyHex,
    );
    expect(verifyRemovalNotice(waited, licence).ok).toBe(true);
    const hurried = signRemovalNotice(
      body({
        deviceId: pc.deviceId,
        pubKey: pc.pubKey,
        reason: 'broken',
        by: phone.deviceId,
        waitFrom,
        at: early,
        request,
      }),
      phoneKeys.secretKeyHex,
    );
    expect(verifyRemovalNotice(hurried, licence)).toEqual({ ok: false, reason: 'wait_not_over' });
    // Two devices added at the same moment: the one listed first is the older (deterministic).
    const twin = { deviceId: 'dev-twin', pubKey: 'f'.repeat(64), fingerprintHash: '0'.repeat(64) };
    const same = issueTestLicenceForDevice(twin, NOW, issueTestLicenceForDevice(pc, NOW));
    expect(mayRemoveDevice(same, pc.deviceId, twin, 'lost').ok).toBe(true);
    expect(mayRemoveDevice(same, twin.deviceId, pcTarget, 'lost')).toEqual({
      ok: false,
      reason: 'signer_is_newer',
    });
  });

  it('a TEST build re-signs the test licence without the device, with its bound', () => {
    const next = issueTestLicenceWithoutDevice(
      licence,
      phone.deviceId,
      { lastSeq: 7, lastHash: 'c'.repeat(64) },
      NOW + 20,
    );
    const v = verifyLicence(JSON.stringify(next), [TEST_PUBLIC_KEY_HEX], {
      allowTestLicence: true,
    });
    expect(v.ok).toBe(true);
    expect(next.revision).toBe(licence.revision + 1);
    expect(next.devices.map((d) => d.deviceId)).toEqual([pc.deviceId, tab.deviceId]);
    expect(next.removed).toEqual([
      expect.objectContaining({ deviceId: phone.deviceId, pubKey: phone.pubKey, lastSeq: 7 }),
    ]);
    // The notice now names a device the licence no longer lists: the licence's bound rules.
    expect(verifyRemovalNotice(signRemovalNotice(body(), pcKeys.secretKeyHex), next)).toEqual({
      ok: false,
      reason: 'target_not_listed',
    });
    // Adding another device keeps the bound; adding the same key back drops it.
    const more = issueTestLicenceForDevice(
      { deviceId: 'dev-new', pubKey: 'e'.repeat(64), fingerprintHash: '0'.repeat(64) },
      NOW + 30,
      next,
    );
    expect(more.removed).toHaveLength(1);
    expect(issueTestLicenceForDevice(phone, NOW + 40, next).removed).toEqual([]);
  });

  it('an ask to send everything and retire is signed, ruled and short-lived', () => {
    const ask = (over: Record<string, unknown> = {}, secret = pcKeys.secretKeyHex) =>
      signRemovalAsk(
        {
          v: 1,
          kind: 'ask',
          licenceId: licence.licenceId,
          deviceId: phone.deviceId,
          pubKey: phone.pubKey,
          reason: 'broken',
          by: pc.deviceId,
          at: new Date(NOW).toISOString(),
          until: new Date(NOW + 10 * 60_000).toISOString(),
          ...over,
        },
        secret,
      );
    const a = ask();
    expect(verifyRemovalAsk(a, licence, NOW + 1000)).toEqual({ ok: true, ask: a });
    expect(verifyRemovalAsk(a, licence, NOW + 10 * 60_000)).toEqual({
      ok: false,
      reason: 'expired',
    });
    // A target clock a minute ahead still answers with the skew allowance, not beyond it.
    expect(verifyRemovalAsk(a, licence, NOW + 11 * 60_000, 2 * 60_000).ok).toBe(true);
    expect(verifyRemovalAsk(a, licence, NOW + 12 * 60_000, 2 * 60_000).ok).toBe(false);
    expect(verifyRemovalAsk({ ...a, deviceId: tab.deviceId }, licence, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    // An unsigned "ask" (what a lying relay could send) is refused.
    expect(verifyRemovalAsk({ removing: true }, licence, NOW)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    // A newer device cannot ask an older one; an ask cannot last an hour.
    expect(
      verifyRemovalAsk(
        ask(
          { deviceId: pc.deviceId, pubKey: pc.pubKey, by: phone.deviceId },
          phoneKeys.secretKeyHex,
        ),
        licence,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'signer_is_newer' });
    expect(
      verifyRemovalAsk(ask({ until: new Date(NOW + 3600_000).toISOString() }), licence, NOW),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('a newer device’s removal needs its own signed request for it, and a stamp no earlier (hardening)', () => {
    const waitFrom = new Date(NOW + 10).toISOString();
    const at = new Date(NOW + 10 + 24 * 3600_000).toISOString();
    const pcTarget = { deviceId: pc.deviceId, pubKey: pc.pubKey };
    const may = (request: unknown, stamp = waitFrom) =>
      mayRemoveDevice(licence, phone.deviceId, pcTarget, 'broken', {
        waitFrom: stamp,
        at,
        request,
      });
    expect(may(requestBy())).toEqual({ ok: true });
    for (const bad of [
      undefined,
      // Another reason, another device, another key, another licence, signed by another.
      requestBy({ reason: 'lost' }),
      requestBy({ deviceId: tab.deviceId, pubKey: tab.pubKey }),
      requestBy({ deviceId: tab.deviceId }),
      requestBy({ pubKey: tab.pubKey }),
      requestBy({ licenceId: 'lic_OTHER0001' }),
      requestBy({ by: tab.deviceId }, tabKeys.secretKeyHex),
      requestBy({}, tabKeys.secretKeyHex),
      { ...requestBy(), at: new Date(NOW).toISOString() },
    ]) {
      expect(may(bad)).toEqual({ ok: false, reason: 'no_request' });
    }
    // The relay's stamp may not come before the request (beyond the clock allowance).
    expect(may(requestBy(), new Date(NOW + 10 - 6 * 60_000).toISOString())).toEqual({
      ok: false,
      reason: 'no_request',
    });
    expect(may(requestBy(), new Date(NOW + 10 - 4 * 60_000).toISOString()).ok).toBe(true);
    // In a notice: verified the same way, and part of what the notice signs.
    const n = (request?: unknown) =>
      signRemovalNotice(
        body({
          deviceId: pc.deviceId,
          pubKey: pc.pubKey,
          reason: 'broken',
          by: phone.deviceId,
          waitFrom,
          at,
          ...(request ? { request: request as ReturnType<typeof requestBy> } : {}),
        }),
        phoneKeys.secretKeyHex,
      );
    expect(verifyRemovalNotice(n(requestBy()), licence).ok).toBe(true);
    expect(verifyRemovalNotice(n(), licence)).toEqual({ ok: false, reason: 'no_request' });
    const swapped = { ...n(requestBy()), request: requestBy({ at: new Date(NOW).toISOString() }) };
    expect(verifyRemovalNotice(swapped, licence)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('a matured 24-hour request lets the newer device ask the older one (sync first)', () => {
    const waitFrom = new Date(NOW).toISOString();
    const body = {
      v: 1 as const,
      kind: 'ask' as const,
      licenceId: licence.licenceId,
      deviceId: pc.deviceId,
      pubKey: pc.pubKey,
      reason: 'replaced' as const,
      by: phone.deviceId,
      at: new Date(NOW + 24 * 3600_000).toISOString(),
      until: new Date(NOW + 24 * 3600_000 + 10 * 60_000).toISOString(),
      waitFrom,
      request: requestBy({ reason: 'replaced', at: waitFrom }),
    };
    const a = signRemovalAsk(body, phoneKeys.secretKeyHex);
    expect(verifyRemovalAsk(a, licence, NOW + 24 * 3600_000 + 1000).ok).toBe(true);
    // Before the wait is over, or without the stamp, a newer device cannot ask.
    const early = signRemovalAsk(
      {
        ...body,
        at: new Date(NOW + 3600_000).toISOString(),
        until: new Date(NOW + 3600_000 + 10 * 60_000).toISOString(),
      },
      phoneKeys.secretKeyHex,
    );
    expect(verifyRemovalAsk(early, licence, NOW + 3600_000 + 1000)).toEqual({
      ok: false,
      reason: 'wait_not_over',
    });
    const { waitFrom: _w, ...noStamp } = body;
    void _w;
    expect(
      verifyRemovalAsk(
        signRemovalAsk(noStamp, phoneKeys.secretKeyHex),
        licence,
        NOW + 24 * 3600_000,
      ),
    ).toEqual({ ok: false, reason: 'signer_is_newer' });
  });
});
