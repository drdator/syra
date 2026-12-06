// Writes tui/data/*.json (see build.ts): `npm run tui:data`.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { buildTuiData } from './build';

it('writes the terminal app’s data', () => {
  const files = buildTuiData();
  for (const [name, text] of Object.entries(files)) writeFileSync(fileURLToPath(new URL(name, import.meta.url)), text);
  expect(Object.keys(files).length).toBeGreaterThan(2);
});
