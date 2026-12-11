import type { BrowserContext, Page } from '@playwright/test';

/**
 * Makes chosen SQL statements of the app's database fail, or never answer, the way a busy
 * database, a stopped worker or a power cut in the middle of a sale would. Nothing in the app
 * changes: the browser database lives in a Web Worker, and every statement is a message posted to
 * it (`{ kind: 'execute', sql, parameters, id }`, see packages/db/src/wasm-executor.ts). This
 * script, run before the app loads, holds back the matching messages:
 *  - `fail`: the statement is answered with an error, as the worker would answer a refused write;
 *  - `hang`: the statement is never sent, so the app waits forever, as if it died right there;
 *  - `delay`: the statement is sent `delayMs` late, as on a slow PC or a big shelf.
 * Arm it from the test with `armDbFault(page, ...)` once the app is loaded.
 */
export interface DbFault {
  /** Regular expression (case-insensitive) the statement's SQL must match. */
  sql: string;
  /** Optional regular expression its bound values (as JSON) must match too. */
  params?: string;
  mode: 'fail' | 'hang' | 'delay';
  /** How late the statement is sent (`delay`). */
  delayMs?: number;
  /** The error the database answers with (`fail`). */
  message?: string;
  /** How many statements to catch (default: all of them). */
  times?: number;
}

declare global {
  interface Window {
    __E2E_DB_FAULT__?: (fault: DbFault) => void;
  }
}

export async function installDbFaults(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    type Fault = {
      match: RegExp;
      params: RegExp | null;
      mode: 'fail' | 'hang' | 'delay';
      delayMs: number;
      message: string;
      remaining: number;
    };
    const faults: Fault[] = [];
    window.__E2E_DB_FAULT__ = ({ sql, params, mode, delayMs, message, times }) => {
      faults.push({
        match: new RegExp(sql, 'i'),
        params: params ? new RegExp(params) : null,
        mode,
        delayMs: delayMs ?? 1_000,
        message: message ?? 'database is locked',
        remaining: times ?? Number.POSITIVE_INFINITY,
      });
    };
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
      const msg = args[0] as {
        kind?: unknown;
        sql?: unknown;
        parameters?: unknown;
        id?: unknown;
      } | null;
      if (msg && msg.kind === 'execute' && typeof msg.sql === 'string') {
        const sqlText = msg.sql;
        const values = JSON.stringify(msg.parameters ?? []);
        const fault = faults.find(
          (f) =>
            f.remaining > 0 &&
            f.match.test(sqlText) &&
            (f.params === null || f.params.test(values)),
        );
        if (fault) {
          fault.remaining -= 1;
          if (fault.mode === 'hang') return;
          if (fault.mode === 'delay') {
            setTimeout(() => (post as (...a: unknown[]) => void).apply(this, args), fault.delayMs);
            return;
          }
          setTimeout(() => {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: { id: msg.id, ok: false, error: fault.message },
              }),
            );
          }, 0);
          return;
        }
      }
      return (post as (...a: unknown[]) => void).apply(this, args);
    } as typeof Worker.prototype.postMessage;
  });
}

export async function armDbFault(page: Page, fault: DbFault): Promise<void> {
  await page.evaluate((f) => {
    if (!window.__E2E_DB_FAULT__) throw new Error('installDbFaults() was not called');
    window.__E2E_DB_FAULT__(f);
  }, fault);
}

/** What is committed in the ledger right now (test builds only, see App.tsx). */
export async function ledgerStats(
  page: Page,
): Promise<{ sales: number; saleLines: number; ops: number; integrityValid: boolean }> {
  const stats = await page.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_LEDGER_STATS__?: () => Promise<{
        sales: number;
        saleLines: number;
        ops: number;
        integrityValid: boolean;
      }>;
    };
    return win.__DAWA_TEST_LEDGER_STATS__?.();
  });
  if (!stats) throw new Error('__DAWA_TEST_LEDGER_STATS__ not available');
  return stats;
}
