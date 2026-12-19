import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { availableParallelism, cpus, platform } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseCsvLines } from '../../packages/core/dist/index.js';
import {
  buildSpeechHints,
  parseVoiceOrder,
  resolveVoiceLineMatch,
  voiceStrengthMatches,
} from '../../packages/core/dist/voice-sale/index.js';
import { PharmacySearchIndex, indexSaleProduct } from '../../packages/search/dist/index.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const sampleRate = 16_000;

function isWithin(parent, target) {
  const remainder = relative(parent, target);
  return (
    remainder === '' ||
    (remainder !== '..' && !remainder.startsWith('..' + sep) && !isAbsolute(remainder))
  );
}

export function wavPcm(wav) {
  if (
    wav.length < 12 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Expected a RIFF WAV file.');
  }
  let format;
  let data;
  for (let offset = 12; offset + 8 <= wav.length; ) {
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > wav.length) throw new Error('A WAV chunk is truncated.');
    const kind = wav.toString('ascii', offset, offset + 4);
    if (kind === 'fmt ') format = wav.subarray(start, start + size);
    if (kind === 'data') data = wav.subarray(start, start + size);
    offset = start + size + (size % 2);
  }
  if (
    !format ||
    format.length < 16 ||
    format.readUInt16LE(0) !== 1 ||
    format.readUInt16LE(2) !== 1 ||
    format.readUInt32LE(4) !== sampleRate ||
    format.readUInt16LE(14) !== 16 ||
    !data ||
    data.length === 0 ||
    data.length % 2 !== 0 ||
    data.length > 30 * sampleRate * 2
  )
    throw new Error('Use a mono 16 kHz, signed 16-bit PCM WAV of up to 30 seconds.');
  const pcm = Buffer.alloc(2 * data.length);
  for (let i = 0; i < data.length; i += 2) {
    pcm.writeFloatLE(data.readInt16LE(i) / 32768, 2 * i);
  }
  return pcm;
}

export function editDistance(expected, actual, equal = (a, b) => a === b) {
  let previous = Array.from({ length: actual.length + 1 }, (_, i) => i);
  for (const [i, expectedValue] of expected.entries()) {
    const current = [i + 1];
    for (const [j, actualValue] of actual.entries()) {
      current.push(
        Math.min(
          current[j] + 1,
          previous[j + 1] + 1,
          previous[j] + Number(!equal(expectedValue, actualValue)),
        ),
      );
    }
    previous = current;
  }
  return previous[actual.length];
}

