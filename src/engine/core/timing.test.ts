import { describe, expect, it } from 'vitest';
import { bass, chord, drum, expectedStepFrame, frames, pcf, render, setup, song } from '../test/harness';

/** Every step of every bar has a bd hit, so drumA triggers mark step starts. */
function everyStep(tempo: number) {
  const s = song(tempo);
  drum(s, 'drumA', 0, 0, [...Array(16).keys()]);
  return s;
}

describe('step timing', () => {
  const cases: [number, number][] = [
    [120, 48000],
    [126, 44100],
    [133, 44100],
    [97.3, 48000],
    [250, 96000],
    [40, 88200],
    [174, 22050],
  ];
  for (const [tempo, sr] of cases) {
    it(`steps land on exact frames at ${tempo} bpm / ${sr} Hz`, () => {
      const s = setup(everyStep(tempo), sr);
      s.core.play();
      const S = (sr * 60) / tempo / 4;
      render(s, Math.ceil(S * 40) + 10, 128);
      const f = frames(s, 'drumA', 'trigger');
      expect(f.length).toBe(41);
      f.forEach((fr, k) => expect(fr).toBe(expectedStepFrame(k, S)));
      // Position messages coincide with the step starts.
      expect(s.positions.map((p) => p.frame)).toEqual(f);
      expect(s.positions.map((p) => p.step)).toEqual([...Array(41).keys()]);
    });
  }

  it('integer step lengths give exact multiples', () => {
    const s = setup(everyStep(120), 48000);
    s.core.play();
    render(s, 6000 * 32, 1000);
    expect(frames(s, 'drumA', 'trigger')).toEqual([...Array(32).keys()].map((k) => k * 6000));
  });

  it('does not drift over 10 minutes of song time', () => {
    const tempo = 133;
    const sr = 44100;
    const S = (sr * 60) / tempo / 4;
    const s = setup(everyStep(tempo), sr);
    s.core.play();
    const total = 10 * 60 * sr;
    render(s, total, 8192);
    const f = frames(s, 'drumA', 'trigger');
    const steps = Math.floor((total - 1) / S) + 1;
    expect(f.length).toBe(steps);
    let maxErr = 0;
    f.forEach((fr, k) => {
      maxErr = Math.max(maxErr, Math.abs(fr - k * S));
      expect(fr).toBe(expectedStepFrame(k, S));
    });
    expect(maxErr).toBeLessThan(1);
    // The 5000th step in closed form, to make the point without the helper:
    expect(f[5000]).toBe(Math.ceil(5000 * S - 1e-6));
  });

  it('shuffle delays odd steps by shuffle * step / 3', () => {
    for (const shuffle of [1, 0.5, 0.37]) {
      const s = setup(everyStep(120), 48000);
      s.core.setShuffle(shuffle);
      s.core.play();
      render(s, 6000 * 16, 128);
      const f = frames(s, 'drumA', 'trigger');
      f.forEach((fr, k) => expect(fr).toBe(expectedStepFrame(k, 6000, k & 1 ? (shuffle * 6000) / 3 : 0)));
    }
  });

  it('tempo change while playing keeps the phase within the step', () => {
    const s = setup(everyStep(120), 48000);
    s.core.play();
    render(s, 6000 * 4 + 3000, 128); // half way through step 4 (rendered with uneven chunk ends)
    s.core.setTempo(60); // step = 12000 frames
    render(s, 12000 * 5, 128);
    const f = frames(s, 'drumA', 'trigger');
    // Steps 0..4 at the old tempo, step 5 after the remaining half step at the new tempo.
    expect(f.slice(0, 7)).toEqual([0, 6000, 12000, 18000, 24000, 33000, 45000]);
  });

  it('tempo change inside a shuffle window keeps the swing proportion', () => {
    const s = setup(everyStep(120), 48000);
    s.core.setShuffle(1); // odd steps +2000
    s.core.play();
    render(s, 6000 + 1000, 128); // grid of step 1 passed (6000), step 1 fires at 8000
    s.core.setTempo(60); // f = 7000/6000 - 1 = 1/6 past the grid; new grid = now - 2000; +4000 swing
    render(s, 30000, 128);
    const f = frames(s, 'drumA', 'trigger');
    expect(f[0]).toBe(0);
    expect(f[1]).toBe(7000 - 2000 + 4000);
    expect(f[2]).toBe(7000 - 2000 + 12000);
  });
});

