import {
  createDawaDb,
  runSpikeMigrations,
  SqliteWasmWorkerExecutor,
  type SpikeDatabase,
} from '@dawa/db';
import { SYNTHETIC_BENCHMARK_QUERIES, type SearchHit } from '@dawa/search';
import { useEffect } from 'react';
import { initPaddleOcrSpike, runPaddleOcrPredictSpike } from './ocr-runner.js';
import { prepareReportsBench, runReportsBench } from './reports-bench.js';

let sharedSqliteWorker: Worker | null = null;
let sharedSearchWorker: Worker | null = null;

function getSharedSqliteWorker(): Worker {
  if (!sharedSqliteWorker) {
    sharedSqliteWorker = new Worker(new URL('../db/sqlite.worker.ts', import.meta.url), {
      type: 'module',
    });
  }
  return sharedSqliteWorker;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

export interface DawaSpikesApi {
  runSqliteSpike: (dbName?: string) => Promise<{
    vfs: string;
    journalMode: string;
    synchronous: number;
    foreignKeys: number;
    storagePersisted: boolean | null;
    openMs: number;
    insert100Ms: number;
    selectP95Ms: number;
    committedCount: number;
    rollbackVerified: boolean;
  }>;
  verifySqlitePersistence: (dbName?: string) => Promise<{
    vfs: string;
    persistedCount: number;
  }>;
  runSearchSpike: (count?: number) => Promise<{
    size: number;
    vocabularySize: number;
    generateMs: number;
    buildMs: number;
    queryCount: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
    allMatched: boolean;
    anchorPcmId: string | null;
  }>;
  prepareReportsBench: typeof prepareReportsBench;
  runReportsBench: typeof runReportsBench;
  initOcr: typeof initPaddleOcrSpike;
  runOcrOffline: typeof runPaddleOcrPredictSpike;
}

declare global {
  interface Window {
    __DAWA_SPIKES__?: DawaSpikesApi;
  }
}

export default function SpikeHarness() {
  useEffect(() => {
    window.__DAWA_SPIKES__ = {
      async runSqliteSpike(dbName = '/dawa-spike.sqlite3') {
        const worker = getSharedSqliteWorker();
        const executor = new SqliteWasmWorkerExecutor(worker, { terminateOnClose: false });
        const tOpen0 = performance.now();
        const pragmas = await executor.open(dbName);
        const openMs = performance.now() - tOpen0;

        const db = createDawaDb<SpikeDatabase>(executor);
        try {
          await runSpikeMigrations(db);
          await db.deleteFrom('spike_ops').execute();

          const tIns0 = performance.now();
          await db.transaction().execute(async (trx) => {
            for (let i = 0; i < 100; i++) {
              await trx
                .insertInto('spike_ops')
                .values({
                  id: `01JSPIKE00000000000000${String(i).padStart(4, '0')}`,
                  hlc: `1700000000000-${String(i).padStart(4, '0')}-dev1`,
                  type: 'sale.completed',
                  payload: JSON.stringify({ seq: i, totalUgx: 5000 + i * 100 }),
                  hash: `hash-${i}`,
                })
                .execute();
            }
          });
          const insert100Ms = performance.now() - tIns0;

          let rollbackVerified = false;
          try {
            await db.transaction().execute(async (trx) => {
              await trx
                .insertInto('spike_ops')
                .values({
                  id: '01JSPIKE_ROLLBACK',
                  hlc: '1700000009999-0001-dev1',
                  type: 'sale.completed',
                  payload: '{}',
                  hash: 'rollback',
                })
                .execute();
              throw new Error('intentional rollback');
            });
          } catch {
            rollbackVerified = true;
          }

          const selectTimes: number[] = [];
          let committedCount = 0;
          for (let r = 0; r < 20; r++) {
            const t0 = performance.now();
            const rows = await db
              .selectFrom('spike_ops')
              .select('id')
              .where('id', '=', '01JSPIKE000000000000000050')
              .execute();
            selectTimes.push(performance.now() - t0);
            if (rows.length !== 1) throw new Error('Expected row 50');
          }
          const allRows = await db.selectFrom('spike_ops').select('id').execute();
          committedCount = allRows.length;
          selectTimes.sort((a, b) => a - b);

          return {
            vfs: pragmas.vfs,
            journalMode: pragmas.journalMode,
            synchronous: pragmas.synchronous,
            foreignKeys: pragmas.foreignKeys,
            storagePersisted: pragmas.storagePersisted ?? null,
            openMs,
            insert100Ms,
            selectP95Ms: percentile(selectTimes, 0.95),
            committedCount,
            rollbackVerified,
          };
        } finally {
          await db.destroy();
        }
      },

      async verifySqlitePersistence(dbName = '/dawa-spike.sqlite3') {
        const worker = getSharedSqliteWorker();
        const executor = new SqliteWasmWorkerExecutor(worker, { terminateOnClose: false });
        const pragmas = await executor.open(dbName);
        const db = createDawaDb<SpikeDatabase>(executor);
        try {
          const rows = await db.selectFrom('spike_ops').select('id').execute();
          return { vfs: pragmas.vfs, persistedCount: rows.length };
        } finally {
          await db.destroy();
        }
      },

      async runSearchSpike(count = 20_000) {
        if (!sharedSearchWorker) {
          sharedSearchWorker = new Worker(new URL('./search.worker.ts', import.meta.url), {
            type: 'module',
          });
        }
        const worker = sharedSearchWorker;
        let nextId = 1;
        const call = <T,>(payload: Record<string, unknown>): Promise<T> =>
          new Promise<T>((resolve, reject) => {
            const id = nextId++;
            const onMsg = (
              ev: MessageEvent<{ id: number; ok: boolean; data: T; error: string }>,
            ) => {
              if (ev.data.id !== id) return;
              worker.removeEventListener('message', onMsg);
              if (ev.data.ok) resolve(ev.data.data);
              else reject(new Error(ev.data.error));
            };
            worker.addEventListener('message', onMsg);
            worker.postMessage({ ...payload, id });
          });

        const initStats = await call<{
          size: number;
          vocabularySize: number;
          generateMs: number;
          buildMs: number;
        }>({ kind: 'init', count });

        const timings: number[] = [];
        let allMatched = true;
        let anchorPcmId: string | null = null;

        // 3 rounds × 40 queries = 120 round-trip queries (main thread → worker → main thread)
        for (let round = 0; round < 3; round++) {
          for (const q of SYNTHETIC_BENCHMARK_QUERIES) {
            const t0 = performance.now();
            const res = await call<{ hits: SearchHit[]; workerMs: number }>({
              kind: 'search',
              query: q,
              limit: 20,
            });
            const elapsed = performance.now() - t0;
            timings.push(elapsed);
            if (res.hits.length === 0) allMatched = false;
            if (q === 'pcm 500') {
              anchorPcmId = res.hits[0]?.productId ?? null;
            }
          }
        }

        timings.sort((a, b) => a - b);
        return {
          size: initStats.size,
          vocabularySize: initStats.vocabularySize,
          generateMs: initStats.generateMs,
          buildMs: initStats.buildMs,
          queryCount: timings.length,
          p50Ms: percentile(timings, 0.5),
          p95Ms: percentile(timings, 0.95),
          p99Ms: percentile(timings, 0.99),
          maxMs: timings[timings.length - 1] ?? 0,
          allMatched,
          anchorPcmId,
        };
      },

      prepareReportsBench,
      runReportsBench,
      initOcr: initPaddleOcrSpike,
      runOcrOffline: runPaddleOcrPredictSpike,
    };

    return () => {
      delete window.__DAWA_SPIKES__;
    };
  }, []);

  return (
    <div data-testid="spike-harness-ready" className="sr-only">
      Spike Harness Ready
    </div>
  );
}
