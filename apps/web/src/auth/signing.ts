/**
 * People with a password sign their own changes to users, roles and settings (ADR-035). Their
 * signing key is kept in the ledger wrapped with their password, so only they can unlock it; the
 * password, typed for the owner's screens (owner-confirm.ts), unlocks it for as long as that
 * confirmation lasts. Kept in memory only.
 *
 * `installSigning` puts this in front of the app's ledger: a change that needs a signature is
 * signed with the key already unlocked, and otherwise the person is asked for their password once
 * (`setSignPrompt`), outside the write, and the change is made again.
 */
import {
  buildCredentialPayload,
  makeSigningKey,
  SIGNED_OPS,
  SignatureNeededError,
  signOpMessage,
  unlockSigningKey,
  wrapSigningKey,
  type AuthService,
  type CommandBus,
  type CommandContext,
  type SigningKeyRecord,
  type VerifyResult,
} from '@dawa/core';
import type { DawaLedgerDb } from '../db/client.js';
import { heldSigningSecret, markOwnerConfirmed } from './owner-confirm.js';
import { hashCosts } from './storage.js';

type Signer = (message: Uint8Array) => string;

export function signerFor(secret: string): Signer {
  return (message) => signOpMessage(secret, message);
}

/** `userId`'s signing key as every device holds it, or null while they have none. */
export async function readSigningKey(
  db: DawaLedgerDb,
  userId: string,
): Promise<SigningKeyRecord | null> {
  const row = await db
    .selectFrom('users')
    .select(['signing_public_key', 'signing_key_wrapped'])
    .where('id', '=', userId)
    .executeTakeFirst();
  if (!row?.signing_public_key || !row.signing_key_wrapped) return null;
  return { publicKey: row.signing_public_key, wrapped: row.signing_key_wrapped };
}

export interface SigningLedger {
  db: DawaLedgerDb;
  bus: CommandBus;
  deviceId: string;
}

/**
 * After `userId` typed `password` correctly: their unlocked key. A person with a password and no
 * key yet gets one now, recorded with their password (set again, unchanged). Null when the key
 * does not open with this password (it was changed on a till that does not keep keys yet).
 */
export async function unlockOrMakeKey(
  ledger: SigningLedger,
  userId: string,
  password: string,
  nowMs = Date.now(),
): Promise<string | null> {
  const record = await readSigningKey(ledger.db, userId);
  if (record) return unlockSigningKey(record, password);
  const costs = hashCosts();
  const made = await makeSigningKey(password, costs?.password);
  const at = new Date(nowMs).toISOString();
  await ledger.bus.dispatch(
    {
      type: 'user.credential_set',
      payload: {
        ...(await buildCredentialPayload(userId, 'password', password, at, costs)),
        signingKey: made.record,
      },
    },
    {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: ledger.deviceId,
      actorUserId: userId,
      signOp: signerFor(made.secretKey),
    },
  );
  return made.secretKey;
}

/**
 * Checks `userId`'s password and, when right, unlocks (or makes) their signing key and keeps it
 * with the owner confirmation. Every place that asks for the password again uses this.
 */
export async function confirmPassword(
  service: AuthService,
  ledger: () => Promise<SigningLedger>,
  userId: string,
  password: string,
): Promise<VerifyResult> {
  const res = await service.verifyPassword(userId, password);
  if (!res.ok) return res;
  let secret: string | null = null;
  try {
    secret = await unlockOrMakeKey(await ledger(), userId, password);
  } catch (err) {
    // The password is right: the screens open, and a change that needs the key asks again.
    console.warn('[dawa] signing key not unlocked:', err);
  }
  markOwnerConfirmed(userId, Date.now(), secret);
  return res;
}

/**
 * `userId`'s key, when their password was changed on a till that did not keep keys: the key is
 * still wrapped with the password they had before. `oldPassword` opens it; it is then kept under
 * `password` (their current one, already checked), signed by the key itself. Null when the old
 * password does not open it.
 */
export async function moveKeyToPassword(
  ledger: SigningLedger,
  userId: string,
  oldPassword: string,
  password: string,
  nowMs = Date.now(),
): Promise<string | null> {
  const record = await readSigningKey(ledger.db, userId);
  const secret = record ? await unlockSigningKey(record, oldPassword) : null;
  if (!secret) return null;
  const costs = hashCosts();
  await ledger.bus.dispatch(
    {
      type: 'user.credential_set',
      payload: {
        ...(await buildCredentialPayload(
          userId,
          'password',
          password,
          new Date(nowMs).toISOString(),
          costs,
        )),
        signingKey: await wrapSigningKey(secret, password, costs?.password),
      },
    },
    {
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: ledger.deviceId,
      actorUserId: userId,
      signOp: signerFor(secret),
    },
  );
  markOwnerConfirmed(userId, nowMs, secret);
  return secret;
}

/** The new key a password change carries: the same key for oneself, a new one for anyone else. */
export async function keyForNewPassword(
  userId: string,
  password: string,
  me: string | null,
): Promise<SigningKeyRecord> {
  const costs = hashCosts()?.password;
  const mine = me === userId ? heldSigningSecret(userId) : null;
  if (mine) return wrapSigningKey(mine, password, costs);
  return (await makeSigningKey(password, costs)).record;
}

/** Asks the signed-in person for their password; resolves with their unlocked key, or null. */
type SignPrompt = (userId: string) => Promise<string | null>;
let prompt: SignPrompt | null = null;

export function setSignPrompt(next: SignPrompt | null): void {
  prompt = next;
}

/** The unlocked key of `userId`, asking for their password when it is not unlocked. */
export async function requireSigningSecret(userId: string): Promise<string | null> {
  return heldSigningSecret(userId) ?? (prompt ? prompt(userId) : null);
}

/**
 * Signs the app's changes for the person making them. Called once on each bus the app opens.
 * A change that needs no signature, or that comes with its own, goes through as it is.
 */
export function installSigning(bus: CommandBus): CommandBus {
  const raw = bus.dispatch.bind(bus);
  const signed = async (
    cmd: Parameters<CommandBus['dispatch']>[0],
    ctx: CommandContext,
    ...rest: unknown[]
  ) => {
    const run = (c: CommandContext) =>
      (raw as (...a: unknown[]) => ReturnType<CommandBus['dispatch']>)(cmd, c, ...rest);
    if (!SIGNED_OPS.has(cmd.type) || ctx.signOp) return run(ctx);
    const held = heldSigningSecret(ctx.actorUserId);
    try {
      return await run(held ? { ...ctx, signOp: signerFor(held) } : ctx);
    } catch (err) {
      if (!(err instanceof SignatureNeededError) || held || !prompt) throw err;
      const secret = await prompt(ctx.actorUserId);
      if (!secret) throw err;
      return run({ ...ctx, signOp: signerFor(secret) });
    }
  };
  bus.dispatch = signed as CommandBus['dispatch'];
  return bus;
}
