#!/usr/bin/env node
/**
 * Cloud sync smoke test against a relay Worker (ADR-026): staging, or a local `wrangler dev`.
 *
 *   node scripts/staging-sync-smoke.mjs                                   # staging
 *   node scripts/staging-sync-smoke.mjs --relay http://127.0.0.1:8788     # a local Worker
 *
 * Two made-up devices with fresh keys, on the public built-in TEST licence (staging accepts only
 * that; it is test data, never a pharmacy's), and a fresh sync key, so the run has its own Durable
 * Object and touches nothing else. Steps: the PC registers a pairing code; the phone claims it and
 * fetches the licence that lists it; the PC pushes made-up ops; the phone pulls and checks them;
 * both publish head beacons and compare them; the pairing code reads as used; then the run wipes
 * its own cloud copy. Prints one line per step and stops at the first failure, exiting 1; the wipe
 * runs even then (unless `--keep`), so a failed run leaves nothing behind once the PC got in.
 *
 * Needs the packages built first (`pnpm build`). No secret is read or needed.
 */
import { parseArgs } from 'node:util';

// The built packages, imported here so a missing build prints one FAIL line, not a stack trace.
let lic, issuer, sync, testkit;
try {
  [lic, issuer, sync, testkit] = await Promise.all([
    import('../packages/licensing/dist/index.js'),
    import('../packages/licensing/dist/test-issuer.js'),
    import('../packages/sync/dist/index.js'),
    import('../packages/sync/dist/cloud/testkit.js'),
  ]);
} catch (e) {
  const why = (e instanceof Error ? e.message : String(e)).split('\n')[0];
  console.log(`FAIL 0 the packages are built: run \`pnpm build\` first (${why})`);
  process.exit(1);
}
const { generateDeviceKeyPair, createDeviceProof, verifyLicence, TEST_PUBLIC_KEY_HEX } = lic;
const { issueTestLicenceForDevice } = issuer;
const {
  createCloudTransport,
  deriveSyncKeys,
  fetchLicenceForDevice,
  memoryStateStore,
  newSyncKey,
} = sync;
const { chain } = testkit;

const STAGING = 'https://reader-staging.dawatill.app';

const { values } = parseArgs({
  options: {
    relay: { type: 'string', default: STAGING },
    ops: { type: 'string', default: '25' },
    keep: { type: 'boolean', default: false },
  },
});
const relay = values.relay.replace(/\/+$/, '');
const opCount = Math.max(1, Math.min(500, Number(values.ops) || 25));

