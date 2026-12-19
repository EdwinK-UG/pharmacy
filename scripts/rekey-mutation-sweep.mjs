#!/usr/bin/env node
/**
 * Mutation sweep over the key handoff and join guards (ADR-026). Each mutation disables one
 * guard (or weakens one bound); a test must then fail. Prints caught/total and every
 * mutation that survived. Restores every file, whatever happens.
 *
 *   node scripts/rekey-mutation-sweep.mjs
 *
 * Needs the workspace built once (packages/*\/dist), as for the tests.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'apps/cloud-reader/package.json'));
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
const tsc = join(dirname(require.resolve('typescript/package.json')), 'bin/tsc');

const REKEY = 'packages/sync/src/cloud/rekey.ts';
const TRANSPORT = 'packages/sync/src/cloud/transport.ts';
const HISTORY_STATE = 'packages/sync/src/cloud/history-state.ts';
const ENGINE = 'packages/sync/src/engine.ts';
const CORE = 'apps/cloud-reader/src/sync/core.ts';
const TENANT = 'apps/cloud-reader/src/sync/tenant.ts';
const SERVICE = 'apps/web/src/sync/service.ts';
const SYNC_KEY = 'apps/web/src/sync/sync-key.ts';
const NOTICE = 'packages/licensing/src/removal-notice.ts';
const JOIN_GUARD = 'apps/web/src/sync/join-guard.ts';
const CLOUD_RELAY = 'apps/web/src/sync/cloud-relay.ts';
const WEB_HEADS = 'apps/web/src/sync/heads.ts';
const JOIN_PROGRESS = 'apps/web/src/sync/join-progress.ts';

/**
 * [name, file, exact text, replacement]. Left out as equivalent (no behaviour changes, so no test
 * can catch them): `proof.deviceId !== m.by` in verifyRekey (the proof is checked against a list
 * holding only `by`, so any other signer already fails); the all-zero check in key-agreement.ts
 * (@noble/curves already refuses an all-zero X25519 result; the check stays as a second line,
 * and the test with an all-zero ephemeral key covers the refusal); the licence-bound part of
 * `isRemovedKey` (a licence bounds only keys it no longer lists, which are never recipients, and
 * every notice is passed to `buildRekey` as well).
 */
