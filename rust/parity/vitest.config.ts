// Runs the reference generators (rust/parity/*.ref.ts): each "test" renders with the TypeScript
// engine and writes the result to rust/parity/out for the Rust parity tests.
//   npx vitest run --config rust/parity/vitest.config.ts            (all)
//   npx vitest run --config rust/parity/vitest.config.ts bass.ref   (one)
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    environment: 'node',
    include: ['rust/parity/**/*.ref.ts'],
    testTimeout: 300_000,
  },
});
