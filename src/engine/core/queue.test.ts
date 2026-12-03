import { describe, expect, it } from 'vitest';
import { paramIndex } from '../../model/params';
import { drain, render, setup, song } from '../test/harness';
import type { Song } from '../../model/types';
import { QUEUE_LEAD_SECONDS } from './SynthCore';

const M = 0.7; // master gain at master.level 0.75
const STEP = 6000; // frames per step at 120 bpm, 48 kHz
const LEAD = Math.round(QUEUE_LEAD_SECONDS * 48000);

/** drumA outputs a constant 1 hard left, drumB a constant 0.5 hard right, so L and R show their faders. */
function rig(edit: (s: Song) => void = () => {}) {
  const sg = song(120);
  sg.params['drumA.pan'] = 0;
  sg.params['drumB.pan'] = 1;
  edit(sg);
  const s = setup(sg);
  s.rig.kits[0].dc = 1;
  s.rig.kits[1].dc = 0.5;
  return s;
}

/** First frame at which the signal has left `from` (the frame a fader started to move). */
function leaves(x: Float32Array, from: number): number {
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - from) > 1e-7) return i;
  return -1;
}

describe('queued params', () => {
  it('wait for the end of the pattern and have the fader closed when it starts over', () => {
    const s = rig();
    s.core.play();
    render(s, 1000);
    s.core.queueParam('drumA.mute', 1);
    expect(s.core.params[paramIndex('drumA.mute')]).toBe(0);
    const { L, R } = render(s, 17 * STEP - 1000);
    const at = (frame: number) => L[frame - 1000];
    expect(leaves(L, M) + 1000).toBe(16 * STEP - LEAD);
    expect(at(16 * STEP - LEAD - 1)).toBeCloseTo(M, 6);
    expect(at(16 * STEP)).toBeLessThan(M * 0.01); // the downbeat of the next round
    expect(at(17 * STEP - 1)).toBeCloseTo(0, 9);
    expect(leaves(R, M * 0.5)).toBe(-1); // drumB is untouched
    expect(s.applied).toEqual([['drumA.mute', 1]]);
    expect(s.core.params[paramIndex('drumA.mute')]).toBe(1);
  });

  it('an unmute has the fader open on the downbeat', () => {
    const s = rig((sg) => (sg.params['drumA.mute'] = 1));
    s.core.play();
    render(s, 1000);
    s.core.queueParam('drumA.mute', 0);
    const { L } = render(s, 16 * STEP + 1 - 1000);
    expect(leaves(L, 0) + 1000).toBe(16 * STEP - LEAD);
    expect(L[16 * STEP - 1000]).toBeGreaterThan(M * 0.99);
  });

  it('each device waits for its own pattern, whatever its length; shuffled steps included', () => {
    const s = rig((sg) => {
      sg.shuffle = 0.6;
      sg.patterns.drumA[0].length = 5;
      sg.patterns.drumB[0].length = 12;
    });
    s.core.play();
    render(s, 1000);
    s.core.queueParam('drumA.mute', 1);
    s.core.queueParam('drumB.mute', 1);
    const { L, R } = render(s, 13 * STEP);
    // Step 5 is an odd step: shuffle delays it by 0.6 * STEP / 3.
    expect(leaves(L, M) + 1000).toBe(5 * STEP + 0.6 * STEP / 3 - LEAD);
    expect(leaves(R, M * 0.5) + 1000).toBe(12 * STEP - LEAD);
    expect(s.applied).toEqual([['drumA.mute', 1], ['drumB.mute', 1]]);
  });

  it('a queued solo waits for the pattern of the device that is soloed', () => {
    const s = rig((sg) => (sg.patterns.drumA[0].length = 4));
    s.core.play();
    render(s, 1000);
    s.core.queueParam('drumA.solo', 1);
    const { L, R } = render(s, 5 * STEP);
    expect(leaves(R, M * 0.5) + 1000).toBe(4 * STEP - LEAD);
    expect(R[4 * STEP - 1000]).toBeLessThan(M * 0.5 * 0.01);
    expect(leaves(L, M)).toBe(-1);
  });

  it('a pattern that is replaced at the bar line has ended there too', () => {
    const s = rig((sg) => (sg.patterns.drumA[0].length = 12));
    s.core.play();
    render(s, 12 * STEP + 1000); // past the wrap at step 12
    s.core.selectPattern('drumA', 1);
    s.core.queueParam('drumA.mute', 1);
    const start = 12 * STEP + 1000;
    const { L } = render(s, 6 * STEP);
    expect(leaves(L, M) + start).toBe(16 * STEP - LEAD); // not step 24, where pattern 1 would have wrapped
  });

  it('song mode: the pattern starts over inside the bar and at every bar line', () => {
    const s = rig((sg) => {
      sg.patterns.drumA[0].length = 6;
      sg.arrangement.length = 4;
      for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf'] as const) sg.arrangement.tracks[t] = [0, 0, 0, 0];
      sg.arrangement.loop = { enabled: false, start: 0, end: 4 };
    });
    s.core.setMode('song');
    s.core.play(0);
    render(s, 1000);
    s.core.queueParam('drumA.mute', 1);
    let out = render(s, 7 * STEP);
    expect(leaves(out.L, M) + 1000).toBe(6 * STEP - LEAD);
    // Unmute after step 12: the next start is the bar line at 16, not step 18.
    const start = 13 * STEP;
    render(s, start - (1000 + 7 * STEP));
    s.core.queueParam('drumA.mute', 0);
    out = render(s, 6 * STEP);
    expect(leaves(out.L, 0) + start).toBe(16 * STEP - LEAD);
    // drumB (16 steps) queued in bar 1 waits for bar 2.
    s.core.queueParam('drumB.mute', 1);
    out = render(s, 14 * STEP);
    expect(leaves(out.R, M * 0.5) + start + 6 * STEP).toBe(32 * STEP - LEAD);
  });

  it('inside the lead window, and when stopped, the change is made at once', () => {
    const s = rig();
    s.core.queueParam('drumA.mute', 1); // stopped
    drain(s);
    expect(s.applied).toEqual([['drumA.mute', 1]]);
    expect(render(s, 4800).L[4799]).toBeCloseTo(0, 5);
    s.core.setParam('drumA.mute', 0);
    s.core.play();
    render(s, 16 * STEP - 100);
    s.core.queueParam('drumA.mute', 1);
    const { L } = render(s, 200);
    expect(leaves(L, M)).toBe(0);
    expect(s.applied).toEqual([['drumA.mute', 1], ['drumA.mute', 1]]);
  });

  it('setParam and loadSong drop a waiting change; the last queued value counts', () => {
    const s = rig();
    s.core.play();
    render(s, 1000);
    s.core.queueParam('drumA.mute', 1);
    s.core.queueParam('drumB.mute', 1);
    s.core.queueParam('drumB.mute', 0);
    s.core.setParam('drumA.mute', 0);
    const { L, R } = render(s, 17 * STEP);
    expect(leaves(L, M)).toBe(-1);
    expect(leaves(R, M * 0.5)).toBe(-1);
    expect(s.applied).toEqual([['drumB.mute', 0]]);

    s.core.queueParam('drumA.mute', 1);
    const sg = song(120);
    sg.params['drumA.pan'] = 0;
    sg.params['drumB.pan'] = 1;
    s.core.loadSong(sg);
    expect(leaves(render(s, 17 * STEP).L, M)).toBe(-1);
    expect(s.applied).toHaveLength(1);
  });

  it('stopping applies everything that still waits', () => {
    const s = rig();
    s.core.play();
    render(s, 1000);
    s.core.queueParam('drumA.mute', 1);
    s.core.queueParam('drumB.solo', 1);
    s.core.stop();
    drain(s);
    expect(s.applied).toEqual([['drumA.mute', 1], ['drumB.solo', 1]]);
    const { L, R } = render(s, 4800);
    expect(L[4799]).toBeCloseTo(0, 5);
    expect(R[4799]).toBeCloseTo(M * 0.5, 5);
  });

  it('params of no track wait for the next bar', () => {
    const s = rig();
    s.core.play();
    render(s, 1000);
    s.core.queueParam('master.level', 0);
    const { L } = render(s, 17 * STEP);
    expect(leaves(L, M) + 1000).toBe(16 * STEP - LEAD);
    expect(s.applied).toEqual([['master.level', 0]]);
  });

  it('bad input is ignored', () => {
    const s = rig();
    s.core.play();
    s.core.queueParam('nope.mute' as never, 1);
    s.core.queueParam(-1, 1);
    s.core.queueParam('drumA.mute', 'x' as never);
    render(s, 17 * STEP);
    expect(s.applied).toEqual([]);
  });
});
