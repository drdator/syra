import { describe, expect, it } from 'vitest';
import { drain, drum, frames, pcf, render, setup, song, type Setup } from '../test/harness';
import { DUCK_ATTACK_SECONDS, Ducker, duckDepthFor } from './Ducker';

const C = Math.SQRT1_2; // equal-power center
const M = 0.7; // master gain at master.level 0.75
const FS = 48000;
const BEAT = 24000; // 120 bpm
const STEP = BEAT / 4;
const ATTACK = Math.round(DUCK_ATTACK_SECONDS * FS);

/** drumA outputs a constant 1 hard left, drumB a constant 0.5 hard right; everything settled. */
function dcRig(tempo = 120, edit: (sg: ReturnType<typeof song>) => void = () => {}) {
  const sg = song(tempo);
  sg.params['drumA.pan'] = 0;
  sg.params['drumB.pan'] = 1;
  edit(sg);
  const s = setup(sg);
  s.rig.kits[0].dc = 1;
  s.rig.kits[1].dc = 0.5;
  return s;
}

/** The envelope of one beat, as the ducker draws it. */
function envelope(beat = BEAT, frames = beat): Float32Array {
  const d = new Ducker(FS);
  d.trigger(beat);
  const out = new Float32Array(frames);
  d.render(out, 0, frames);
  return out;
}

/** Frames at which the signal leaves `top` (the first frame of each dip). */
function dipStarts(x: Float32Array, top: number): number[] {
  const out: number[] = [];
  for (let i = 1; i < x.length; i++) if (x[i] < top - 1e-6 && x[i - 1] >= top - 1e-6) out.push(i);
  return out;
}

const minOf = (x: Float32Array) => x.reduce((a, v) => Math.min(a, v), Infinity);

