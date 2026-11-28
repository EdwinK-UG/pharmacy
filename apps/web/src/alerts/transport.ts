import { TauriSmtpTransport, UnavailableEmailTransport, type EmailTransport } from '@dawa/notify';
import { getTauriInvoke } from '../db/client.js';
import { isTauriRuntime } from '../pwa.js';

let transport: EmailTransport | null = null;

/**
 * Where queued e-mail leaves this device. The desktop app sends through the client's own SMTP
 * account (Rust `lettre`); the browser PWA cannot open SMTP sockets, so messages stay queued
 * with a clear status (QUESTIONS.md Q10).
 */
export function getEmailTransport(): EmailTransport {
  if (!transport) {
    const invoke = isTauriRuntime() ? getTauriInvoke() : null;
    transport = invoke ? new TauriSmtpTransport(invoke) : new UnavailableEmailTransport();
  }
  return transport;
}

export function getSmtpTransport(): TauriSmtpTransport | null {
  const t = getEmailTransport();
  return t instanceof TauriSmtpTransport ? t : null;
}
