#!/usr/bin/env node
/* global document */
// pnpm pack:synth --out <dir> [--count 40] [--seed 1] [--chromium <path>]
//
// Renders SYNTHETIC pack photos (no real product photos or data are involved) plus truth JSON in the
// same format as the private truth files, so `pnpm pack:eval` can be tried and regression-tested:
//   images/<id>-front.png        the front of a made-up pack: brand, generic, strength
//   images/<id>-batch.png        the side with batch and expiry, in one of four print conditions
//   truth/synthetic.json         [{product, images:[{file, side}], batch, expiry, ...}]
// Print conditions: clean (solid ink), dots (inkjet dot-matrix), dots_skew_curve (dot-matrix on a
// slanted, curved bottle label), grey_gloss (grey dot ink on varnish with a glare band, curved).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';

const PRODUCTS = [
  ['Panadol', 'Paracetamol', '500 mg', 'Tablets'],
  ['Amoxil', 'Amoxicillin', '500 mg', 'Capsules'],
  ['Coartem', 'Artemether/Lumefantrine', '20/120 mg', 'Tablets'],
  ['Flagyl', 'Metronidazole', '400 mg', 'Tablets'],
  ['Brufen', 'Ibuprofen', '400 mg', 'Tablets'],
  ['Ciprotab', 'Ciprofloxacin', '500 mg', 'Tablets'],
  ['Augmentin', 'Amoxicillin/Clavulanic acid', '625 mg', 'Tablets'],
  ['Zentel', 'Albendazole', '400 mg', 'Chewable Tablets'],
  ['Cetrizine', 'Cetirizine', '10 mg', 'Tablets'],
  ['Losec', 'Omeprazole', '20 mg', 'Capsules'],
  ['Voltaren', 'Diclofenac', '50 mg', 'Tablets'],
  ['Septrin', 'Cotrimoxazole', '480 mg', 'Tablets'],
];
const BATCH_LABELS = ['B.No.', 'Batch No.', 'Batch', 'Lot', 'BN', 'B.NO:'];
const EXP_LABELS = ['EXP', 'Exp. Date', 'Expiry', 'EXP:', 'Exp.'];
const MFG_LABELS = ['MFG', 'Mfd.', 'MFG.DATE', 'Mfg'];
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const TIERS = [
  { name: 'clean', method: 'solid_print', legibility: 'good' },
  { name: 'dots', method: 'inkjet_dot_matrix', legibility: 'fair' },
  { name: 'dots_skew_curve', method: 'inkjet_dot_matrix', legibility: 'fair' },
  { name: 'grey_gloss', method: 'inkjet_dot_matrix_grey_varnish', legibility: 'poor' },
];

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fmt(y, m, kind, role = 'exp') {
  const mm = String(m).padStart(2, '0');
  if (kind === 'MM/YYYY') return `${mm}/${y}`;
  if (kind === 'MM/YY') return `${mm}/${String(y).slice(2)}`;
  if (kind === 'MMM YYYY') return `${MON[m - 1]} ${y}`;
  if (kind === 'MMM-YY') return `${MON[m - 1]}-${String(y).slice(2)}`;
  if (kind === 'DD-MMM-YYYY') return `${role === 'mfg' ? 16 : 14}-${MON[m - 1]}-${y}`;
  // US style: the MFG day is above 12 (unambiguous), the EXP day is one below it and could be read
  // either way, as on a real US pack (MFG 03/13/2024, EXP 03/12/2027).
  if (kind === 'MM/DD/YYYY')
    return `${mm}/${String(role === 'mfg' ? 13 + (m % 15) : 12 - (m % 12)).padStart(2, '0')}/${y}`;
  if (kind === 'YYYY-MM') return `${y}-${mm}`;
  if (kind === 'YYYY.MM') return `${y}.${mm}`;
  return `${String(15).padStart(2, '0')}/${mm}/${y}`; // DD/MM/YYYY
}

