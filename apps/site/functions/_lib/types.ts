/** The few Cloudflare shapes the form handler uses (kept local so the site needs no Workers type package). */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<unknown>;
}
export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatement;
}

export interface NotifierLike {
  fetch(
    input: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ ok: boolean; status: number }>;
}

export interface Env {
  /** D1 database binding (required). Schema: migrations/0001_activation_requests.sql. */
  DB?: D1DatabaseLike;
  /** Service binding to the notifier Worker (optional). Without it the request is stored and not e-mailed. */
  NOTIFIER?: NotifierLike;
  /** Turnstile secret (optional). When present, every submission must carry a valid token. */
  TURNSTILE_SECRET?: string;
}
