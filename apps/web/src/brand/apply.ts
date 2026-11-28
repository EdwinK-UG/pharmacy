import { deriveBrandTokens, type BrandPack } from '@dawa/licensing';

/**
 * Applies the active brand pack as CSS custom properties on :root (PLAN §14.2: runtime theming
 * with design tokens). The Tailwind theme maps its colours onto these (index.css), so any build
 * can show any pack's colours without rebuilding.
 */
export function applyBrandTokens(pack: BrandPack, root: HTMLElement = document.documentElement) {
  const tokens = deriveBrandTokens(pack.colors);
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
  root.style.setProperty('--brand-primary', pack.colors.primary);
  document.title = pack.appName;
}
