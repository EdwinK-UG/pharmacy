import { deriveBrandTokens, type BrandPack } from '@dawa/licensing';

type RGB = [number, number, number];
const rgb = (hex: string): RGB =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as RGB;
const hex = (values: number[]): string =>
  `#${values.map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}`;
const mix = (a: string, b: string, t: number): string => {
  const target = rgb(b);
  return hex(rgb(a).map((x, i) => x + ((target[i] ?? 0) - x) * t));
};
function luminance(value: string): number {
  const [r, g, b] = rgb(value).map((x) => {
    const s = x / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as RGB;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const l1 = luminance(a),
    l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function adjust(a: string, toward: string, on: string, minimum: number): string {
  // Startup only; 8-bit rounding is included before contrast is measured.
  for (let step = 0; step <= 1000; step++) {
    const candidate = mix(a, toward, step / 1000);
    if (contrast(candidate, on) >= minimum) return candidate;
  }
  return toward;
}

/** Raw identity stays intact. Readable action/text shades are derived separately. */
export function safeBrandTokens(raw: string): Record<string, string> {
  if (!/^#[0-9a-f]{6}$/i.test(raw)) throw new TypeError('Brand must be #rrggbb');
  const b700 = adjust(raw, '#000000', '#ffffff', 6);
  const b800 = adjust(b700, '#000000', '#ffffff', 7.5);
  const b900 = adjust(b800, '#000000', '#ffffff', 10);
  const b200 = adjust(mix(raw, '#ffffff', 0.62), '#ffffff', '#304c3b', 7);
  return {
    '--brand-primary': raw,
    '--brand-primary-rgb': rgb(raw).join(' '),
    '--brand-primary-50': mix(raw, '#ffffff', 0.94),
    '--brand-primary-100': mix(raw, '#ffffff', 0.86),
    '--brand-primary-200': b200,
    '--brand-primary-700': b700,
    '--brand-primary-800': b800,
    '--brand-primary-900': b900,
    '--brand-secondary': b800,
    '--brand-secondary-rgb': rgb(b800).join(' '),
    '--brand-selected-dark': mix(raw, '#14281e', 0.9),
    '--brand-on-primary': '#ffffff',
  };
}

/** Everything the design system derives from a brand pack's colours (pure, unit-tested). */
export function designTokensFor(colors: BrandPack['colors']): Record<string, string> {
  const base = deriveBrandTokens(colors); // Retains existing validation and accent/background tokens.
  return {
    ...base,
    ...safeBrandTokens(colors.primary), // Must follow base so safe shades win.
    '--brand-accent-rgb': rgb(colors.accent).join(' '),
  };
}
/**
 * Applies the active brand pack as CSS custom properties on :root (PLAN §14.2: runtime theming
 * with design tokens). The Tailwind theme and ui/ds.css map onto these, so any build can show any
 * pack's colours without rebuilding.
 */
export function applyBrandTokens(pack: BrandPack, root: HTMLElement = document.documentElement) {
  for (const [name, value] of Object.entries(designTokensFor(pack.colors)))
    root.style.setProperty(name, value);
  document.title = pack.appName;
  const icon = document.getElementById('dawa-favicon');
  if (icon instanceof HTMLLinkElement) icon.href = brandFaviconHref(pack.colors.primary);
}

/**
 * The browser-tab icon in the brand's colour: the same cross as public/favicon.svg, as a data URI
 * (no network). A colour that is not plain #rrggbb falls back to the shipped icon.
 */
export function brandFaviconHref(primary: string): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(primary)) return '/favicon.svg';
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
    `<rect width="64" height="64" rx="16" fill="${primary}"/>` +
    '<path d="M26 14h12v12h12v12H38v12H26V38H14V26h12z" fill="#fff"/></svg>';
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
