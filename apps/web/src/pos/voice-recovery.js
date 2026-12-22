import { matchList, reconcileSale } from './voice-recovery-match.js';
export function sections(pcm, n) {
  const e = [];
  for (let i = 0; i + 320 <= pcm.length; i += 320) {
    let v = 0;
    for (let j = i; j < i + 320; j++) v += pcm[j] ** 2;
    e.push(Math.sqrt(v / 320));
  }
  const limit = e.slice().sort((a, b) => a - b)[Math.floor(e.length * 0.9)] * 0.065;
  const pauses = [];
  for (let i = 0; i < e.length; i++) {
    if (e[i] >= limit) continue;
    const a = i;
    while (e[i] < limit) i++;
    if (i - a >= 6) pauses.push([(i + a) / 2, i - a]);
  }
  const end = e.length;
  let groups = [[0, 0, []]];
  for (let i = 1; i < n; i++) {
    const next = [];
    for (const [p, len] of pauses) {
      let best;
      for (const [prev, score, cuts] of groups) {
        if (p - prev < 64 || end - p < 64 * (n - i)) continue;
        const cost = score + ((p - prev - end / n) / 48) ** 2 - Math.min(40, len) / 12;
        if (!best || cost < best[1]) best = [p, cost, [...cuts, p]];
      }
      if (best) next.push(best);
    }
    groups = next;
  }
  const best = groups
    .map(([p, s, c]) => [s + ((end - p - end / n) / 48) ** 2, c])
    .sort((a, b) => a[0] - b[0])[0];
  if (!best) return [];
  const bounds = [0, ...best[1], end];
  return bounds.slice(1).map((v, i) => pcm.subarray(bounds[i] * 320, v * 320));
}
export function jobs(text, a, t) {
  const measures = (text.match(/(?:\d)\s*(?:mg|milligrams?|mcg|%)\b/gi) || []).length;
  const n = Math.max(a.length, measures);
  const broken = a.findIndex((x) => x.strength?.includes('+') || !x.qty);
  const todo = [];
  for (let i = 0; i < n; i++) {
    if (
      i >= a.length ||
      a[i].confidence < t ||
      !a[i].choices.length ||
      (broken >= 0 && i >= broken && n > a.length)
    )
      todo.push(i);
  }
  return { n, todo };
}
const fix = (s) => s.replace(/\bfor (?=(tablets|capsules|strips|tubes|bottles)\b)/gi, 'four ');
const trial = (s) =>
  fix(s)
    .replace(/\b(?:wheat|grit) strips\b|\b(?:wri|re)strips\b/gi, 'three strips')
    .replace(/\bfiled capsules\b/gi, 'five capsules');
export function choose(a, b, t, g) {
  if (!b) return reconcileSale(a);
  const base = reconcileSale(a, b);
  if (!t || (base !== a && base.length !== a.length)) return base;
  return base.map((x, i) => {
    if (x.confidence >= t || !x.qty) return x;
    const y =
      b.length === a.length
        ? b[i]
        : b.filter((v) => v.qty === x.qty && v.unit === x.unit && v.strength === x.strength)
              .length === 1
          ? b.find((v) => v.qty === x.qty && v.unit === x.unit && v.strength === x.strength)
          : null;
    return y?.choices.length &&
      y.qty === x.qty &&
      y.unit === x.unit &&
      y.confidence > x.confidence + g &&
      y.strength === x.strength
      ? { ...y, ambiguous: true }
      : x;
  });
}

