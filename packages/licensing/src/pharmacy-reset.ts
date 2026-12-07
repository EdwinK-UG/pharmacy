import { z } from 'zod';
import { canonicalJson } from './canonical.js';
import { fromBase64Url, signBytes, toBase64Url, verifyBytes } from './keys.js';
import type { Licence } from './licence.js';
import { RemovalNoticeSchema } from './removal-notice.js';

const keyId = z.string().regex(/^[0-9a-f]{16}$/);
const bodySchema = z
  .object({
    v: z.literal(1),
    id: z.string().uuid(),
    licenceId: z.string().min(1).max(100),
    by: z.string().min(1).max(100),
    oldKid: keyId,
    newKid: keyId,
    notices: z.array(RemovalNoticeSchema).max(1000),
  })
  .strict();
const resetSchema = bodySchema.extend({ sig: z.string().min(1).max(200) }).strict();

export type PharmacyResetBody = z.infer<typeof bodySchema>;
export type PharmacyReset = z.infer<typeof resetSchema>;

function signedBytes(body: PharmacyResetBody): Uint8Array {
  return new TextEncoder().encode(`dawa-pharmacy-reset-v1\n${canonicalJson(body)}`);
}

export function signPharmacyReset(body: PharmacyResetBody, secretKeyHex: string): PharmacyReset {
  const parsed = bodySchema.parse(body);
  return { ...parsed, sig: toBase64Url(signBytes(secretKeyHex, signedBytes(parsed))) };
}

/** The signature binds the request ID, both key IDs and the entire set of signed notices. */
export function verifyPharmacyReset(
  input: unknown,
  licence: Pick<Licence, 'licenceId' | 'devices'>,
): PharmacyReset | null {
  const parsed = resetSchema.safeParse(input);
  if (!parsed.success || parsed.data.licenceId !== licence.licenceId) return null;
  const { sig, ...body } = parsed.data;
  const signer = licence.devices.find((device) => device.deviceId === body.by);
  if (!signer || body.oldKid === body.newKid) return null;
  try {
    return verifyBytes(signer.pubKey, signedBytes(body), fromBase64Url(sig)) ? parsed.data : null;
  } catch {
    return null;
  }
}

const historyBodySchema = z
  .object({
    id: z.string().uuid(),
    by: z.string().min(1).max(100),
    licenceId: z.string().min(1).max(100),
    at: z.string().datetime({ offset: true }),
    oldKid: keyId,
  })
  .strict();
const historySchema = historyBodySchema.extend({ sig: z.string().min(1).max(200) }).strict();
type HistoryBody = z.infer<typeof historyBodySchema>;
export type PharmacyHistoryReset = z.infer<typeof historySchema>;

function historyBytes(body: HistoryBody): Uint8Array {
  return new TextEncoder().encode(`dawa-pharmacy-history-reset-v1\n${canonicalJson(body)}`);
}

/** Compact proof carried in future pairing codes, including on a LAN-only catch-up. */
export function signPharmacyHistoryReset(
  body: HistoryBody,
  secretKeyHex: string,
): PharmacyHistoryReset {
  const parsed = historyBodySchema.parse(body);
  return { ...parsed, sig: toBase64Url(signBytes(secretKeyHex, historyBytes(parsed))) };
}

export function verifiedHistoryReset(
  input: unknown,
  licence: Pick<Licence, 'licenceId' | 'devices'>,
  kid: string,
): PharmacyHistoryReset | null {
  const parsed = historySchema.safeParse(input);
  if (
    !parsed.success ||
    parsed.data.licenceId !== licence.licenceId ||
    parsed.data.oldKid === kid
  ) {
    return null;
  }
  const { sig, ...body } = parsed.data;
  const signer = licence.devices.find((device) => device.deviceId === body.by);
  if (!signer) return null;
  try {
    return verifyBytes(signer.pubKey, historyBytes(body), fromBase64Url(sig)) ? parsed.data : null;
  } catch {
    return null;
  }
}
