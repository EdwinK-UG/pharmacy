/** Outgoing e-mail, delivered through the client's own SMTP account (PLAN §8.2 option A, Q10). */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string | null;
}

export type SendResult = { ok: true } | { ok: false; error: string };

export interface TransportStatus {
  /** False when this device cannot send (e.g. the browser PWA, or SMTP not set up yet). */
  available: boolean;
  /** Why it is unavailable, in words fit to show the owner. */
  reason?: string;
}

/** Where a queued message actually leaves the device. The PWA has none; the desktop app has SMTP. */
export interface EmailTransport {
  readonly id: string;
  status(): Promise<TransportStatus>;
  send(message: EmailMessage): Promise<SendResult>;
}

export const PWA_SMTP_UNAVAILABLE_REASON =
  'Desktop app required for direct SMTP delivery. Messages wait in the outbox: open them in your mail app or download the digest.';

/** The browser PWA cannot open raw SMTP sockets, so every message stays queued (Q10). */
export class UnavailableEmailTransport implements EmailTransport {
  readonly id = 'unavailable';
  constructor(private readonly reason: string = PWA_SMTP_UNAVAILABLE_REASON) {}
  status(): Promise<TransportStatus> {
    return Promise.resolve({ available: false, reason: this.reason });
  }
  send(): Promise<SendResult> {
    return Promise.resolve({ ok: false, error: this.reason });
  }
}

export type SmtpSecurity = 'starttls' | 'tls';

/**
 * The client's own SMTP account. The password is sent to the desktop shell once and kept there
 * (never in the ledger, never in browser storage).
 */
export interface SmtpConfig {
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string;
  fromAddress: string;
  fromName: string | null;
}

export interface SmtpConfigStatus {
  configured: boolean;
  host: string | null;
  port: number | null;
  security: SmtpSecurity | null;
  username: string | null;
  fromAddress: string | null;
  fromName: string | null;
  hasPassword: boolean;
}

export type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Talks to the Rust `lettre` commands in `apps/desktop` through Tauri's `invoke`. */
export class TauriSmtpTransport implements EmailTransport {
  readonly id = 'tauri-smtp';
  constructor(private readonly invoke: TauriInvoke) {}

  async configStatus(): Promise<SmtpConfigStatus> {
    return (await this.invoke('smtp_status')) as SmtpConfigStatus;
  }

  async saveConfig(config: SmtpConfig, password: string | null): Promise<void> {
    await this.invoke('smtp_save_config', { config, password });
  }

  async clearConfig(): Promise<void> {
    await this.invoke('smtp_clear_config');
  }

  async status(): Promise<TransportStatus> {
    const s = await this.configStatus();
    return s.configured
      ? { available: true }
      : {
          available: false,
          reason: 'SMTP is not set up yet. Enter your mail server details in Alert settings.',
        };
  }

  async send(message: EmailMessage): Promise<SendResult> {
    try {
      await this.invoke('smtp_send', { message });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Sends a test message to `to` with the saved configuration. */
  async sendTest(to: string): Promise<SendResult> {
    return this.send({
      to,
      subject: 'Test message from your pharmacy system',
      text: 'If you can read this, e-mail alerts are set up correctly.',
      html: null,
    });
  }
}