const MUTATIONS = [
  [
    'retire requires the owner and settings permission',
    'apps/web/src/sync/remove-device.ts',
    "if (!input.allowed) throw new Error('Only the owner can retire this device.');",
    '',
  ],
  [
    'retire requires the owner PIN',
    'apps/web/src/sync/remove-device.ts',
    'if (bad) throw new Error(bad);',
    '',
  ],
  [
    'retire records the removal before it can erase',
    'apps/web/src/sync/remove-device.ts',
    'await input.write({',
    'if (false) await input.write({',
  ],
  [
    'later devices leave rather than starting the pharmacy over',
    'apps/web/src/start-over/confirmation.ts',
    "return mayStartOverPharmacy(licence, deviceId) ? 'start' : 'leave';",
    "return 'start';",
  ],
  [
    'history reset signer may remove the other devices',
    'packages/licensing/src/pharmacy-reset.ts',
    '    !mayStartOverPharmacy(licence, parsed.data.by)',
    '    false',
  ],
  [
    'history reset cutoff allows only small clock skew',
    'packages/licensing/src/pharmacy-reset.ts',
    '    Date.parse(parsed.data.at) > nowMs + REMOVAL_NOTICE_SKEW_MS ||',
    '',
  ],
  [
    'new reset expires even without removal notices',
    CORE,
    'if (age > PHARMACY_RESET_MAX_AGE_MS) {',
    'if (false) {',
  ],
  [
    'reset rolls back earlier removals if any signed notice is invalid',
    CORE,
    "throw new ResetRefused(fail(403, 'removal_refused', 'A reset notice is not valid'));",
    "return fail(403, 'removal_refused', 'A reset notice is not valid');",
  ],
  [
    'reset returns the old epoch on a retry before touching the new ledger',
    CORE,
    '        if (prior) {\n          return prior.sig === reset.sig',
    '        if (prior && false) {\n          return prior.sig === reset.sig',
  ],
  [
    'wipe clears old device sequences before a fresh ledger pushes',
    CORE,
    '      heads: {},\n      usedBytes: 0,\n      kid: reset?.newKid ?? (forgetKey ? null : meta.kid),',
    '      heads: meta.heads,\n      usedBytes: 0,\n      kid: reset?.newKid ?? (forgetKey ? null : meta.kid),',
  ],
  [
    'malformed message',
    REKEY,
    "if (!m) return { ok: false, reason: 'malformed' };",
    "if (!m && false) return { ok: false, reason: 'malformed' };",
  ],
  ['wrong licence', REKEY, 'if (m.licenceId !== ctx.licence.licenceId)', 'if (false)'],
  [
    'signer not listed',
    REKEY,
    "if (!signer) return { ok: false, reason: 'signer_not_listed' };",
    'if (!signer) return { ok: true, message: m };',
  ],
  ['bad signature', REKEY, 'if (!proof.ok || proof.deviceId !== m.by)', 'if (false)'],
  [
    'signer removed (carried)',
    REKEY,
    'if (noticed.has(`${signer.deviceId}|${signer.pubKey}`)) {',
    'if (false) {',
  ],
  [
    'signer removed (held, any time): refused as the newest',
    REKEY,
    'if (ctx.tip === true && ctx.removed(signer.deviceId, signer.pubKey)) {',
    'if (false) {',
  ],
  ['replay (old key id)', REKEY, 'if (m.oldKid !== ctx.currentKid)', 'if (false)'],
  ['rollback (retired key id)', REKEY, 'if (ctx.retiredKids.has(m.newKid))', 'if (false)'],
  ['from the future', REKEY, 'if (at > ctx.nowMs + REKEY_MAX_AHEAD_MS)', 'if (false)'],
  ['too old', REKEY, 'if (ctx.nowMs - at > REKEY_MAX_AGE_MS)', 'if (false)'],
  ['coverage: duplicates', REKEY, 'got.size !== m.to.length ||', ''],
  [
    'sender carries only listed notices',
    REKEY,
    'notices: input.notices.filter((n) => listed.has(`${n.deviceId}|${n.pubKey}`)),',
    'notices: [...input.notices],',
  ],
  [
    'not a recipient',
    REKEY,
    'if (!self || !got.has(`${self.deviceId}|${self.pubKey}`)) {',
    'if (false) {',
  ],
  [
    'removed devices are no recipients',
    REKEY,
    '(d) => !removed(d.deviceId, d.pubKey) &&',
    '(d) => true &&',
  ],
  [
    'open: own entry only',
    REKEY,
    'const mine = message.to.find((r) => r.d === self.deviceId && r.k === self.pubKey);',
    'const mine = message.to.find((r) => r.d === self.deviceId) ?? message.to[0];',
  ],
  [
    'open: key id of the opened key',
    REKEY,
    'if ((await deriveSyncKeys(key, message.licenceId)).kid !== message.newKid) {',
    'if (false) {',
  ],
  [
    'wrap binds device and key ids (AAD)',
    REKEY,
    '`dawa-rekey-wrap-v1|${b.licenceId}|${b.oldKid}|${b.newKid}|${d}|${k}|${b.eph}`',
    '`dawa-rekey-wrap-v1|${b.licenceId}`',
  ],
  [
    'transport: remember the key id it left',
    TRANSPORT,
    'this.r.retiredKids.add(this.r.keys.kid);',
    '',
  ],
  [
    'relay: a key change needs its handoff',
    CORE,
    '? handoff === undefined || handoff.oldKid !== meta.kid || handoff.newKid !== st.kid\n          : handoff !== undefined',
    '? false\n          : false',
  ],
  [
    'relay: handoff for this key id',
    CORE,
    '|| handoff.oldKid !== meta.kid || handoff.newKid !== st.kid',
    '',
  ],
  ['relay: checks the handoff', TENANT, 'if (!v.ok || v.message.by !== device) {', 'if (false) {'],
  [
    'relay: signed by the requesting device',
    TENANT,
    'if (!v.ok || v.message.by !== device) {',
    'if (!v.ok) {',
  ],
  ['relay: handoff size limit', TENANT, 'if (text.length > MAX_REKEY_BYTES) {', 'if (false) {'],
  [
    'relay: handoff dated by a clock about right (S1)',
    TENANT,
    'if (!(Math.abs(at - now) <= REMOVAL_NOTICE_SKEW_MS)) {',
    'if (false) {',
  ],
  [
    'relay: notice dated by a clock about right',
    TENANT,
    'Math.abs(Date.parse(v.notice.at) - now) > REMOVAL_NOTICE_SKEW_MS',
    'false',
  ],
  [
    'relay: keeps the newest 16 handoffs',
    CORE,
    'const drop = rows.slice(MAX_REKEY_CHAIN).map(([k]) => k);',
    'const drop = rows.slice(rows.length).map(([k]) => k);',
  ],
  [
    "transport: dated by the relay's clock (S3)",
    TRANSPORT,
    'if (Number.isFinite(date)) this.clockOffset = date - this.now();',
    '',
  ],
  [
    'app: a dropped line is not a refusal (S4)',
    SERVICE,
    "        return 'transient';",
    "        return 'refused';",
  ],
  [
    'transport: a removal it signed is never a recipient (M2)',
    TRANSPORT,
    'return this.r.bounds.has(k) || this.r.signedRemovals.has(k);',
    'return this.r.bounds.has(k);',
  ],
  [
    'transport: relay clock bounded to an hour (M2)',
    TRANSPORT,
    'if (Math.abs(this.clockOffset) > MAX_RELAY_CLOCK_OFFSET_MS) throw new ClockSkewError();',
    '',
  ],
  [
    'transport: a superseded removal is never sent (M2)',
    TRANSPORT,
    "if (!own.ok && own.reason === 'superseded') {",
    'if (false) {',
  ],
  [
    'transport: a notice far ahead is not taken (S7)',
    TRANSPORT,
    'if (Date.parse(notice.at) > this.now() + NOTICE_MAX_AHEAD_MS) {',
    'if (false) {',
  ],
  [
    'rekey retried once on a removal that raced it (S6, N11)',
    TRANSPORT,
    "e.code === 'handoff_coverage' &&",
    'false &&',
  ],
  [
    'relay: forget handoffs on a new key',
    CORE,
    'if (handoffs.length > 0) await tx.delete(handoffs);',
    '',
  ],
  ['bad notice', REKEY, 'if (!UNLISTED.has(v.reason)) return null;', ''],
  [
    'settled notices ignored, not refused',
    REKEY,
    'if (!UNLISTED.has(v.reason)) return null;',
    'return null;',
  ],
  [
    'carried notice far ahead refused (S7)',
    REKEY,
    'if (Date.parse(v.notice.at) > ctx.nowMs + REKEY_MAX_AHEAD_MS) return null;',
    '',
  ],
  [
    'carried notices count as removals',
    REKEY,
    'noticed.has(`${d}|${k}`) || ignored.has(`${d}|${k}`) || ctx.removed(d, k);',
    'ignored.has(`${d}|${k}`) || ctx.removed(d, k);',
  ],
  [
    "till's own removals count",
    REKEY,
    'noticed.has(`${d}|${k}`) || ignored.has(`${d}|${k}`) || ctx.removed(d, k);',
    'noticed.has(`${d}|${k}`) || ignored.has(`${d}|${k}`);',
  ],
  [
    'coverage: every expected device (nobody locked out)',
    REKEY,
    '    expected.some((d) => !got.has(`${d.deviceId}|${d.pubKey}`)) ||\n',
    '',
  ],
  [
    'coverage: no device the message removes',
    REKEY,
    '      if (noticed.has(key)) return true;',
    '',
  ],
  [
    'coverage: the newest gives no removed device the key',
    REKEY,
    'if (ctx.removed(r.d, r.k)) return ctx.tip === true;',
    'if (ctx.removed(r.d, r.k)) return false;',
  ],
  [
    'coverage: no device activated after `at`',
    REKEY,
    'return d !== undefined && Date.parse(d.activatedAt) > at;',
    'return false;',
  ],
  [
    'coverage: whole check',
    REKEY,
    "    return { ok: false, reason: 'coverage' };\n  }\n  const self",
    '  }\n  const self',
  ],
  [
    'chain: the final key goes to no removed device (M3)',
    REKEY,
    'if (tip.to.some((r) => everCarried.has(`${r.d}|${r.k}`) || ctx.removed(r.d, r.k))) {',
    'if (false) {',
  ],
  [
    'chain: removals carried anywhere in it count',
    REKEY,
    'for (const k of carriedRemovals(m, ctx, everCarried, gone(index)) ?? []) everCarried.add(k);',
    '',
  ],
  [
    'chain: removals the chain carries count at its tip',
    REKEY,
    'everCarried.has(`${r.d}|${r.k}`) || ctx.removed(r.d, r.k)',
    'ctx.removed(r.d, r.k)',
  ],
  [
    "chain: this till's own removals (bounds) count at its tip",
    REKEY,
    'everCarried.has(`${r.d}|${r.k}`) || ctx.removed(r.d, r.k)',
    'everCarried.has(`${r.d}|${r.k}`)',
  ],
  [
    'chain: a removal settled by the revision still counts at the tip (M4)',
    REKEY,
    'settled?.add(`${String(t.deviceId)}|${String(t.pubKey)}`);',
    'void t;',
  ],
  [
    'transport: asks on to the tip of the chain',
    TRANSPORT,
    'if (!tip || tip === from) break;',
    'break;',
  ],
  [
    'app: an incomplete chain is waited for (M3)',
    SERVICE,
    "if (err.reason === 'chain_incomplete') return 'waiting';",
    '',
  ],
  [
    'app: a long wait tells the owner (S8)',
    SERVICE,
    'now - this.keyWaitSince >= KEY_CHANGE_WAIT_MS',
    'false',
  ],
  [
    'app: the wait is counted from its start (S8)',
    SERVICE,
    "if (followed === 'waiting') this.keyWaitSince ??= now;",
    "if (followed === 'waiting') this.keyWaitSince = now;",
  ],
  [
    'app: a switch ends the wait (S8)',
    SERVICE,
    '          this.keyWaitSince = null;\n          publish({ block: null });',
    '          publish({ block: null });',
  ],
  ['app: a failed key change backs off (S8)', SERVICE, 'if (now < due.next) return;', ''],
  [
    'app: the test licence changes no key (S8)',
    SERVICE,
    '!canChangeSyncKey({ licenceId: this.deps.licenceId })',
    'false',
  ],
  [
    'chain: a link signed after an earlier link carried its removal (N18)',
    REKEY,
    'if (signer && everCarried.has(`${signer.deviceId}|${signer.pubKey}`)) {',
    'if (false) {',
  ],
  [
    'chain: the final key was not made by a removed device (N18)',
    REKEY,
    '    tipSigner &&\n',
    '    false &&\n',
  ],
  [
    'chain: an earlier link by a device removed later is followed (N18)',
    REKEY,
    'if (ctx.tip === true && ctx.removed(signer.deviceId, signer.pubKey)) {',
    'if (ctx.removed(signer.deviceId, signer.pubKey)) {',
  ],
  [
    'app: the key change owed is kept on disk (N15)',
    SERVICE,
    '    await writeKeyChange(this.deps.db, next);\n',
    '',
  ],
  [
    'app: the key change owed is read back (N15)',
    SERVICE,
    'this.keyChange ??= await readKeyChange(this.deps.db);',
    'this.keyChange ??= { due: null, failed: false, seenRetired: null };',
  ],
  [
    'app: a retired device is not the one to change it (N16)',
    SERVICE,
    '      .filter((d) => !removed.has(`${d.deviceId}|${d.pubKey}`))\n      .sort(',
    '      .sort(',
  ],
  [
    'app: a removal request finished at the head changes the key (S8)',
    SERVICE,
    '        this.finishing.delete(key);\n        // The removed device still has the sync key: change it, as the owner does (#128 S8).\n        await this.owesKeyChange([`${r.deviceId}|${r.pubKey}`]).catch(() => undefined);',
    '        this.finishing.delete(key);',
  ],
  [
    'app: a device that retired on the ask changes the key (S8)',
    SERVICE,
    '            else {\n              this.finishing.delete(key);\n              await this.owesKeyChange([`${r.deviceId}|${r.pubKey}`]).catch(() => undefined);',
    '            else {\n              this.finishing.delete(key);',
  ],
  [
    'app: a device that retired in the window changes the key (S8)',
    SERVICE,
    '              // It sent everything and retired itself: it still has the key (#128 S8).\n              this.finishing.delete(key);\n              await this.owesKeyChange([`${r.deviceId}|${r.pubKey}`]).catch(() => undefined);',
    '              this.finishing.delete(key);',
  ],
  [
    'app: a done key change is not repeated (S8)',
    SERVICE,
    '      await relay.rekey();\n      await this.saveKeyChange({ ...s, due: null, failed: null });',
    '      await relay.rekey();',
  ],
  [
    'app: a retirement makes the remaining devices owe a key change (N16)',
    SERVICE,
    'if (rank >= 0) await this.owesKeyChange(fresh, RETIRED_REKEY_DELAY_MS * (rank + 1));',
    '',
  ],
  [
    'app: staggered by activation (#131 S2)',
    SERVICE,
    'RETIRED_REKEY_DELAY_MS * (rank + 1)',
    'RETIRED_REKEY_DELAY_MS',
  ],
  ['app: not at once after a retirement (#131)', SERVICE, 'next: now + delayMs', 'next: now'],
  [
    'app: a retired device is not ranked (N16)',
    SERVICE,
    '      .filter((d) => !removed.has(`${d.deviceId}|${d.pubKey}`))\n      .sort(',
    '      .sort(',
  ],
  ['app: a retirement is handled once (N16)', SERVICE, '      .filter((k) => !seen.has(k));', ';'],
  [
    'app: a key whose handoff carried the removal costs no key change (#131 M1)',
    SERVICE,
    '    if (await this.keyKeepsOut(due.devices)) {',
    '    if (false) {',
  ],
  [
    'app: unknown (a key by QR) still changes the key (#131 M1)',
    SERVICE,
    'return carried != null && devices.every',
    'return devices.every',
  ],
  [
    'app: every removed device must be kept out (#131 M1)',
    SERVICE,
    'devices.every((k) => carried.includes(k))',
    'devices.some((k) => carried.includes(k))',
  ],
  [
    'app: gives up only after a day (#131 S3)',
    SERVICE,
    'now - since >= REKEY_GIVE_UP_MS',
    'tries >= 6',
  ],
  [
    'app: a dropped line is not counted (#131 S3)',
    SERVICE,
    '      if (transient) {',
    '      if (false) {',
  ],
  [
    'app: the warning clears once the key changes anywhere (#131 S3)',
    SERVICE,
    'if (s.failed !== null && kid !== undefined && kid !== s.failed) {',
    'if (false) {',
  ],
  [
    'app: a key changed by hand clears what was owed (N17)',
    SERVICE,
    '    if (s && (s.due || s.failed !== null)) {',
    '    if (false) {',
  ],
  [
    'app: changing the key by hand makes no owed one first',
    SERVICE,
    '    if (!due || this.changingByHand) return;',
    '    if (!due) return;',
  ],
  [
    'transport: keeps the removals the new key\u2019s handoff carried (#131 M1)',
    TRANSPORT,
    'const removed = (notices ?? [])',
    "const removed = ([] as RekeyMessage['notices'])",
  ],
  [
    'transport: only for the current key (#131 N1)',
    TRANSPORT,
    'if (v.kid !== this.r.keys.kid || !Array.isArray(v.removed)) return null;',
    'if (!Array.isArray(v.removed)) return null;',
  ],
  [
    'transport: its own rekey records what it carried (#131 M1)',
    TRANSPORT,
    'this.committedNotices = handoff?.notices ?? null;',
    '',
  ],
  [
    'transport: a followed handoff records what it carried (#131 M1)',
    TRANSPORT,
    '(v.messages[i] as RekeyMessage).notices,',
    'null,',
  ],
  [
    'relay: a check begins nothing (#131 review M2)',
    CORE,
    "if (check) return { ok: true as const, id: '', upTo: '' };",
    '',
  ],
  [
    'relay: a check says so (#131 review M2)',
    TENANT,
    'if (r.ok && check) return reply(200, { check: true });',
    '',
  ],
  [
    'transport: checks before the history is read (#131 review M2)',
    TRANSPORT,
    "json({ upTo: '0', kid: target.kid, check: true }),",
    "json({ upTo: '0', kid: target.kid }),",
  ],
  [
    'transport: the day used up is not a passing problem (#131 review M2)',
    TRANSPORT,
    "if (this.code === 'daily_limit') return false;",
    '',
  ],
  [
    'app: the day used up waits for tomorrow (#131 review M2)',
    SERVICE,
    'next: daily ? tomorrow',
    'next: false ? tomorrow',
  ],
  ['app: the day used up is counted (#131 review M2)', SERVICE, '        !daily &&\n', ''],
  [
    'app: another till compacting is backed off, not counted (#131 review M2)',
    SERVICE,
    "          err.code === 'compaction_busy' ||\n",
    '',
  ],
  [
    'app: dropped lines back off (#131 review M2)',
    SERVICE,
    'next: now + Math.min(60 * 60_000, 60_000 * 2 ** (drops - 1))',
    'next: now + 60_000',
  ],
  [
    'transport: counts only removals it holds when read (#131 review S4, S5)',
    TRANSPORT,
    'return d !== undefined && k !== undefined && this.isRemovedKey(d, k);',
    'return d !== undefined && k !== undefined;',
  ],
  [
    'transport: a pairing code never replaces what the till knows of its key (#131 review S4)',
    TRANSPORT,
    'if ((JSON.parse(raw) as { kid?: unknown }).kid === this.r.keys.kid) return;',
    '',
  ],
  [
    'app: a pairing code carries only removed devices (#131 review S4)',
    SYNC_KEY,
    "    .split(' ')\n    .filter((x) => REMOVED_RE.test(x))\n",
    "    .split(' ')\n",
  ],
  [
    'app: a pairing code carries at most 16 (#131 review S4)',
    SYNC_KEY,
    '    .slice(0, MAX_JOIN_REMOVALS);',
    ';',
  ],
  // Removal-notice hardening: the signed request, and notices signed by a removed device.
  ['request: by the device that removes', NOTICE, '    req.request.by !== by ||\n', ''],
  ['request: for that device', NOTICE, '    req.request.deviceId !== target.deviceId ||\n', ''],
  ['request: for that key', NOTICE, '    req.request.pubKey !== target.pubKey ||\n', ''],
  ['request: for that reason', NOTICE, '    req.request.reason !== reason ||\n', ''],
  [
    'request: the stamp is no earlier than the request',
    NOTICE,
    'Date.parse(timing.waitFrom) < Date.parse(req.request.at) - REMOVAL_NOTICE_SKEW_MS',
    'false',
  ],
  [
    'request: signed by its device',
    NOTICE,
    'if (!verifyBytes(signer.pubKey, requestBytes(body), sigBytes)) {',
    'if (false) {',
  ],
  [
    'request: bound to the licence',
    NOTICE,
    "if (request.licenceId !== licence.licenceId) return { ok: false, reason: 'wrong_licence' };",
    '',
  ],
  [
    'relay: the notice carries the very request it holds',
    CORE,
    '  (JSON.parse(r.request) as { sig?: unknown }).sig ===\n    (n.request as { sig?: unknown } | undefined)?.sig;',
    '  true;',
  ],
  [
    'relay: a request only from the device that signed it',
    TENANT,
    'if (req.by !== device) {',
    'if (false) {',
  ],
  [
    'relay: a request dated by a right clock',
    TENANT,
    'if (Math.abs(Date.parse(req.at) - now) > REMOVAL_NOTICE_SKEW_MS) {',
    'if (false) {',
  ],
  [
    'transport: a notice by a removed signer is ignored',
    TRANSPORT,
    'if (!opts.held?.has(noticeId(notice)) && this.signerRemoved(notice, inList)) {',
    'if (false) {',
  ],
  [
    'transport: a removal anywhere in the page counts',
    TRANSPORT,
    ': new Set(verified.map((n) => `${n.deviceId}|${n.pubKey}`));',
    ': new Set<string>();',
  ],
  [
    'transport: kept notices in the order taken',
    TRANSPORT,
    'const inList = opts.ordered\n',
    'const inList = false\n',
  ],
  [
    'chain: a carried notice by a removed signer is ignored',
    REKEY,
    '(inMessage.has(signerKey) || (signerGone?.(signer.deviceId, signer.pubKey) ?? false))',
    'inMessage.has(signerKey)',
  ],
  [
    'chain: ... or one whose removal the same link carries',
    REKEY,
    '(inMessage.has(signerKey) || (signerGone?.(signer.deviceId, signer.pubKey) ?? false))',
    '(signerGone?.(signer.deviceId, signer.pubKey) ?? false)',
  ],
  [
    'chain: an earlier notice counts when a later link carries its signer removal',
    REKEY,
    'return !(honestMaker && removedIn.slice(i + 1).some((s) => s.has(key)));',
    'return true;',
  ],
  [
    'chain: a notice after an earlier link removed its signer is ignored',
    REKEY,
    'if (removedIn.slice(0, i).some((s) => s.has(key))) return true;',
    '',
  ],
  [
    'chain: a later link may leave out a device an earlier one removed',
    REKEY,
    'removed: (d, k) => ctx.removed(d, k) || sofar.has(`${d}|${k}`),',
    'removed: ctx.removed,',
  ],
  ['app: never locks on a notice by a removed signer', SERVICE, 'if (removed) return null;', ''],
  [
    'chain: the final link may not leave out an ignored notice’s device',
    REKEY,
    'return tipIgnored.has(key) && !tipTo.has(key);',
    'return false;',
  ],
  [
    'chain: the order counts only a link by a device not known to be removed',
    REKEY,
    'const honestMaker = maker !== null && !ctx.removed(md as string, mk as string);',
    'const honestMaker = maker !== null;',
  ],
  [
    'transport: chain order only from a link by a device not known to be removed',
    TRANSPORT,
    'const honestMaker = maker !== undefined && !this.isRemovedKey(maker.deviceId, maker.pubKey);',
    'const honestMaker = maker !== undefined;',
  ],
];

