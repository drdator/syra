import { describe, expect, it } from 'vitest';
import { RAMP_RESOLUTION } from '../../model/automation';
import { emptyDrumPattern } from '../../model/factory';
import type { AutomationEvent } from '../../model/types';
import { bass, drum, frames, pcf, render, setup, song } from '../test/harness';

const S = 6000; // 120 bpm at 48 kHz

function noteCalls(s: ReturnType<typeof setup>, dev = 'bass1') {
  return s.rig.log
    .find(dev)
    .filter((c) => c.call === 'noteOn' || c.call === 'noteOff')
    .map((c) => (c.call === 'noteOn' ? [c.frame, 'on', ...c.args] : [c.frame, 'off']));
}

describe('bass gates', () => {
  it('gate length, slide ties, rests and slide into a rest', () => {
    const sg = song(120);
    bass(sg, 'bass1', 0, {
      0: { note: 0 },
      1: { note: 2, slide: true },
      2: { note: 4, accent: true }, // tied from step 1
      // 3: rest
      4: { note: 5, oct: -1, slide: true },
      // 5: rest: slide into a rest closes the gate at the step start
      7: { note: 12, oct: 1, slide: true },
      8: { note: 7, slide: true },
      9: { note: 7 },
    });
    const s = setup(sg);
    s.core.play();
    render(s, S * 11, 128);
    expect(noteCalls(s)).toEqual([
      [0, 'on', 36, false, false],
      [S / 2, 'off'],
      [S, 'on', 38, false, false],
      // no gate-off between step 1 and 2
      [2 * S, 'on', 40, true, true],
      [2 * S + S / 2, 'off'],
      [4 * S, 'on', 29, false, false],
      [5 * S, 'off'],
      [7 * S, 'on', 60, false, false],
      [8 * S, 'on', 43, false, true],
      [9 * S, 'on', 43, false, true],
      [9 * S + S / 2, 'off'],
    ]);
  });

  it('slide on the last step ties into the first step of the next loop', () => {
    const sg = song(120);
    bass(sg, 'bass1', 0, { 0: {}, 3: { slide: true } }, 4);
    const s = setup(sg);
    s.core.play();
    render(s, S * 5 + 10, 128);
    expect(noteCalls(s)).toEqual([
      [0, 'on', 36, false, false],
      [S / 2, 'off'],
      [3 * S, 'on', 36, false, false],
      [4 * S, 'on', 36, false, true],
      [4 * S + S / 2, 'off'],
    ]);
  });

  it('pattern length < 16: pattern mode uses globalStep % length', () => {
    const sg = song(120);
    bass(sg, 'bass1', 0, { 0: {} }, 3);
    const s = setup(sg);
    s.core.play();
    render(s, S * 22, 128);
    expect(frames(s, 'bass1', 'noteOn')).toEqual([0, 3, 6, 9, 12, 15, 18, 21].map((k) => k * S));
  });

  it('pattern length < 16: song mode uses stepInBar % length', () => {
    const sg = song(120);
    bass(sg, 'bass1', 0, { 0: {} }, 3);
    drum(sg, 'drumA', 0, 0, [0]).length = 5;
    pcf(sg, 0, [0]).length = 6;
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, S * 22, 128);
    expect(frames(s, 'bass1', 'noteOn')).toEqual([0, 3, 6, 9, 12, 15, 16, 19].map((k) => k * S));
    expect(frames(s, 'drumA', 'trigger')).toEqual([0, 5, 10, 15, 16, 21].map((k) => k * S));
    expect(frames(s, 'pcf', 'trigger')).toEqual([0, 6, 12, 16].map((k) => k * S));
  });
});

