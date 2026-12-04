import { parseActivationRequestCode } from '@dawa/licensing';
import {
  HEARD_FROM_LABELS,
  LOGO_EXTENSIONS,
  LOGO_MAX_BYTES,
  sniffLogoType,
  validateActivationForm,
  type ActivationFormValue,
  type LogoType,
} from '../../src/shared/activation-form.js';
import type { Env } from './types.js';

/** Far bigger than a real form (about 3 KB with a code) and far smaller than anything abusive. */
export const MAX_BODY_BYTES = 16 * 1024;
/** A form with a logo: the logo plus room for the other fields and the multipart framing. */
export const MAX_UPLOAD_BODY_BYTES = LOGO_MAX_BYTES + 64 * 1024;
/** A logo up to this size is attached to the owner's e-mail; a bigger one is only in R2. */
export const ATTACH_MAX_BYTES = 1024 * 1024;

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface HandlerDeps {
  now: () => Date;
  random: (n: number) => Uint8Array;
  fetch: typeof fetch;
  /** Verifies the code's signature; returns what we store. Throws when the code is damaged. */
  verifyCode: (code: string) => { deviceId: string; licenceId: string | null };
  /** Lets the e-mail go after the response is sent (ctx.waitUntil on Pages). */
  waitUntil: (p: Promise<unknown>) => void;
}

