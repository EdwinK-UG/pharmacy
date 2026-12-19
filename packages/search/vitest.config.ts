import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The 20k-product timing test runs 360 searches: about 0.3 s alone, 2.4 s measured on CI while
    // other packages' suites shared the 4-CPU runner, half of vitest's 5 s default. A run-time limit
    // only, as for backup and cloud-reader: the 50 ms search budget it asserts is unchanged.
    testTimeout: 30_000,
  },
});
