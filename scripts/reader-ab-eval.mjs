#!/usr/bin/env node
/**
 * Cloud reader A/B eval: does the compact invoice reply (and/or turning thinking off) cost fewer
 * Sonnet output tokens WITHOUT reading the invoice any worse than today's JSON reply?
 *
 *   node scripts/reader-ab-eval.mjs --truth <dir> --images-root <dir> --out report.json \
 *        [--arms A,B,C] [--repeats 3] [--limit N] [--batch | --sync] [--dry-run] \
 *        [--desc-threshold 0.8] [--resume] [--debug-file <path outside the repo>]
 *
 * Arms (what the Worker would be configured with):
 *   A = INVOICE_FORMAT json,    INVOICE_THINKING adaptive   (today; the reference)
 *   B = INVOICE_FORMAT compact, INVOICE_THINKING adaptive
 *   C = INVOICE_FORMAT compact, INVOICE_THINKING disabled
 *
 * Options
 *   --truth <dir>        folder of ground-truth JSON, one file per invoice (required):
 *                        { images: [relative paths], line_items: [{page, row_no, description, pack,
 *                          qty, free_qty, batch, expiry, unit_price, amount, uncertain}],
 *                          line_items_status, invoice_number, invoice_date, supplier, totals }
 *                        Only "fully transcribed..." and "partly transcribed..." invoices are scored;
 *                        for a partial one only its truth rows count (an extra predicted line is not
 *                        an error). `page` matches the image order (1-based, or 0-based if a 0 occurs).
 *                        `uncertain` (array of field names, or true) excludes those fields.
 *                        `images` entries may also be objects { file, page, role }: ordered by
 *                        `page`, and one whose `role` starts with "duplicate" is skipped. Lines
 *                        without a `page` on a single-image invoice are put on page 1.
 *   --images-root <dir>  folder the truth image paths are relative to (required unless --dry-run)
 *   --arms A,B,C         arms to run; A is always needed (default A,B,C)
 *   --repeats N          calls per invoice page per arm (default 3)
 *   --limit N            only the first N scored invoices (sorted by file name)
 *   --out <file>         JSON report: AGGREGATES ONLY (counts, rates, CIs, tokens, cost). No
 *                        description, batch, price or file name is ever written to it or to stdout.
 *   --batch | --sync     Message Batches API (50% cheaper, minutes to hours) or one call at a time
 *                        (default --sync)
 *   --resume             continue a run from <out>.state.json (batch ids and content-free scores of
 *                        finished calls; written next to --out), so paid results are never lost.
 *                        Without it an existing state file is an error.
 *   --dry-run            print the request count and an estimated cost; no image is read, no call made
 *   --desc-threshold x   description counts as right at token similarity >= x (default 0.8)
 *   --debug-file <path>  per-line debug rows (INVOICE CONTENT: private; refused inside this repo;
 *                        calls restored by --resume are not in it)
 *   --base-url <url>    API address (default https://api.anthropic.com; ANTHROPIC_BASE_URL is ignored)
 *   --chromium <path>    Chromium used to resize the images (default: Playwright's)
 *
 * Environment: DAWA_AB_POLL_MS shortens the batch poll interval (default 30000; for tests). The API key is read from DAWA_CLAUDE_TEST_KEY, else ANTHROPIC_API_KEY; it is never
 * printed or written. Any non-empty value works when a network proxy injects the real key. The
 * client always gets an explicit baseURL, so a stray ANTHROPIC_BASE_URL is not used.
 *
 * It bundles the Worker's own modules (apps/cloud-reader/src/eval-entry.ts) with esbuild, so the
 * prompts, the request body (effort low, max_tokens, thinking), the compact parser and the
 * normalisation are the ones that ship. Images are resized as the app does (long edge
 * CLOUD_IMAGE_LONG_EDGE.invoice = 1600 px, JPEG quality 0.85) in headless Chromium, with the same
 * canvas code as apps/web/src/reading/resize.ts. Model: claude-sonnet-5-5.
 *
 * Scoring: every non-uncertain truth cell is in the denominator of EVERY arm. A truth line the
 * model did not give (unmatched, or the call was truncated / unparsable / refused) is an error in
 * every field, so failing on hard pages can never look better. Per line: description, pack, qty,
 * free_qty, batch (exact, and a case/space-insensitive score), expiry, unit_price, amount. Per
 * invoice, merged across pages as the app does: supplier (token containment, legal suffixes dropped, threshold 0.8), invoice_number (exact after
 * trim), invoice_date (the truth's printed date, day-first, read to ISO), total (numeric).
 *
 * Infrastructure failures (errored/expired/canceled batch requests, network errors) are retried
 * (batch, batch again, then sync, bounded) and are never scored as a model miss. If any call is
 * still missing the run is INCOMPLETE: the report says so, has no verdict, and the exit code is 2.
 * A refusal is a model outcome and is scored.
 *
 * Statistics (pre-registered; scripts/reader-ab-lib.mjs): per field and overall the paired
 * difference in error rate (arm - A) in percentage points, 95% CI by cluster bootstrap over
 * invoices (10,000 resamples, fixed seed 20261204, repeats averaged within an invoice). The
 * upper bound of that two-sided 95% interval is a ONE-SIDED non-inferiority test at alpha = 0.025.
 * Margin 0.5 pp: an arm PASSES if the upper bound is below +0.5 pp for every gated metric:
 * description, pack, qty, free_qty, batch (exact), expiry, unit_price, amount, overall, supplier,
 * invoice_number, invoice_date, total, missed lines, extra lines (over the truth lines of fully
 * transcribed invoices) and truncation. Reported, not gated: case/space-insensitive batch, parse
 * failures, refusals, pages not fully correct. Also reported: an A-vs-A placebo (repeat 0 vs 1) in
 * pp, the run-to-run disagreement of every arm, and the resamples used per metric.
 */
