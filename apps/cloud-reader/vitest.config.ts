import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Many tests run whole sync rounds (signing, sealing, several tills): 0.1-0.5 s alone. On CI
    // every package's suite runs at once on a 4-CPU runner, about 8x slower, which put the slowest
    // near vitest's 5 s default. Not a speed budget.
    testTimeout: 30_000,
  },
});
