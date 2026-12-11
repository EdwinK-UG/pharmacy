import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommandBus } from './command-bus.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';

/**
 * M14: kill-the-process crash test (HANDOFF §4 rule 10, PLAN §4.1 "power cut mid-sale").
 *
 * A child process opens a FILE ledger the way the desktop app does (WAL, synchronous = FULL) and
 * sells in a loop, telling us after each commit. We kill it with SIGKILL at a varied moment (no
 * cleanup code runs, like a power cut), then reopen the file and check that:
 *  - every sale the till had announced as committed is there, complete (no half sale);
 *  - the database passes SQLite's own integrity check and the op hash chain verifies;
 *  - the projections equal a rebuild from the ops (nothing half applied);
 *  - the till can carry on selling on the same chain after the restart.
 * The in-progress CART surviving a restart is covered end to end in the browser (e2e/crash.spec.ts).
 *
 * What this does NOT prove: SIGKILL stops the process but the operating system still flushes its
 * file cache, so it cannot show that a real power cut (cache lost) is safe. That rests on
 * `synchronous = FULL` (fsync before COMMIT returns), which this test asserts is in force, and on
 * SQLite's own guarantees. The pilot checklist in docs/pilot/RUNBOOK.md includes a pull-the-plug
 * test on the real PC.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const child = join(root, 'test-support', 'crash-child.mjs');

/**
 * The child runs the BUILT output while this file runs the source, so the two must match: a source
 * file with no built output in `out`, or one changed after it was built, means the build is stale.
 */
function staleSource(out: string): string | null {
  const src = join(root, 'src');
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const built = join(root, out, file.replace(/\.ts$/, '.js'));
    if (!existsSync(built) || statSync(built).mtimeMs < statSync(join(src, file)).mtimeMs) {
      return file;
    }
  }
  return null;
}

let dir = '';
/** The build the child runs: `dist` when fresh (as on CI, after `pnpm build`), else a private one. */
let built = 'dist';
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dawa-crash-'));
  if (staleSource(built) === null) return;
  // After a source change or on a fresh checkout, build into a private, git-ignored folder: `dist`
  // is shared, and turbo may be building it, or other packages' tests reading it, right now.
  // Asynchronous and with its own time limit: a build takes ~10 s, the default hook limit is 10 s.
  built = '.crash-dist';
  if (staleSource(built) === null) return;
  await new Promise<void>((done, fail) => {
    execFile(
      'pnpm',
      ['exec', 'tsc', '-p', 'tsconfig.json', '--outDir', built],
      { cwd: root },
      (err, stdout) => {
        if (err) fail(new Error(`Could not build @dawa/core for the crash test:\n${stdout}`));
        else done();
      },
    );
  });
  const still = staleSource(built);
  if (still !== null) throw new Error(`@dawa/core build left ${built} older than src/${still}`);
}, 180_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the till until it has announced at least `minCommits` sales, lets it run `extraMs`, then SIGKILLs it. */
function runAndKill(
  dbPath: string,
  firstSale: number,
  minCommits: number,
  extraMs: number,
): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const p = spawn(process.execPath, [child, dbPath, String(firstSale), join(root, built)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let committed = firstSale - 1;
    let buf = '';
    let killed = false;
    let stderr = '';
    p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    p.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const m = /^COMMITTED (\d+)$/.exec(line.trim());
        if (m) committed = Number(m[1]);
      }
      if (!killed && committed - (firstSale - 1) >= minCommits) {
        killed = true;
        setTimeout(() => p.kill('SIGKILL'), extraMs);
      }
    });
    p.on('exit', (_code, signal) => {
      if (signal !== 'SIGKILL')
        reject(new Error(`till did not die by SIGKILL (${String(signal)}): ${stderr}`));
      else resolvePromise(committed);
    });
    p.on('error', reject);
    setTimeout(() => {
      if (!killed) {
        p.kill('SIGKILL');
        reject(new Error(`till never reached ${String(minCommits)} commits: ${stderr}`));
      }
    }, 60_000);
  });
}

async function open(dbPath: string): Promise<Kysely<LedgerDatabase>> {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(dbPath));
  await runLedgerMigrations(db);
  return db;
}