/* global createImageBitmap, OffscreenCanvas -- used inside the headless browser page */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ARMS,
  BOOTSTRAP_RESAMPLES,
  BOOTSTRAP_SEED,
  DEFAULT_DESCRIPTION_THRESHOLD,
  NON_INFERIORITY_MARGIN_PP,
  RATES,
  SUPPLIER_CONTAINMENT_THRESHOLD,
  analyse,
  callCost,
  callCounts,
  estimateCost,
  isPartialStatus,
  loadTruthDir,
  resolveImagePath,
  headerCounts,
  pageHeaderStates,
  placebo,
  truthHeader,
  withHeader,
  perInvoiceAverages,
  runToRunNoise,
  scorePage,
  truthLinesByImage,
  METRICS,
} from './reader-ab-lib.mjs';

/** An error whose message is ours (safe to print). Anything else prints as a bare failure. */
class EvalError extends Error {}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const a = {
    arms: ['A', 'B', 'C'],
    repeats: 3,
    limit: null,
    batch: false,
    descThreshold: DEFAULT_DESCRIPTION_THRESHOLD,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new EvalError(`${k} needs a value`);
      return x;
    };
    if (k === '--truth') a.truth = v();
    else if (k === '--images-root') a.imagesRoot = v();
    else if (k === '--arms')
      a.arms = v()
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    else if (k === '--repeats') a.repeats = Number(v());
    else if (k === '--limit') a.limit = Number(v());
    else if (k === '--out') a.out = v();
    else if (k === '--batch') a.batch = true;
    else if (k === '--sync') a.batch = false;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--resume') a.resume = true;
    else if (k === '--desc-threshold') a.descThreshold = Number(v());
    else if (k === '--debug-file') a.debugFile = v();
    else if (k === '--base-url') a.baseUrl = v();
    else if (k === '--chromium') a.chromium = v();
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new EvalError(`Unknown option ${k}`);
  }
  return a;
}