describe('drums and pcf', () => {
  it('hit 1 = trigger(v, false), hit 2 = trigger(v, true)', () => {
    const sg = song(120);
    drum(sg, 'drumA', 0, 0, [0, 8]);
    drum(sg, 'drumA', 0, 3, [4], 2);
    drum(sg, 'drumB', 0, 10, [2], 2);
    drum(sg, 'drumB', 0, 6, [2], 1);
    const s = setup(sg);
    s.core.play();
    render(s, S * 16, 128);
    const calls = (u: string) => s.rig.log.find(u, 'trigger').map((c) => [c.frame, ...c.args]);
    expect(calls('drumA')).toEqual([
      [0, 0, false],
      [4 * S, 3, true],
      [8 * S, 0, false],
    ]);
    expect(calls('drumB')).toEqual([
      [2 * S, 6, false],
      [2 * S, 10, true],
    ]);
  });

  it('pcf steps fire patternFilter.trigger() even when the filter is not routed', () => {
    const sg = song(120);
    pcf(sg, 0, [0, 5, 15]);
    const s = setup(sg);
    expect(s.core.params[0]).toBeDefined();
    s.core.play();
    render(s, S * 20, 128);
    expect(frames(s, 'pcf', 'trigger')).toEqual([0, 5 * S, 15 * S, 16 * S]);
  });
});

describe('pattern mode', () => {
  function twoPatterns() {
    const sg = song(120);
    drum(sg, 'drumA', 0, 0, [0, 4, 8, 12]);
    drum(sg, 'drumA', 1, 1, [0, 4, 8, 12]);
    return sg;
  }

  it('selection while playing switches at the next bar boundary; active lags selection', () => {
    const s = setup(twoPatterns());
    s.core.play();
    render(s, S * 5 + 100, 128);
    s.core.selectPattern('drumA', 1);
    expect(s.core.active[2]).toBe(0);
    render(s, S * 14, 128);
    const t = s.rig.log.find('drumA', 'trigger').map((c) => [c.frame / S, c.args[0]]);
    expect(t).toEqual([
      [0, 0],
      [4, 0],
      [8, 0],
      [12, 0],
      [16, 1],
    ]);
    const act = s.positions.map((p) => p.active[2]);
    expect(act.slice(0, 16).every((a) => a === 0)).toBe(true);
    expect(act[16]).toBe(1);
    expect(s.positions[16].step).toBe(16);
    expect(s.positions[16].mode).toBe(0);
  });

  it('selection while stopped is immediate', () => {
    const s = setup(twoPatterns());
    s.core.selectPattern('drumA', 1);
    expect(s.core.active[2]).toBe(1);
    s.core.play();
    render(s, 10, 128);
    expect(s.rig.log.find('drumA', 'trigger').map((c) => c.args[0])).toEqual([1]);
    expect(s.positions[0].active).toEqual([0, 0, 1, 0, 0, 0]);
  });

  it('stop reports a final position and selection becomes active', () => {
    const s = setup(twoPatterns());
    s.core.play();
    render(s, S * 3 + 5, 128);
    s.core.selectPattern('drumA', 1);
    s.core.stop();
    const last = s.core.positions.shift()!;
    expect(last.playing).toBe(false);
    expect(last.step).toBe(3);
    expect(Array.from(last.active)).toEqual([0, 0, 1, 0, 0, 0]);
  });

  it('ignores automation', () => {
    const sg = song(120);
    sg.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.1 },
      { t: 2, p: 'bass1.cutoff', v: 0.9 },
    ];
    const s = setup(sg);
    s.core.play();
    render(s, S * 20, 128);
    expect(s.rig.log.find('bass1', 'setParam')).toEqual([]);
  });
});

