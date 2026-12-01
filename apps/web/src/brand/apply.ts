import { deriveBrandTokens, type BrandPack } from '@dawa/licensing';

/** The blue the teal gradient runs towards. A pack's primary is mixed with it for the second stop. */
const GRADIENT_BLUE = '#2563eb';

function rgbOf(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = rgbOf(a);
  const [br, bg, bb] = rgbOf(b);
  const ch = (x: number, y: number) =>
    Math.round(x + (y - x) * t)
      .toString(16)
      .padStart(2, '0');
  return `#${ch(ar, br)}${ch(ag, bg)}${ch(ab, bb)}`;
}

const channels = (hex: string): string => rgbOf(hex).join(' ');

/**
 * Everything the design system derives from a brand pack's colours (UI1): the shades from
 * `deriveBrandTokens`, plus the rgb channels the glass tints use and the second gradient stop
 * (the primary drifting towards blue). Pure, so it is unit-tested.
 */
export function designTokensFor(colors: BrandPack['colors']): Record<string, string> {
  const base = deriveBrandTokens(colors);
  const secondary = mixHex(colors.primary, GRADIENT_BLUE, 0.62);
  return {
    ...base,
    '--brand-primary': colors.primary,
    '--brand-primary-rgb': channels(colors.primary),
    '--brand-secondary': secondary,
    '--brand-secondary-rgb': channels(secondary),
    '--brand-accent-rgb': channels(colors.accent),
  };
}

/**
 * Applies the active brand pack as CSS custom properties on :root (PLAN §14.2: runtime theming
 * with design tokens). The Tailwind theme and the design system (ui/ds.css) map onto these, so any
 * build can show any pack's colours without rebuilding.
 */
export function applyBrandTokens(pack: BrandPack, root: HTMLElement = document.documentElement) {
  for (const [name, value] of Object.entries(designTokensFor(pack.colors))) {
    root.style.setProperty(name, value);
  }
  document.title = pack.appName;
}
