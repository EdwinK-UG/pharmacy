export interface BrandIdentity {
  channel: string;
  appName: string;
  shortName: string;
  overridden: boolean;
}

export const PRIVATE_IDENTITY_BRANDS: ReadonlySet<string>;

export function assertAppName(name: string, what?: string): string;

export function resolveBrandIdentity(input: {
  brandName: string;
  pack: { appName: string; shortName: string };
  env?: Record<string, string | undefined>;
}): BrandIdentity;

export function applyIdentity<T extends { appName: string; shortName: string }>(
  pack: T,
  identity: BrandIdentity,
): T;