describe('song mode', () => {
  function arrSong() {
    const sg = song(120);
    drum(sg, 'drumA', 0, 0, [0]);
    drum(sg, 'drumA', 1, 1, [0]);
    sg.arrangement.length = 4;
    for (const t of ['bass1', 'bass2', 'drumB', 'pcf'] as const) sg.arrangement.tracks[t] = [0, 0, 0, 0];
    sg.arrangement.tracks.drumA = [0, 1, -1, 0];
    sg.arrangement.loop = { enabled: false, start: 0, end: 4 };
    return sg;
  }
  const BAR = 16 * S;

  it('looks up the arrangement per bar, -1 is silence, stops at the end with a final position', () => {
    const s = setup(arrSong());
    s.core.setMode('song');
    s.core.play();
    render(s, BAR * 5, 128);
    expect(s.rig.log.find('drumA', 'trigger').map((c) => [c.frame, c.args[0]])).toEqual([
      [0, 0],
      [BAR, 1],
      [3 * BAR, 0],
    ]);
    const pos = s.positions;
    expect(pos.length).toBe(65);
    expect(pos[16].active[2]).toBe(1);
    expect(pos[32].active[2]).toBe(-1);
    expect(Math.floor(pos[32].step / 16)).toBe(2);
    const last = pos[64];
    expect(last).toEqual({ frame: 4 * BAR, playing: false, mode: 1, step: 63, tempo: 120, trimmed: 0, active: [0, 0, 0, 0, 0, 0] });
    expect(s.core.playing).toBe(false);
  });

  it('loop jumps back to loop.start at the end of bar loop.end - 1', () => {
    const sg = arrSong();
    sg.arrangement.loop = { enabled: true, start: 1, end: 3 };
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, BAR * 6, 128);
    const at = (frame: number) => s.positions.find((p) => p.frame === frame)!;
    expect(at(3 * BAR - S).step).toBe(47);
    expect(at(3 * BAR).step).toBe(16);
    expect(at(5 * BAR).step).toBe(16);
    expect(s.core.playing).toBe(true);
    expect(s.rig.log.find('drumA', 'trigger').map((c) => c.frame)).toEqual([0, BAR, 3 * BAR, 5 * BAR]);
  });

  it('play(fromBar) starts at that bar; starting at loop.end plays on past the loop', () => {
    const sg = arrSong();
    sg.arrangement.loop = { enabled: true, start: 0, end: 3 };
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play(3);
    render(s, BAR * 2, 128);
    expect(s.positions[0]).toMatchObject({ frame: 0, step: 48, playing: true });
    expect(s.positions.at(-1)).toMatchObject({ frame: BAR, step: 63, playing: false });
    s.positions.length = 0;
    s.core.play(1);
    render(s, 10, 128);
    expect(s.positions[0].step).toBe(16);
    expect(s.positions[0].active[2]).toBe(1);
  });

  it('arrangement edits while playing take effect from the next step', () => {
    const s = setup(arrSong());
    s.core.setMode('song');
    s.core.play();
    render(s, BAR - 100, 128);
    const sg = arrSong();
    sg.arrangement.tracks.drumA = [0, -1, 1, 0];
    s.core.setArrangement(sg.arrangement);
    render(s, BAR * 2, 128);
    expect(s.rig.log.find('drumA', 'trigger').map((c) => [c.frame, c.args[0]])).toEqual([
      [0, 0],
      [2 * BAR, 1],
    ]);
  });

  it('pattern edits while playing take effect from the next step', () => {
    const s = setup(song(120));
    s.core.play();
    render(s, S * 2 + 1, 128);
    const p = emptyDrumPattern('drumA');
    p.rows[0][2] = 1; // already passed
    p.rows[0][3] = 1;
    s.core.setPattern('drumA', 0, p);
    render(s, S * 2, 128);
    expect(frames(s, 'drumA', 'trigger')).toEqual([3 * S]);
  });
});

/**
 * Automation whose knobs hold each value until the next (as jumps: a point with the old value
 * at the same time), so these tests see when events land, not ramps.
 */
function held(events: AutomationEvent[]): AutomationEvent[] {
  const out: AutomationEvent[] = [];
  const last = new Map<string, number>();
  for (const e of events) {
    const prev = last.get(e.p);
    if (prev !== undefined && prev !== e.v) out.push({ t: e.t, p: e.p, v: prev });
    out.push(e);
    last.set(e.p, e.v);
  }
  return out;
}

/** setParam calls as [frame, value], leaving out ones that repeat the value before them. */
function changes(calls: { frame: number; args: unknown[] }[]): [number, unknown][] {
  const out: [number, unknown][] = [];
  for (const c of calls) if (out.length === 0 || out[out.length - 1][1] !== c.args[1]) out.push([c.frame, c.args[1]]);
  return out;
}

