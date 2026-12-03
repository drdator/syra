import { describe, expect, it } from 'vitest';
import { CHORD_SYNTH_PARAMS } from '../../model/ids';
import type { Song } from '../../model/types';
import { makeFakeDsp } from '../test/fakes';
import { chord, drum, frames, render, setup, song } from '../test/harness';
import { QUEUE_LEAD_SECONDS, SynthCore } from './SynthCore';

const S = 6000; // frames per step at 120 bpm, 48 kHz
const C = Math.SQRT1_2; // equal-power center
const M = 0.7; // master gain at master.level 0.75
const LEAD = Math.round(QUEUE_LEAD_SECONDS * 48000);

/** The chord synth's note calls: [frame, 'on', notes, accent, legato] or [frame, 'off']. */
function chordCalls(s: ReturnType<typeof setup>) {
  return s.rig.log
    .find('chord')
    .filter((c) => c.call === 'noteOn' || c.call === 'noteOff')
    .map((c) => (c.call === 'noteOn' ? [c.frame, 'on', ...c.args] : [c.frame, 'off']));
}

describe('chord steps', () => {
  it('plays the notes of each chord; gate length, ties, rests and a tie into a rest', () => {
    const sg = song(120);
    chord(sg, 0, {
      0: {}, // C major
      1: { note: 9, chord: 3, tie: true }, // A minor 7, held
      2: { note: 9, chord: 3, accent: true }, // tied from step 1
      // 3: rest
      4: { note: 5, oct: -1, tie: true }, // F major an octave down
      // 5: rest: a tie into a rest closes the gate at the step start
      7: { note: 12, oct: 1, chord: 11, tie: true }, // the top note alone
      8: { note: 7, chord: 5, tie: true }, // G sus 2
      9: { note: 7, chord: 5 },
    });
    const s = setup(sg);
    s.core.play();
    render(s, S * 11, 128);
    expect(chordCalls(s)).toEqual([
      [0, 'on', [48, 52, 55], false, false],
      [S / 2, 'off'],
      [S, 'on', [57, 60, 64, 67], false, false],
      // no gate-off between step 1 and 2
      [2 * S, 'on', [57, 60, 64, 67], true, true],
      [2 * S + S / 2, 'off'],
      [4 * S, 'on', [41, 45, 48], false, false],
      [5 * S, 'off'],
      [7 * S, 'on', [72], false, false],
      [8 * S, 'on', [55, 57, 62], false, true],
      [9 * S, 'on', [55, 57, 62], false, true],
      [9 * S + S / 2, 'off'],
    ]);
  });

  it('a tie on the last step holds into the first step of the next round', () => {
    const sg = song(120);
    chord(sg, 0, { 0: {}, 3: { note: 2, chord: 1, tie: true } }, 4);
    const s = setup(sg);
    s.core.play();
    render(s, S * 5 + 10, 128);
    expect(chordCalls(s)).toEqual([
      [0, 'on', [48, 52, 55], false, false],
      [S / 2, 'off'],
      [3 * S, 'on', [50, 53, 57], false, false],
      [4 * S, 'on', [48, 52, 55], false, true],
      [4 * S + S / 2, 'off'],
    ]);
  });

  it('keeps its own pattern length, in pattern mode and within the bar in song mode', () => {
    const make = () => {
      const sg = song(120);
      chord(sg, 0, { 0: {} }, 3);
      drum(sg, 'drumA', 0, 0, [0]).length = 5;
      return sg;
    };
    let s = setup(make());
    s.core.play();
    render(s, S * 22, 128);
    expect(frames(s, 'chord', 'noteOn')).toEqual([0, 3, 6, 9, 12, 15, 18, 21].map((k) => k * S));
    s = setup(make());
    s.core.setMode('song');
    s.core.play();
    render(s, S * 22, 128);
    expect(frames(s, 'chord', 'noteOn')).toEqual([0, 3, 6, 9, 12, 15, 16, 19].map((k) => k * S));
    expect(frames(s, 'drumA', 'trigger')).toEqual([0, 5, 10, 15, 16, 21].map((k) => k * S));
  });

  it('follows the arrangement in song mode: a bar without a chord pattern lets a held chord go', () => {
    const sg = song(120);
    chord(sg, 0, { 14: { tie: true }, 15: { tie: true } });
    chord(sg, 1, { 0: { note: 5 } });
    sg.arrangement.length = 3;
    sg.arrangement.tracks.chord = [0, -1, 1];
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, S * 48 + 10, 128);
    expect(chordCalls(s)).toEqual([
      [14 * S, 'on', [48, 52, 55], false, false],
      [15 * S, 'on', [48, 52, 55], false, true],
      [16 * S, 'off'],
      [32 * S, 'on', [53, 57, 60], false, false],
      [32 * S + S / 2, 'off'],
    ]);
    // The chord track reports its pattern per bar like the others.
    const active = (step: number) => s.positions.find((p) => p.frame === step * S)!.active[5];
    expect([active(0), active(16), active(32)]).toEqual([0, -1, 1]);
  });

  it('pattern edits and selections reach the next step', () => {
    const sg = song(120);
    chord(sg, 0, { 0: {}, 1: {}, 2: {}, 3: {} });
    chord(sg, 1, { 0: { note: 7 } });
    const s = setup(sg);
    s.core.play();
    render(s, S + 100, 128);
    const edited = structuredClone(sg.patterns.chord[0]);
    edited.steps[2] = { note: 4, oct: 1, chord: 1, gate: true, accent: true, tie: false };
    edited.steps[3].gate = false;
    s.core.setPattern('chord', 0, edited);
    s.core.selectPattern('chord', 1);
    render(s, S * 16, 128);
    const on = chordCalls(s).filter((c) => c[1] === 'on');
    expect(on).toEqual([
      [0, 'on', [48, 52, 55], false, false],
      [S, 'on', [48, 52, 55], false, false],
      [2 * S, 'on', [64, 67, 71], true, false],
      [16 * S, 'on', [55, 59, 62], false, false], // the selection waits for the bar line
    ]);
  });

  it('stop lets the chord go without resetting the synth; play starts over', () => {
    const sg = song(120);
    chord(sg, 0, { 0: { tie: true }, 1: { tie: true }, 2: {} });
    const s = setup(sg);
    s.core.play();
    render(s, S + 500, 128);
    s.core.stop();
    render(s, S * 3, 128);
    s.core.play();
    render(s, 1000, 128);
    s.core.play(); // restart while playing
    render(s, 10, 128);
    expect(chordCalls(s)).toEqual([
      [0, 'on', [48, 52, 55], false, false],
      [S, 'on', [48, 52, 55], false, true],
      [S + 500, 'off'],
      [S * 4 + 500, 'on', [48, 52, 55], false, false],
      [S * 4 + 1500, 'off'],
      [S * 4 + 1500, 'on', [48, 52, 55], false, false],
    ]);
    expect(s.rig.log.find('chord', 'reset')).toEqual([]);
  });

  it('garbage in a chord pattern becomes a rest or a legal chord', () => {
    const s = setup(song(120));
    const c = s.core as unknown as Record<string, (...a: unknown[]) => void>;
    expect(() => {
      c.setPattern('chord', 0, null);
      c.setPattern('chord', 0, { steps: 'x', length: -4 });
      c.setPattern('chord', 99, {});
      c.setPattern('chord', 1, {
        length: 4,
        steps: [
          { note: NaN, oct: 9, chord: 99, gate: true, accent: 1, tie: 'yes' },
          { note: 40, oct: -7, chord: 1.5, gate: true },
          { note: 3, chord: -1, gate: 'true' },
          null,
        ],
      });
      c.selectPattern('chord', 1);
      c.auditionChord(NaN, 0, true);
      c.auditionChord('C', 'maj', true);
      c.auditionChord(60, NaN, true);
    }).not.toThrow();
    s.core.play();
    const { L } = render(s, S * 4, 128);
    expect(L.every((x) => Number.isFinite(x))).toBe(true);
    // Note and octave are clamped; only `true` is a gate, an accent or a tie; an unknown chord
    // is the default one (minor 7).
    expect(chordCalls(s)).toEqual([
      [0, 'on', [60, 63, 67, 70], false, false],
      [S / 2, 'off'],
      [S, 'on', [48, 51, 55, 58], false, false],
      [S + S / 2, 'off'],
    ]);
  });
});

