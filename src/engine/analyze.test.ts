import { describe, expect, it } from 'vitest';
import { DEMO_SONGS } from '../model/demo';
import { createEmptySong } from '../model/factory';
import { parseDrums } from '../model/notation';
import { PARAM_IDS } from '../model/params';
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
    expect(kick.overloaded).toBe(false);
    // The second stretch starts at bar 2 even though the kick plays before it.
    expect(silence.devices.drumB).toBe(-Infinity);
    expect(silence.rmsDb).toBeLessThan(-60);
  });

  it('tells a mix the master limiter has to squash from one it lets through', async () => {
    const song = DEMO_SONGS[1].create();
    const hot = DEMO_SONGS[1].create();
    hot.automation = hot.automation.filter((e) => !e.p.endsWith('.level'));
    for (const id of PARAM_IDS) if (id.endsWith('.level')) hot.params[id] = 1;
    const [[asIs], [turnedUp]] = [await analyzeBars(song, [{ from: 8, to: 12 }], wasm), await analyzeBars(hot, [{ from: 8, to: 12 }], wasm)];
    // The output says nothing: the limiter holds both under its ceiling.
    expect(asIs.peakDb).toBeLessThan(0);
    expect(turnedUp.peakDb).toBeLessThan(0);
    // What goes into it does.
    expect(asIs.limiterOverDb).toBeLessThan(4);
    expect(asIs.limitedPercent).toBeLessThan(0.2);
    expect(asIs.overloaded).toBe(false);
    expect(turnedUp.limiterOverDb).toBeGreaterThan(6);
    expect(turnedUp.limitedPercent).toBeGreaterThan(0.5);
    expect(turnedUp.overloaded).toBe(true);
    // Silence is not over anything.
    const [quiet] = await analyzeBars(createEmptySong(), [{ from: 0, to: 1 }], wasm);
    expect(quiet).toMatchObject({ limiterOverDb: 0, limitedPercent: 0, overloaded: false });
  });
});
