import { describe, expect, it } from 'vitest';
import { render, setup, song } from '../test/harness';
import { ChannelFilter, FILTER_DEAD, filterHzFor, filterPositionFor } from './ChannelFilter';

const FS = 48000;
const M = 0.7; // master gain at master.level 0.75

/** The knob that puts the filter at a position (the inverse of filterPositionFor). */
const knobAt = (position: number) => 0.5 + Math.sign(position) * (FILTER_DEAD + Math.abs(position) * (0.5 - FILTER_DEAD));

function sine(hz: number, n: number, fs = FS): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = Math.sin((2 * Math.PI * hz * i) / fs);
  return x;
}

/** RMS of the last quarter of a buffer (after the filter has settled on the signal). */
function level(x: Float32Array): number {
  let s = 0;
  const from = Math.floor(x.length * 0.75);
  for (let i = from; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / (x.length - from));
}

const db = (gain: number) => 20 * Math.log10(gain);

/** The gain in dB a settled filter gives a sine. */
function gainDb(knob: number, hz: number, fs = FS): number {
  const f = new ChannelFilter(fs);
  f.set(knob);
  f.settle();
  const x = sine(hz, fs / 2, fs);
  const dry = level(x);
  f.process(x, 0, x.length);
  return db(level(x) / dry);
}

const biggestStep = (x: Float32Array) => x.reduce((m, v, i) => (i > 0 ? Math.max(m, Math.abs(v - x[i - 1])) : m), 0);

describe('channel filter: the knob', () => {
  it('is off in the middle and around it, a low-pass below and a high-pass above', () => {
    for (const k of [0.5, 0.48, 0.52, 0.49, 0.515, NaN]) expect(filterPositionFor(k), String(k)).toBe(0);
    expect(filterPositionFor(0)).toBe(-1);
    expect(filterPositionFor(1)).toBe(1);
    expect(filterPositionFor(-3)).toBe(-1);
    expect(filterPositionFor(7)).toBe(1);
    expect(filterPositionFor(0.47)).toBeLessThan(0);
    expect(filterPositionFor(0.53)).toBeGreaterThan(0);
    for (let k = 0.01; k <= 1; k += 0.01) expect(filterPositionFor(k), String(k)).toBeGreaterThanOrEqual(filterPositionFor(k - 0.01));
    for (const p of [-1, -0.5, -0.1, 0.1, 0.5, 1]) expect(filterPositionFor(knobAt(p))).toBeCloseTo(p, 12);
  });

  it('runs the low-pass from 20 kHz down to 100 Hz and the high-pass from 20 Hz up to 8 kHz', () => {
    expect(filterHzFor(-1e-9)).toBeCloseTo(20000, 0);
    expect(filterHzFor(-0.5)).toBeCloseTo(1414.2, 1);
    expect(filterHzFor(-1)).toBeCloseTo(100, 6);
    expect(filterHzFor(0)).toBe(20);
    expect(filterHzFor(0.5)).toBeCloseTo(400, 6);
    expect(filterHzFor(1)).toBeCloseTo(8000, 6);
  });
});