/** The whole projection state as text, to compare with a rebuild. */
async function projectionFingerprint(db: Kysely<LedgerDatabase>): Promise<string> {
  const q = async (table: string, order: string) =>
    (await sql.raw(`SELECT * FROM ${table} ORDER BY ${order}`).execute(db)).rows;
  return JSON.stringify([
    await q('sales', 'id'),
    await q('sale_lines', 'id'),
    await q('payments', 'id'),
    await q('stock_levels', 'batch_id'),
    await q('stock_movements', 'id'),
  ]);
}

describe('M14 crash safety: SIGKILL mid-sale never loses a committed sale', () => {
  it('survives repeated kills at varied moments, and the till carries on afterwards', async () => {
    const dbPath = join(dir, 'ledger.sqlite3');
    let nextSale = 1;
    const delays = [0, 3, 11, 29, 47, 83];
    for (const [round, extraMs] of delays.entries()) {
      const announced = await runAndKill(dbPath, nextSale, 3 + round, extraMs);
      expect(announced).toBeGreaterThanOrEqual(nextSale + 2);

      const db = await open(dbPath);
      try {
        // the file is opened as the desktop app opens it: WAL, fsync on every commit
        const jm = await sql<{ journal_mode: string }>`PRAGMA journal_mode`.execute(db);
        expect(jm.rows[0]?.journal_mode).toBe('wal');
        const sync = await sql<{ synchronous: number }>`PRAGMA synchronous`.execute(db);
        expect(sync.rows[0]?.synchronous).toBe(2); // FULL

        // SQLite itself says the file is sound
        const check = await sql<{ integrity_check: string }>`PRAGMA integrity_check`.execute(db);
        expect(check.rows.map((r) => r.integrity_check)).toEqual(['ok']);

        // every announced sale is present, whole: 2 lines, 2 payments, 2 movements
        for (let n = nextSale; n <= announced; n += 1) {
          const sale = await db
            .selectFrom('sales')
            .selectAll()
            .where('id', '=', `sale-${String(n)}`)
            .executeTakeFirst();
          expect(sale, `sale ${String(n)} committed before the kill`).toBeDefined();
        }
        // no half sale anywhere: lines, payments and movements are all-or-nothing per sale
        const saleCount = (
          await db
            .selectFrom('sales')
            .select(sql<number>`COUNT(*)`.as('n'))
            .executeTakeFirstOrThrow()
        ).n;
        const lineCount = (
          await db
            .selectFrom('sale_lines')
            .select(sql<number>`COUNT(*)`.as('n'))
            .executeTakeFirstOrThrow()
        ).n;
        const payCount = (
          await db
            .selectFrom('payments')
            .select(sql<number>`COUNT(*)`.as('n'))
            .executeTakeFirstOrThrow()
        ).n;
        const saleMoves = (
          await db
            .selectFrom('stock_movements')
            .select(sql<number>`COUNT(*)`.as('n'))
            .where('type', '=', 'sale')
            .executeTakeFirstOrThrow()
        ).n;
        expect(saleCount).toBeGreaterThanOrEqual(announced);
        expect(lineCount).toBe(saleCount * 2);
        expect(payCount).toBe(saleCount * 2);
        expect(saleMoves).toBe(saleCount * 2);

        // the hash chain verifies and the projections are exactly what the ops say
        expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
        const live = await projectionFingerprint(db);
        await rebuildProjections(db);
        expect(await projectionFingerprint(db)).toBe(live);

        // stock agrees with the sales: 12 tablets per sale off 100,000
        const stock = await db
          .selectFrom('stock_levels')
          .select('qty_base')
          .where('batch_id', '=', 'b1')
          .executeTakeFirstOrThrow();
        expect(stock.qty_base).toBe(100_000 - 12 * saleCount);

        // the till reopens on the same chain and can sell again
        const bus = await CommandBus.open(db, 'dev-crash', 'unenforced');
        expect(bus).toBeDefined();
        nextSale = saleCount + 1;
      } finally {
        await db.destroy();
      }
    }
    expect(nextSale).toBeGreaterThan(delays.length * 3);
  }, 180_000);
});
