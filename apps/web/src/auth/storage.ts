import type { HashCosts } from '@dawa/core';

/**
 * Production hashing cost comes from the core defaults. E2E builds (VITE_ENABLE_SPIKES) may set
 * `window.__DAWA_TEST_HASH_COSTS__` to a cheap cost so browser tests do not spend seconds in
 * scrypt. The stored hash records its own cost, so verification needs no such switch.
 */
export function hashCosts(): HashCosts | undefined {
  if (!__DAWA_ENABLE_SPIKES__) return undefined;
  return (window as unknown as { __DAWA_TEST_HASH_COSTS__?: HashCosts }).__DAWA_TEST_HASH_COSTS__;
}