describe('channel filter: the sound', () => {
  it('off, it does not touch a sample, whatever it holds', () => {
    for (const knob of [0.5, 0.49, 0.52]) {
      const f = new ChannelFilter(FS);
      f.set(knob);
      const x = Float32Array.from([0.3, -1, NaN, Infinity, 1e30, -0, 1e-30, 0.123456789]);
      const before = Array.from(x);
      f.process(x, 0, x.length);
      expect(f.off).toBe(true);
      x.forEach((v, i) => expect(Object.is(v, before[i]), `knob ${knob} sample ${i}`).toBe(true));
    }
  });

  it('is 3 dB down at its cutoff, flat in the passband, and falls 12 dB per octave', () => {
    for (const p of [-0.75, -0.5, -0.25, 0.4, 0.6, 0.8]) {
      const hz = filterHzFor(p);
      const pass = p < 0 ? hz / 8 : hz * 4;
      expect(gainDb(knobAt(p), hz), `at the cutoff, position ${p}`).toBeCloseTo(-3.01, 1);
      expect(Math.abs(gainDb(knobAt(p), pass)), `in the passband, position ${p}`).toBeLessThan(0.1);
    }
    // Two and three octaves into the stop band of each.
    const lp = knobAt(-0.75);
    const lpHz = filterHzFor(-0.75);
    expect(gainDb(lp, lpHz * 4)).toBeCloseTo(-24, 0);
    expect(gainDb(lp, lpHz * 8) - gainDb(lp, lpHz * 4)).toBeCloseTo(-12, 0);
    const hp = knobAt(0.6);
    const hpHz = filterHzFor(0.6);
    expect(gainDb(hp, hpHz / 4)).toBeCloseTo(-24, 0);
    expect(gainDb(hp, hpHz / 8) - gainDb(hp, hpHz / 4)).toBeCloseTo(-12, 0);
  });

  it('at its ends: a low-pass at 100 Hz, a high-pass at 8 kHz', () => {
    expect(gainDb(0, 50)).toBeGreaterThan(-0.5);
    expect(gainDb(0, 100)).toBeCloseTo(-3.01, 1);
    expect(gainDb(0, 3200)).toBeLessThan(-55);
    expect(gainDb(1, 16000)).toBeGreaterThan(-0.5);
    expect(gainDb(1, 8000)).toBeCloseTo(-3.01, 1);
    expect(gainDb(1, 250)).toBeLessThan(-55);
  });

  it('just off the centre it is all but the dry signal', () => {
    // The low-pass starts at 20 kHz and the high-pass at 20 Hz, both faded in from nothing.
    for (const hz of [40, 1000, 8000]) expect(Math.abs(gainDb(0.5 - FILTER_DEAD - 0.01, hz)), `low-pass at ${hz} Hz`).toBeLessThan(0.1);
    for (const hz of [200, 1000, 8000]) expect(Math.abs(gainDb(0.5 + FILTER_DEAD + 0.01, hz)), `high-pass at ${hz} Hz`).toBeLessThan(0.1);
  });

  it('works at every sample rate, with the low-pass kept under half of it', () => {
    for (const fs of [22050, 44100, 96000]) {
      expect(gainDb(knobAt(-0.5), filterHzFor(-0.5), fs), `${fs}`).toBeCloseTo(-3.01, 1);
      expect(gainDb(knobAt(0.5), filterHzFor(0.5), fs), `${fs}`).toBeCloseTo(-3.01, 1);
      const f = new ChannelFilter(fs);
      f.set(0.5 - FILTER_DEAD - 0.001); // 20 kHz asked for
      f.settle();
      const x = sine(1000, 4096, fs);
      f.process(x, 0, x.length);
      for (const v of x) expect(Number.isFinite(v)).toBe(true);
    }
  });
});

