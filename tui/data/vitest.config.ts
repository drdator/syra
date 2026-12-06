// Runs the generator of the terminal app's data (write.gen.ts): `npm run tui:data`.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: { environment: 'node', include: ['tui/data/**/*.gen.ts'] },
});