describe('automation (song mode)', () => {
  function autoSong() {
    const sg = song(120);
    sg.arrangement.length = 4;
    sg.automation = held([
      { t: 0, p: 'bass1.cutoff', v: 0.1 },
      { t: 0, p: 'delay.feedback', v: 0.2 },
      { t: 4, p: 'bass1.cutoff', v: 0.5 },
      { t: 6.5, p: 'bass1.cutoff', v: 0.9 },
      { t: 20, p: 'bass1.cutoff', v: 0.3 },
      { t: 33.25, p: 'delay.feedback', v: 0.6 },
    ]);
    return sg;
  }
  const cutoff = (s: ReturnType<typeof setup>) => changes(s.rig.log.find('bass1', 'setParam').filter((c) => c.args[0] === 'cutoff'));

  it('applies events at their time (fractional t inside a step)', () => {
    const s = setup(autoSong());
    s.core.setMode('song');
    s.core.play(0);
    render(s, 16 * S * 3, 128);
    expect(cutoff(s)).toEqual([
      [0, 0.1],
      [4 * S, 0.5],
      [6.5 * S, 0.9],
      [20 * S, 0.3],
    ]);
    expect(changes(s.rig.log.find('delay', 'setParam'))).toEqual([
      [0, 0.2],
      [33.25 * S, 0.6],
    ]);
  });

  it('fractional events follow the grid under shuffle and tempo', () => {
    const sg = autoSong();
    sg.shuffle = 1;
    const s = setup(sg, 44100);
    s.core.setMode('song');
    s.core.play(0);
    const S2 = (44100 * 60) / 120 / 4;
    render(s, Math.ceil(S2 * 8), 100);
    expect(cutoff(s).map((c) => c[0])).toEqual([0, Math.ceil(4 * S2), Math.ceil(6.5 * S2)]);
  });

  it('chases on play(fromBar): last event at or before the start time', () => {
    const s = setup(autoSong());
    s.core.setMode('song');
    s.core.play(1); // song time 16: cutoff 0.9 (t=6.5), feedback 0.2
    render(s, 16 * S, 128);
    expect(cutoff(s)).toEqual([
      [0, 0.9],
      [4 * S, 0.3],
    ]);
    expect(changes(s.rig.log.find('delay', 'setParam'))).toEqual([[0, 0.2]]);
  });

  it('chases on every loop jump', () => {
    const sg = autoSong();
    sg.arrangement.loop = { enabled: true, start: 1, end: 3 };
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play(0);
    render(s, 16 * S * 5 + 10, 128);
    const fb = changes(s.rig.log.find('delay', 'setParam')).map(([f, v]) => [f / S, v]);
    // bar 2 sets feedback 0.6 at 33.25; the jump at 48 back to bar 1 (t=16) chases it to 0.2.
    expect(fb).toEqual([
      [0, 0.2],
      [33.25, 0.6],
      [48, 0.2],
      [65.25, 0.6],
      [80, 0.2],
    ]);
    const c = cutoff(s).map(([f, v]) => [(f as number) / S, v]);
    expect(c).toEqual([
      [0, 0.1],
      [4, 0.5],
      [6.5, 0.9],
      [20, 0.3],
      [48, 0.9], // chase at t=16
      [52, 0.3],
      [80, 0.9],
    ]);
  });

  it('setParam overrides an automated param until its next event', () => {
    const s = setup(autoSong());
    s.core.setMode('song');
    s.core.play(0);
    render(s, 2 * S, 128);
    s.core.setParam('bass1.cutoff', 0.77);
    render(s, 3 * S, 128);
    // The jump at step 4 arrives with the curve's value, then leaves with the new one.
    expect(cutoff(s)).toEqual([
      [0, 0.1],
      [2 * S, 0.77],
      [4 * S, 0.1],
      [4 * S, 0.5],
    ]);
  });

  it('latchParam keeps an automated param where it is put: its events and loop jumps pass it by', () => {
    const sg = autoSong();
    sg.arrangement.loop = { enabled: true, start: 1, end: 3 };
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play(0);
    render(s, 2 * S, 128);
    s.core.latchParam('bass1.cutoff', 0.77);
    render(s, 16 * S * 5, 128);
    expect(cutoff(s)).toEqual([
      [0, 0.1],
      [2 * S, 0.77],
    ]);
    // The params nobody holds still follow their automation, loop jumps included.
    expect(changes(s.rig.log.find('delay', 'setParam')).map(([f, v]) => [f / S, v])).toEqual([
      [0, 0.2],
      [33.25, 0.6],
      [48, 0.2],
      [65.25, 0.6],
      [80, 0.2],
    ]);
  });

  it('releaseLatches hands a latched param back to its automation from its next event; stop releases too', () => {
    const s = setup(autoSong());
    s.core.setMode('song');
    s.core.play(0);
    render(s, 2 * S, 128);
    s.core.latchParam('bass1.cutoff', 0.77);
    render(s, 3 * S, 128);
    s.core.releaseLatches();
    render(s, 2 * S, 128);
    expect(cutoff(s)).toEqual([
      [0, 0.1],
      [2 * S, 0.77],
      [6.5 * S, 0.5],
      [6.5 * S, 0.9],
    ]);

    // Stopped, the latch is gone: playing again chases the knob back onto its automation.
    s.core.latchParam('bass1.cutoff', 0.33);
    s.core.stop();
    const before = cutoff(s).length;
    s.core.play(0);
    render(s, S, 128);
    expect(cutoff(s).slice(before).map(([, v]) => v)).toEqual([0.1]);
  });

  it('setAutomation while playing continues from the current step without chasing', () => {
    const s = setup(autoSong());
    s.core.setMode('song');
    s.core.play(0);
    render(s, 5 * S + 7, 128);
    s.core.setAutomation(
      held([
        { t: 0, p: 'bass1.cutoff', v: 0.1 },
        { t: 0, p: 'delay.feedback', v: 0.2 },
        { t: 4, p: 'bass1.cutoff', v: 0.5 },
        { t: 7, p: 'bass1.cutoff', v: 0.4 },
        { t: 20, p: 'bass1.cutoff', v: 0.3 },
        { t: 33.25, p: 'delay.feedback', v: 0.6 },
      ]),
    );
    render(s, 3 * S, 128);
    expect(cutoff(s)).toEqual([
      [0, 0.1],
      [4 * S, 0.5],
      [7 * S, 0.4],
    ]);
  });
});

