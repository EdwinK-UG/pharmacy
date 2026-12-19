/**
 * Run-time guard between the public DEMO build and the real app (S2, mirrors the build-time
 * refusals in scripts/build-env.mjs). Whatever a Pages project is configured to do, a demo build
 * will not start on a production address, and a non-demo build will not start on the demo address.
 *
 * The same address can be written more than one way (capitals, a trailing dot, an invisible
 * character, full-width letters), and a different address can be made to look like ours with
 * letters from another alphabet (`dawatill.app` with a Cyrillic a in place of the Latin one, which the browser reports as an
 * `xn--` name). Both are caught here (T60): an address is compared in its plain form, and an
 * address that only looks like ours runs no build at all.
 */

/** The product's own domain: every address under it is ours. */
const OWN_DOMAIN = 'dawatill.app';
const DEMO_HOST = 'demo.dawatill.app';

/** Characters that show nothing, which a pasted or crafted address can carry. */
const INVISIBLE: readonly (readonly [number, number])[] = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
];

function isInvisible(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return INVISIBLE.some(([lo, hi]) => c >= lo && c <= hi);
}

/**
 * Letters that look like the Latin letters of our addresses, and one Latin form for each look:
 * `i`, `l`, `1` and `|` all read as a stroke, `0` reads as `o`.
 */
const LOOKS_LIKE: Readonly<Record<string, string>> = {
  // Cyrillic
  '\u0430': 'a', // cyrillic small letter a
  '\u0501': 'd', // cyrillic small letter komi de
  '\u0435': 'e', // cyrillic small letter ie
  '\u0451': 'e', // cyrillic small letter io
  '\u04bb': 'h', // cyrillic small letter shha
  '\u0456': 'l', // cyrillic small letter byelorussian-ukrainian i
  '\u0457': 'l', // cyrillic small letter yi
  '\u04cf': 'l', // cyrillic small letter palochka
  '\u0458': 'j', // cyrillic small letter je
  '\u043e': 'o', // cyrillic small letter o
  '\u0440': 'p', // cyrillic small letter er
  '\u0455': 's', // cyrillic small letter dze
  '\u0442': 't', // cyrillic small letter te
  '\u051d': 'w', // cyrillic small letter we
  '\u0461': 'w', // cyrillic small letter omega
  '\u043c': 'm', // cyrillic small letter em
  // Greek
  '\u03b1': 'a', // greek small letter alpha
  '\u03b5': 'e', // greek small letter epsilon
  '\u03b9': 'l', // greek small letter iota
  '\u03bf': 'o', // greek small letter omicron
  '\u03c1': 'p', // greek small letter rho
  '\u03c4': 't', // greek small letter tau
  '\u03c9': 'w', // greek small letter omega
  '\u03bc': 'm', // greek small letter mu
  // Latin look-alikes and digits
  '\u0131': 'l', // latin small letter dotless i
  '\u0269': 'l', // latin small letter iota
  '\u0142': 'l', // latin small letter l with stroke
  '\u0251': 'a', // latin small letter alpha
  '\uab83': 'w', // cherokee small letter la
  i: 'l',
  '1': 'l',
  '|': 'l',
  '0': 'o',
};

/** RFC 3492 (Punycode) decoding of one `xn--` label's body; null when it is not valid. */
function decodePunycode(input: string): string | null {
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  const adapt = (delta: number, points: number, first: boolean): number => {
    let d = first ? Math.floor(delta / damp) : delta >> 1;
    d += Math.floor(d / points);
    let k = 0;
    while (d > ((base - tMin) * tMax) >> 1) {
      d = Math.floor(d / (base - tMin));
      k += base;
    }
    return k + Math.floor(((base - tMin + 1) * d) / (d + skew));
  };
  const digit = (c: number): number =>
    c >= 0x30 && c <= 0x39 ? c - 22 : c >= 0x61 && c <= 0x7a ? c - 0x61 : base;
  const lastDash = input.lastIndexOf('-');
  const output: number[] = [];
  for (let j = 0; j < Math.max(lastDash, 0); j += 1) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) return null;
    output.push(c);
  }
  let n = 0x80;
  let i = 0;
  let bias = 72;
  for (let pos = lastDash > 0 ? lastDash + 1 : 0; pos < input.length; ) {
    const oldI = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (pos >= input.length) return null;
      const d = digit(input.charCodeAt(pos));
      pos += 1;
      if (d >= base) return null;
      i += d * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (d < t) break;
      w *= base - t;
      if (i > 0x10ffff * 64) return null;
    }
    bias = adapt(i - oldI, output.length + 1, oldI === 0);
    n += Math.floor(i / (output.length + 1));
    i %= output.length + 1;
    if (n > 0x10ffff) return null;
    output.splice(i, 0, n);
    i += 1;
  }
  return String.fromCodePoint(...output);
}

/** The address as the browser compares it: one form for capitals, trailing dots, invisible marks. */
function plainHost(hostname: string): string {
  return hostname
    .normalize('NFKC')
    .replace(/[\s\S]/gu, (ch) => (isInvisible(ch) ? '' : ch))
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
}

/** What the address looks like to a reader: `xn--` names decoded, look-alike letters folded. */
function lookOf(host: string): string {
  return host
    .split('.')
    .map((label) => (label.startsWith('xn--') ? (decodePunycode(label.slice(4)) ?? label) : label))
    .join('.')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\S]/gu, (ch) => LOOKS_LIKE[ch] ?? ch);
}

function isOrUnder(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * A plain-English reason this build must not run on `hostname`, or null when it may. A demo build
 * also refuses to run inside the desktop app (`inDesktopShell`): "Reset demo" there would wipe a
 * real installation's web view data.
 */
export function hostProblem(
  isDemoBuild: boolean,
  hostname: string,
  inDesktopShell = false,
): string | null {
  if (isDemoBuild && inDesktopShell) {
    return 'This is the DEMO build of DawaTill. It cannot run inside the desktop app.';
  }
  const host = plainHost(hostname);
  const ours = isOrUnder(host, OWN_DOMAIN);
  if (!ours && isOrUnder(lookOf(host), lookOf(OWN_DOMAIN))) {
    return `${host} only looks like ${OWN_DOMAIN}. DawaTill does not run here.`;
  }
  const isDemoHost = isOrUnder(host, DEMO_HOST);
  if (isDemoBuild && ours && !isDemoHost) {
    return `This is the DEMO build of DawaTill. It must never run on ${host}.`;
  }
  if (!isDemoBuild && isDemoHost) {
    return `${host} is for the DEMO build only. This build must not run here.`;
  }
  return null;
}
