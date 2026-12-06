import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildTuiData } from '../../tui/data/build';
import { createDemoSong, DEMO_SONGS } from './demo';
import { normalizeSong } from './serialize';

// The terminal app (tui/) is built with data written from this model: see tui/data/build.ts.
describe("the terminal app's data", () => {
  const files = buildTuiData();

  it('is up to date (run `npm run tui:data` after changing a control, a preset or a demo song)', () => {
    for (const [name, text] of Object.entries(files)) {
      const path = fileURLToPath(new URL(`../../tui/data/${name}`, import.meta.url));
      expect(existsSync(path), `tui/data/${name} is missing`).toBe(true);
      expect(readFileSync(path, 'utf8') === text, `tui/data/${name} is out of date`).toBe(true);
    }
  });

  it('holds every demo song as a song file', () => {
    for (const d of DEMO_SONGS) {
      expect(normalizeSong(JSON.parse(files[`demo-${d.id}.json`]))).toEqual(createDemoSong(d.id));
    }
  });
});