function validate(a) {
  if (!a.truth) throw new EvalError('--truth <dir> is required');
  if (!a.dryRun && !a.imagesRoot) throw new EvalError('--images-root <dir> is required');
  if (!a.dryRun && !a.out) throw new EvalError('--out <file> is required');
  for (const arm of a.arms) if (!ARMS[arm]) throw new EvalError(`Unknown arm ${arm} (use A, B, C)`);
  if (!a.arms.includes('A')) throw new EvalError('Arm A (the reference) must be included');
  if (!Number.isInteger(a.repeats) || a.repeats < 1) throw new EvalError('--repeats must be >= 1');
  if (a.limit !== null && (!Number.isInteger(a.limit) || a.limit < 1))
    throw new EvalError('--limit must be >= 1');
  if (!(a.descThreshold > 0 && a.descThreshold <= 1))
    throw new EvalError('--desc-threshold must be in (0, 1]');
  if (a.debugFile) {
    const rel = relative(root, resolve(a.debugFile));
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      throw new EvalError('--debug-file holds invoice content: write it outside this repository');
    }
  }
}

/** Bundles the Worker's modules for Node and loads them. */
async function loadWorker(dir) {
  const requireFromRoot = createRequire(resolve(root, 'package.json'));
  const esbuild = createRequire(requireFromRoot.resolve('wrangler'))('esbuild');
  const outfile = resolve(dir, 'worker-modules.mjs');
  await esbuild.build({
    stdin: {
      contents: [
        `export * from ${JSON.stringify(resolve(root, 'apps/cloud-reader/src/eval-entry.ts'))};`,
        `export { CLOUD_IMAGE_LONG_EDGE } from ${JSON.stringify(resolve(root, 'packages/cloud-reading/src/index.ts'))};`,
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile,
    logLevel: 'silent',
    // The SDK pulls node:* modules; keep require() calls working inside the ESM bundle.
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  });
  return import(pathToFileURL(outfile).href);
}

/** The app's resizeToJpeg, run in headless Chromium (same canvas code, quality 0.85). */
async function startResizer(chromiumPath) {
  const { chromium } = await import('@playwright/test');
  let browser;
  try {
    browser = await chromium.launch(
      chromiumPath ? { executablePath: chromiumPath, args: ['--no-sandbox'] } : {},
    );
  } catch {
    throw new EvalError('Could not start Chromium to resize the images (try --chromium <path>)');
  }
  const page = await browser.newPage();
  await page.goto('about:blank');
  return {
    async resize(bytes, mime, longEdge) {
      return page.evaluate(
        async ({ b64, type, edge }) => {
          const bin = atob(b64);
          const u8 = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
          const bitmap = await createImageBitmap(new Blob([u8], { type }));
          const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
          const w = Math.max(1, Math.round(bitmap.width * scale));
          const h = Math.max(1, Math.round(bitmap.height * scale));
          const canvas = new OffscreenCanvas(w, h);
          canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
          bitmap.close();
          const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
          const buf = new Uint8Array(await blob.arrayBuffer());
          let s = '';
          for (let i = 0; i < buf.length; i += 0x8000)
            s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          return btoa(s);
        },
        { b64: Buffer.from(bytes).toString('base64'), type: mime, edge: longEdge },
      );
    },
    close: () => browser.close(),
  };
}

const MIME = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};
const mimeOf = (p) => MIME[p.slice(p.lastIndexOf('.')).toLowerCase()] ?? 'image/jpeg';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One reply -> { status, text, usage }. Never carries the provider's error text. */
function fromMessage(message) {
  const usage = {
    inputTokens: message.usage?.input_tokens ?? 0,
    outputTokens: message.usage?.output_tokens ?? 0,
  };
  if (message.stop_reason === 'max_tokens') return { status: 'truncated', text: '', usage };
  if (message.stop_reason === 'refusal') return { status: 'refusal', text: '', usage };
  const text = (message.content ?? [])
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('')
    .trim();
  return { status: text ? 'ok' : 'parse_failure', text, usage };
}

const fmt = (x, d = 2) => (x === null || x === undefined || Number.isNaN(x) ? 'n/a' : x.toFixed(d));

/** Writes JSON atomically (a crash never leaves half a state file). */
function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

const CHUNK = 150; // requests per batch, well under the batch size limits
const SYNC_CONCURRENCY = 4;
const INFRA_ATTEMPTS = { batchRounds: 3, syncRounds: 2 };
const POLL_MS = Number(process.env.DAWA_AB_POLL_MS) || 30_000;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      readFileSync(fileURLToPath(import.meta.url), 'utf8')
        .split('*/')[0]
        .replace(/^#!.*\n\/\*\*?/, ''),
    );
    return;
  }
  validate(args);
  const { invoices, skipped, unreadable, headerUnscorable, headerWarnings } = loadTruthDir(
    args.truth,
    args.limit,
  );
  if (invoices.length === 0) throw new EvalError('No scorable invoice in the truth folder');
  const layouts = invoices.map((inv) => truthLinesByImage(inv));
  const unscorableTruthLines = layouts.reduce((s, l) => s + l.unscorable, 0);
  const pagesToCall = (ii) => {
    const inv = invoices[ii];
    const all = [...Array(inv.images.length).keys()];
    return isPartialStatus(inv.line_items_status) ? all.filter((p) => layouts[ii].by.has(p)) : all;
  };
  const callsPerArm = invoices.reduce((s, _, ii) => s + pagesToCall(ii).length, 0) * args.repeats;
  const truthLineCount = layouts.reduce(
    (s, l) => s + [...l.by.values()].reduce((t, lines) => t + lines.length, 0),
    0,
  );

  if (args.dryRun) {
    const linesPerCall = truthLineCount / Math.max(1, callsPerArm / args.repeats);
    let total = 0;
    console.log(
      `Invoices to score: ${invoices.length} (skipped by status: ${JSON.stringify(skipped)}, unreadable: ${unreadable}, truth lines without a usable page: ${unscorableTruthLines}, truth header not scorable: ${JSON.stringify(headerUnscorable)}, header warnings: ${JSON.stringify(headerWarnings)})`,
    );
    console.log(
      `Requests: ${callsPerArm * args.arms.length} (${callsPerArm} per arm x ${args.arms.length} arms; ${args.repeats} repeats)`,
    );
    for (const arm of args.arms) {
      const est = estimateCost({
        calls: callsPerArm,
        linesPerCall,
        arm: ARMS[arm],
        batch: args.batch,
      });
      total += est.usd;
      console.log(
        `  arm ${arm}: ~${est.inputTokens} input + ~${est.outputTokens} output tokens, ~$${fmt(est.usd)}`,
      );
    }
    console.log(
      `Estimated total: ~$${fmt(total)} (${args.batch ? 'batch, 50% off' : 'sync'}; Sonnet 5.5 at $${RATES.inputPerM}/M in, $${RATES.outputPerM}/M out). Rough: ~2600 image tokens per page, thinking guessed at ~300 tokens. No call was made.`,
    );
    return;
  }

  const key = process.env.DAWA_CLAUDE_TEST_KEY || process.env.ANTHROPIC_API_KEY;
  if (!key) throw new EvalError('Set DAWA_CLAUDE_TEST_KEY (or ANTHROPIC_API_KEY)');

  const statePath = `${args.out}.state.json`;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        invoices,
        arms: args.arms,
        repeats: args.repeats,
        thr: args.descThreshold,
        batch: args.batch,
      }),
    )
    .digest('hex');
  let state = { version: 1, fingerprint, batches: [], records: {} };
  if (existsSync(statePath)) {
    if (!args.resume) {
      throw new EvalError(`${statePath} exists: use --resume to continue that run, or delete it`);
    }
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    if (saved.fingerprint !== fingerprint) {
      throw new EvalError('The state file belongs to a different truth set or options');
    }
    state = saved;
  } else if (args.resume) {
    throw new EvalError(`--resume: ${statePath} does not exist`);
  }
  const saveState = () => writeJson(statePath, state);

  const tmp = mkdtempSync(resolve(tmpdir(), 'reader-ab-'));
  let resizer;
  try {
    const W = await loadWorker(tmp);
    const client = new W.Anthropic({
      apiKey: key,
      baseURL: args.baseUrl ?? 'https://api.anthropic.com',
      maxRetries: 3,
    });
    const model = W.DEFAULT_INVOICE_MODEL;
    const longEdge = W.CLOUD_IMAGE_LONG_EDGE.invoice;
    resizer = await startResizer(args.chromium);
    const imagesRoot = resolve(args.imagesRoot);

    // The job list: (invoice, page, arm, repeat), in a fixed order. Images are resized lazily, once.
    const jobs = [];
    for (let ii = 0; ii < invoices.length; ii++) {
      for (const pi of pagesToCall(ii)) {
        for (const arm of args.arms) {
          for (let rep = 0; rep < args.repeats; rep++)
            jobs.push({ invoice: ii, page: pi, arm, repeat: rep });
        }
      }
    }
    const images = new Map();
    const imageB64 = (ii, pi) => {
      const k = `${ii}:${pi}`;
      if (!images.has(k)) {
        images.set(
          k,
          (async () => {
            const path = resolveImagePath(imagesRoot, invoices[ii].images[pi]);
            if (!path) throw new EvalError(`Image path of invoice #${ii} leaves --images-root`);
            try {
              return await resizer.resize(readFileSync(path), mimeOf(path), longEdge);
            } catch {
              throw new EvalError(`Image ${pi} of invoice #${ii} could not be read or decoded`);
            }
          })(),
        );
      }
      return images.get(k);
    };
    const paramsOf = async (job) => {
      const cfg = ARMS[job.arm];
      return W.buildMessageParams({
        model,
        prompt: W.invoicePromptFor(cfg.format),
        imageBase64: await imageB64(job.invoice, job.page),
        maxTokens: W.MAX_TOKENS.invoice,
        timeoutMs: 0,
        disableThinking: cfg.thinking === 'disabled',
      });
    };

    // A call's reply is scored AT ONCE into a record with no invoice content in it (counts,
    // positions, usage), so the state file can hold every paid result safely.
    const nowMs = Date.now();
    const debug = [];
    const score = (idx, reply) => {
      const job = jobs[idx];
      const inv = invoices[job.invoice];
      const cfg = ARMS[job.arm];
      const truthH = truthHeader(inv);
      let predPage = null;
      let status = reply.status;
      if (status === 'ok') {
        const parsed = W.parseInvoiceReply(reply.text, cfg.format);
        if (parsed) predPage = W.normalizeInvoicePage(parsed.answer, nowMs);
        else status = 'parse_failure';
      }
      const page = scorePage(
        layouts[job.invoice].by.get(job.page) ?? [],
        predPage ? predPage.lines : null,
        {
          full: !isPartialStatus(inv.line_items_status),
          descThreshold: args.descThreshold,
        },
      );
      const cells = [];
      for (const [ti, fields] of page.perLine) {
        for (const [f, ok] of Object.entries(fields)) cells.push([`${job.page}:${ti}:${f}`, ok]);
      }
      if (args.debugFile) {
        debug.push({
          invoice: job.invoice,
          page: job.page,
          arm: job.arm,
          repeat: job.repeat,
          status,
          lines: page.debug,
        });
      }
      return {
        status,
        usage: reply.usage,
        counts: callCounts({ page, status }),
        cells,
        header: pageHeaderStates(truthH, predPage ? predPage.header : null, {
          descThreshold: args.descThreshold,
        }),
      };
    };
    const missing = () => jobs.map((_, i) => i).filter((i) => !state.records[i]);

    const syncRound = async (idxs) => {
      let next = 0;
      let done = 0;
      const worker = async () => {
        while (next < idxs.length) {
          const idx = idxs[next++];
          try {
            const message = await client.messages.create(await paramsOf(jobs[idx]), {
              timeout: 180_000,
            });
            state.records[idx] = score(idx, fromMessage(message));
          } catch (err) {
            if (err instanceof EvalError) throw err;
            // An infrastructure failure: the call stays missing and is retried.
          }
          done++;
          if (done % 10 === 0 || done === idxs.length) {
            saveState();
            process.stderr.write(`  ${done}/${idxs.length} calls\r`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, idxs.length) }, worker));
      process.stderr.write('\n');
    };

    /** Submits `idxs` as batches (all chunks at once), then waits for every unfinished batch. */
    const batchRound = async (idxs) => {
      const chunks = [];
      for (let from = 0; from < idxs.length; from += CHUNK)
        chunks.push(idxs.slice(from, from + CHUNK));
      await Promise.all(
        chunks.map(async (chunk) => {
          try {
            const requests = [];
            for (const idx of chunk)
              requests.push({ custom_id: `j${String(idx)}`, params: await paramsOf(jobs[idx]) });
            const b = await client.messages.batches.create({ requests });
            state.batches.push({ id: b.id, idxs: chunk, done: false });
            saveState();
            process.stderr.write(`  batch submitted (${chunk.length} requests)\n`);
          } catch (err) {
            if (err instanceof EvalError) throw err;
            // Submission failed: these stay missing and go into the next round.
          }
        }),
      );
      await pollBatches();
    };

    const pollBatches = async () => {
      let errors = 0;
      for (;;) {
        const open = state.batches.filter((b) => !b.done);
        if (open.length === 0) return;
        let progressed = false;
        for (const b of open) {
          try {
            const info = await client.messages.batches.retrieve(b.id);
            if (info.processing_status !== 'ended') continue;
            for await (const item of await client.messages.batches.results(b.id)) {
              const idx = Number(String(item.custom_id).slice(1));
              // errored / expired / canceled: no record, so the call is retried, never scored.
              if (item.result.type === 'succeeded' && jobs[idx]) {
                state.records[idx] = score(idx, fromMessage(item.result.message));
              }
            }
            b.done = true;
            progressed = true;
            saveState();
            errors = 0;
          } catch {
            errors++;
          }
        }
        if (state.batches.some((b) => !b.done)) {
          const wait = Math.min(POLL_MS * 2 ** Math.min(errors, 4), 600_000);
          if (errors >= 20)
            throw new EvalError('Polling the batches kept failing; use --resume later');
          process.stderr.write(
            `  waiting for ${state.batches.filter((b) => !b.done).length} batch(es)\r`,
          );
          if (!progressed) await sleep(wait);
        }
      }
    };

    console.log(
      `Invoices: ${invoices.length}; requests: ${jobs.length} (${args.batch ? 'batch' : 'sync'}); model ${model}; already scored: ${jobs.length - missing().length}`,
    );
    if (args.batch) {
      await pollBatches(); // batches of an earlier (resumed) run first
      for (let round = 0; round < INFRA_ATTEMPTS.batchRounds && missing().length > 0; round++) {
        await batchRound(missing());
      }
    }
    for (
      let round = 0;
      round < INFRA_ATTEMPTS.syncRounds + (args.batch ? 0 : 1) && missing().length > 0;
      round++
    ) {
      if (round > 0) await sleep(5000 * round);
      await syncRound(missing());
    }
    saveState();
    const stillMissing = missing().length;

    // Per (arm, invoice, repeat): sum the pages' counts, merge the header like the app.
    const runsByKey = new Map();
    jobs.forEach((job, i) => {
      const rec = state.records[i];
      if (!rec) return;
      const k = `${job.arm}|${job.invoice}|${job.repeat}`;
      let run = runsByKey.get(k);
      if (!run) {
        run = {
          invoice: job.invoice,
          arm: job.arm,
          repeat: job.repeat,
          counts: null,
          cells: new Map(),
          headers: [],
        };
        runsByKey.set(k, run);
      }
      run.counts = run.counts ? sumCounts(run.counts, rec.counts) : rec.counts;
      for (const [ck, ok] of rec.cells) run.cells.set(ck, ok);
      run.headers.push([job.page, rec.header]);
    });
    const runs = [...runsByKey.values()];
    for (const r of runs) {
      r.headers.sort((x, y) => x[0] - y[0]);
      r.counts = withHeader(
        r.counts,
        headerCounts(
          truthHeader(invoices[r.invoice]),
          r.headers.map((h) => h[1]),
        ),
      );
    }
    const cellRuns = {};
    for (const r of runs) ((cellRuns[r.arm] ??= {})[r.invoice] ??= []).push(r.cells);

    const usage = {};
    jobs.forEach((job, i) => {
      const rec = state.records[i];
      if (!rec) return;
      const u = (usage[job.arm] ??= { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 });
      u.calls++;
      u.inputTokens += rec.usage.inputTokens;
      u.outputTokens += rec.usage.outputTokens;
      u.usd += callCost(rec.usage, args.batch);
    });

    const complete = stillMissing === 0;
    const report = {
      kind: 'reader-ab-eval',
      aggregates_only: true,
      complete,
      verdict: complete ? undefined : 'INCOMPLETE',
      model,
      mode: args.batch ? 'batch' : 'sync',
      arms: Object.fromEntries(args.arms.map((a) => [a, ARMS[a]])),
      design: {
        repeats: args.repeats,
        bootstrap_resamples: BOOTSTRAP_RESAMPLES,
        bootstrap_seed: BOOTSTRAP_SEED,
        non_inferiority_margin_pp: NON_INFERIORITY_MARGIN_PP,
        description_similarity_threshold: args.descThreshold,
        supplier_containment_threshold: SUPPLIER_CONTAINMENT_THRESHOLD,
        image_long_edge: longEdge,
        jpeg_quality: 0.85,
        rates_usd_per_million: {
          input: RATES.inputPerM,
          output: RATES.outputPerM,
          batch_factor: args.batch ? RATES.batchFactor : 1,
        },
      },
      counts: {
        invoices_scored: invoices.length,
        invoices_partial: invoices.filter((i) => isPartialStatus(i.line_items_status)).length,
        skipped_by_status: skipped,
        unreadable_truth_files: unreadable,
        // Invoices whose truth header field cannot be scored (counts only; the field is left out).
        header_unscorable: headerUnscorable,
        header_warnings: headerWarnings,
        truth_lines: truthLineCount,
        unscorable_truth_lines: unscorableTruthLines,
        calls: jobs.length,
        calls_per_arm: callsPerArm,
        calls_missing_after_retries: stillMissing,
      },
      cost: Object.fromEntries(
        args.arms.map((a) => {
          const u = usage[a] ?? { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 };
          return [
            a,
            {
              calls: u.calls,
              input_tokens: u.inputTokens,
              output_tokens: u.outputTokens,
              mean_output_tokens_per_call: Math.round(u.outputTokens / Math.max(1, u.calls)),
              usd: Math.round(u.usd * 10000) / 10000,
              usd_per_call: Math.round((u.usd / Math.max(1, u.calls)) * 100000) / 100000,
            },
          ];
        }),
      ),
      analysis: complete ? analyse(perInvoiceAverages(runs)) : null,
      placebo_A: complete ? placebo(runs) : null,
      run_to_run_noise: complete ? runToRunNoise(cellRuns) : null,
    };
    if (complete) delete report.verdict;
    writeJson(args.out, report);
    if (args.debugFile) {
      mkdirSync(dirname(resolve(args.debugFile)), { recursive: true });
      writeFileSync(args.debugFile, `${debug.map((d) => JSON.stringify(d)).join('\n')}\n`);
      console.log('Debug file written (invoice content: keep private).');
    }
    printSummary(report, args.arms);
    if (!complete) process.exitCode = 2;
  } finally {
    await resizer?.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

function sumCounts(a, b) {
  const out = {};
  for (const m of METRICS) out[m] = { e: a[m].e + b[m].e, n: a[m].n + b[m].n };
  return out;
}

/** Aggregates only: rates, CIs, tokens, cost. */
function printSummary(report, arms) {
  const hu = report.counts.header_unscorable;
  const hw = report.counts.header_warnings;
  if (Object.values(hu).some((n) => n > 0)) {
    console.log(`Truth header fields not scorable (left out), invoices: ${JSON.stringify(hu)}`);
  }
  if (Object.values(hw).some((n) => n > 0)) {
    console.log(
      `WARNING truth dates to check, invoices: ${JSON.stringify(hw)} (year outside 2015-2035, or looks like YY-MM-DD)`,
    );
  }
  console.log('\nCost per arm');
  for (const a of arms) {
    const c = report.cost[a];
    console.log(
      `  ${a}: $${fmt(c.usd, 4)} total, ${c.mean_output_tokens_per_call} output tokens/call, ${c.input_tokens} in / ${c.output_tokens} out`,
    );
  }
  if (!report.complete) {
    console.log(
      `\nINCOMPLETE: ${report.counts.calls_missing_after_retries} call(s) never completed after retries. No verdict. Re-run with --resume.`,
    );
    return;
  }
  for (const a of arms) {
    for (const w of report.analysis.arms[a].warnings ?? []) console.log(`\nWARNING arm ${a}: ${w}`);
  }
  for (const a of arms) {
    const v = report.analysis.arms[a].vs_reference;
    if (!v) continue;
    console.log(
      `\nArm ${a} vs A (difference in error rate, percentage points; one-sided alpha 0.025, margin +${report.design.non_inferiority_margin_pp}) -> ${v.verdict}`,
    );
    for (const [m, r] of Object.entries(v.metrics)) {
      const flag = r.gating ? (r.non_inferior === false ? 'FAIL' : 'ok  ') : '    ';
      const short =
        r.resamples_used < BOOTSTRAP_RESAMPLES ? `  (${r.resamples_used} resamples)` : '';
      console.log(
        `  ${flag} ${m.padEnd(24)} ${fmt(r.diff_pp, 3).padStart(8)}  [${fmt(r.ci95_pp[0], 3)}, ${fmt(r.ci95_pp[1], 3)}]${short}`,
      );
    }
  }
  if (report.placebo_A) {
    const m = report.placebo_A.metrics.overall;
    console.log(
      `\nPlacebo (A repeat 1 - repeat 0), overall: ${fmt(m.diff_pp, 3)} pp [${fmt(m.ci95_pp[0], 3)}, ${fmt(m.ci95_pp[1], 3)}] (margin +${report.design.non_inferiority_margin_pp})`,
    );
  }
  if (report.run_to_run_noise) {
    console.log('\nRun-to-run disagreement (% of cells, two repeats of the same arm)');
    for (const [a, n] of Object.entries(report.run_to_run_noise)) {
      console.log(
        `  ${a}: ${fmt(n.disagreement_pct, 3)}  [${fmt(n.ci95_pct[0], 3)}, ${fmt(n.ci95_pct[1], 3)}]`,
      );
    }
  }
}

main().catch((err) => {
  // Only messages written in this file are printed. A provider error can carry the account, the
  // key's tail or invoice text, so for one only its HTTP status is shown.
  if (err instanceof EvalError) console.error(`reader-ab-eval: ${err.message}`);
  else if (typeof err?.status === 'number')
    console.error(`reader-ab-eval: API error (status ${err.status})`);
  else console.error('reader-ab-eval: failed');
  process.exit(1);
});