describe('chunking invariance', () => {
  function busySetup() {
    const s = song(133.7);
    s.shuffle = 0.37;
    drum(s, 'drumA', 0, 0, [0, 4, 8, 12]);
    drum(s, 'drumA', 0, 9, [2, 6, 10, 14], 2);
    drum(s, 'drumB', 0, 1, [4, 12]);
    drum(s, 'drumB', 0, 10, [...Array(16).keys()]);
    bass(s, 'bass1', 0, { 0: {}, 2: { slide: true, note: 3 }, 3: { note: 7 }, 6: { accent: true }, 9: { slide: true }, 13: { oct: 1 } }, 14);
    bass(s, 'bass2', 0, { 1: { slide: true }, 2: { slide: true }, 5: {} }, 7);
    pcf(s, 0, [0, 3, 6, 9]);
    chord(s, 0, { 0: { tie: true }, 1: { chord: 3 }, 4: { note: 5, accent: true }, 7: { tie: true }, 9: { oct: 1, tie: true }, 10: { oct: 1, tie: true } }, 11);
    s.params['chord.dist'] = 1;
    s.params['chord.reverbSend'] = 0.5;
    s.params['bass1.dist'] = 1;
    s.params['drumA.delaySend'] = 0.6;
    s.params['bass2.pan'] = 0.2;
    s.params['pcf.target'] = 2;
    s.params['comp.target'] = 1;
    s.params['bass1.duck'] = 0.6;
    s.params['drumB.duck'] = 1;
    s.params['duck.source'] = 1;
    s.params['duck.shape'] = 0.8;
    s.automation = [
      { t: 0, p: 'duck.amount', v: 1 },
      { t: 9.2, p: 'duck.amount', v: 0.35 },
      { t: 0, p: 'duck.release', v: 0.5 },
      { t: 7.3, p: 'duck.release', v: 0.9 },
      { t: 0, p: 'duck.source', v: 1 },
      { t: 11.5, p: 'duck.source', v: 0 },
      { t: 0, p: 'chord.duck', v: 0 },
      { t: 6.2, p: 'chord.duck', v: 0.8 },
      { t: 19, p: 'chord.duck', v: 0.3 },
      { t: 0, p: 'drumB.level', v: 0.75 },
      { t: 5.3, p: 'drumB.level', v: 0.2 },
      { t: 0, p: 'pcf.target', v: 2 },
      { t: 9.71, p: 'pcf.target', v: 4 },
      { t: 21, p: 'bass2.mute', v: 1 },
      { t: 0, p: 'bass2.mute', v: 0 },
      { t: 0, p: 'chord.pan', v: 0.5 },
      { t: 13.4, p: 'chord.pan', v: 0.1 },
    ];
    s.automation.sort((a, b) => a.t - b.t);
    s.arrangement.loop = { enabled: true, start: 0, end: 2 };
    return s;
  }

  function run(chunk: number) {
    const s = setup(busySetup(), 44100);
    s.rig.bass[0].value = 0.5;
    s.rig.bass[1].value = 0.3;
    s.rig.chord[0].value = 0.2;
    s.rig.kits[1].dc = 0.1;
    s.rig.delay[0].wetL = 0.5;
    s.rig.delay[0].wetR = 0.25;
    s.core.setMode('song');
    s.core.play(0);
    const a = render(s, 128000, chunk);
    // Mid-render edits at a frame every chunking reaches exactly.
    s.core.setTempo(97);
    s.core.setParam('drumA.dist', 1);
    s.core.setParam('drumA.duck', 0.45);
    s.core.setParam('bass1.duck', 0);
    s.core.setParam('duck.source', 2);
    s.core.setParam('duck.shape', 0.1);
    s.core.triggerDrum('drumB', 0, true);
    s.core.setParam('comp.target', 4);
    s.core.setShuffle(0.8);
    s.core.queueParam('bass1.mute', 1);
    s.core.queueParam('drumB.solo', 1);
    s.core.auditionChord(60, 3, true);
    const b = render(s, 150000, chunk);
    return { s, L: [...a.L, ...b.L], R: [...a.R, ...b.R] };
  }

  it('1 / 128 / 1000-frame calls give bit-identical output and events', () => {
    const r128 = run(128);
    const r1 = run(1);
    const r1000 = run(1000);
    for (const r of [r1, r1000]) {
      expect(Buffer.from(new Float32Array(r.L).buffer).equals(Buffer.from(new Float32Array(r128.L).buffer))).toBe(true);
      expect(Buffer.from(new Float32Array(r.R).buffer).equals(Buffer.from(new Float32Array(r128.R).buffer))).toBe(true);
      expect(r.s.rig.log.calls).toEqual(r128.s.rig.log.calls);
      expect(r.s.positions).toEqual(r128.s.positions);
      expect(r.s.applied).toEqual(r128.s.applied);
    }
    // Sanity: the run actually did things.
    expect(r128.s.rig.log.calls.length).toBeGreaterThan(100);
    expect(r128.L.some((x) => x !== 0)).toBe(true);
    expect(r128.s.applied).toEqual([['bass1.mute', 1], ['drumB.solo', 1]]);
  });
});
