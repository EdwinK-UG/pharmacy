import type { BrandConfig } from '@dawa/licensing';

declare global {
  const __DAWA_BRAND__: BrandConfig;
  const __DAWA_ENABLE_SPIKES__: boolean;
}