const JOIN_MUTATIONS = [
  [
    'reset excludes history removed before the new ledger',
    TRANSPORT,
    '(bound) => reset && Date.parse(bound.removedAt) <= Date.parse(reset.at),',
    '() => false,',
  ],
  [
    'pull: recompute contents while proving removed history',
    TRANSPORT,
    'const pending = await this.checkHistoryContents(opened);',
    'const pending = [];',
  ],
  [
    'pull: recompute contents in the delivery pass',
    TRANSPORT,
    'for (const target of await this.checkHistoryContents(batch)) {',
    'for (const target of []) {',
  ],
  [
    'pull: match delivery pages to the indexed proof',
    TRANSPORT,
    'if (!(await proof.matches(batch.ops))) {',
    'if (false) {',
  ],
  [
    'erase: require a matching verified witness for a placeholder',
    TRANSPORT,
    'if ((await this.historyEraseAuthors(witnessKey)).some((author) => this.listedAuthor(author)))',
    'if (true)',
  ],
  [
    'erase: continue pushing while a retired record cannot be verified',
    ENGINE,
    "      pulled.reason !== 'removed_history_unverifiable' &&\n",
    '',
  ],
  [
    'erase: accept a self-erase inside the proven bound',
    TRANSPORT,
    'if (await state.hasErase(target, lastSeq)) continue;',
    '',
  ],
  [
    'erase: match the self-erase to the proven chain after a relay rebuild',
    HISTORY_STATE,
    '(await this.matches([witness]))',
    'true',
  ],
  [
    'erase: keep the previous link in the verified witness',
    TRANSPORT,
    'canonicalJson([id, patientId, digest, hash, prevHash])',
    'canonicalJson([id, patientId, digest, hash])',
  ],
  [
    'erase: require the local witness author to be listed',
    TRANSPORT,
    'if (!this.listedAuthor(deviceId)) continue;',
    '',
  ],
  [
    'erase: enforce notices from lookahead before trusting an author',
    TRANSPORT,
    'await this.applyPullNotices(page);',
    '',
  ],
  [
    'erase: retain all verified witnesses for the same pinned op',
    TRANSPORT,
    'JSON.stringify([...authors, op.deviceId])',
    'JSON.stringify([op.deviceId])',
  ],
  [
    'erase: only trust evidence connected to the signed endpoint',
    TRANSPORT,
    `            batch.scrubbed.has(op.id) ||
            (op.type === 'patient.upserted' && isScrubPlaceholder(op.payload)) ||
            (await computeOpHash(op)) !== hash`,
    '            false',
  ],
  ['push: compare the own overlap to the stored hash', TRANSPORT, 'held.hash === op.hash &&', ''],
  [
    'push: an own overlap does not depend on the length of the prefix',
    TRANSPORT,
    'held !== undefined &&',
    'op.seq <= HISTORY_PAGES_PER_PULL && held !== undefined &&',
  ],
  [
    'pull: verify the link between indexed batches',
    TRANSPORT,
    'first.prevHash !== position.hash',
    'false',
  ],
  [
    'pull: detect a relay reset when an indexed batch is missing',
    TRANSPORT,
    'if (currentEpoch && currentEpoch !== expectedEpoch) {',
    'if (false) {',
  ],
  [
    'pull: rebuild an incompatible incomplete prefix after a relay reset',
    TRANSPORT,
    'if (position.through > 0 && position.epoch !== expectedEpoch) {',
    'if (false) {',
  ],
  [
    'pull: limit indexed batches per page',
    TRANSPORT,
    'budget.pages >= HISTORY_PAGES_PER_PULL || ',
    '',
  ],
  [
    'pull: keep verified prefix hashes across restarts',
    TRANSPORT,
    `      await state.append(
        position,
        opened.ops.map((op) => op.hash),
        expectedEpoch,
        pending,
      );`,
    '',
  ],
  [
    'pull: wait before retrying incomplete history',
    TRANSPORT,
    'if (position.retry && this.now() < position.retry.at) {',
    'if (false) {',
  ],
  [
    'pull: reuse the held delivery position across starts',
    TRANSPORT,
    'if (held?.after === after) {',
    'if (false) {',
  ],
  [
    'pull: finish when the relay supplied no removed history',
    TRANSPORT,
    '      return { ...page, ...(atomic ? { atomic: true as const } : {}) };',
    `      if (keepGoing && !page.more && this.r.hasHistoryBound) {
        for (const bound of this.r.historyBounds.values()) {
          if (bound.lastSeq === 0 || await this.r.hasHistoryBound(bound.deviceId, bound.lastSeq, bound.lastHash)) continue;
          return { ...page, historyIssue: this.incompleteHistory(bound.deviceId) };
        }
      }
      return { ...page, ...(atomic ? { atomic: true as const } : {}) };`,
  ],
  [
    'web: count only changes received from other devices during join',
    JOIN_PROGRESS,
    "    .where('device_id', '!=', deviceId)\n",
    '',
  ],
  [
    'web: finish joining after a clean LAN round',
    JOIN_PROGRESS,
    '(lan.connected && lan.lastSyncedAt !== null && !lan.problem && !lan.historyProgress)',
    'false',
  ],
  [
    'pull: hold later changes behind the first unverified batch',
    TRANSPORT,
    'if (keepGoing) return stop(proof, page.head);',
    'if (keepGoing) return { ...page, historyIssue: proof };',
  ],
  [
    'web: the exact signed bound can already be in the ledger',
    WEB_HEADS,
    'return row?.hash === hash;',
    'return false;',
  ],
  [
    'web: keep removed history state across starts',
    CLOUD_RELAY,
    " || key.startsWith('removed-history:')",
    '',
  ],
  [
    'owner setup: scope the sync key to the installed licence',
    JOIN_GUARD,
    'loadSyncSecret(licenceId, true)',
    'loadSyncSecret(undefined, true)',
  ],

  [
    'pull: hold history known only from a removal until its signed bound',
    TRANSPORT,
    'if (options.onlyOwn || bounds.size === 0) {',
    'if (true) {',
  ],
  [
    'pull: apply verified removal history in one transaction',
    ENGINE,
    'if (block && page.atomic) return block;',
    '',
  ],
  [
    'pull: accept an exact signed bound already in the ledger',
    TRANSPORT,
    '!(await this.r.hasHistoryBound?.(batch.device, bound.lastSeq, bound.lastHash))',
    'true',
  ],
  [
    'paste: apply the scanned link’s different-pharmacy check',
    SYNC_KEY,
    "return acceptJoinLink(join) ? 'accepted' : 'different_pharmacy';",
    "setPendingJoin(join); return 'accepted';",
  ],
  [
    'owner setup: refuse a device with a sync key',
    JOIN_GUARD,
    'loadSyncSecret(licenceId, true) !== null || ',
    '',
  ],
  [
    'owner setup: refuse a device with a pending join',
    JOIN_GUARD,
    ' || pendingJoin(true) !== null',
    '',
  ],
  [
    'owner setup: refuse when a read fails',
    JOIN_GUARD,
    '// A failed read cannot establish that this is a fresh device.\n    return true;',
    'return false;',
  ],
  [
    'owner setup: send a joining device without users to catch-up',
    JOIN_GUARD,
    "if (await belongsToSharedPharmacy(readLicence)) return 'awaiting_data';",
    '',
  ],
];