export async function recoverOrder(products, pcm, decode) {
  const parse = (text) => matchList(products, trial(text));
  let parts;
  const request = async (key, span, mode, prompt) => {
    let audio = pcm;
    if (span) {
      if (span.n > 40) return '';
      parts ??= sections(pcm, span.n);
      audio = parts[span.j];
      if (!audio) return '';
      if (span.tail) audio = pcm.subarray((audio.byteOffset - pcm.byteOffset) / 2);
    }
    return decode(audio, mode, prompt);
  };
  async function policy(
    text,
    a,
    full,
    part,
    t = 0.51,
    min = 0.62,
    long = 6,
    model = 'small',
    r = 0,
  ) {
    const read = (s) => parse(s, 1, 2, r);
    const { n, todo } = jobs(text, a, t);
    const broken = a.findIndex((x) => x.strength?.includes('+') || !x.qty);
    if (!todo.length) return choose(a, null, 0, 0);
    if (n === a.length && (n < long || a.filter((l) => !l.choices.length).length >= 2))
      return choose(a, read(await full()), t, 0.1);
    const out = a.slice();
    if (n > a.length && broken >= 0) out.splice(broken);
    for (const j of todo) {
      const s = await part(j, n, model);
      const b = s ? read(s) : [],
        y = b[0],
        x = a[j];
      if (n > a.length && broken >= 0 && j >= broken) {
        if (b.length === 1 && y.qty && y.unit && y.choices.length && y.confidence >= min)
          out.push({ ...y, ambiguous: true });
        else if (out.at(-1)?.uncertain) out.at(-1).name += ' ' + s;
        else
          out.push({
            name: s,
            choices: [],
            qty: 0,
            unit: '',
            strength: '',
            uncertain: true,
            ambiguous: true,
          });
      } else if (
        x &&
        b.length === 1 &&
        y.qty === x.qty &&
        y.unit === x.unit &&
        (!x.strength || y.strength === x.strength) &&
        y.confidence >= min &&
        y.confidence > x.confidence + 0.1
      )
        out[j] = { ...y, ambiguous: true };
    }
    return out;
  }

  async function recover(text, request, flags = 7) {
    const a = parse(text, 1, 2, 0);
    const brokenUnit = flags & 1 && /\btab\s+(?:tubes|bottles|vials)\b/i.test(text);
    const hint = (j) => {
      const line = a[j];
      if (
        !(flags & 2) ||
        !line?.choices.length ||
        line.confidence >= 0.45 ||
        line.name.trim().split(/\s+/).length < 3
      )
        return '';
      const names = [
        ...new Set(
          line.choices
            .map((p) => p.brandName.split(/[ (0-9]/)[0])
            .filter((n) => /^[a-z-]+$/i.test(n)),
        ),
      ];
      return names.length >= 2 ? 'Pharmacy orders. ' + names.slice(0, 2).join(', ') + '.' : '';
    };
    const chosen = await policy(
      text,
      a,
      async () => {
        const s = await request('full', null, brokenUnit ? 1 : 2);
        return brokenUnit ? s.replace(/\b(\d+)\s+tab\s+(tubes|bottles|vials)\b/gi, '$1 $2') : s;
      },
      (j, n) => {
        const prompt = hint(j);
        return request('c' + j, { j, n }, prompt ? 3 : 0, prompt);
      },
      0.51,
      0.62,
      4,
    );
    if (brokenUnit) for (const x of chosen) x.ambiguous = true;
    if (flags & 4 && chosen.length >= 4 && chosen.some((x) => !x.choices.length)) {
      const end = chosen.slice(-3);
      if (end.some((x) => x.choices.length && x.confidence < 0.45)) {
        const tail = parse(
          await request('tail', { j: chosen.length - 3, n: chosen.length, tail: true }, 1),
          1,
          2,
          0,
        );
        if (
          tail.length === end.length &&
          tail.every((v, i) => v.qty === end[i].qty && v.unit === end[i].unit)
        ) {
          for (const [i, x] of end.entries()) {
            const v = tail[i];
            if (
              x.choices.length &&
              x.confidence < 0.45 &&
              v.confidence >= 0.7 &&
              v.strength &&
              v.strength === x.strength &&
              v.choices.length
            )
              chosen[chosen.length - 3 + i] = { ...v, ambiguous: true };
          }
        }
      }
    }
    return chosen;
  }

  const first = await decode(pcm, 0);
  return recover(first, request);
}