describe('chord audition', () => {
  it('sounds for two steps, whether or not the transport runs', () => {
    const s = setup(song(120));
    render(s, 1000, 128);
    s.core.auditionChord(57, 3, true);
    render(s, 3 * S, 128);
    expect(chordCalls(s)).toEqual([
      [1000, 'on', [57, 60, 64, 67], true, false],
      [1000 + 2 * S, 'off'],
    ]);
    expect(s.positions).toEqual([]);
  });

  it('clamps a note or a chord type that is out of range', () => {
    const s = setup(song(120));
    s.core.auditionChord(500, 99, false);
    s.core.auditionChord(-4, -1, false);
    expect(chordCalls(s)).toEqual([
      [0, 'on', [127], false, false], // the last type in the list: the note alone
      [0, 'on', [0, 4, 7], false, false],
    ]);
  });

  it('a second audition starts the two steps again; a rest in the pattern does not cut it', () => {
    const sg = song(120);
    chord(sg, 0, { 8: {} });
    const s = setup(sg);
    s.core.play();
    render(s, 500, 128);
    s.core.auditionChord(60, 0, false);
    render(s, S, 128);
    s.core.auditionChord(62, 1, false);
    render(s, 4 * S, 128);
    expect(chordCalls(s)).toEqual([
      [500, 'on', [60, 64, 67], false, false],
      [500 + S, 'on', [62, 65, 69], false, false],
      [500 + 3 * S, 'off'],
    ]);
  });

  it('a chord in the pattern takes over from an auditioned one', () => {
    const sg = song(120);
    chord(sg, 0, { 1: { note: 5 } });
    const s = setup(sg);
    s.core.play();
    render(s, 500, 128);
    s.core.auditionChord(60, 0, false);
    render(s, 4 * S, 128);
    expect(chordCalls(s)).toEqual([
      [500, 'on', [60, 64, 67], false, false],
      [S, 'on', [53, 57, 60], false, false],
      [S + S / 2, 'off'], // its own gate length, and no second gate-off from the audition
    ]);
  });
});