describe('automation ramps (song mode)', () => {
  function rampSong() {
    const sg = song(120);
    sg.arrangement.length = 4;
    sg.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.1 },
      { t: 0, p: 'bass1.wave', v: 0 },
      { t: 4, p: 'bass1.cutoff', v: 0.5 },
      { t: 4, p: 'bass1.wave', v: 1 },
      { t: 8, p: 'bass1.cutoff', v: 0.5 },
      { t: 8, p: 'bass1.cutoff', v: 0.2 },
    ];
    return sg;
  }
  const calls = (s: ReturnType<typeof setup>, name: string) =>
    s.rig.log.find('bass1', 'setParam').filter((c) => c.args[0] === name).map((c) => [c.frame / S, c.args[1] as number]);

  it('a knob glides from point to point in steps of RAMP_RESOLUTION; a switch and a jump change at once', () => {
    const s = setup(rampSong());
    s.core.setMode('song');
    s.core.play(0);
    render(s, 12 * S, 128);
    const c = calls(s, 'cutoff');
    const n = 4 / RAMP_RESOLUTION;
    expect(c.slice(0, n + 1).map(([t]) => t)).toEqual(Array.from({ length: n + 1 }, (_, k) => k * RAMP_RESOLUTION));
    for (const [t, v] of c.slice(0, n + 1)) expect(v).toBeCloseTo(0.1 + (0.4 * t) / 4, 12);
    expect(c.slice(n + 1)).toEqual([[8, 0.5], [8, 0.2]]);
    expect(calls(s, 'wave')).toEqual([[0, 0], [4, 1]]);
  });

  it('starting in the middle of a ramp chases to the point on it', () => {
    const sg = rampSong();
    sg.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0 },
      { t: 32, p: 'bass1.cutoff', v: 1 },
    ];
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play(1); // song time 16: half way
    render(s, S / 2, 128);
    expect(calls(s, 'cutoff')[0]).toEqual([0, 0.5]);
  });

  it('does not depend on how the calls are cut up', () => {
    const run = (chunk: number) => {
      const s = setup(rampSong());
      s.core.setMode('song');
      s.core.play(0);
      return render(s, 10 * S, chunk).L;
    };
    const whole = run(128);
    for (const chunk of [1, 77, 500]) expect(run(chunk)).toEqual(whole);
  });
});

