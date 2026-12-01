export const DEFAULT_PRODUCTION_BRANCH: string;
export const DEFAULT_STAGING_BRANCH: string;
export const ENV_NAMES: readonly string[];
export function parseKeyList(text: string | undefined): string[];
export interface BuildEnv {
  name: 'production' | 'staging' | 'preview';
  testMode: boolean;
  onCloudflare: boolean;
  branch: string | null;
  commit: string | null;
  licenceKeys: string[];
  label: string | null;
  warnings: string[];
}
export function isPagesBuild(env: Record<string, string | undefined>): boolean;
export function resolveBuildEnv(env: Record<string, string | undefined>): BuildEnv;
