import { defineConfig } from 'vitest/config';
import solid from 'vite-plugin-solid';

export default defineConfig({
  plugins: [solid()],
  // Relative base so the built site works from any path on a static host.
  base: './',
  build: {
    target: 'es2022',
  },
  worker: {
    format: 'es',
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // Several suites render seconds of audio per test; with all files running in parallel the
    // default 5 s is too tight on a loaded machine.
    testTimeout: 60_000,
  },
});