describe('transport and audition', () => {
  it('stop closes bass gates without resetting DSP; play restarts at step 0', () => {
    const sg = song(120);
    bass(sg, 'bass1', 0, { 0: { slide: true }, 1: { slide: true }, 2: {}, 3: {} });
    drum(sg, 'drumA', 0, 0, [0, 1, 2, 3]);
    const s = setup(sg);
    s.core.play();
    render(s, S + 500, 128);
    s.core.stop();
    render(s, S * 3, 128);
    s.core.play();
    render(s, 1000, 128);
    // restart while playing
    s.core.play();
    render(s, 10, 128);
    expect(noteCalls(s)).toEqual([
      [0, 'on', 36, false, false],
      [S, 'on', 36, false, true],
      [S + 500, 'off'], // stop
      [S * 4 + 500, 'on', 36, false, false], // play
      [S * 4 + 1500, 'off'], // restart closes the gate first
      [S * 4 + 1500, 'on', 36, false, false],
    ]);
    expect(s.rig.log.calls.filter((c) => c.call === 'reset')).toEqual([]);
    const flags = s.positions.map((p) => [p.frame, p.playing, p.step]);
    expect(flags).toEqual([
      [0, true, 0],
      [S, true, 1],
      [S + 500, false, 1],
      [4 * S + 500, true, 0],
      [4 * S + 1500, true, 0],
    ]);
  });

  it('triggerDrum and auditionBass act immediately and independently of the transport', () => {
    const s = setup(song(120));
    render(s, 1000, 128);
    s.core.triggerDrum('drumB', 9, true);
    s.core.auditionBass('bass2', 48, false);
    render(s, 8000, 128);
    expect(s.rig.log.find('drumB', 'trigger').map((c) => [c.frame, ...c.args])).toEqual([[1000, 9, true]]);
    expect(noteCalls(s, 'bass2')).toEqual([
      [1000, 'on', 48, false, false],
      [1000 + S, 'off'],
    ]);
    expect(s.positions).toEqual([]);
  });

  it('bad input never throws and is ignored or clamped', () => {
    const s = setup(song(120));
    const c = s.core as unknown as Record<string, (...a: unknown[]) => void>;
    expect(() => {
      c.setParam(9999, 1);
      c.setParam('nope', 1);
      c.setParam(-1, 1);
      c.setParam(3.5, 1);
      c.setParam('bass1.cutoff', NaN);
      c.setParam('comp.target', 99);
      c.setTempo(NaN);
      c.setTempo(1e9);
      expect(s.core.tempo).toBe(250);
      c.setShuffle(-3);
      c.setPattern('nope', 0, {});
      c.setPattern('bass1', 99, {});
      c.setPattern('bass1', 0, null);
      c.setPattern('drumA', 0, { rows: 'x', length: -4 });
      c.selectPattern('pcf', 1e9);
      c.setMode('jazz');
      c.setArrangement(null);
      c.setAutomation([{ t: NaN }, null, { t: 1, p: 'x', v: 1 }, { t: 1, p: 'bass1.cutoff', v: 7 }]);
      c.loadSong({ garbage: true });
      c.loadSong(null);
      c.triggerDrum('drumZ', 0, true);
      c.triggerDrum('drumA', 99, true);
      c.auditionBass('bass1', NaN, true);
      c.play(1e9);
    }).not.toThrow();
    const { L } = render(s, 5000, 128);
    expect(L.every((x) => Number.isFinite(x))).toBe(true);
    // loadSong(null) fell back to defaults for everything.
    expect(s.core.tempo).toBe(120);
    expect(s.core.song.autoCount).toBe(0);
  });

  it('automation values are clamped and unknown params dropped', () => {
    const s = setup(song(120));
    s.core.setAutomation([
      { t: 1, p: 'x' as never, v: 1 },
      { t: 1, p: 'bass1.cutoff', v: 7 },
      { t: 0, p: 'comp.target', v: 2.6 },
    ]);
    expect(s.core.song.autoCount).toBe(2);
    expect(Array.from(s.core.song.autoT)).toEqual([0, 1]);
    expect(Array.from(s.core.song.autoV)).toEqual([3, 1]);
  });
});