describe('beat duck', () => {
  it('at zero nothing changes, playing or not', () => {
    const s = dcRig();
    const idle = render(s, BEAT, 128);
    s.core.play();
    const playing = render(s, 2 * BEAT, 128);
    for (const x of [idle.L, playing.L]) expect(Array.from(new Set(x))).toEqual([Math.fround(M)]);
    for (const x of [idle.R, playing.R]) expect(Array.from(new Set(x))).toEqual([Math.fround(M * 0.5)]);
  });

  it('dips the channel on every beat while playing and lets it back before the next', () => {
    const s = dcRig();
    s.core.setParam('drumA.duck', 0.5);
    s.core.settle();
    s.core.play();
    const { L, R } = render(s, 3 * BEAT, 128);
    const k = duckDepthFor(0.5);
    expect(k).toBe(0.75);
    const e = envelope();
    for (let b = 0; b < 3; b++) {
      for (let i = 0; i < BEAT; i += 37) expect(L[b * BEAT + i], `beat ${b} frame ${i}`).toBeCloseTo(M * (1 - k * e[i]), 5);
      expect(L[b * BEAT + ATTACK - 1]).toBeCloseTo(M * 0.25, 5); // all the way down 5 ms in
      expect(L[b * BEAT + BEAT - 1]).toBeCloseTo(M, 6); // free again before the next beat
    }
    // The channel next to it is left alone.
    expect(Array.from(new Set(R))).toEqual([Math.fround(M * 0.5)]);
  });

  it('the knob sets how far: gain on the beat (1 - knob)^2, down to silence', () => {
    for (const v of [0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
      const s = dcRig();
      s.core.setParam('drumA.duck', v);
      s.core.settle();
      s.core.play();
      const { L } = render(s, BEAT, 128);
      expect(minOf(L), `knob ${v}`).toBeCloseTo(M * (1 - v) * (1 - v), 5);
      expect(L[ATTACK - 1]).toBeCloseTo(M * (1 - v) * (1 - v), 5);
      expect(L[BEAT - 1]).toBeCloseTo(M, 6);
    }
  });

  it('every channel has its own knob on the same beat', () => {
    const s = dcRig();
    s.rig.bass[0].value = 0;
    s.core.setParam('drumA.duck', 0.25);
    s.core.setParam('drumB.duck', 1);
    s.core.settle();
    s.core.play();
    const { L, R } = render(s, BEAT, 128);
    const e = envelope();
    for (let i = 0; i < BEAT; i += 101) {
      expect(L[i]).toBeCloseTo(M * (1 - duckDepthFor(0.25) * e[i]), 5);
      expect(R[i]).toBeCloseTo(M * 0.5 * (1 - e[i]), 5);
    }
    expect(R[ATTACK - 1]).toBe(0);
  });

  it('falls on steps 1, 5, 9 and 13 only, whatever the pattern lengths and the shuffle', () => {
    const s = dcRig(120, (sg) => {
      for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord'] as const) sg.patterns[t][0].length = 7;
      pcf(sg, 0, [0, 1, 2, 3, 4, 5, 6]);
      sg.shuffle = 0.9;
    });
    s.core.setParam('drumA.duck', 0.5);
    s.core.settle();
    s.core.play();
    const { L } = render(s, 8 * BEAT, 128);
    expect(dipStarts(L, M)).toEqual([1, 2, 3, 4, 5, 6, 7].map((b) => b * BEAT));
    expect(L[0]).toBeLessThan(M); // and the first one at the first frame
  });

  it('follows the bars of the song, round a loop too', () => {
    const s = dcRig(120, (sg) => {
      sg.arrangement.length = 4;
      sg.arrangement.loop = { enabled: true, start: 1, end: 2 };
    });
    s.core.setParam('drumA.duck', 0.5);
    s.core.settle();
    s.core.setMode('song');
    s.core.play(1);
    const { L } = render(s, 9 * BEAT, 128);
    expect(dipStarts(L, M)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((b) => b * BEAT));
  });

  it('the release is a part of the beat: a slower tempo ducks for longer', () => {
    const s = dcRig(60);
    s.core.setParam('drumA.duck', 1);
    s.core.settle();
    s.core.play();
    const { L } = render(s, 2 * BEAT, 128);
    const e = envelope(2 * BEAT);
    for (let i = 0; i < 2 * BEAT; i += 211) expect(L[i]).toBeCloseTo(M * (1 - e[i]), 5);
    expect(L[BEAT]).toBeLessThan(M * 0.8); // at 120 this point would be the next beat; here it is half-way back
    expect(L[BEAT]).toBeGreaterThan(M * 0.7);
  });

  it('a tempo change takes effect from the next beat, without a jump', () => {
    const s = dcRig();
    s.core.setParam('drumA.duck', 1);
    s.core.settle();
    s.core.play();
    render(s, BEAT + STEP, 128);
    s.core.setTempo(240); // beats now 12000 frames apart: the next one arrives before this one let go
    const { L } = render(s, 4 * BEAT, 128);
    let maxStep = 0;
    for (let i = 1; i < L.length; i++) maxStep = Math.max(maxStep, Math.abs(L[i] - L[i - 1]));
    expect(maxStep).toBeLessThan(0.01);
    const dips = dipStarts(L, M);
    expect(dips.length).toBeGreaterThan(4);
    for (let i = 2; i < dips.length; i++) expect(dips[i] - dips[i - 1]).toBe(BEAT / 2);
  });

  it('does nothing while stopped; stopping lets the last dip finish', () => {
    const s = dcRig();
    s.core.setParam('drumA.duck', 1);
    s.core.settle();
    const idle = render(s, 2 * BEAT, 128);
    expect(minOf(idle.L)).toBeCloseTo(M, 6);
    s.core.play();
    const first = render(s, STEP, 128); // stop a sixteenth into the beat, well down
    expect(first.L[STEP - 1]).toBeLessThan(M * 0.4);
    s.core.stop();
    const after = render(s, 3 * BEAT, 128);
    for (let i = 1; i < after.L.length; i++) expect(after.L[i]).toBeGreaterThanOrEqual(after.L[i - 1]);
    expect(after.L[0] - first.L[STEP - 1]).toBeLessThan(0.001);
    expect(after.L[BEAT]).toBeCloseTo(M, 6);
    expect(after.L[3 * BEAT - 1]).toBeCloseTo(M, 6);
    // Play again: the beat is back at once.
    s.core.play();
    expect(render(s, ATTACK, 128).L[ATTACK - 1]).toBeCloseTo(0, 6);
  });

  it('comes before the fader: level, mute and both sends follow the ducked signal', () => {
    const s = dcRig();
    s.rig.delay[0].wetL = 1;
    s.rig.reverb[0].wetL = 2;
    s.core.setParam('drumA.duck', 0.5);
    s.core.setParam('drumA.level', 0.375); // 0.25
    s.core.setParam('drumA.delaySend', 1); // 1
    s.core.setParam('drumA.reverbSend', 0.5); // 0.25
    s.core.settle();
    s.core.play();
    const { L } = render(s, BEAT, 128);
    const e = envelope();
    for (let i = 0; i < BEAT; i += 173) {
      const x = 0.25 * (1 - 0.75 * e[i]);
      expect(L[i]).toBeCloseTo(M * (x + x + 2 * 0.25 * x), 5);
    }
    s.core.setParam('drumA.mute', 1);
    render(s, 4800, 128);
    expect(minOf(render(s, BEAT, 128).L)).toBeCloseTo(0, 12);
  });

  it('comes after the inserts of the channel', () => {
    const s = dcRig();
    s.core.setParam('drumA.duck', 0.5);
    s.core.setParam('drumA.dist', 1); // fake: times 2
    s.core.setParam('pcf.target', 3); // fake: times 0.5
    s.core.setParam('comp.target', 4); // fake: times 0.25
    s.core.settle();
    s.core.play();
    const { L } = render(s, BEAT, 128);
    const e = envelope();
    for (let i = 0; i < BEAT; i += 173) expect(L[i]).toBeCloseTo(M * 0.25 * (1 - 0.75 * e[i]), 5);
  });

  it('the meter of the channel moves with it', () => {
    const s = dcRig();
    s.core.setParam('drumA.duck', 0.75);
    s.core.settle();
    s.core.play();
    const seen: number[] = [];
    for (let done = 0; done < 2 * BEAT; done += 128) {
      render(s, 128, 128);
      const m = s.core.takeMeters();
      if (m) seen.push(m[2]);
    }
    expect(Math.min(...seen)).toBeLessThan(0.2);
    expect(Math.max(...seen)).toBeCloseTo(1, 5);
  });

  it('turning the knob is smoothed, down in the dip as well', () => {
    const s = dcRig();
    s.core.play();
    render(s, ATTACK + 512, 128); // the envelope is at its deepest; the knob is at zero
    s.core.setParam('drumA.duck', 1);
    const { L } = render(s, 4800 - 512, 128);
    let maxStep = 0;
    for (let i = 1; i < L.length; i++) maxStep = Math.max(maxStep, Math.abs(L[i] - L[i - 1]));
    expect(maxStep).toBeLessThan(0.01);
    expect(L[0]).toBeGreaterThan(M * 0.99); // still almost untouched one sample later
    expect(L[2000]).toBeLessThan(M * 0.2); // and there after a few milliseconds
    s.core.setParam('drumA.duck', 0);
    const back = render(s, 4800, 128);
    maxStep = 0;
    for (let i = 1; i < back.L.length; i++) maxStep = Math.max(maxStep, Math.abs(back.L[i] - back.L[i - 1]));
    expect(maxStep).toBeLessThan(0.01);
    expect(back.L[4799]).toBeCloseTo(M, 5);
  });

  it('a song loaded with the knob up ducks from its first beat', () => {
    const s = dcRig(120, (sg) => (sg.params['drumA.duck'] = 1));
    s.core.play();
    const { L } = render(s, BEAT, 128);
    expect(L[ATTACK - 1]).toBeCloseTo(0, 12);
    expect(L[BEAT - 1]).toBeCloseTo(M, 6);
  });

  it('can be automated in the song', () => {
    const s = dcRig(120, (sg) => {
      sg.arrangement.length = 2;
      sg.automation = [
        { t: 0, p: 'drumA.duck', v: 0 },
        { t: 16, p: 'drumA.duck', v: 0 }, // a jump at bar 2
        { t: 16, p: 'drumA.duck', v: 0.5 },
      ];
    });
    s.core.setMode('song');
    s.core.play(0);
    const { L } = render(s, 8 * BEAT, 128);
    expect(minOf(L.subarray(0, 4 * BEAT))).toBeCloseTo(M, 6); // bar 1: untouched
    // Bar 2: on every beat. (The first comes a few frames late: the knob is smoothed.)
    const dips = dipStarts(L, M);
    expect(dips.map((f) => Math.round(f / BEAT))).toEqual([4, 5, 6, 7]);
    expect(dips[0] - 4 * BEAT).toBeLessThan(16);
    expect(dips.slice(1)).toEqual([5, 6, 7].map((b) => b * BEAT));
    expect(minOf(L.subarray(5 * BEAT, 6 * BEAT))).toBeCloseTo(M * 0.25, 5);
  });

  it('survives values that are not a knob position', () => {
    const s = dcRig();
    s.core.play();
    for (const v of [NaN, -4, 9, Infinity]) {
      s.core.setParam('drumA.duck', v);
      const { L } = render(s, BEAT, 128);
      expect(L.every((x) => Number.isFinite(x) && x >= 0 && x <= M + 1e-6)).toBe(true);
    }
  });

  it('reports nothing new: positions and applied changes are as without it', () => {
    const run = (duck: number): Setup => {
      const s = dcRig();
      s.core.setParam('drumA.duck', duck);
      s.core.play();
      render(s, 2 * BEAT, 128);
      drain(s);
      return s;
    };
    const a = run(0);
    const b = run(1);
    expect(b.positions).toEqual(a.positions);
    expect(b.applied).toEqual(a.applied);
  });
});

describe('duck set off by a bass drum (duck.source)', () => {
  const BD = 0;
  const SD = 1;
  const A = 1; // duck.source: Drum A
  const B = 2; // duck.source: Drum B

  /**
   * Drum B gives a constant 0.5 hard right with its Duck knob all the way up, so the right channel
   * is the envelope upside down; Drum A is silent, whatever it is told to play.
   */
  function kickRig(source: number, edit: (sg: ReturnType<typeof song>) => void = () => {}, tempo = 120) {
    const sg = song(tempo);
    sg.params['drumA.pan'] = 0;
    sg.params['drumB.pan'] = 1;
    sg.params['drumB.duck'] = 1;
    sg.params['duck.source'] = source;
    edit(sg);
    const s = setup(sg);
    s.rig.kits[0].impulses = false;
    s.rig.kits[1].impulses = false;
    s.rig.kits[1].dc = 0.5;
    return s;
  }
  const TOP = M * 0.5;
  const stepsOf = (dips: number[]) => dips.map((f) => f / STEP);

  it('dips on every hit of that kit\'s bass drum, soft or accented, and on nothing else', () => {
    const s = kickRig(A, (sg) => {
      drum(sg, 'drumA', 0, BD, [0, 6, 14]);
      drum(sg, 'drumA', 0, BD, [10], 2);
      drum(sg, 'drumA', 0, SD, [4, 12], 2); // a snare on the beat: not its business
      drum(sg, 'drumB', 0, BD, [8]); // the other kit's bass drum: neither
    });
    s.core.play();
    const { R } = render(s, 2 * 16 * STEP, 128);
    expect(R[0]).toBeLessThan(TOP);
    // Step 0 is the first frame; step 16 comes while the dip of step 14 is still down, so it
    // starts no new dip from the top but takes it back down.
    expect(stepsOf(dipStarts(R, TOP))).toEqual([6, 10, 14, 22, 26, 30]);
    // Each one goes all the way down, like the beat does.
    for (const st of [0, 6, 10, 14, 16]) expect(R[st * STEP + ATTACK - 1]).toBeCloseTo(0, 6);
    // And the dips are where the kit was triggered, to the frame.
    const hits = s.rig.log.find('drumA', 'trigger').filter((c) => c.args[0] === BD).map((c) => c.frame);
    expect(hits).toEqual([0, 6, 10, 14, 16, 22, 26, 30].map((st) => st * STEP));
  });

  it('follows Drum B when told to, and then not Drum A', () => {
    const s = kickRig(B, (sg) => {
      drum(sg, 'drumA', 0, BD, [0, 4, 8, 12]);
      drum(sg, 'drumB', 0, BD, [3, 11]);
    });
    s.core.play();
    const { R } = render(s, 16 * STEP, 128);
    expect(R[0]).toBeCloseTo(TOP, 6);
    expect(stepsOf(dipStarts(R, TOP))).toEqual([3, 11]);
  });

  it('with no bass drum in the pattern nothing ducks: the beat is not a fallback', () => {
    const s = kickRig(A, (sg) => drum(sg, 'drumA', 0, SD, [0, 4, 8, 12]));
    s.core.play();
    const { R } = render(s, 16 * STEP, 128);
    expect(dipStarts(R, TOP)).toEqual([]);
    expect(R[0]).toBeCloseTo(TOP, 6);
  });

  it('a hit on a shuffled step ducks when the drum sounds, not on the grid', () => {
    const s = kickRig(A, (sg) => {
      sg.shuffle = 0.6;
      drum(sg, 'drumA', 0, BD, [3, 8]);
    });
    s.core.play();
    const { R } = render(s, 16 * STEP, 128);
    const late = 3 * STEP + (0.6 * STEP) / 3;
    expect(dipStarts(R, TOP)).toEqual([late, 8 * STEP]);
    expect(frames(s, 'drumA', 'trigger')).toEqual([late, 8 * STEP]);
  });

  it('bass drums close together: each starts from where the last one left it, without a jump', () => {
    const s = kickRig(A, (sg) => drum(sg, 'drumA', 0, BD, [0, 1, 2, 3, 8]));
    s.core.play();
    const { R } = render(s, 16 * STEP, 128);
    let maxStep = 0;
    for (let i = 1; i < R.length; i++) maxStep = Math.max(maxStep, Math.abs(R[i] - R[i - 1]));
    expect(maxStep).toBeLessThan(0.01);
    // Held down through the run of four: never more than a third of the way back.
    for (let i = ATTACK; i < 3 * STEP + ATTACK; i += 50) expect(R[i]).toBeLessThan(TOP * 0.35);
    for (const st of [1, 2, 3]) expect(R[st * STEP + ATTACK - 1]).toBeCloseTo(0, 6);
    // Then it lets go as after a single hit: 70 % of a beat after the last one.
    const e = envelope();
    for (let i = ATTACK; i < BEAT; i += 211) expect(R[3 * STEP + i]).toBeCloseTo(TOP * (1 - e[i]), 5);
  });

  it('a kit that is muted, or soloed away, still sets it off', () => {
    const s = kickRig(A, (sg) => {
      drum(sg, 'drumA', 0, BD, [0, 8]);
      sg.params['drumA.mute'] = 1;
      sg.params['drumB.solo'] = 1;
      sg.params['drumA.bd.level'] = 0;
    });
    s.core.play();
    const { R } = render(s, 16 * STEP, 128);
    expect(R[ATTACK - 1]).toBeCloseTo(0, 6);
    expect(stepsOf(dipStarts(R, TOP))).toEqual([8]);
  });

  it('in the song it follows the arrangement: a bar without the kit\'s pattern does not duck', () => {
    const s = kickRig(A, (sg) => {
      drum(sg, 'drumA', 0, BD, [0, 4, 8, 12]);
      sg.arrangement.length = 2;
      sg.arrangement.tracks.drumA = [-1, 0];
    });
    s.core.setMode('song');
    s.core.play(0);
    const { R } = render(s, 32 * STEP, 128);
    expect(stepsOf(dipStarts(R, TOP))).toEqual([16, 20, 24, 28]);
  });

  it('a pattern shorter than the bar ducks where its bass drum falls', () => {
    const s = kickRig(A, (sg) => {
      drum(sg, 'drumA', 0, BD, [0]);
      sg.patterns.drumA[0].length = 3;
    });
    s.core.play();
    const { R } = render(s, 12 * STEP, 128);
    expect(stepsOf(dipStarts(R, TOP))).toEqual([3, 6, 9]);
  });

  it('a bass drum played by hand ducks too, stopped or playing; other voices and the other kit do not', () => {
    const s = kickRig(A);
    render(s, 1000, 128);
    s.core.triggerDrum('drumA', SD, true);
    s.core.triggerDrum('drumB', BD, true);
    expect(minOf(render(s, BEAT, 128).R)).toBeCloseTo(TOP, 6);
    s.core.triggerDrum('drumA', BD, false);
    const hit = render(s, BEAT, 128).R;
    expect(hit[ATTACK - 1]).toBeCloseTo(0, 6);
    expect(hit[BEAT - 1]).toBeCloseTo(TOP, 6);
    s.core.play();
    render(s, STEP + 1000, 128);
    s.core.triggerDrum(0, BD, true);
    expect(render(s, ATTACK, 128).R[ATTACK - 1]).toBeCloseTo(0, 6);
    // On the beat setting a drum played by hand is only a drum.
    const beat = dcRig();
    beat.core.setParam('drumB.duck', 1);
    beat.core.settle();
    beat.core.triggerDrum('drumA', BD, true);
    beat.core.triggerDrum('drumB', BD, true);
    expect(minOf(render(beat, BEAT, 128).R)).toBeGreaterThan(TOP - 1e-6);
  });

  it('on the beat setting the bass drums are ignored', () => {
    const s = kickRig(0, (sg) => drum(sg, 'drumA', 0, BD, [1, 2, 3, 6, 7, 9, 13]));
    s.core.play();
    const { R } = render(s, 16 * STEP, 128);
    expect(stepsOf(dipStarts(R, TOP))).toEqual([4, 8, 12]);
  });

  it('the setting can be changed while playing, by hand and by the song', () => {
    const s = kickRig(0, (sg) => {
      drum(sg, 'drumA', 0, BD, [2, 10]);
      drum(sg, 'drumB', 0, BD, [6]);
    });
    s.core.play();
    render(s, 16 * STEP, 128); // bar one on the beat
    s.core.setParam('duck.source', A);
    expect(stepsOf(dipStarts(render(s, 16 * STEP, 128).R, TOP))).toEqual([2, 10]);
    s.core.setParam('duck.source', B);
    expect(stepsOf(dipStarts(render(s, 16 * STEP, 128).R, TOP))).toEqual([6]);
    s.core.setParam('duck.source', 99); // out of range: the last choice
    expect(stepsOf(dipStarts(render(s, 16 * STEP, 128).R, TOP))).toEqual([6]);

    const auto = kickRig(0, (sg) => {
      drum(sg, 'drumA', 0, BD, [2, 10]);
      sg.arrangement.length = 2;
      sg.automation = [
        { t: 0, p: 'duck.source', v: 0 },
        { t: 16, p: 'duck.source', v: A },
      ];
    });
    auto.core.setMode('song');
    auto.core.play(0);
    expect(stepsOf(dipStarts(render(auto, 32 * STEP, 128).R, TOP))).toEqual([4, 8, 12, 18, 26]);
  });

  it('the release follows the tempo, as on the beat', () => {
    const s = kickRig(A, (sg) => drum(sg, 'drumA', 0, BD, [0]), 60);
    s.core.play();
    const { R } = render(s, 2 * BEAT, 128);
    const e = envelope(2 * BEAT);
    for (let i = 0; i < 2 * BEAT; i += 307) expect(R[i]).toBeCloseTo(TOP * (1 - e[i]), 5);
  });
});

describe('ducker release and shape through the engine', () => {
  function rig(edit: (sg: ReturnType<typeof song>) => void = () => {}) {
    const s = dcRig(120, (sg) => {
      sg.params['drumA.duck'] = 1;
      edit(sg);
    });
    return s;
  }

  it('Release and Shape at their defaults sound as before', () => {
    const a = rig();
    const b = rig((sg) => {
      sg.params['duck.release'] = 0.5;
      sg.params['duck.shape'] = 0.5;
    });
    a.core.play();
    b.core.play();
    expect(Array.from(render(b, 2 * BEAT, 128).L)).toEqual(Array.from(render(a, 2 * BEAT, 128).L));
  });

  it('a short Release lets go well before the off-beat; a long one stays down across the beat', () => {
    const short = rig((sg) => (sg.params['duck.release'] = 0));
    short.core.play();
    const S = render(short, BEAT, 128).L;
    expect(S[ATTACK + Math.round(0.1 * BEAT)]).toBeCloseTo(M, 6);
    const long = rig((sg) => (sg.params['duck.release'] = 1));
    long.core.play();
    const L = render(long, 4 * BEAT, 128).L;
    // Set off on every beat but two beats long: it never comes back to full level.
    expect(Math.max(...L.subarray(ATTACK))).toBeLessThan(M * 0.6);
  });

  it('Shape changes the curve the engine plays', () => {
    const soft = rig((sg) => (sg.params['duck.shape'] = 0));
    const hard = rig((sg) => (sg.params['duck.shape'] = 1));
    soft.core.play();
    hard.core.play();
    const q = ATTACK + Math.round(0.25 * 0.7 * BEAT);
    expect(render(soft, BEAT, 128).L[q]).toBeGreaterThan(M * 0.55);
    expect(render(hard, BEAT, 128).L[q]).toBeLessThan(M * 0.01);
  });

  it('both follow the song\'s automation, from the next dip on', () => {
    const s = rig((sg) => {
      sg.arrangement.length = 2;
      sg.automation = [
        { t: 0, p: 'duck.release', v: 0.5 },
        { t: 16, p: 'duck.release', v: 0.5 }, // a jump at bar 2
        { t: 16, p: 'duck.release', v: 0 },
      ];
    });
    s.core.setMode('song');
    s.core.play(0);
    const out = render(s, 8 * BEAT, 128).L;
    const at = (beat: number, part: number) => out[beat * BEAT + ATTACK + Math.round(part * BEAT)];
    expect(at(2, 0.2)).toBeLessThan(M * 0.9); // bar one: the long release
    expect(at(6, 0.2)).toBeCloseTo(M, 6); // bar two: back up after a tenth of a beat
  });
});

describe('ducker Amount', () => {
  /** Drum A (left) with Duck at 1, Drum B (right) with Duck at 0.5; both constant. */
  function two(amount?: number) {
    const s = dcRig(120, (sg) => {
      sg.params['drumA.duck'] = 1;
      sg.params['drumB.duck'] = 0.5;
      if (amount !== undefined) sg.params['duck.amount'] = amount;
    });
    s.core.play();
    return s;
  }
  const deepest = (x: Float32Array) => x[ATTACK - 1];

  it('at its default every channel ducks as far as its own knob says', () => {
    const a = render(two(), BEAT, 128);
    const b = render(two(1), BEAT, 128);
    expect(Array.from(b.L)).toEqual(Array.from(a.L));
    expect(deepest(a.L)).toBeCloseTo(0, 6);
    expect(deepest(a.R)).toBeCloseTo(M * 0.5 * 0.25, 6); // knob 0.5: -12 dB
  });

  it('turns every channel\'s Duck knob down by the same part, and at 0 nothing ducks', () => {
    const half = render(two(0.5), BEAT, 128);
    // Drum A: knob 1 x 0.5 = 0.5: -12 dB. Drum B: 0.5 x 0.5 = 0.25: gain 0.5625.
    expect(deepest(half.L)).toBeCloseTo(M * 0.25, 6);
    expect(deepest(half.R)).toBeCloseTo(M * 0.5 * 0.5625, 6);
    const none = render(two(0), BEAT, 128);
    expect(Array.from(new Set(none.L))).toEqual([Math.fround(M)]);
    expect(Array.from(new Set(none.R))).toEqual([Math.fround(M * 0.5)]);
  });

  it('leaves channels whose Duck knob is at zero alone', () => {
    const s = dcRig(120, (sg) => (sg.params['duck.amount'] = 1));
    s.core.play();
    const { L, R } = render(s, BEAT, 128);
    expect(Array.from(new Set(L))).toEqual([Math.fround(M)]);
    expect(Array.from(new Set(R))).toEqual([Math.fround(M * 0.5)]);
  });

  it('is smoothed when turned, and a Duck knob turned afterwards still answers to it', () => {
    const s = two();
    render(s, ATTACK + 500, 128); // at the bottom of the dip
    s.core.setParam('duck.amount', 0);
    const { L } = render(s, 4800, 128);
    let maxStep = 0;
    for (let i = 1; i < L.length; i++) maxStep = Math.max(maxStep, Math.abs(L[i] - L[i - 1]));
    expect(maxStep).toBeLessThan(0.01);
    expect(L[4799]).toBeCloseTo(M, 5);
    s.core.setParam('duck.amount', 0.5);
    s.core.setParam('drumA.duck', 0.5); // 0.5 x 0.5 = 0.25
    render(s, 4 * BEAT - ((ATTACK + 500 + 4800) % BEAT), 128); // to the next beat
    const next = render(s, BEAT, 128);
    expect(deepest(next.L)).toBeCloseTo(M * 0.5625, 4);
  });

  it('can be automated in the song', () => {
    const s = dcRig(120, (sg) => {
      sg.params['drumA.duck'] = 1;
      sg.params['duck.amount'] = 0; // a saved song's value is where its automation starts
      sg.arrangement.length = 2;
      sg.automation = [
        { t: 0, p: 'duck.amount', v: 0 },
        { t: 16, p: 'duck.amount', v: 0 }, // a jump at bar 2
        { t: 16, p: 'duck.amount', v: 1 },
      ];
    });
    s.core.setMode('song');
    s.core.play(0);
    const { L } = render(s, 8 * BEAT, 128);
    expect(minOf(L.subarray(0, 4 * BEAT))).toBeCloseTo(M, 6);
    expect(L[5 * BEAT + ATTACK - 1]).toBeCloseTo(0, 6);
  });
});