describe('chord params', () => {
  it('the synth knobs go to the chord synth, the channel strip does not', () => {
    const s = setup(song(120));
    s.core.setParam('chord.ratio', 5);
    s.core.setParam('chord.fm', 0.11);
    s.core.setParam('chord.decay', 0.22);
    s.core.setParam('chord.attack', 0.33);
    s.core.setParam('chord.release', 0.44);
    s.core.setParam('chord.detune', 0.55);
    s.core.setParam('chord.accent', 0.66);
    s.core.setParam('chord.level', 0.5);
    s.core.setParam('chord.pan', 0.2);
    s.core.setParam('chord.mute', 1);
    s.core.setParam('chord.dist', 1);
    expect(s.rig.log.find('chord').map((c) => [c.call, ...c.args])).toEqual([
      ['setParam', 'ratio', 5],
      ['setParam', 'fm', 0.11],
      ['setParam', 'decay', 0.22],
      ['setParam', 'attack', 0.33],
      ['setParam', 'release', 0.44],
      ['setParam', 'detune', 0.55],
      ['setParam', 'accent', 0.66],
    ]);
  });

  it('a loaded song sets every synth knob', () => {
    const sg = song(120);
    sg.params['chord.ratio'] = 3;
    sg.params['chord.fm'] = 0.9;
    const rig = makeFakeDsp();
    const core = new SynthCore(48000, rig.factory);
    rig.log.clear();
    core.loadSong(sg);
    const last = new Map<string, number>();
    for (const c of rig.log.find('chord', 'setParam')) last.set(c.args[0] as string, c.args[1] as number);
    expect([...last.keys()].sort()).toEqual([...CHORD_SYNTH_PARAMS].sort());
    expect(last.get('ratio')).toBe(3);
    expect(last.get('fm')).toBe(0.9);
    expect(last.get('decay')).toBe(sg.params['chord.decay']);
  });

  it('automation moves the synth knobs in song mode', () => {
    const sg = song(120);
    sg.automation = [
      { t: 0, p: 'chord.fm', v: 0.2 },
      { t: 2.5, p: 'chord.fm', v: 0.2 }, // a jump: held until 2.5, then 0.8
      { t: 2.5, p: 'chord.fm', v: 0.8 },
    ];
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, 4 * S, 128);
    expect(s.rig.log.find('chord', 'setParam').map((c) => [c.frame, ...c.args])).toEqual([
      [0, 'fm', 0.2],
      [2.5 * S, 'fm', 0.2],
      [2.5 * S, 'fm', 0.8],
    ]);
  });
});

