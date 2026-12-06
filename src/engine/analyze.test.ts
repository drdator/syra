import { describe, expect, it } from 'vitest';
import { createEmptySong } from '../model/factory';
import { parseDrums } from '../model/notation';
import { analyzeBars } from './analyze';
import { wasm } from './test/wasm';

describe('analyzeBars', () => {
  it('measures each stretch on its own: what sounds there, how loud, and which instruments', async () => {
    const s = createEmptySong();
    s.tempo = 130;
    s.patterns.drumB[1] = parseDrums('drumB', { bd: 'x...x...x...x...' });
    s.arrangement.length = 4;
    for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord'] as const) s.arrangement.tracks[t] = [-1, -1, -1, -1];
    s.arrangement.tracks.drumB = [1, 1, -1, -1];
    const [kick, silence] = await analyzeBars(s, [{ from: 0, to: 2 }, { from: 2, to: 4 }], wasm);
    expect(kick.seconds).toBeGreaterThan(3.6);
    expect(kick.seconds).toBeLessThan(4);
    expect(kick.devices.drumB).toBeGreaterThan(-20);
    expect(kick.devices.chord).toBe(-Infinity);
    expect(kick.rmsDb).toBeLessThan(kick.peakDb);
    expect(kick.clipped).toBe(false);
    // The second stretch starts at bar 2 even though the kick plays before it.
    expect(silence.devices.drumB).toBe(-Infinity);
    expect(silence.rmsDb).toBeLessThan(-60);
  });
});
