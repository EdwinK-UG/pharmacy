import { sha256Hex } from './keys.js';
import { canonicalJson } from './canonical.js';

/**
 * A brand pack (PLAN §14.2): look and wording only. It carries NO identity fields. The legal
 * name, premises licence number, address and TIN come from the verified licence, and the
 * licensed profile does too. What the client may change themselves is colours, logo artwork and
 * footer text; the pack's app name and short name are "locked" and hashed into the licence.
 */
export interface BrandPack {
  id: string;
  appName: string;
  shortName: string;
  description: string;
  /** Hex colours; every shade the UI uses is derived from these (`deriveBrandTokens`). */
  colors: { primary: string; accent: string; background: string };
  /** Optional logo as a path inside the build or a data: URI; null shows a text wordmark. */
  logo: string | null;
  receiptFooter: string | null;
  contact: { phone: string | null; email: string | null; website: string | null };
  /** Launch screen (UI default, not a licence matter). */
  homeScreen: 'retail_pos' | 'wholesale_desk';
  separateWholesalePool: boolean;
}

/** The part of the pack the licence pins: renaming the product needs a re-issued licence. */
export function brandPackHash(pack: Pick<BrandPack, 'id' | 'appName' | 'shortName'>): string {
  return `sha256:${sha256Hex(canonicalJson({ id: pack.id, appName: pack.appName, shortName: pack.shortName }))}`;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function rgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function mix(a: string, b: string, t: number): string {
  const [ar, ag, ab] = rgb(a);
  const [br, bg, bb] = rgb(b);
  const ch = (x: number, y: number) =>
    Math.round(x + (y - x) * t)
      .toString(16)
      .padStart(2, '0');
  return `#${ch(ar, br)}${ch(ag, bg)}${ch(ab, bb)}`;
}

/** Relative luminance (WCAG) for choosing readable text on the brand colour. */
function luminance(hex: string): number {
  const lin = rgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/**
 * CSS custom properties for a pack. The web app applies them on `:root`; the Tailwind theme maps
 * its `teal-*` shades onto these, so a pack restyles the whole app without a rebuild.
 */
export function deriveBrandTokens(colors: BrandPack['colors']): Record<string, string> {
  for (const [name, value] of Object.entries(colors)) {
    if (!HEX_COLOR.test(value)) throw new TypeError(`Brand colour ${name} must be #rrggbb`);
  }
  const p = colors.primary;
  return {
    '--brand-primary-50': mix(p, '#ffffff', 0.92),
    '--brand-primary-100': mix(p, '#ffffff', 0.82),
    '--brand-primary-200': mix(p, '#ffffff', 0.62),
    '--brand-primary-700': p,
    '--brand-primary-800': mix(p, '#000000', 0.18),
    '--brand-primary-900': mix(p, '#000000', 0.38),
    '--brand-accent': colors.accent,
    '--brand-surface': colors.background,
    '--brand-on-primary': luminance(p) > 0.4 ? '#0f172a' : '#ffffff',
  };
}

/** Parses a pack file and rejects anything that could smuggle in identity or script content. */
export function parseBrandPack(json: unknown): BrandPack {
  const o = json as Record<string, unknown>;
  const str = (k: string): string => {
    const v = o[k];
    if (typeof v !== 'string' || v.trim() === '') throw new TypeError(`Brand pack: ${k} missing`);
    return v;
  };
  if ('tenant' in o) {
    throw new TypeError('Brand pack must not contain identity fields; they come from the licence');
  }
  const colors = o['colors'] as BrandPack['colors'] | undefined;
  if (!colors) throw new TypeError('Brand pack: colors missing');
  deriveBrandTokens(colors);
  const logo = (o['logo'] ?? null) as string | null;
  if (logo !== null && !/^(data:image\/(png|svg\+xml|jpeg);|\/[\w./-]+$)/.test(logo)) {
    throw new TypeError('Brand pack: logo must be a data:image URI or a local path');
  }
  const contact = (o['contact'] ?? {}) as Partial<BrandPack['contact']>;
  const home = o['homeScreen'];
  return {
    id: str('id'),
    appName: str('appName'),
    shortName: str('shortName'),
    description: str('description'),
    colors,
    logo,
    receiptFooter: (o['receiptFooter'] ?? null) as string | null,
    contact: {
      phone: contact.phone ?? null,
      email: contact.email ?? null,
      website: contact.website ?? null,
    },
    homeScreen: home === 'wholesale_desk' ? 'wholesale_desk' : 'retail_pos',
    separateWholesalePool: o['separateWholesalePool'] === true,
  };
}