describe('chord channel', () => {
  /** A chord held for good at 1.0, and drumB at 0.5 hard right to tell the channels apart. */
  function held(edit: (s: Song) => void = () => {}) {
    const sg = song(120);
    const all: Record<number, { tie: boolean }> = {};
    for (let i = 0; i < 16; i++) all[i] = { tie: true };
    chord(sg, 0, all);
    sg.params['drumB.pan'] = 1;
    edit(sg);
    const s = setup(sg);
    s.rig.chord[0].value = 1;
    s.rig.kits[1].dc = 0.5;
    s.core.play();
    return s;
  }
  function out(s: ReturnType<typeof setup>, n = 4800) {
    const { L, R } = render(s, n, 128);
    return { l: L[n - 1], r: R[n - 1] };
  }

  it('has the level, pan, mute and solo of any other device', () => {
    const s = held();
    let o = out(s);
    expect(o.l).toBeCloseTo(M * C, 5);
    expect(o.r).toBeCloseTo(M * (C + 0.5), 5);
    s.core.setParam('chord.pan', 0);
    o = out(s);
    expect(o.l).toBeCloseTo(M, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.core.setParam('chord.level', 0.375); // gain 0.25
    expect(out(s).l).toBeCloseTo(M * 0.25, 5);
    s.core.setParam('chord.mute', 1);
    expect(out(s).l).toBeCloseTo(0, 5);
    s.core.setParam('chord.mute', 0);
    s.core.setParam('drumB.solo', 1);
    o = out(s);
    expect(o.l).toBeCloseTo(0, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.core.setParam('drumB.solo', 0);
    s.core.setParam('chord.solo', 1);
    o = out(s);
    expect(o.l).toBeCloseTo(M * 0.25, 5);
    expect(o.r).toBeCloseTo(0, 5);
  });

  it('an accented chord comes out of the synth louder; the channel leaves that alone', () => {
    const sg = song(120);
    chord(sg, 0, { 0: { accent: true, tie: true }, 1: { tie: true }, 2: { tie: true } });
    sg.params['chord.pan'] = 0;
    const s = setup(sg);
    s.rig.chord[0].value = 0.25;
    s.core.play();
    const { L } = render(s, 2 * S, 128);
    expect(L[S - 1]).toBeCloseTo(M * 0.5, 5);
    expect(L[2 * S - 1]).toBeCloseTo(M * 0.25, 5);
  });

  it('has its own delay and reverb sends, after the fader', () => {
    const s = held((sg) => (sg.params['chord.pan'] = 0));
    s.rig.delay[0].wetR = 1;
    s.rig.reverb[0].wetR = 2;
    s.core.setParam('chord.delaySend', 0.5); // 0.25
    let o = out(s);
    expect(o.l).toBeCloseTo(M, 5);
    expect(o.r).toBeCloseTo(M * (0.5 + 0.25), 5);
    s.core.setParam('chord.reverbSend', 0.5); // 0.25, wet twice that
    o = out(s);
    expect(o.r).toBeCloseTo(M * (0.5 + 0.25 + 0.5), 5);
    s.core.setParam('chord.level', 0.375); // 0.25 post fader
    o = out(s);
    expect(o.l).toBeCloseTo(M * 0.25, 5);
    expect(o.r).toBeCloseTo(M * (0.5 + 0.0625 + 0.125), 5);
  });

  it('takes the distortion, the pattern filter and the compressor as inserts', () => {
    const s = held((sg) => (sg.params['chord.pan'] = 0));
    expect(out(s).l).toBeCloseTo(M, 5);
    s.core.setParam('chord.dist', 1); // fake: x2
    let o = out(s);
    expect(o.l).toBeCloseTo(M * 2, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.core.setParam('dist.amount', 0.3);
    expect(s.rig.log.find('dist4', 'setParam').map((c) => c.args)).toEqual([['amount', 0.3]]);
    s.core.setParam('pcf.target', 5); // PCF_TARGETS: off, bass1, bass2, drumA, drumB, chord; fake: x0.5
    o = out(s);
    expect(o.l).toBeCloseTo(M, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.core.setParam('comp.target', 6); // COMP_TARGETS: off, master, bass1, bass2, drumA, drumB, chord; fake: x0.25
    o = out(s);
    expect(o.l).toBeCloseTo(M * 0.25, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    expect(s.rig.comp[0].monoCalls).toBeGreaterThan(0);
    expect(s.rig.comp[0].stereoCalls).toBe(0);
  });

  it('has its own meter, after the fader', () => {
    const s = held((sg) => (sg.params['chord.level'] = 0.375));
    render(s, 4800, 128);
    s.core.takeMeters();
    render(s, 48000 / 25 + 128, 128);
    const m = s.core.takeMeters()!;
    expect(Array.from(m.subarray(0, 4))).toEqual([0, 0, 0, 0.5]);
    expect(m[4]).toBeCloseTo(0.25, 5);
    expect(m[5]).toBeCloseTo(M * 0.25 * C, 5);
    expect(m[6]).toBeCloseTo(M * (0.25 * C + 0.5), 5);
  });

  it('a queued mute waits for the end of the chord pattern', () => {
    const s = held((sg) => {
      sg.params['chord.pan'] = 0;
      sg.patterns.chord[0].length = 5;
    });
    render(s, 1000, 128);
    s.core.queueParam('chord.mute', 1);
    const { L, R } = render(s, 6 * S, 128);
    let left = -1;
    for (let i = 0; i < L.length && left < 0; i++) if (Math.abs(L[i] - M) > 1e-7) left = i;
    expect(left + 1000).toBe(5 * S - LEAD);
    expect(L[5 * S - 1000]).toBeLessThan(M * 0.01);
    expect(R.every((x) => Math.abs(x - M * 0.5) < 1e-6)).toBe(true);
    expect(s.applied).toEqual([['chord.mute', 1]]);
  });
});
