#!/usr/bin/env node
/**
 * Cloud reader A/B eval: does the compact invoice reply (and/or turning thinking off) cost fewer
 * Sonnet output tokens WITHOUT reading the invoice any worse than today's JSON reply?
 *
 *   node scripts/reader-ab-eval.mjs --truth <dir> --images-root <dir> --out report.json \
 *        [--arms A,B,C] [--repeats 3] [--limit N] [--batch | --sync] [--dry-run] \
 *        [--desc-threshold 0.8] [--debug-file <path outside the repo>]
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
 *   --images-root <dir>  folder the truth image paths are relative to (required unless --dry-run)
 *   --arms A,B,C         arms to run; A is always needed (default A,B,C)
 *   --repeats N          calls per invoice page per arm (default 3)
 *   --limit N            only the first N scored invoices (sorted by file name)
 *   --out <file>         JSON report: AGGREGATES ONLY (counts, rates, CIs, tokens, cost). No
 *                        description, batch, price or file name is ever written to it or to stdout.
 *   --batch | --sync     Message Batches API (50% cheaper, minutes to hours) or one call at a time
 *                        (default --sync)
 *   --dry-run            print the request count and an estimated cost; no image is read, no call made
 *   --desc-threshold x   description counts as right at token similarity >= x (default 0.8)
 *   --debug-file <path>  per-line debug rows (INVOICE CONTENT: private; refused inside this repo)
 *   --base-url <url>    API address (default https://api.anthropic.com; ANTHROPIC_BASE_URL is ignored)
 *   --chromium <path>    Chromium used to resize the images (default: Playwright's)
 *
 * Environment: the API key is read from DAWA_CLAUDE_TEST_KEY, else ANTHROPIC_API_KEY; it is never
 * printed or written. Any non-empty value works when a network proxy injects the real key. The
 * client always gets an explicit baseURL, so a stray ANTHROPIC_BASE_URL is not used.
 *
 * It bundles the Worker's own modules (apps/cloud-reader/src/eval-entry.ts) with esbuild, so the
 * prompts, the request body (effort low, max_tokens, thinking), the compact parser and the
 * normalisation are the ones that ship. Images are resized as the app does (long edge
 * CLOUD_IMAGE_LONG_EDGE.invoice = 1600 px, JPEG quality 0.85) in headless Chromium, with the same
 * canvas code as apps/web/src/reading/resize.ts. Model: claude-sonnet-5-5.
 *
 * Statistics (pre-registered; scripts/reader-ab-lib.mjs): per field and overall the paired
 * difference in error rate (arm - A) in percentage points, 95% CI by cluster bootstrap over
 * invoices (10,000 resamples, fixed seed 20261204, repeats averaged within an invoice).
 * Non-inferiority margin 0.5 pp: an arm PASSES if the upper CI bound is below +0.5 pp for every
 * field (description, qty, free_qty, batch exact, expiry, unit_price, amount, overall) AND for the
 * missed-line and truncation rates. Reported but not gating: case/space-insensitive batch, extra
 * lines, parse failures, pages not fully correct. Also reported: run-to-run noise of every arm.
 */
/* global createImageBitmap, OffscreenCanvas -- used inside the headless browser page */
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  addCells,
  analyse,
  callCost,
  callCounts,
  estimateCost,
  isPartialStatus,
  loadTruthDir,
  perInvoiceAverages,
  runToRunNoise,
  scorePage,
  truthLinesByImage,
  METRICS,
} from './reader-ab-lib.mjs';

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
      if (x === undefined) throw new Error(`${k} needs a value`);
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
    else if (k === '--desc-threshold') a.descThreshold = Number(v());
    else if (k === '--debug-file') a.debugFile = v();
    else if (k === '--base-url') a.baseUrl = v();
    else if (k === '--chromium') a.chromium = v();
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error(`Unknown option ${k}`);
  }
  return a;
}