let step = 0;
let failed = false;
/** Stops the run after a FAIL line; the wipe still runs (see the end). */
class StepFailed extends Error {}
async function check(name, fn) {
  step += 1;
  const t0 = Date.now();
  try {
    const detail = await fn();
    console.log(
      `ok ${String(step)} ${name} (${String(Date.now() - t0)} ms)${detail ? `: ${detail}` : ''}`,
    );
  } catch (e) {
    console.log(`FAIL ${String(step)} ${name}: ${e instanceof Error ? e.message : String(e)}`);
    failed = true;
    throw new StepFailed();
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const run = Math.random().toString(36).slice(2, 8);
const pcKeys = generateDeviceKeyPair();
const phoneKeys = generateDeviceKeyPair();
const pc = {
  deviceId: `dev-smoke-pc-${run}`,
  pubKey: pcKeys.publicKeyHex,
  fingerprintHash: '0'.repeat(64),
};
const phone = {
  deviceId: `dev-smoke-ph-${run}`,
  pubKey: phoneKeys.publicKeyHex,
  fingerprintHash: '0'.repeat(64),
};
const syncKey = newSyncKey();

const now = Date.now();
const pcOnly = issueTestLicenceForDevice(pc, now);
const both = issueTestLicenceForDevice(phone, now + 1, pcOnly);
const licenceId = both.licenceId;
const { kid } = await deriveSyncKeys(syncKey, licenceId);

const signerFor = (deviceId, secretKeyHex) => (purpose, bind) =>
  Promise.resolve(
    createDeviceProof({ deviceId, secretKeyHex, licenceId, purpose, nowMs: Date.now(), bind }),
  );

async function client(device, secretKeyHex, licence) {
  const t = createCloudTransport({ baseUrl: relay, state: memoryStateStore(), autoRetry: false });
  await t.init({
    syncKey,
    licenceJson: JSON.stringify(licence),
    licence,
    deviceId: device.deviceId,
    signer: signerFor(device.deviceId, secretKeyHex),
  });
  return t;
}

console.log(`Cloud sync smoke test against ${relay} (run ${run}, key id ${kid})`);

let pcT;
/** Set once the relay accepted the PC: only then is there a cloud copy to wipe. */
let authed = false;
let phoneT;
let token;
let phoneLicence;
try {
  await check('the relay answers (sync switched on)', async () => {
    const res = await fetch(`${relay}/v1/sync/heads`);
    assert(res.status === 401, `expected 401 without a licence, got ${String(res.status)}`);
    return 'refuses a request with no licence';
  });
  await check('the PC (test licence) authenticates and registers a pairing code', async () => {
    pcT = await client(pc, pcKeys.secretKeyHex, pcOnly);
    const heads = await pcT.heads();
    authed = true;
    token = await pcT.createPairingToken();
    return `epoch ${heads.epoch}`;
  });
  await check('the PC hands the licence that lists the phone to the relay', async () => {
    const res = await fetch(`${relay}/v1/sync/revision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dawa-kid': kid },
      body: JSON.stringify(both),
    });
    assert(res.ok, `revision refused: ${String(res.status)} ${await res.text()}`);
  });
  await check('the phone claims the code and fetches its licence', async () => {
    const text = await fetchLicenceForDevice({
      baseUrl: relay,
      licenceId,
      deviceId: phone.deviceId,
      pairingToken: token,
      pubKey: phone.pubKey,
      kid,
      signer: signerFor(phone.deviceId, phoneKeys.secretKeyHex),
    });
    assert(text, 'no licence for the phone');
    const v = verifyLicence(text, [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true });
    assert(v.ok, 'the licence does not verify');
    assert(
      v.licence.devices.some((d) => d.deviceId === phone.deviceId && d.pubKey === phone.pubKey),
      'the licence does not list the phone',
    );
    phoneLicence = v.licence;
    return `revision ${String(v.licence.revision)}`;
  });
  await check('the pairing code reads as used by the phone', async () => {
    const s = await pcT.pairingStatus(token);
    assert(s.state === 'used' && s.device === phone.deviceId, `status ${JSON.stringify(s)}`);
  });
  const ops = await chain(pc.deviceId, 1, opCount);
  await check(`the PC pushes ${String(opCount)} made-up ops`, async () => {
    pcT = await client(pc, pcKeys.secretKeyHex, both);
    const r = await pcT.push(ops);
    assert(r.acceptedUpTo === String(opCount) && r.queued === 0, `push ${JSON.stringify(r)}`);
  });
  await check('the phone pulls them, verified and in order', async () => {
    phoneT = await client(phone, phoneKeys.secretKeyHex, phoneLicence);
    const got = [];
    for await (const page of phoneT.pull(null)) got.push(...page.ops);
    assert(got.length === opCount, `pulled ${String(got.length)} of ${String(opCount)}`);
    assert(
      got.every((o, i) => o.hash === ops[i].hash),
      'the pulled ops differ from the pushed ones',
    );
  });
  await check('both publish head beacons and find nothing wrong', async () => {
    const view = { [pc.deviceId]: { seq: opCount, hash: ops[opCount - 1].hash } };
    const local = {
      headOf: (d) => view[d] ?? null,
      hashAt: (d, seq) => (d === pc.deviceId ? (ops[seq - 1]?.hash ?? null) : null),
    };
    await pcT.publishBeacon(view);
    await phoneT.publishBeacon(view);
    const findings = await phoneT.compareBeacons(local);
    assert(findings.length === 0, `findings ${JSON.stringify(findings)}`);
  });
} catch (e) {
  if (!(e instanceof StepFailed)) throw e;
} finally {
  if (authed && !values.keep) {
    await check('the run wipes its own cloud copy (its own key, its own object)', async () => {
      const r = await pcT.wipe({ forgetKey: true });
      return `new epoch ${r.epoch}`;
    }).catch(() => undefined);
  }
  pcT?.close();
  phoneT?.close();
}
if (failed) process.exit(1);
console.log('PASS: cloud sync works end to end against this relay.');