export function buildSpecs(count, seed) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const out = [];
  for (let i = 0; i < count; i++) {
    const [brand, generic, strength, form] = PRODUCTS[i % PRODUCTS.length];
    const tier = TIERS[i % TIERS.length];
    const y = 2027 + Math.floor(r() * 3);
    const m = 1 + Math.floor(r() * 12);
    const my = y - 2;
    const mm = 1 + Math.floor(r() * 12);
    const kind = pick([
      'MM/YYYY',
      'MM/YY',
      'MMM YYYY',
      'MMM-YY',
      'DD/MM/YYYY',
      'YYYY-MM',
      'YYYY.MM',
      'DD-MMM-YYYY',
      'MM/DD/YYYY',
    ]);
    const letters = 'ABCDEFGHKLMNPRTXZ';
    const batch = pick([
      () => `${pick(letters.split(''))}${String(10000 + Math.floor(r() * 89999))}`,
      () =>
        `${pick(letters.split(''))}${pick(letters.split(''))}${String(1000 + Math.floor(r() * 8999))}`,
      () => String(200000 + Math.floor(r() * 99999)),
      () =>
        `${pick(letters.split(''))}${String(100 + Math.floor(r() * 899))}-${pick(letters.split(''))}`,
      // short codes ending in digits: they sit right before a date on the same row
      () => `${pick(letters.split(''))}${String(1 + Math.floor(r() * 98)).padStart(2, '0')}`,
      () =>
        `${pick(letters.split(''))}${pick(letters.split(''))}${String(1 + Math.floor(r() * 98)).padStart(2, '0')}`,
    ])();
    const layout = pick([
      'row',
      'stack',
      'blank_batch',
      'header',
      'header_exp_first',
      'exp_missing',
      'mfg_missing',
      'stacked_mfg_first',
      'stacked_exp_first',
      'glued',
    ]);
    const bl = pick(BATCH_LABELS);
    const el = pick(EXP_LABELS);
    const ml = pick(MFG_LABELS);
    const ed = fmt(y, m, kind);
    const md = fmt(my, mm, kind, 'mfg');
    let lines;
    if (layout === 'row') lines = [`${ml} ${md}`, `${bl} ${batch}   ${el} ${ed}`];
    else if (layout === 'stack') lines = [`${bl} ${batch}`, `${ml} ${md}`, `${el} ${ed}`];
    else if (layout === 'blank_batch') lines = [bl, `${ml} ${md}  ${el} ${ed}  ${batch}`];
    else if (layout === 'header') lines = [`${bl}   ${ml}   ${el}`, `${batch}   ${md}   ${ed}`];
    else if (layout === 'header_exp_first')
      lines = [`${bl}   ${el}   ${ml}`, `${batch}   ${ed}   ${md}`];
    else if (layout === 'glued') lines = [`MFG${md}EXP${ed}`, `${bl}${batch}`];
    else if (layout === 'stacked_mfg_first') lines = [`${ml}`, `${el}`, `${md}`, `${ed}`, batch];
    else if (layout === 'stacked_exp_first')
      lines = [`${bl} ${batch}`, `${el}`, `${ml}`, `${ed}`, `${md}`];
    else if (layout === 'mfg_missing')
      lines = [`${bl} ${batch}`, `${ml}`, `${el} ${ed}`]; // MFG value lost
    else lines = [`${bl} ${batch}`, `${el}`, `${ml} ${md}`]; // the expiry value is not printed or lost
    out.push({
      id: `syn${String(i).padStart(3, '0')}`,
      brand,
      generic,
      strength,
      form,
      tier,
      batch,
      expiry: `${y}-${String(m).padStart(2, '0')}`,
      expiryRaw: ed,
      mfgRaw: md,
      layout,
      lines,
      seed: Math.floor(r() * 1e9),
    });
  }
  return out;
}