const read = (f) => readFileSync(join(root, f), 'utf8');
const run = (cmd, args, cwd) => {
  try {
    execFileSync(cmd, args, {
      cwd: join(root, cwd),
      stdio: 'pipe',
      timeout: 300_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return true;
  } catch (e) {
    if (process.env.SWEEP_DEBUG) console.error(String(e.stdout ?? '').slice(-2000), e.message);
    return false;
  }
};
// Emit without type checks: a mutation counts as caught only when a test fails.
const build = (pkg) =>
  run(process.execPath, [tsc, '-p', 'tsconfig.json', '--noCheck'], `packages/${pkg}`);
const TEST_GROUPS = [
  ['packages/licensing', ['src/removal-notice.test.ts', 'src/pharmacy-reset.test.ts']],
  ['packages/sync', ['src/cloud/rekey.test.ts']],
  [
    'apps/cloud-reader',
    [
      'src/sync/rekey-handoff.test.ts',
      'src/sync/vendor-queue.test.ts',
      'src/sync/lifecycle-followup.test.ts',
      'src/sync/removal.test.ts',
      'src/sync/pharmacy-reset.test.ts',
    ],
  ],
  [
    'apps/web',
    [
      'src/sync/remove-device.test.tsx',
      'src/sync/sync.test.ts',
      'src/start-over/StartOverView.test.tsx',
    ],
  ],
];
const testsPass = (file = '') => {
  const first = TEST_GROUPS.find(([cwd]) => file.startsWith(`${cwd}/`));
  const groups = first ? [first, ...TEST_GROUPS.filter((group) => group !== first)] : TEST_GROUPS;
  return groups.every(([cwd, tests]) => run(process.execPath, [vitest, 'run', ...tests], cwd));
};

const joinTestsPass = (file) =>
  (![TRANSPORT, HISTORY_STATE, ENGINE].includes(file) ||
    run(process.execPath, [vitest, 'run', 'src/cloud/transport.test.ts'], 'packages/sync')) &&
  (![SYNC_KEY, ENGINE, JOIN_PROGRESS].includes(file) ||
    run(process.execPath, [vitest, 'run', 'src/sync/sync.test.ts'], 'apps/web')) &&
  ((file !== CLOUD_RELAY && file !== WEB_HEADS) ||
    run(process.execPath, [vitest, 'run', 'src/sync/cloud-relay.test.ts'], 'apps/web')) &&
  (file !== JOIN_GUARD ||
    run(process.execPath, [vitest, 'run', 'src/sync/join-guard.test.ts'], 'apps/web'));

if (!testsPass() || ![TRANSPORT, ENGINE, SYNC_KEY, JOIN_GUARD, CLOUD_RELAY].every(joinTestsPass)) {
  console.error('The sweep tests fail before any mutation: fix them first.');
  process.exit(2);
}
const survived = [];
let caught = 0;
for (const mutation of [...JOIN_MUTATIONS, ...MUTATIONS]) {
  const [name, file, find, replace] = mutation;
  const original = read(file);
  if (!original.includes(find)) {
    console.error(`SKIPPED (text not found): ${name}`);
    survived.push(`${name} (not applied)`);
    continue;
  }
  writeFileSync(join(root, file), original.replace(find, replace));
  try {
    const pkg = file.startsWith('packages/') ? file.split('/')[1] : null;
    // A package the relay uses through its dist is rebuilt (a build error is a catch too).
    const join = JOIN_MUTATIONS.includes(mutation);
    const rebuilt =
      pkg === null ||
      (join && [TRANSPORT, HISTORY_STATE].includes(file)) ||
      (build(pkg) && (pkg === 'licensing' ? build('sync') : true));
    const killed = join ? rebuilt && !joinTestsPass(file) : !rebuilt || !testsPass(file);
    if (killed) caught += 1;
    else survived.push(name);
    console.log(`${killed ? 'caught  ' : 'SURVIVED'}  ${name}`);
  } finally {
    writeFileSync(join(root, file), original);
  }
}
for (const pkg of ['licensing', 'sync']) build(pkg);
console.log(
  `\n${String(caught)}/${String(MUTATIONS.length + JOIN_MUTATIONS.length)} mutated guards caught by the tests.`,
);
if (survived.length > 0) console.log(`Survived: ${survived.join('; ')}`);
process.exitCode = survived.length > 0 ? 1 : 0;