function validate(a) {
  if (!a.truth) throw new Error('--truth <dir> is required');
  if (!a.dryRun && !a.imagesRoot) throw new Error('--images-root <dir> is required');
  if (!a.dryRun && !a.out) throw new Error('--out <file> is required');
  for (const arm of a.arms) if (!ARMS[arm]) throw new Error(`Unknown arm ${arm} (use A, B, C)`);
  if (!a.arms.includes('A')) throw new Error('Arm A (the reference) must be included');
  if (!Number.isInteger(a.repeats) || a.repeats < 1) throw new Error('--repeats must be >= 1');
  if (a.limit !== null && (!Number.isInteger(a.limit) || a.limit < 1))
    throw new Error('--limit must be >= 1');
  if (!(a.descThreshold > 0 && a.descThreshold <= 1))
    throw new Error('--desc-threshold must be in (0, 1]');
  if (a.debugFile) {
    const rel = relative(root, resolve(a.debugFile));
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      throw new Error('--debug-file holds invoice content: write it outside this repository');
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
  const browser = await chromium.launch(
    chromiumPath ? { executablePath: chromiumPath, args: ['--no-sandbox'] } : {},
  );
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

/** Runs `tasks` (async functions) with at most `limit` at a time. */
async function pool(tasks, limit) {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) await tasks[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One reply -> { status, text, usage }. Never throws; never carries the provider's error text. */
function fromMessage(message) {
  const usage = {
    inputTokens: message.usage?.input_tokens ?? 0,
    outputTokens: message.usage?.output_tokens ?? 0,
  };
  if (message.stop_reason === 'max_tokens') return { status: 'truncated', text: '', usage };
  if (message.stop_reason === 'refusal') return { status: 'api_error', text: '', usage };
  const text = (message.content ?? [])
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('')
    .trim();
  return { status: text ? 'ok' : 'parse_failure', text, usage };
}
const failed = () => ({
  status: 'api_error',
  text: '',
  usage: { inputTokens: 0, outputTokens: 0 },
});

async function runSync(client, jobs) {
  const results = new Array(jobs.length);
  let done = 0;
  await pool(
    jobs.map((job, i) => async () => {
      try {
        results[i] = fromMessage(await client.messages.create(job.params, { timeout: 180_000 }));
      } catch {
        results[i] = failed();
      }
      done++;
      if (done % 10 === 0 || done === jobs.length)
        process.stderr.write(`  ${done}/${jobs.length} calls\r`);
    }),
    4,
  );
  process.stderr.write('\n');
  return results;
}

async function runBatch(client, jobs) {
  const results = new Array(jobs.length);
  const CHUNK = 150; // keeps each batch well under the request-size limit
  for (let from = 0; from < jobs.length; from += CHUNK) {
    const slice = jobs.slice(from, from + CHUNK);
    const batch = await client.messages.batches.create({
      requests: slice.map((job, i) => ({ custom_id: `r${String(from + i)}`, params: job.params })),
    });
    process.stderr.write(
      `  batch ${String(from / CHUNK + 1)} submitted (${String(slice.length)} requests)\n`,
    );
    for (;;) {
      await sleep(30_000);
      const b = await client.messages.batches.retrieve(batch.id);
      if (b.processing_status === 'ended') break;
      process.stderr.write(`  waiting: ${String(b.request_counts.processing)} still processing\r`);
    }
    for await (const item of await client.messages.batches.results(batch.id)) {
      const idx = Number(String(item.custom_id).slice(1));
      results[idx] = item.result.type === 'succeeded' ? fromMessage(item.result.message) : failed();
    }
  }
  process.stderr.write('\n');
  return jobs.map((_, i) => results[i] ?? failed());
}

const fmt = (x, d = 2) => (x === null || x === undefined || Number.isNaN(x) ? 'n/a' : x.toFixed(d));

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
  const { invoices, skipped, unreadable } = loadTruthDir(args.truth, args.limit);
  if (invoices.length === 0) throw new Error('No scorable invoice in the truth folder');
  const pagesOf = (inv) =>
    isPartialStatus(inv.line_items_status) ? truthLinesByImage(inv).size : inv.images.length;
  const callsPerArm = invoices.reduce((s, inv) => s + pagesOf(inv), 0) * args.repeats;
  const truthLineCount = invoices.reduce((s, inv) => s + inv.line_items.length, 0);

  if (args.dryRun) {
    const linesPerCall = truthLineCount / Math.max(1, callsPerArm / args.repeats);
    let total = 0;
    console.log(
      `Invoices to score: ${invoices.length} (skipped by status: ${JSON.stringify(skipped)}, unreadable: ${unreadable})`,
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
  if (!key) throw new Error('Set DAWA_CLAUDE_TEST_KEY (or ANTHROPIC_API_KEY)');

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

    // Resize once per image; the same bytes go to every arm and repeat.
    const imagesRoot = resolve(args.imagesRoot);
    const jobs = [];
    for (let ii = 0; ii < invoices.length; ii++) {
      const inv = invoices[ii];
      const truthPages = truthLinesByImage(inv);
      const partial = isPartialStatus(inv.line_items_status);
      for (let pi = 0; pi < inv.images.length; pi++) {
        if (partial && !truthPages.has(pi)) continue;
        const path = resolve(imagesRoot, inv.images[pi]);
        if (relative(imagesRoot, path).startsWith('..'))
          throw new Error(`Image path of invoice #${ii} leaves --images-root`);
        let b64;
        try {
          b64 = await resizer.resize(readFileSync(path), mimeOf(path), longEdge);
        } catch {
          throw new Error(`Image ${pi} of invoice #${ii} could not be read or decoded`);
        }
        for (const arm of args.arms) {
          const cfg = ARMS[arm];
          for (let rep = 0; rep < args.repeats; rep++) {
            jobs.push({
              invoice: ii,
              page: pi,
              arm,
              repeat: rep,
              params: W.buildMessageParams({
                model,
                prompt: W.invoicePromptFor(cfg.format),
                imageBase64: b64,
                maxTokens: W.MAX_TOKENS.invoice,
                timeoutMs: 0,
                disableThinking: cfg.thinking === 'disabled',
              }),
            });
          }
        }
      }
    }
    console.log(
      `Invoices: ${invoices.length}; requests: ${jobs.length} (${args.batch ? 'batch' : 'sync'}); model ${model}`,
    );
    const replies = await (args.batch ? runBatch(client, jobs) : runSync(client, jobs));

    // Score every call.
    const nowMs = Date.now();
    const runsByKey = new Map(); // arm|invoice|repeat -> { counts summed over pages }
    const cellRuns = {};
    const usage = {};
    const debug = [];
    jobs.forEach((job, i) => {
      const inv = invoices[job.invoice];
      const reply = replies[i];
      const cfg = ARMS[job.arm];
      let predLines = null;
      let status = reply.status;
      if (status === 'ok') {
        const parsed = W.parseInvoiceReply(reply.text, cfg.format);
        if (parsed) predLines = W.normalizeInvoicePage(parsed.answer, nowMs).lines;
        else status = 'parse_failure';
      }
      const truthLines = truthLinesByImage(inv).get(job.page) ?? [];
      const page = scorePage(truthLines, predLines, {
        full: !isPartialStatus(inv.line_items_status),
        descThreshold: args.descThreshold,
      });
      const counts = callCounts({ page, status });
      const k = `${job.arm}|${job.invoice}|${job.repeat}`;
      let run = runsByKey.get(k);
      if (!run) {
        run = {
          invoice: job.invoice,
          arm: job.arm,
          repeat: job.repeat,
          counts: null,
          cells: new Map(),
        };
        runsByKey.set(k, run);
      }
      run.counts = run.counts ? sumCounts(run.counts, counts) : counts;
      addCells(run.cells, job.page, page.perLine);
      const u = (usage[job.arm] ??= { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 });
      u.calls++;
      u.inputTokens += reply.usage.inputTokens;
      u.outputTokens += reply.usage.outputTokens;
      u.usd += callCost(reply.usage, args.batch);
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
    });
    const runs = [...runsByKey.values()];
    for (const r of runs) {
      ((cellRuns[r.arm] ??= {})[r.invoice] ??= []).push(r.cells);
    }
    const averages = perInvoiceAverages(runs);
    const analysis = analyse(averages);
    const noise = runToRunNoise(cellRuns);

    const report = {
      kind: 'reader-ab-eval',
      aggregates_only: true,
      model,
      mode: args.batch ? 'batch' : 'sync',
      arms: Object.fromEntries(args.arms.map((a) => [a, ARMS[a]])),
      design: {
        repeats: args.repeats,
        bootstrap_resamples: BOOTSTRAP_RESAMPLES,
        bootstrap_seed: BOOTSTRAP_SEED,
        non_inferiority_margin_pp: NON_INFERIORITY_MARGIN_PP,
        description_similarity_threshold: args.descThreshold,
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
        truth_lines: truthLineCount,
        calls: jobs.length,
        calls_per_arm: callsPerArm,
      },
      cost: Object.fromEntries(
        args.arms.map((a) => {
          const u = usage[a];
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
      analysis,
      run_to_run_noise: noise,
    };
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
    if (args.debugFile) {
      mkdirSync(dirname(resolve(args.debugFile)), { recursive: true });
      writeFileSync(args.debugFile, debug.map((d) => JSON.stringify(d)).join('\n') + '\n');
      console.log('Debug file written (invoice content: keep private).');
    }
    printSummary(report, args.arms);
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
  console.log('\nCost per arm');
  for (const a of arms) {
    const c = report.cost[a];
    console.log(
      `  ${a}: $${fmt(c.usd, 4)} total, ${c.mean_output_tokens_per_call} output tokens/call, ${c.input_tokens} in / ${c.output_tokens} out`,
    );
  }
  for (const a of arms) {
    const v = report.analysis.arms[a].vs_reference;
    if (!v) continue;
    console.log(
      `\nArm ${a} vs A (difference in error rate, percentage points; margin +${report.design.non_inferiority_margin_pp}) -> ${v.verdict}`,
    );
    for (const [m, r] of Object.entries(v.metrics)) {
      const flag = r.gating ? (r.non_inferior ? 'ok  ' : 'FAIL') : '    ';
      console.log(
        `  ${flag} ${m.padEnd(24)} ${fmt(r.diff_pp, 3).padStart(8)}  [${fmt(r.ci95_pp[0], 3)}, ${fmt(r.ci95_pp[1], 3)}]`,
      );
    }
  }
  console.log('\nRun-to-run disagreement (% of cells, two repeats of the same arm)');
  for (const [a, n] of Object.entries(report.run_to_run_noise)) {
    console.log(
      `  ${a}: ${fmt(n.disagreement_pct, 3)}  [${fmt(n.ci95_pct[0], 3)}, ${fmt(n.ci95_pct[1], 3)}]`,
    );
  }
}

main().catch((err) => {
  // Never print a stack or a provider message: they can carry the key's tail or invoice text.
  console.error(`reader-ab-eval: ${err instanceof Error ? err.message : 'failed'}`);
  process.exit(1);
});
