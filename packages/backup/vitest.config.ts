import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Each test opens, fills and restores real SQLite ledgers: 0.3-0.6 s alone. On CI every
    // package's suite runs at once on a 4-CPU runner, about 8x slower, which put the slowest within
    // a hair of vitest's 5 s default (4.8 s measured under the same load). Not a speed budget.
    testTimeout: 30_000,
  },
});
