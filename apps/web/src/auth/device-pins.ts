import {
  buildUserCreatedWithDevicePin,
  makeSigningKey,
  pinChangedPayload,
  saveDevicePin,
  saveDevicePinHash,
  type CommandContext,
  type NewUserInput,
} from '@dawa/core';
import { getAppLedger } from '../db/client.js';
import { hashCosts } from './storage.js';

/**
 * PINs are kept on the till where they are set (a device-only table), never in the ops that every
 * till receives. These write the op first, so a refused op changes nothing here.
 */

/**
 * Adds a person; their PIN works on this till, and they set one on each other till they use. A
 * person with a password gets a signing key with it (ADR-035); returns its unlocked half.
 */
export async function addUserHere(
  input: NewUserInput,
  ctx: CommandContext,
): Promise<string | null> {
  const { bus, db } = await getAppLedger();
  const costs = hashCosts();
  const { payload, pinHash } = await buildUserCreatedWithDevicePin(input, costs);
  const key = input.password ? await makeSigningKey(input.password, costs?.password) : null;
  await bus.dispatch(
    { type: 'user.created', payload: key ? { ...payload, signingKey: key.record } : payload },
    ctx,
  );
  await saveDevicePinHash(db, input.userId, pinHash, input.createdAt);
  return key?.secretKey ?? null;
}

/** Records a PIN change or reset (with no PIN in it) and keeps the new PIN on this till. */
export async function changePinHere(
  userId: string,
  pin: string,
  ctx: CommandContext,
): Promise<void> {
  const { bus, db } = await getAppLedger();
  const at = new Date().toISOString();
  await bus.dispatch({ type: 'user.credential_set', payload: pinChangedPayload(userId, at) }, ctx);
  await saveDevicePin(db, userId, pin, at, hashCosts());
}
