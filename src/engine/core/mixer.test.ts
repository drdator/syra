import { describe, expect, it } from 'vitest';
import { render, setup, song } from '../test/harness';

const C = Math.SQRT1_2; // equal-power center
const M = 0.7; // master gain at master.level 0.75

/** drumA outputs a constant 1 hard left, drumB a constant 0.5 hard right; everything settled. */
function dcRig() {
  const sg = song(120);
  sg.params['drumA.pan'] = 0;
  sg.params['drumB.pan'] = 1;
  const s = setup(sg);
  s.rig.kits[0].dc = 1;
  s.rig.kits[1].dc = 0.5;
  return s;
}

/** Value at the end of a render of `frames` (long enough for smoothers / crossfades). */
function settleOut(s: ReturnType<typeof setup>, frames = 4800) {
  const { L, R } = render(s, frames, 128);
  return { l: L[frames - 1], r: R[frames - 1], L, R };
}

describe('mixer gains', () => {
  it('unity fader at level 0.75, equal-power pan, master 0.7', () => {
    const s = setup(song(120));
    s.rig.kits[0].dc = 1;
    const { l, r, L } = settleOut(s, 256);
    expect(L[0]).toBeCloseTo(M * C, 6); // settled from the first sample
    expect(l).toBeCloseTo(M * C, 6);
    expect(r).toBeCloseTo(M * C, 6);
  });

  it('hard pans, level law (level / 0.75)^2, mute', () => {
    const s = dcRig();
    let o = settleOut(s, 256);
    expect(o.l).toBeCloseTo(M * 1, 6);
    expect(o.r).toBeCloseTo(M * 0.5, 6);
    s.core.setParam('drumA.level', 0.375); // gain 0.25
    s.core.setParam('drumB.level', 0); // silent
    o = settleOut(s);
    expect(o.l).toBeCloseTo(M * 0.25, 5);
    expect(o.r).toBeCloseTo(0, 5);
    s.core.setParam('drumA.level', 1); // (4/3)^2
    s.core.setParam('drumA.mute', 1);
    o = settleOut(s);
    expect(o.l).toBeCloseTo(0, 5);
    s.core.setParam('drumA.mute', 0);
    o = settleOut(s);
    expect(o.l).toBeCloseTo(M * (16 / 9), 5);
  });

  it('solo closes the fader of every device that is not soloed; solos add up; mute wins', () => {
    const s = dcRig();
    s.core.setParam('drumA.solo', 1);
    let o = settleOut(s);
    expect(o.l).toBeCloseTo(M * 1, 5);
    expect(o.r).toBeCloseTo(0, 5);
    s.core.setParam('drumB.solo', 1);
    o = settleOut(s);
    expect(o.l).toBeCloseTo(M * 1, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.core.setParam('drumA.mute', 1); // a muted device stays silent even when it is soloed
    o = settleOut(s);
    expect(o.l).toBeCloseTo(0, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.core.setParam('drumB.solo', 0); // drumA's solo still holds the others down
    o = settleOut(s);
    expect(o.l).toBeCloseTo(0, 5);
    expect(o.r).toBeCloseTo(0, 5);
    s.core.setParam('drumA.solo', 0); // no solo left: drumB is back at its level, drumA still muted
    o = settleOut(s);
    expect(o.l).toBeCloseTo(0, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
  });

  it('solo also takes the other devices out of the sends, and is smoothed', () => {
    const s = dcRig();
    s.rig.delay[0].wetL = 1;
    s.rig.delay[0].wetR = 0;
    s.core.setParam('drumB.delaySend', 1);
    expect(settleOut(s).l).toBeCloseTo(M * (1 + 0.5), 5); // drumA dry + drumB's delay wet
    s.core.setParam('drumA.solo', 1);
    const { L, R } = render(s, 4800, 128);
    let maxStep = 0;
    for (let i = 1; i < L.length; i++) maxStep = Math.max(maxStep, Math.abs(L[i] - L[i - 1]), Math.abs(R[i] - R[i - 1]));
    expect(maxStep).toBeLessThan(0.01);
    expect(L[4799]).toBeCloseTo(M * 1, 5);
    expect(R[4799]).toBeCloseTo(0, 5);
  });

  it('a song loaded with a solo on starts with the other devices silent', () => {
    const sg = song(120);
    sg.params['drumA.pan'] = 0;
    sg.params['drumB.pan'] = 1;
    sg.params['drumA.solo'] = 1;
    const s = setup(sg);
    s.rig.kits[0].dc = 1;
    s.rig.kits[1].dc = 0.5;
    const { L, R } = render(s, 256, 128);
    expect(L[0]).toBeCloseTo(M * 1, 6);
    expect(R[0]).toBe(0);
    expect(R[255]).toBe(0);
  });

  it('gain changes are smoothed (no jumps)', () => {
    const s = dcRig();
    render(s, 256, 128);
    s.core.setParam('drumA.mute', 1);
    s.core.setParam('drumB.pan', 0);
    const { L, R } = render(s, 4800, 128);
    let maxStep = 0;
    for (let i = 1; i < L.length; i++) maxStep = Math.max(maxStep, Math.abs(L[i] - L[i - 1]), Math.abs(R[i] - R[i - 1]));
    expect(maxStep).toBeLessThan(0.01);
    expect(L[0]).toBeGreaterThan(0.69); // still almost at the old value one sample later
  });

  it('master level law 0.7 * (level / 0.75)^2', () => {
    const s = dcRig();
    s.core.setParam('master.level', 0.375);
    expect(settleOut(s).l).toBeCloseTo(0.7 * 0.25, 5);
    s.core.setParam('master.level', 0);
    expect(settleOut(s).l).toBeCloseTo(0, 5);
  });

  it('post-fader mono delay send with gain delaySend^2; delay wet goes to master', () => {
    const s = dcRig();
    s.rig.delay[0].wetL = 1;
    s.rig.delay[0].wetR = 0;
    s.core.setParam('drumA.delaySend', 0.5); // 0.25
    s.core.setParam('drumA.level', 0.375); // 0.25 post fader
    const o = settleOut(s);
    // L: dry 0.25 + send 0.25 * 0.25; R: drumB dry only
    expect(o.l).toBeCloseTo(M * (0.25 + 0.0625), 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.core.setParam('drumA.mute', 1); // send is post-fader: muted too
    expect(settleOut(s).l).toBeCloseTo(0, 5);
  });

  it('post-fader mono reverb send with gain reverbSend^2, independent of the delay send', () => {
    const s = dcRig();
    s.rig.reverb[0].wetL = 0;
    s.rig.reverb[0].wetR = 1;
    s.rig.delay[0].wetL = 1;
    s.core.setParam('drumA.reverbSend', 0.5); // 0.25
    s.core.setParam('drumA.level', 0.375); // 0.25 post fader
    let o = settleOut(s);
    // Reverb wet lands on R only; the delay send is still 0, so L is the dry signal alone.
    expect(o.l).toBeCloseTo(M * 0.25, 5);
    expect(o.r).toBeCloseTo(M * (0.5 + 0.0625), 5);
    s.core.setParam('drumA.delaySend', 1); // delay wet on L: 0.25 * 1
    o = settleOut(s);
    expect(o.l).toBeCloseTo(M * (0.25 + 0.25), 5);
    expect(o.r).toBeCloseTo(M * (0.5 + 0.0625), 5);
    s.core.setParam('drumA.mute', 1); // both sends are post-fader: muted too
    o = settleOut(s);
    expect(o.l).toBeCloseTo(0, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
  });

  it('reverb params reach the reverb unit', () => {
    const s = dcRig();
    s.rig.log.clear();
    s.core.setParam('reverb.size', 0.9);
    s.core.setParam('reverb.decay', 0.1);
    s.core.setParam('reverb.damp', 0.2);
    s.core.setParam('reverb.level', 0.3);
    const calls = s.rig.log.find('reverb', 'setParam').slice(-4);
    expect(calls.map((c) => c.args)).toEqual([['size', 0.9], ['decay', 0.1], ['damp', 0.2], ['level', 0.3]]);
  });

  it('meters: post-fader device peaks and master peaks', () => {
    const s = dcRig();
    s.core.setParam('drumB.level', 0.375);
    render(s, 4800, 128);
    s.core.takeMeters();
    render(s, 48000 / 25 + 128, 128);
    const m = s.core.takeMeters()!;
    expect(m).not.toBeNull();
    expect(m[0]).toBe(0);
    expect(m[2]).toBeCloseTo(1, 6);
    expect(m[3]).toBeCloseTo(0.125, 5);
    expect(m[4]).toBe(0); // the chord synth, silent here
    expect(m[5]).toBeCloseTo(M, 5);
    expect(m[6]).toBeCloseTo(M * 0.125, 5);
    expect(s.core.takeMeters()).toBeNull();
  });
});

describe('insert routing', () => {
  it('dist only on devices whose dist switch is on, reset as it enters, crossfaded', () => {
    const s = dcRig();
    render(s, 256, 128);
    s.rig.log.clear();
    s.core.setParam('drumA.dist', 1);
    const { L, R } = render(s, 1000, 128);
    // 5 ms ramp at 48 kHz = 240 samples from 1 to 2 on L; R (drumB) untouched.
    expect(L[0]).toBeCloseTo(M * 1, 5);
    expect(L[120]).toBeCloseTo(M * 1.5, 5);
    expect(L[999]).toBeCloseTo(M * 2, 5);
    expect(R[999]).toBeCloseTo(M * 0.5, 5);
    expect(s.rig.log.calls.filter((c) => c.call === 'reset').map((c) => c.unit)).toEqual(['dist2']);
    s.core.setParam('drumA.dist', 0);
    expect(settleOut(s, 1000).l).toBeCloseTo(M * 1, 5);
  });

  it('dist.amount / dist.shape go to the distortion of every device', () => {
    const s = setup(song(120));
    s.core.setParam('dist.shape', 0.3);
    expect(s.rig.log.calls.filter((c) => c.call === 'setParam').map((c) => [c.unit, ...c.args])).toEqual([
      ['dist0', 'shape', 0.3],
      ['dist1', 'shape', 0.3],
      ['dist2', 'shape', 0.3],
      ['dist3', 'shape', 0.3],
      ['dist4', 'shape', 0.3],
    ]);
  });

  it('pattern filter on the selected device only; retarget fades out, resets, fades in', () => {
    const s = dcRig();
    s.core.setParam('pcf.target', 3); // drumA (PCF_TARGETS: off, bass1, bass2, drumA, drumB)
    let o = settleOut(s, 1000);
    expect(o.l).toBeCloseTo(M * 0.5, 5);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
    s.rig.log.clear();
    s.core.setParam('pcf.target', 4); // drumB
    o = settleOut(s, 1000);
    expect(o.l).toBeCloseTo(M * 1, 5);
    expect(o.r).toBeCloseTo(M * 0.25, 5);
    // L ramps back up over 240 samples, then R ramps down over the next 240.
    expect(o.L[239]).toBeLessThan(M * 1);
    expect(o.R[239]).toBeCloseTo(M * 0.5, 6);
    expect(o.L[240]).toBeCloseTo(M * 1, 6);
    expect(o.R[300]).toBeLessThan(M * 0.5);
    // Retargeted at frame 1000: the fade-out ends and the unit is reset exactly 240 frames later.
    expect(s.rig.log.calls.filter((c) => c.call === 'reset').map((c) => [c.unit, c.frame])).toEqual([['pcf', 1240]]);
    let maxStep = 0;
    for (let i = 1; i < o.L.length; i++) maxStep = Math.max(maxStep, Math.abs(o.L[i] - o.L[i - 1]), Math.abs(o.R[i] - o.R[i - 1]));
    expect(maxStep).toBeLessThan(0.005);
    s.core.setParam('pcf.target', 0);
    o = settleOut(s, 1000);
    expect(o.r).toBeCloseTo(M * 0.5, 5);
  });

  it('compressor mono on a device, stereo on the master', () => {
    const s = dcRig();
    s.core.setParam('comp.target', 5); // drumB (COMP_TARGETS: off, master, bass1, bass2, drumA, drumB)
    let o = settleOut(s, 1000);
    expect(o.l).toBeCloseTo(M * 1, 5);
    expect(o.r).toBeCloseTo(M * 0.125, 5);
    expect(s.rig.comp[0].monoCalls).toBeGreaterThan(0);
    expect(s.rig.comp[0].stereoCalls).toBe(0);
    s.core.setParam('comp.target', 1); // master
    o = settleOut(s, 1000);
    expect(o.l).toBeCloseTo(M * 0.25, 5);
    expect(o.r).toBeCloseTo(M * 0.125, 5);
    expect(s.rig.comp[0].stereoCalls).toBeGreaterThan(0);
  });

  it('dist -> pcf -> comp order and dist instance per device', () => {
    const s = setup(song(120));
    s.rig.kits[1].dc = 1; // drumB centre
    s.rig.dist[3].gain = 3;
    s.rig.pcf[0].gain = 0.5;
    s.rig.comp[0].gain = 0.25;
    // An order-sensitive comp: add after scaling would differ. Make the pcf additive to prove order.
    s.rig.pcf[0].process = (buf, from, to) => {
      for (let i = from; i < to; i++) buf[i] = buf[i] * 0.5 + 1;
    };
    s.core.setParam('drumB.dist', 1);
    s.core.setParam('pcf.target', 4);
    s.core.setParam('comp.target', 5);
    const o = settleOut(s, 1000);
    // ((1 * 3) * 0.5 + 1) * 0.25 = 0.625
    expect(o.l).toBeCloseTo(M * C * 0.625, 5);
  });
});

describe('delay time', () => {
  it('derives seconds from delay.steps, delay.triplet and tempo', () => {
    const s = setup(song(120));
    const d = s.rig.delay[0];
    expect(d.time).toBeCloseTo(0.375, 12); // default steps index 2 = 3 sixteenths at 120 bpm
    s.core.setParam('delay.steps', 0);
    expect(d.time).toBeCloseTo(0.125, 12);
    s.core.setParam('delay.triplet', 1);
    expect(d.time).toBeCloseTo(0.125 * (4 / 3), 12);
    s.core.setParam('delay.steps', 15);
    expect(d.time).toBeCloseTo(16 * 0.125 * (4 / 3), 12);
    s.core.setTempo(60);
    expect(d.time).toBeCloseTo(16 * 0.25 * (4 / 3), 12);
    s.rig.log.clear();
    s.core.setTempo(60); // unchanged: no call
    s.core.setParam('delay.feedback', 0.9);
    expect(s.rig.log.calls.map((c) => [c.call, ...c.args])).toEqual([['setParam', 'feedback', 0.9]]);
  });
});

describe('param routing', () => {
  it('routes every kind of param id to the right unit call', () => {
    const s = setup(song(120));
    s.core.setParam('bass2.envmod', 0.11);
    s.core.setParam('drumA.accent', 0.22);
    s.core.setParam('drumB.oh.decay', 0.33);
    s.core.setParam('drumA.bd.level', 0.44);
    s.core.setParam('comp.ratio', 0.55);
    s.core.setParam('pcf.q', 0.66);
    s.core.setParam('pcf.mode', 1);
    s.core.setParam('delay.pan', 0.1);
    expect(s.rig.log.calls.map((c) => [c.unit, c.call, ...c.args])).toEqual([
      ['bass2', 'setParam', 'envmod', 0.11],
      ['drumA', 'setAccent', 0.22],
      ['drumB', 'setVoiceParam', 'oh', 'decay', 0.33],
      ['drumA', 'setVoiceParam', 'bd', 'level', 0.44],
      ['comp', 'setParam', 'ratio', 0.55],
      ['pcf', 'setParam', 'q', 0.66],
      ['pcf', 'setParam', 'mode', 1],
      ['delay', 'setParam', 'pan', 0.1],
    ]);
  });
});
