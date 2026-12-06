// Runs the scenario generators (rust/scenarios/*.gen.ts): each "test" writes scenarios to
// rust/scenarios/out for the engine's tests in rust/tests. See rust/TESTING.md.
//   npx vitest run --config rust/scenarios/vitest.config.ts            (all)
//   npx vitest run --config rust/scenarios/vitest.config.ts bass.gen   (one)
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    environment: 'node',
    include: ['rust/scenarios/**/*.gen.ts'],
    testTimeout: 300_000,
  },
});