/** Runs in the browser page: draws one image and returns a PNG data URL. */
function drawInPage(spec) {
  function rnd(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const R = rnd(spec.seed);
  const { w, h } = spec;
  const mk = () => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  };
  // 1. text mask
  const T = mk();
  const tc = T.getContext('2d');
  tc.fillStyle = '#fff';
  tc.fillRect(0, 0, w, h);
  tc.fillStyle = '#000';
  tc.textBaseline = 'middle';
  for (const l of spec.lines) {
    tc.font = `${l.weight ?? 'bold'} ${l.size}px ${l.family ?? 'monospace'}`;
    tc.fillText(l.text, l.x, l.y);
  }
  // 2. ink layer (dots or solid)
  const I = mk();
  const ic = I.getContext('2d');
  if (spec.style === 'dots') {
    const px = tc.getImageData(0, 0, w, h).data;
    const p = spec.pitch;
    ic.fillStyle = spec.ink;
    for (let gy = 0; gy < h; gy += p) {
      for (let gx = 0; gx < w; gx += p) {
        let dark = 0;
        for (let yy = 0; yy < p; yy++)
          for (let xx = 0; xx < p; xx++) {
            const k = ((gy + yy) * w + gx + xx) * 4;
            dark += 255 - (px[k] ?? 255);
          }
        if (dark / (p * p * 255) > 0.4) {
          ic.beginPath();
          ic.arc(
            gx + p / 2 + (R() - 0.5) * 0.7,
            gy + p / 2 + (R() - 0.5) * 0.7,
            p * (0.34 + R() * 0.08),
            0,
            7,
          );
          ic.fill();
        }
      }
    }
  } else {
    ic.globalAlpha = 1;
    ic.fillStyle = spec.ink;
    ic.drawImage(T, 0, 0);
    ic.globalCompositeOperation = 'source-in';
    // keep only the dark pixels of the text mask in the ink colour
    const d = ic.getImageData(0, 0, w, h);
    const m = tc.getImageData(0, 0, w, h).data;
    const col = (() => {
      const c = document.createElement('canvas').getContext('2d');
      c.fillStyle = spec.ink;
      c.fillRect(0, 0, 1, 1);
      return c.getImageData(0, 0, 1, 1).data;
    })();
    for (let i = 0; i < d.data.length; i += 4) {
      const a = 255 - (m[i] ?? 255);
      d.data[i] = col[0];
      d.data[i + 1] = col[1];
      d.data[i + 2] = col[2];
      d.data[i + 3] = a;
    }
    ic.globalCompositeOperation = 'source-over';
    ic.clearRect(0, 0, w, h);
    ic.putImageData(d, 0, 0);
  }
  // 3. pack surface + ink
  const C = mk();
  const cc = C.getContext('2d');
  const g = cc.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, spec.bg[0]);
  g.addColorStop(1, spec.bg[1]);
  cc.fillStyle = g;
  cc.fillRect(0, 0, w, h);
  cc.drawImage(I, 0, 0);
  // 4. curve (a bottle or tube label bends the print) and skew
  const W = mk();
  const wc = W.getContext('2d');
  wc.fillStyle = spec.bg[1];
  wc.fillRect(0, 0, w, h);
  wc.save();
  wc.translate(w / 2, h / 2);
  wc.rotate((spec.rotateDeg * Math.PI) / 180);
  wc.transform(1, 0, Math.tan((spec.skewDeg * Math.PI) / 180), 1, 0, 0);
  wc.translate(-w / 2, -h / 2);
  if (spec.curve > 0) {
    for (let x = 0; x < w; x += 2) {
      const u = (x / w - 0.5) * 2;
      const dy = spec.curve * h * 0.11 * u * u;
      // columns bunch up towards the edges, as around a cylinder
      const sx = Math.round(
        w / 2 +
          ((w / 2) * Math.sin(u * Math.PI * 0.42 * (0.5 + spec.curve))) /
            Math.sin(Math.PI * 0.42 * (0.5 + spec.curve)),
      );
      wc.drawImage(C, Math.max(0, Math.min(w - 2, sx)), 0, 2, h, x, dy, 2, h);
    }
  } else wc.drawImage(C, 0, 0);
  wc.restore();
  // 5. gloss and noise
  if (spec.gloss) {
    const gl = wc.createLinearGradient(w * 0.15, 0, w * 0.85, h);
    gl.addColorStop(0, 'rgba(255,255,255,0)');
    gl.addColorStop(0.42, 'rgba(255,255,255,0.0)');
    gl.addColorStop(0.5, 'rgba(255,255,255,0.62)');
    gl.addColorStop(0.58, 'rgba(255,255,255,0.0)');
    gl.addColorStop(1, 'rgba(255,255,255,0)');
    wc.fillStyle = gl;
    wc.fillRect(0, 0, w, h);
    const rg = wc.createRadialGradient(w * 0.7, h * 0.3, 2, w * 0.7, h * 0.3, h * 0.35);
    rg.addColorStop(0, 'rgba(255,255,255,0.7)');
    rg.addColorStop(1, 'rgba(255,255,255,0)');
    wc.fillStyle = rg;
    wc.fillRect(0, 0, w, h);
  }
  for (let i = 0; i < spec.noise * w * h * 0.002; i++) {
    wc.fillStyle = R() < 0.5 ? 'rgba(0,0,0,0.18)' : 'rgba(255,255,255,0.25)';
    wc.fillRect(R() * w, R() * h, 1 + R() * 1.5, 1 + R() * 1.5);
  }
  const F = mk();
  const fc = F.getContext('2d');
  fc.filter = `blur(${spec.blur}px)`;
  fc.drawImage(W, 0, 0);
  return F.toDataURL('image/png');
}