export function defaultDeps(waitUntil: (p: Promise<unknown>) => void): HandlerDeps {
  return {
    now: () => new Date(),
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    fetch: (...args) => fetch(...args),
    verifyCode: (code) => {
      const req = parseActivationRequestCode(code);
      return { deviceId: req.deviceId, licenceId: req.licenceId };
    },
    waitUntil,
  };
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** DT-YYMMDD-XXXX: short enough to read over the phone, no 0/O or 1/I. */
export function makeReference(now: Date, random: (n: number) => Uint8Array): string {
  const d = now.toISOString().slice(2, 10).replace(/-/g, '');
  const bytes = random(4);
  let tail = '';
  for (const b of bytes) tail += REF_ALPHABET[b % REF_ALPHABET.length];
  return `DT-${d}-${tail}`;
}

/** A 303 redirect that is never cached (Response.redirect has immutable headers). */
function redirect303(location: string): Response {
  return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function wantsHtml(request: Request, contentType: string): boolean {
  return (
    (contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data')) &&
    !(request.headers.get('accept') ?? '').includes('application/json')
  );
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A plain, friendly error page for visitors whose browser sent the form without JavaScript. */
function htmlError(status: number, message: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>We could not send your request</title><body style="font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 16px;line-height:1.6"><h1>We could not send your request</h1><p>${esc(message)}</p><p><a href="/activate/">Go back to the form</a></p></body></html>`,
    {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    },
  );
}

async function readLimited(request: Request, max: number): Promise<Uint8Array | 'too_large'> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > max) return 'too_large';
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel();
      return 'too_large';
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return all;
}

async function checkTurnstile(
  secret: string,
  token: unknown,
  ip: string | null,
  f: typeof fetch,
): Promise<boolean> {
  if (typeof token !== 'string' || token === '' || token.length > 2048) return false;
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const res = await f('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    const out = (await res.json()) as { success?: boolean };
    return out.success === true;
  } catch {
    return false;
  }
}

export function notificationText(
  reference: string,
  v: ActivationFormValue,
  logoNote = 'Logo: none',
): { subject: string; text: string } {
  const heard = v.heardFrom ? HEARD_FROM_LABELS[v.heardFrom] : '(not said)';
  return {
    subject: `DawaTill activation request ${reference}: ${v.pharmacyName}, ${v.town}`,
    text: [
      `New activation request ${reference}`,
      '',
      `Pharmacy: ${v.pharmacyName}`,
      `Location: ${v.town}, ${v.district}`,
      `Contact: ${v.contactName}`,
      `Phone: ${v.phone}`,
      `E-mail: ${v.email}`,
      `NDA premises licence no.: ${v.ndaLicenceNo || '(not given)'}`,
      `Computers: ${String(v.computers)}`,
      `Heard about us: ${heard}`,
      `Notes: ${v.notes || '(none)'}`,
      logoNote,
      '',
      'Activation request code:',
      v.requestCode,
      '',
      `Stored in D1 table activation_requests (reference ${reference}).`,
    ].join('\n'),
  };
}

/**
 * POST /api/activation-request. Order matters: size limit, parse, honeypot, validate, Turnstile
 * (only when a secret is configured), verify the code's signature, STORE in D1, then e-mail.
 * The D1 row is written before any e-mail, so a failing e-mail never loses a request.
 */
export async function handleActivationRequest(
  request: Request,
  env: Env,
  deps: HandlerDeps,
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { allow: 'POST', 'cache-control': 'no-store' },
    });
  }
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  const html = wantsHtml(request, contentType);
  const fail = (status: number, message: string, errors?: unknown) =>
    html ? htmlError(status, message) : json(status, { ok: false, message, errors });

  const isJson = contentType.includes('application/json');
  const isMultipart = contentType.includes('multipart/form-data');
  if (!isJson && !isMultipart && !contentType.includes('application/x-www-form-urlencoded')) {
    return fail(415, 'Unsupported content type.');
  }

  const raw = await readLimited(request, isMultipart ? MAX_UPLOAD_BODY_BYTES : MAX_BODY_BYTES);
  if (raw === 'too_large') return fail(413, 'That request is too large.');

  let input: Record<string, unknown>;
  let logoFile: File | null = null;
  try {
    if (isJson) {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('shape');
      }
      input = parsed as Record<string, unknown>;
    } else if (isMultipart) {
      const form = await new Request('https://form.invalid/', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
      }).formData();
      input = {};
      for (const [k, v] of form.entries()) {
        if (typeof v === 'string') input[k] = v;
        else if (k === 'logo' && v.size > 0) logoFile = v;
      }
    } else {
      input = Object.fromEntries(new URLSearchParams(new TextDecoder().decode(raw)));
    }
  } catch {
    return fail(400, 'We could not read that request.');
  }

  // Honeypot: real people never see this field. Look successful, store nothing.
  if (typeof input['website'] === 'string' && input['website'].trim() !== '') {
    const fake = makeReference(deps.now(), deps.random);
    return html
      ? redirect303(new URL(`/activate/received/?ref=${fake}`, request.url).toString())
      : json(200, { ok: true, reference: fake });
  }

  const result = validateActivationForm(input);
  if (!result.ok) return fail(422, 'Please check the highlighted details.', result.errors);
  const v = result.value;

  if (env.TURNSTILE_SECRET) {
    const ok = await checkTurnstile(
      env.TURNSTILE_SECRET,
      input['cf-turnstile-response'],
      request.headers.get('cf-connecting-ip'),
      deps.fetch,
    );
    if (!ok) return fail(403, 'The security check did not pass. Please try again.');
  }

  let code: { deviceId: string; licenceId: string | null };
  try {
    code = deps.verifyCode(v.requestCode);
  } catch {
    return fail(
      422,
      'This activation request code looks damaged. Please copy it again from the app.',
      {
        requestCode:
          'This code looks damaged. Please copy it again from the app, or send it on WhatsApp.',
      },
    );
  }

  let logo: { bytes: Uint8Array; type: LogoType } | null = null;
  if (logoFile) {
    const bytes = new Uint8Array(await (logoFile as File).arrayBuffer());
    const type = sniffLogoType(bytes);
    const problem =
      bytes.length > LOGO_MAX_BYTES
        ? 'This picture is bigger than 2 MB. Please choose a smaller one.'
        : type === null
          ? 'Please choose a PNG, JPEG or WebP picture. Other kinds of file are not accepted.'
          : null;
    if (problem || type === null) {
      return fail(422, problem ?? 'Please choose a PNG, JPEG or WebP picture.', { logo: problem });
    }
    logo = { bytes, type };
  }

  if (!env.DB) {
    return fail(
      503,
      'Our form is not available right now. Please contact us on WhatsApp or e-mail instead.',
    );
  }

  const createdAt = deps.now().toISOString();
  let reference = '';
  let stored = false;
  for (let attempt = 0; attempt < 4 && !stored; attempt++) {
    reference = makeReference(deps.now(), deps.random);
    try {
      await env.DB.prepare(
        `INSERT INTO activation_requests
           (reference, created_at, request_code, code_device_id, code_licence_id, pharmacy_name, town,
            district, contact_name, phone, email, nda_licence_no, computers, heard_from, notes, consent,
            logo_type, logo_bytes)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,1,?16,?17)`,
      )
        .bind(
          reference,
          createdAt,
          v.requestCode,
          code.deviceId,
          code.licenceId,
          v.pharmacyName,
          v.town,
          v.district,
          v.contactName,
          v.phone,
          v.email,
          v.ndaLicenceNo || null,
          v.computers,
          v.heardFrom || null,
          v.notes || null,
          logo?.type ?? null,
          logo?.bytes.length ?? null,
        )
        .run();
      stored = true;
    } catch (e) {
      // A clash on the reference (very rare) is retried with a new one; anything else is a real failure.
      if (!/UNIQUE/i.test(e instanceof Error ? e.message : String(e))) {
        return fail(
          503,
          'We could not save your request just now. Please try again, or use WhatsApp.',
        );
      }
    }
  }
  if (!stored)
    return fail(503, 'We could not save your request just now. Please try again, or use WhatsApp.');

  const db = env.DB;

  // The logo goes to the PRIVATE bucket after the row is safe; a failure here never loses the request.
  let logoSaved: boolean | undefined;
  if (logo) {
    logoSaved = false;
    if (env.LOGOS) {
      try {
        await env.LOGOS.put(reference, logo.bytes, {
          httpMetadata: { contentType: logo.type },
          customMetadata: { reference },
        });
        logoSaved = true;
        await db
          .prepare('UPDATE activation_requests SET logo_stored = 1 WHERE reference = ?1')
          .bind(reference)
          .run();
      } catch {
        /* the row says logo_stored = 0; the e-mail says so too */
      }
    }
  }

  const notifier = env.NOTIFIER;
  if (notifier) {
    const attach = logo !== null && logo.bytes.length <= ATTACH_MAX_BYTES;
    const logoNote = logo
      ? attach
        ? `Logo: attached (${logo.type}, ${String(logo.bytes.length)} bytes)${logoSaved ? ` and stored in R2 as ${reference}` : ' (could NOT be stored in R2)'}.`
        : logoSaved
          ? `Logo: ${logo.type}, ${String(logo.bytes.length)} bytes, too big to attach. It is in the private R2 bucket, object key ${reference}.`
          : 'Logo: sent but could NOT be stored (too big to attach). Ask them to send it on WhatsApp.'
      : 'Logo: none';
    const { subject, text } = notificationText(reference, v, logoNote);
    deps.waitUntil(
      (async () => {
        let error: string | null = null;
        try {
          const res = await notifier.fetch('https://notifier.internal/send', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              subject,
              text,
              replyTo: v.email,
              ...(logo && attach
                ? {
                    attachment: {
                      filename: `logo-${reference}.${LOGO_EXTENSIONS[logo.type]}`,
                      type: logo.type,
                      content: toBase64(logo.bytes),
                    },
                  }
                : {}),
            }),
          });
          if (!res.ok) error = `notifier answered ${String(res.status)}`;
        } catch (e) {
          error = e instanceof Error ? e.message.slice(0, 200) : 'notifier failed';
        }
        try {
          await db
            .prepare(
              'UPDATE activation_requests SET notified = ?1, notify_error = ?2 WHERE reference = ?3',
            )
            .bind(error ? 0 : 1, error, reference)
            .run();
        } catch {
          /* the request itself is already safe in the table */
        }
      })(),
    );
  }

  return html
    ? redirect303(
        new URL(
          `/activate/received/?ref=${reference}${logoSaved === false ? '&logo=failed' : ''}`,
          request.url,
        ).toString(),
      )
    : json(200, { ok: true, reference, ...(logoSaved === undefined ? {} : { logoSaved }) });
}