function words(text) {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function productKey(text) {
  return words(text).join(' ');
}

function modelArgs(items) {
  const seen = new Set();
  return items.map((item) => {
    const eq = item.indexOf('=');
    const label = item.slice(0, eq);
    if (eq < 1 || !/^[\w.-]+$/.test(label) || eq === item.length - 1 || seen.has(label)) {
      throw new Error('Pass distinct --model name=path arguments.');
    }
    seen.add(label);
    return { label, file: resolve(item.slice(eq + 1)) };
  });
}

async function readSpeechInputs(dataDir, withLines) {
  // Real paths prevent an in-repository directory or a symlink from bypassing the data boundary.
  const root = await realpath(dataDir);
  if (isWithin(await realpath(repo), root))
    throw new Error('Keep the recording folder outside the repository.');
  const externalFile = async (name) => {
    const path = await realpath(resolve(root, name));
    if (!isWithin(root, path))
      throw new Error('All recordings and manifests must be inside the recording folder.');
    return readFile(path);
  };
  const [columns, ...rows] = parseCsvLines(
    (await externalFile('truth.csv')).toString('utf8').replace(/^\uFEFF/, ''),
  );
  if (columns?.join(',') !== 'file,expected_text,expected_product_names' || rows.length === 0) {
    throw new Error(
      'Use the truth.csv header file,expected_text,expected_product_names and supply recordings.',
    );
  }
  const entries = rows.map(([file, expected, names, ...extra]) => {
    if (
      !file ||
      !/^[\w.-]+\.wav$/i.test(file) ||
      !expected?.trim() ||
      !names?.trim() ||
      extra.length
    ) {
      throw new Error(
        'Each truth.csv row needs a local WAV filename, expected text, and product names.',
      );
    }
    const products = names.split(';').map(productKey).filter(Boolean);
    if (!products.length || !words(expected).length) throw new Error('A truth.csv row is empty.');
    return { file, expected: words(expected), products };
  });
  if (new Set(entries.map(({ file }) => file)).size !== entries.length) {
    throw new Error('Use each WAV filename once in truth.csv.');
  }
  const catalogue = JSON.parse((await externalFile('catalogue.json')).toString('utf8'));
  if (
    !Array.isArray(catalogue) ||
    !catalogue.length ||
    catalogue.some(
      (p) =>
        typeof p.id !== 'string' ||
        typeof p.brandName !== 'string' ||
        typeof p.genericName !== 'string' ||
        typeof p.ndaRegistered !== 'boolean' ||
        !Number.isFinite(p.totalSellableBase) ||
        !Array.isArray(p.units) ||
        (p.salesCount90d !== undefined &&
          (!Number.isSafeInteger(p.salesCount90d) || p.salesCount90d < 0)) ||
        (p.unitsSold90d !== undefined && !Number.isFinite(p.unitsSold90d)),
    )
  )
    throw new Error('Use the catalogue.json format in the recording guide.');
  if (withLines) {
    const truth = JSON.parse((await externalFile('lines.json')).toString('utf8'));
    for (const entry of entries) {
      const lines = truth[entry.file];
      if (!Array.isArray(lines) || lines.length !== entry.products.length)
        throw new Error('Expected a line for every named product.');
      entry.lines = lines.map(({ productId, qty, unitLevel }, i) => {
        const p = catalogue.find((product) => product.id === productId);
        if (
          !p ||
          ![p.brandName, p.genericName, p.id].map(productKey).includes(entry.products[i]) ||
          !Number.isSafeInteger(qty) ||
          qty <= 0 ||
          !p.units.some((unit) => unit.level === unitLevel) ||
          !p.strengthValue ||
          !p.strengthUnit ||
          !p.dosageForm
        )
          throw new Error(
            'Check the product, strength, form, quantity and unit in lines.json and catalogue.json.',
          );
        return {
          productId,
          qty,
          unitLevel,
          strength: p.strengthValue + p.strengthUnit,
          form: p.dosageForm,
        };
      });
    }
  }
  return { entries, catalogue, externalFile };
}

// Positional scoring intentionally penalizes incorrect order and default quantities.
// Omissions and additions also compare ID multisets (including repeated products).
export function scoreLines(expected, actual) {
  const score = {
    slots: Math.max(expected.length, actual.length),
    identity: 0,
    strength: 0,
    form: 0,
    quantity: 0,
    unit: 0,
    joint: 0,
    readyJoint: 0,
    omissions: 0,
    additions: 0,
  };
  const remaining = expected.map((e) => e.productId);
  for (const [i, line] of actual.entries()) {
    if (!line.productId) continue;
    const index = remaining.indexOf(line.productId);
    if (index < 0) score.additions++;
    else remaining.splice(index, 1);
    const e = expected[i];
    if (!e) continue;
    const fields = {
      identity: e.productId === line.productId,
      strength: e.strength === line.strength,
      form: e.form === line.form,
      quantity: e.qty === line.qty,
      unit: e.unitLevel === line.unitLevel,
    };
    for (const [key, ok] of Object.entries(fields)) score[key] += Number(ok);
    if (Object.values(fields).every(Boolean)) {
      score.joint++;
      if (line.ready) score.readyJoint++;
    }
  }
  score.omissions = remaining.length;
  return score;
}

function matchDrugs(transcript, search, productsById, ndaRegistered) {
  let choiceCount = 0;
  const lines = [];
  const candidates = parseVoiceOrder(transcript).lines.map((parsed) => {
    const result = resolveVoiceLineMatch({
      parsed,
      hits: parsed.searchQuery ? search.search(parsed.searchQuery, 48) : [],
      productsById,
      ndaRegistered,
    });
    const first = result.candidates[0]?.product;
    lines.push({
      productId: first?.id,
      strength:
        first && voiceStrengthMatches(parsed, first)
          ? first.strengthValue + first.strengthUnit
          : null,
      form: first?.dosageForm,
      qty: result.quantity.usedDefaultQty ? null : result.quantity.qtyInUnit,
      unitLevel: result.quantity.unitLevel,
      ready: !!result.selectedProduct && !result.needsAttention,
    });
    if (!first) return [];
    if (!result.selectedProduct) choiceCount += 1;
    return [productKey(first.brandName), productKey(first.genericName), productKey(first.id)];
  });
  return { candidates, choiceCount, lines };
}

async function runModel(binary, model, beam, prompt, inputs) {
  const child = spawn(binary, [model.file, String(beam), prompt], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  // Attach listeners before waiting on the first response, including for a missing CLI executable.
  const exit = once(child, 'exit');
  void exit.catch(() => undefined);
  child.stdin.on('error', () => undefined);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
  const reply = async () => {
    const line = await lines.next();
    if (line.done) throw new Error(`Transcriber returned no result for ${model.label}.`);
    return JSON.parse(line.value);
  };

  let wordErrors = 0;
  let wordCount = 0;
  let drugErrors = 0;
  let drugSlots = 0;
  let forcedChoices = 0;
  let noHits = 0,
    parsedLines = 0;
  const totals = {};
  const processing = [];
  const tenSecondTimings = [];
  try {
    const { loadSeconds } = await reply();
    for (let pass = 0; pass < inputs.repeat; pass++)
      for (const entry of inputs.entries) {
        const wav = await inputs.externalFile(entry.file);
        const pcm = wavPcm(wav);
        wav.fill(0);
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32LE(pcm.length);
        const start = performance.now();
        child.stdin.write(prefix);
        await new Promise((done, reject) =>
          child.stdin.write(pcm, (error) => (error ? reject(error) : done())),
        );
        pcm.fill(0);
        const { text, seconds } = await reply();
        const duration = prefix.readUInt32LE(0) / (4 * sampleRate);
        wordErrors += editDistance(entry.expected, words(text));
        wordCount += entry.expected.length;
        const { candidates, choiceCount, lines } = matchDrugs(
          text,
          inputs.search,
          inputs.productsById,
          inputs.ndaIds,
        );
        processing.push((performance.now() - start) / 1000);
        noHits += candidates.filter((names) => !names.length).length;
        parsedLines += lines.length;
        if (entry.lines)
          for (const [key, value] of Object.entries(scoreLines(entry.lines, lines)))
            totals[key] = (totals[key] ?? 0) + value;
        drugErrors += editDistance(entry.products, candidates, (expected, actual) =>
          actual.includes(expected),
        );
        drugSlots += Math.max(entry.products.length, candidates.length);
        forcedChoices += choiceCount;
        if (Math.abs(duration - 10) <= 0.1) tenSecondTimings.push(seconds);
      }
    child.stdin.end();
    const [code] = await exit;
    if (code !== 0)
      throw new Error(`Transcriber failed for ${model.label} with exit code ${code}.`);
    const samples = tenSecondTimings.toSorted((a, b) => a - b);
    const middle = Math.floor(samples.length / 2);
    const median =
      samples.length % 2 ? samples[middle] : (samples[middle - 1] + samples[middle]) / 2;
    return {
      model: model.label,
      hints: Boolean(prompt),
      beam,
      clips: inputs.entries.length,
      passes: inputs.repeat,
      parsedLines,
      noHits,
      forcedChoiceRate: parsedLines ? forcedChoices / parsedLines : null,
      lineScores: totals.slots
        ? {
            ...totals,
            jointAccuracy: totals.joint / totals.slots,
            readyJointAccuracy: totals.readyJoint / totals.slots,
          }
        : null,
      pcmToMatchP95Seconds: processing.sort((a, b) => a - b)[
        Math.ceil(processing.length * 0.95) - 1
      ],
      loadSeconds,
      wordErrorRate: wordErrors / wordCount,
      drugNameAccuracy: 1 - drugErrors / drugSlots,
      drugNameSlots: drugSlots,
      forcedChoices,
      tenSecondClipSeconds: {
        samples,
        median: samples.length ? median : null,
        max: samples.at(-1) ?? null,
      },
    };
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      data: { type: 'string' },
      lines: { type: 'boolean' },
      repeat: { type: 'string', default: '1' },
      model: { type: 'string', multiple: true },
      transcriber: { type: 'string' },
      beam: { type: 'string', multiple: true },
      out: { type: 'string', default: 'perf/voice-eval.json' },
    },
  });
  if (!values.data || !values.model?.length || !values.transcriber) {
    throw new Error(
      'Use --data DIR --transcriber EXE --model name=PATH [--model name=PATH] [--beam 1] [--out perf/voice-eval.json].',
    );
  }
  const beams = [...new Set((values.beam ?? ['1']).map(Number))];
  if (beams.some((beam) => !Number.isInteger(beam) || beam < 1 || beam > 8))
    throw new Error('Use beam sizes 1–8.');
  const out = resolve(repo, values.out);
  if (
    !isWithin(resolve(repo, 'perf'), out) ||
    !/^voice-[\w.-]+\.json$/.test(out.split(sep).at(-1))
  ) {
    throw new Error('Write reports to perf/voice-*.json.');
  }
  const inputs = await readSpeechInputs(values.data, values.lines);
  inputs.repeat = Number(values.repeat);
  if (!Number.isSafeInteger(inputs.repeat) || inputs.repeat < 1 || inputs.repeat > 100)
    throw new Error('Use 1 to 100 passes.');
  const sales = new Map(inputs.catalogue.map((p) => [p.id, p.unitsSold90d ?? 0]));
  inputs.productsById = new Map(inputs.catalogue.map((p) => [p.id, p]));
  inputs.ndaIds = new Set(inputs.catalogue.filter((p) => p.ndaRegistered).map((p) => p.id));
  inputs.search = new PharmacySearchIndex(
    inputs.catalogue
      .filter((p) => p.active !== false)
      .map((p) => indexSaleProduct(p, p.salesCount90d ?? 0)),
  );
  const prompt = buildSpeechHints(inputs.catalogue, sales);
  if (!prompt)
    throw new Error('Supply eligible names in the evaluation catalogue to compare stock hints.');
  const results = [];
  for (const model of modelArgs(values.model)) {
    for (const beam of beams) {
      results.push(await runModel(resolve(values.transcriber), model, beam, '', inputs));
      results.push(await runModel(resolve(values.transcriber), model, beam, prompt, inputs));
    }
  }
  const report = {
    cpu: cpus()[0]?.model,
    platform: platform(),
    threads: Math.min(4, availableParallelism()),
    results,
  };
  await mkdir(resolve(repo, 'perf'), { recursive: true });
  await writeFile(out, JSON.stringify(report, null, 2) + '\n');
  console.log(`Wrote ${relative(repo, out)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