describe('channel filter: turning it', () => {
  /** A run with knob changes at set frames, cut into calls of `chunk` frames. */
  function turned(chunk: number): Float32Array {
    const f = new ChannelFilter(FS);
    const x = new Float32Array(FS / 2);
    for (let i = 0; i < x.length; i++) x[i] = 0.6 * Math.sin(i * 0.05) + 0.3 * Math.sin(i * 1.1) + (i % 4800 < 600 ? 0.4 : 0);
    const changes: [number, number][] = [[0, 0.5], [1000, 0], [5000, 1], [9000, 0.5], [12000, 0.3], [12001, 0.7], [16000, 0.51], [20000, 0.9]];
    let next = 0;
    for (let at = 0; at < x.length; ) {
      while (next < changes.length && changes[next][0] === at) f.set(changes[next++][1]);
      let to = Math.min(at + chunk, x.length);
      if (next < changes.length && changes[next][0] < to) to = changes[next][0];
      f.process(x, at, to);
      at = to;
    }
    return x;
  }

  it('gives the same samples however the calls are cut', () => {
    const whole = turned(1 << 30);
    for (const chunk of [1, 7, 128, 1000]) expect(Array.from(turned(chunk)), `chunk ${chunk}`).toEqual(Array.from(whole));
    for (const v of whole) expect(Number.isFinite(v) && Math.abs(v) < 4).toBe(true);
  });

  it('does not click when the knob jumps: off to either end, back, and from one end to the other', () => {
    const tone = sine(500, FS);
    const inputStep = biggestStep(tone);
    for (const [from, to] of [[0.5, 0], [0.5, 1], [0, 0.5], [1, 0.5], [0, 1], [1, 0]]) {
      const f = new ChannelFilter(FS);
      f.set(from);
      f.settle();
      const x = tone.slice();
      f.process(x, 0, FS / 2);
      f.set(to);
      f.process(x, FS / 2, FS);
      expect(biggestStep(x), `${from} -> ${to}`).toBeLessThan(inputStep * 1.5);
    }
    // And a constant signal (as far from a tone as it gets): the high-pass takes it away smoothly.
    const f = new ChannelFilter(FS);
    const dc = new Float32Array(FS / 2).fill(1);
    f.process(dc, 0, 100);
    f.set(1);
    f.process(dc, 100, dc.length);
    expect(dc[99]).toBe(1);
    expect(biggestStep(dc)).toBeLessThan(0.05);
    expect(Math.abs(dc[dc.length - 1])).toBeLessThan(1e-4);
  });

  it('back in the middle it lets go of the channel again', () => {
    const f = new ChannelFilter(FS);
    f.set(0);
    f.settle();
    expect(f.off).toBe(false);
    f.set(0.5);
    const x = sine(300, FS);
    f.process(x, 0, FS / 2);
    expect(f.off).toBe(true);
    const tail = sine(300, FS).subarray(FS / 2);
    expect(Array.from(x.subarray(FS / 2))).toEqual(Array.from(tail));
  });
});

describe('channel filter: in the mixer', () => {
  /** drumA outputs a constant 1 hard left, drumB a constant 0.5 hard right; everything settled. */
  function dcRig(edit: (sg: ReturnType<typeof song>) => void = () => {}) {
    const sg = song(120);
    sg.params['drumA.pan'] = 0;
    sg.params['drumB.pan'] = 1;
    edit(sg);
    const s = setup(sg);
    s.rig.kits[0].dc = 1;
    s.rig.kits[1].dc = 0.5;
    return s;
  }

  it('in the middle (where a song without the knob is) the channel is as it was', () => {
    for (const knob of [undefined, 0.5, 0.51]) {
      const s = dcRig((sg) => {
        if (knob === undefined) delete (sg.params as Record<string, number>)['drumA.filter'];
        else sg.params['drumA.filter'] = knob;
      });
      const { L, R } = render(s, 4800, 128);
      expect(Array.from(new Set(L)), String(knob)).toEqual([Math.fround(M)]);
      expect(Array.from(new Set(R)), String(knob)).toEqual([Math.fround(M * 0.5)]);
    }
  });

  it('filters its own channel only: a high-pass takes a constant signal away, a low-pass keeps it', () => {
    const hp = dcRig((sg) => (sg.params['drumA.filter'] = 1));
    const a = render(hp, 4800, 128);
    expect(Math.abs(a.L[4799])).toBeLessThan(1e-4);
    expect(Array.from(new Set(a.R))).toEqual([Math.fround(M * 0.5)]);

    const lp = dcRig((sg) => (sg.params['drumB.filter'] = 0));
    const b = render(lp, 48000, 128);
    expect(b.R[47999]).toBeCloseTo(M * 0.5, 4);
    expect(Array.from(new Set(b.L))).toEqual([Math.fround(M)]);
  });

  it('a turn of the knob while playing glides: no jump in the output', () => {
    const s = dcRig();
    render(s, 1000, 128);
    s.core.setParam('drumA.filter', 1);
    const { L } = render(s, 9600, 128);
    expect(L[0]).toBeCloseTo(M, 3);
    expect(biggestStep(L)).toBeLessThan(0.05 * M);
    expect(Math.abs(L[9599])).toBeLessThan(1e-3);
  });
});