function batchSpec(s) {
  const t = s.tier.name;
  const size = 46;
  const lines = s.lines.map((text, i) => ({
    text,
    x: 40,
    y: 80 + i * 90,
    size,
    family: 'monospace',
  }));
  return {
    w: 1100,
    h: 80 + s.lines.length * 90 + 40,
    lines,
    style: t === 'clean' ? 'solid' : 'dots',
    pitch: 4,
    ink: t === 'grey_gloss' ? '#6d6d73' : '#16161a',
    bg: t === 'grey_gloss' ? ['#cfd3d8', '#e6e8ec'] : ['#f4f1ea', '#e9e5da'],
    curve: t === 'dots_skew_curve' ? 0.6 : t === 'grey_gloss' ? 0.45 : 0,
    skewDeg: t === 'dots_skew_curve' ? -7 : t === 'grey_gloss' ? 4 : 0,
    rotateDeg: t === 'clean' ? 0 : t === 'dots' ? -1.5 : 2.5,
    gloss: t === 'grey_gloss',
    noise: t === 'clean' ? 0.2 : 1,
    blur: t === 'clean' ? 0.3 : 0.7,
    seed: s.seed,
  };
}

function frontSpec(s) {
  return {
    w: 1100,
    h: 560,
    lines: [
      { text: s.brand.toUpperCase(), x: 50, y: 120, size: 120, family: 'Arial, sans-serif' },
      {
        text: `${s.generic} ${s.form}`,
        x: 50,
        y: 250,
        size: 44,
        family: 'Arial, sans-serif',
        weight: 'normal',
      },
      { text: s.strength, x: 50, y: 350, size: 76, family: 'Arial, sans-serif' },
      {
        text: 'Store below 30 C. Keep out of reach of children.',
        x: 50,
        y: 470,
        size: 28,
        family: 'Arial, sans-serif',
        weight: 'normal',
      },
    ],
    style: 'solid',
    pitch: 4,
    ink: '#1b3a8a',
    bg: ['#ffffff', '#eef1f8'],
    curve: 0,
    skewDeg: 0,
    rotateDeg: 0,
    gloss: false,
    noise: 0.2,
    blur: 0.3,
    seed: s.seed + 1,
  };
}

export async function generate({ out, count = 40, seed = 1, chromiumPath }) {
  const imgDir = join(out, 'images');
  const truthDir = join(out, 'truth');
  mkdirSync(imgDir, { recursive: true });
  mkdirSync(truthDir, { recursive: true });
  const browser = await chromium.launch(chromiumPath ? { executablePath: chromiumPath } : {});
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  const truth = [];
  for (const s of buildSpecs(count, seed)) {
    for (const [side, spec] of [
      ['front', frontSpec(s)],
      ['batch_expiry', batchSpec(s)],
    ]) {
      const url = await page.evaluate(`(${drawInPage.toString()})(${JSON.stringify(spec)})`);
      const file = `${s.id}-${side === 'front' ? 'front' : 'batch'}.png`;
      writeFileSync(join(imgDir, file), Buffer.from(url.split(',')[1], 'base64'));
    }
    truth.push({
      product: `${s.brand} ${s.generic} ${s.strength} ${s.form}`,
      images: [
        { file: `images/${s.id}-front.png`, side: 'front' },
        { file: `images/${s.id}-batch.png`, side: 'batch_expiry' },
      ],
      batch: s.batch,
      // exp_missing prints no expiry value at all: the truth is "none", and the reader must not
      // offer the manufacture date in its place.
      expiry: s.layout === 'exp_missing' ? null : s.expiry,
      expiry_raw: s.layout === 'exp_missing' ? null : s.expiryRaw,
      mfg_raw: s.mfgRaw,
      has_2d_code: false,
      print_method: s.tier.method,
      legibility: s.tier.legibility,
      synthetic: true,
      layout: s.layout,
    });
  }
  await browser.close();
  writeFileSync(join(truthDir, 'synthetic.json'), `${JSON.stringify(truth, null, 2)}\n`);
  return truth.length;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const a = {};
  for (let i = 2; i < process.argv.length; i += 2)
    a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  if (!a.out) {
    console.error('usage: pnpm pack:synth --out <dir> [--count 40] [--seed 1] [--chromium <path>]');
    process.exit(2);
  }
  const n = await generate({
    out: resolve(a.out),
    count: Number(a.count ?? 40),
    seed: Number(a.seed ?? 1),
    chromiumPath: a.chromium ?? process.env.DAWA_CHROMIUM_PATH,
  });
  console.log(`Wrote ${n} synthetic packs (front + batch side each) to ${resolve(a.out)}`);
}
