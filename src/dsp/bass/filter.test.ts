import { describe, expect, it } from 'vitest';
import { BassVoice } from './BassVoice';
import { DiodeLadder, LADDER_K_OSC } from './DiodeLadder';
import { centroid, fractionAbove, powerSpectrum, render, setParams } from './testing';

const FS = 48000;

function sustained(params: Record<string, number>, note = 36, length = 16384): Float32Array {
  const v = new BassVoice(FS);
  setParams(v, params);
  v.reset();
  return render(v, length, [{ at: 0, type: 'on', note }]);
}

function bandPower(x: Float32Array, from: number, lo: number, hi: number): number {
  const n = 8192;
  const p = powerSpectrum(x, from, n);
  let s = 0;
  for (let k = Math.round((lo * n) / FS); k <= Math.round((hi * n) / FS); k++) s += p[k];
  return s;
}

/** Small-signal gain of the bare ladder at frequency f. */
function ladderGain(fs: number, fr: number, k: number, f: number): number {
  const d = new DiodeLadder(fs, 40);
  d.setCutoff(fr);
  d.k = k;
  const amp = 1e-4;
  const n = Math.round(fs * 0.4);
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const w = (2 * Math.PI * f * i) / fs;
    const y = d.process(amp * Math.sin(w));
    if (i >= n / 2) {
      re += y * Math.cos(w);
      im += y * Math.sin(w);
    }
  }
  return (2 * Math.hypot(re, im)) / (n / 2) / amp;
}

describe('diode ladder core', () => {
  it('has unity DC gain without feedback and the coupled-ladder response at the ringing frequency', () => {
    expect(ladderGain(96000, 1000, 0, 20)).toBeCloseTo(1, 1);
    // open-loop gain at the ringing frequency is 1/17 (-24.6 dB) for the coupled ladder
    expect(ladderGain(96000, 1000, 0, 1000)).toBeCloseTo(1 / 17, 2);
  });

  it('resonance peak grows with feedback and peaks at the set frequency', () => {
    let prev = 0;
    for (const k of [0, 8, 12, 15, 16, 16.8]) {
      const g = ladderGain(96000, 2000, k, 2000);
      expect(g).toBeGreaterThan(prev);
      prev = g;
    }
    // near the edge: > 30 dB above the no-feedback response there and above the passband, but finite
    expect(prev).toBeGreaterThan(30 / 17);
    expect(prev).toBeLessThan(100);
    // the peak sits at the set frequency
    expect(ladderGain(96000, 2000, 16.8, 2000)).toBeGreaterThan(ladderGain(96000, 2000, 16.8, 1900));
    expect(ladderGain(96000, 2000, 16.8, 2000)).toBeGreaterThan(ladderGain(96000, 2000, 16.8, 2100));
  });

  it('rings long but does not self-oscillate at maximum feedback', () => {
    for (const fr of [300, 2000, 12000]) {
      const d = new DiodeLadder(96000, 40);
      d.setCutoff(fr);
      d.k = 0.99 * LADDER_K_OSC;
      let early = 0;
      let late = 0;
      for (let i = 0; i < 96000; i++) {
        const y = Math.abs(d.process(i < 10 ? 0.5 : 0));
        if (i > 960 && i < 1920) early = Math.max(early, y);
        if (i > 86400) late = Math.max(late, y);
      }
      expect(early).toBeGreaterThan(1e-4);
      expect(late).toBeLessThan(early * 1e-3);
    }
  });

  it('stays bounded with huge input at maximum feedback', () => {
    const d = new DiodeLadder(88200, 40);
    d.k = LADDER_K_OSC * 1.5; // beyond the edge
    let m = 0;
    for (let i = 0; i < 88200; i++) {
      d.setCutoff(20 + 20000 * Math.abs(Math.sin(i * 0.001)));
      const y = d.process(i % 200 < 100 ? 50 : -50);
      expect(Number.isFinite(y)).toBe(true);
      m = Math.max(m, Math.abs(y));
    }
    expect(m).toBeLessThan(2);
  });
});

describe('voice filter', () => {
  it('brightness rises monotonically with cutoff', () => {
    let prev = 0;
    for (const cutoff of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
      const c = centroid(sustained({ cutoff, envmod: 0 }), FS, 4096, 8192);
      expect(c).toBeGreaterThan(prev * 1.1);
      prev = c;
    }
  });

  it('brightness at the envelope peak rises monotonically with env mod, at any reso', () => {
    for (const reso of [0, 0.6, 1]) {
      let prev = 0;
      for (const envmod of [0, 0.25, 0.5, 0.75, 1]) {
        const c = centroid(sustained({ envmod, reso }), FS, 64, 2048);
        expect(c).toBeGreaterThan(prev * 1.2);
        prev = c;
      }
    }
  });

  // (with resonance the boosted band moves past a fixed split frequency, so the energy fraction
  // is only monotonic without it; the centroid tests above cover the resonant case)
  it('energy above 1 kHz rises with cutoff (no resonance)', () => {
    let prev = -1;
    for (const cutoff of [0, 0.25, 0.5, 0.75, 1]) {
      const f = fractionAbove(sustained({ cutoff, envmod: 0, reso: 0 }), FS, 4096, 8192, 1000);
      expect(f).toBeGreaterThan(prev);
      prev = f;
    }
  });

  it('resonance peak grows with reso', () => {
    const fr = 300 * Math.pow(8, 0.5);
    const ref = bandPower(sustained({ reso: 0, envmod: 0, cutoff: 0.5 }), 8000, fr / 1.1, fr * 1.1);
    let prev = 0.99;
    for (const reso of [0.2, 0.4, 0.6, 0.8, 1]) {
      const g = bandPower(sustained({ reso, envmod: 0, cutoff: 0.5 }), 8000, fr / 1.1, fr * 1.1) / ref;
      expect(g).toBeGreaterThan(prev);
      prev = g;
    }
    expect(prev).toBeGreaterThan(100); // > 20 dB
  });
});
