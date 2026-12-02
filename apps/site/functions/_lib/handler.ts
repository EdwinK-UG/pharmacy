import { parseActivationRequestCode } from '@dawa/licensing';
import {
  HEARD_FROM_LABELS,
  validateActivationForm,
  type ActivationFormValue,
} from '../../src/shared/activation-form.js';
import type { Env } from './types.js';

/** Far bigger than a real form (about 3 KB with a code) and far smaller than anything abusive. */
export const MAX_BODY_BYTES = 16 * 1024;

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

/** DT-YYMMDD-XXXX: short enough to read over the phone, no 0/O or 1/I. */
export function makeReference(now: Date, random: (n: number) => Uint8Array): string {
  const d = now.toISOString().slice(2, 10).replace(/-/g, '');
  const bytes = random(4);
  let tail = '';
  for (const b of bytes) tail += REF_ALPHABET[b % REF_ALPHABET.length];
  return `DT-${d}-${tail}`;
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

async function readLimited(request: Request): Promise<string | 'too_large'> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return 'too_large';
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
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
  return new TextDecoder().decode(all);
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
    return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
  }
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  const html = wantsHtml(request, contentType);
  const fail = (status: number, message: string, errors?: unknown) =>
    html ? htmlError(status, message) : json(status, { ok: false, message, errors });

  const isJson = contentType.includes('application/json');
  if (!isJson && !contentType.includes('application/x-www-form-urlencoded')) {
    return fail(415, 'Unsupported content type.');
  }

  const raw = await readLimited(request);
  if (raw === 'too_large') return fail(413, 'That request is too large.');

  let input: Record<string, unknown>;
  try {
    if (isJson) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('shape');
      input = parsed as Record<string, unknown>;
    } else {
      input = Object.fromEntries(new URLSearchParams(raw));
    }
  } catch {
    return fail(400, 'We could not read that request.');
  }

  // Honeypot: real people never see this field. Look successful, store nothing.
  if (typeof input['website'] === 'string' && input['website'].trim() !== '') {
    const fake = makeReference(deps.now(), deps.random);
    return html
      ? Response.redirect(new URL(`/activate/received/?ref=${fake}`, request.url).toString(), 303)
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
            district, contact_name, phone, email, nda_licence_no, computers, heard_from, notes, consent)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,1)`,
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
  const notifier = env.NOTIFIER;
  if (notifier) {
    const { subject, text } = notificationText(reference, v);
    deps.waitUntil(
      (async () => {
        let error: string | null = null;
        try {
          const res = await notifier.fetch('https://notifier.internal/send', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ subject, text, replyTo: v.email }),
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
    ? Response.redirect(
        new URL(`/activate/received/?ref=${reference}`, request.url).toString(),
        303,
      )
    : json(200, { ok: true, reference });
}
