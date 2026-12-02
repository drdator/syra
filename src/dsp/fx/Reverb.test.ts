import { describe, expect, test } from 'vitest';
import { Reverb, hfRatioFor, rt60For } from './Reverb';
import {
  RATES,
  allFinite,
  band,
  chunked,
  correlation,
  db,
  drumLoop,
  fft,
  kurtosis,
  maxClick,
  noise,
  peak,
  perf,
  rms,
  rt60,
  sine,
} from './testutil';
import { Rng } from '../util';

type P = Partial<Record<'size' | 'decay' | 'damp' | 'level', number>>;

function make(sr: number, p: P = {}): Reverb {
  const r = new Reverb(sr);
  for (const [k, v] of Object.entries(p)) r.setParam(k as keyof P, v);
  r.reset(); // jump smoothed params to their targets
  return r;
}

function render(r: Reverb, send: Float32Array, chunk = 128): { L: Float32Array; R: Float32Array } {
  const L = new Float32Array(send.length);
  const R = new Float32Array(send.length);
  chunked(send.length, chunk, (a, b) => r.process(send, L, R, a, b));
  return { L, R };
}

function impulse(sr: number, p: P, seconds: number) {
  const n = Math.round(sr * seconds);
  const send = new Float32Array(n);
  send[0] = 1;
  return render(make(sr, p), send);
}

/** Mean power of the IR spectrum in [f0, f1] (energy over the whole IR). */
function bandEnergy(x: Float32Array, f0: number, f1: number, sr: number): number {
  let N = 1;
  while (N < x.length) N <<= 1;
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  re.set(x);
  fft(re, im);
  let s = 0;
  let c = 0;
  for (let k = Math.ceil((f0 * N) / sr); k <= Math.floor((f1 * N) / sr); k++) {
    s += re[k] * re[k] + im[k] * im[k];
    c++;
  }
  return s / c;
}

/**
 * Spectral "peakiness" of x[from..from + segs * 1024): Welch-averaged (Hann, 2048, 50 % overlap)
 * power spectrum, each bin divided by the median of its +-40 neighbours; returns the max of that in
 * [f0, f1], in dB. Strong individual resonances (metallic ringing) stand out; noise gives a few dB.
 */
function peakToLocalMedian(x: ArrayLike<number>, from: number, segs: number, f0: number, f1: number, sr: number): number {
  const N = 2048;
  const p = new Float64Array(N / 2);
  for (let s = 0; s < segs; s++) {
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = x[from + s * (N / 2) + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
    fft(re, im);
    for (let k = 0; k < N / 2; k++) p[k] += re[k] * re[k] + im[k] * im[k];
  }
  let worst = 0;
  const tmp: number[] = [];
  for (let k = Math.ceil((f0 * N) / sr); k <= Math.floor((f1 * N) / sr); k++) {
    tmp.length = 0;
    for (let j = k - 40; j <= k + 40; j++) if (j !== k) tmp.push(p[j]);
    tmp.sort((a, b) => a - b);
    worst = Math.max(worst, p[k] / tmp[tmp.length >> 1]);
  }
  return 10 * Math.log10(worst);
}

describe('Reverb', () => {
  test('RT60 at mid frequencies follows the decay mapping (several decay / size, 44.1 and 96 kHz)', () => {
    const rows: string[] = [];
    for (const sr of [44100, 96000]) {
      for (const [decay, size] of [
        [0, 0.5],
        [0.4, 0],
        [0.4, 0.5],
        [0.4, 1],
        [0.7, 0.5],
        [1, 1],
      ]) {
        const T = rt60For(decay);
        const { L, R } = impulse(sr, { decay, size }, T * 0.9 + 0.4);
        const m = rt60([band(L, 1000, sr), band(R, 1000, sr)], sr);
        rows.push(`sr=${sr} decay=${decay} size=${size}: RT60(1k) ${m.toFixed(2)} s (mapping ${T.toFixed(2)})`);
        expect(m / T, rows[rows.length - 1]).toBeGreaterThan(0.85);
        expect(m / T, rows[rows.length - 1]).toBeLessThan(1.15);
      }
    }
    console.log(rows.join('\n'));
    expect(rt60For(0)).toBeCloseTo(0.3, 9);
    expect(rt60For(1)).toBeCloseTo(10, 9);
  }, 60000);

  test('damping: highs decay faster than mids, more so with damp up', () => {
    const sr = 48000;
    const ratios: number[] = [];
    for (const damp of [0, 0.5, 1]) {
      const { L, R } = impulse(sr, { decay: 0.55, damp }, 2.5);
      const mid = rt60([band(L, 1000, sr), band(R, 1000, sr)], sr);
      const hi = rt60([band(L, 8000, sr), band(R, 8000, sr)], sr);
      ratios.push(hi / mid);
      console.log(`damp ${damp}: RT60 1k ${mid.toFixed(2)} s, 8k ${hi.toFixed(2)} s, ratio ${(hi / mid).toFixed(2)} (design ${hfRatioFor(damp).toFixed(2)})`);
    }
    expect(ratios[0]).toBeLessThan(0.75); // natural: highs already shorter at damp 0
    expect(ratios[0]).toBeGreaterThan(0.45);
    expect(ratios[1]).toBeLessThan(ratios[0] * 0.7);
    expect(ratios[2]).toBeLessThan(ratios[1] * 0.85);
    expect(ratios[2]).toBeLessThan(0.25); // clearly dark
  });

  test('low cut on the input (>= 12 dB/oct below ~170 Hz), gentle high cut', () => {
    const sr = 48000;
    const { L, R } = impulse(sr, { decay: 0.3, damp: 0 }, 1.5);
    const mix = L.map((v, i) => v + R[i]);
    const ref = bandEnergy(mix, 800, 1200, sr);
    const at = (f: number) => 10 * Math.log10(bandEnergy(mix, f * 0.9, f * 1.1, sr) / ref);
    const e40 = at(40);
    const e80 = at(80);
    const e160 = at(160);
    const e400 = at(400);
    const e12k = at(12000);
    console.log(`IR energy re 1 kHz: 40 Hz ${e40.toFixed(1)} dB, 80 Hz ${e80.toFixed(1)}, 160 Hz ${e160.toFixed(1)}, 400 Hz ${e400.toFixed(1)}, 12 kHz ${e12k.toFixed(1)}`);
    expect(e40).toBeLessThan(-24);
    expect(e80 - e40).toBeGreaterThan(10); // slope between 40 and 80 Hz: >= ~12 dB/oct
    expect(e80).toBeLessThan(-11);
    expect(Math.abs(e400)).toBeLessThan(3);
    expect(e12k).toBeLessThan(-3);
    expect(e12k).toBeGreaterThan(-20);
    // no DC at the output, even with a DC send
    const dc = new Float32Array(sr * 3).fill(0.5);
    const out = render(make(sr), dc);
    expect(Math.abs(out.L.slice(sr).reduce((a, b) => a + b, 0) / (2 * sr))).toBeLessThan(1e-5);
  });

  test('dense, smooth tail on an impulse: noise-like statistics and no dominant spectral peaks', () => {
    const rows: string[] = [];
    const res: number[][] = [];
    for (const sr of [48000, 96000]) {
      for (const size of [0, 0.5, 1]) {
        const { L, R } = impulse(sr, { size, decay: 0.5, damp: 0.3 }, 2);
        // kurtosis of 20 ms windows of the tail from 120 ms on (Gaussian noise: 3)
        const ks: number[] = [];
        for (let t = 0.12; t < 0.6; t += 0.02) {
          const a = Math.round(t * sr);
          ks.push(kurtosis(L, a, a + Math.round(0.02 * sr)));
        }
        const kMax = Math.max(...ks);
        const kMean = ks.reduce((a, b) => a + b, 0) / ks.length;
        // spectral peakiness of the tail vs. equally analysed, equally decaying Gaussian noise
        const from = Math.round(0.15 * sr);
        const segs = Math.floor((0.5 * sr) / 1024) - 1;
        const tail = peakToLocalMedian(L, from, segs, 300, 6000, sr);
        const env = rms(L, from, from + (segs + 1) * 1024);
        const rng = new Rng(1);
        const nz = new Float32Array(L.length);
        for (let i = 0; i < nz.length; i++) {
          let g = 0;
          for (let k = 0; k < 6; k++) g += rng.noise();
          nz[i] = g * env * Math.pow(10, (-3 * (i - from)) / (rt60For(0.5) * sr));
        }
        const ref = peakToLocalMedian(nz, from, segs, 300, 6000, sr);
        rows.push(`sr=${sr} size=${size}: tail kurtosis mean ${kMean.toFixed(2)} max ${kMax.toFixed(2)}; spectral peak/local median ${tail.toFixed(1)} dB (decaying noise: ${ref.toFixed(1)} dB)`);
        res.push([kMean, kMax, tail, ref]);
      }
    }
    console.log(rows.join('\n'));
    for (const [kMean, kMax, tail, ref] of res) {
      expect(kMean).toBeLessThan(3.6);
      expect(kMax).toBeLessThan(5);
      expect(tail).toBeLessThan(ref + 3);
    }
  }, 60000);

  test('stereo: decorrelated, balanced, mono sum keeps the energy without spectral holes', () => {
    const sr = 48000;
    // steady state with a noise send
    const send = noise(sr * 6, 0.3, 4);
    const { L, R } = render(make(sr), send);
    const a = sr * 2;
    const c = correlation(L, R, a, L.length);
    const bal = db(rms(L, a) / rms(R, a));
    const M = L.map((v, i) => (v + R[i]) / Math.SQRT2);
    const monoLoss = db(rms(M, a) / Math.sqrt((rms(L, a) ** 2 + rms(R, a) ** 2) / 2));
    // impulse tail too
    const ir = impulse(sr, {}, 2);
    const ct = correlation(ir.L, ir.R, Math.round(0.1 * sr), Math.round(1.2 * sr));
    const balT = db(rms(ir.L, 4800) / rms(ir.R, 4800));
    // octave-band mono loss: no band may lose more than a few dB
    const bands: string[] = [];
    let worst = 0;
    for (const f of [250, 500, 1000, 2000, 4000, 8000]) {
      const lb = band(L, f, sr, 1.4, 2);
      const rb = band(R, f, sr, 1.4, 2);
      const mb = band(M, f, sr, 1.4, 2);
      const loss = db(rms(mb, a) / Math.sqrt((rms(lb, a) ** 2 + rms(rb, a) ** 2) / 2));
      worst = Math.min(worst, loss);
      bands.push(`${f}:${loss.toFixed(1)}`);
    }
    console.log(
      `noise send: L/R correlation ${c.toFixed(3)}, balance ${bal.toFixed(2)} dB, mono-sum change ${monoLoss.toFixed(2)} dB (bands ${bands.join(' ')}); impulse tail: correlation ${ct.toFixed(3)}, balance ${balT.toFixed(2)} dB`,
    );
    expect(Math.abs(c)).toBeLessThan(0.15);
    expect(Math.abs(ct)).toBeLessThan(0.15);
    expect(Math.abs(bal)).toBeLessThan(1);
    expect(Math.abs(balT)).toBeLessThan(1);
    expect(Math.abs(monoLoss)).toBeLessThan(1.5);
    expect(worst).toBeGreaterThan(-3);
  });

  test('level: calibrated wet return, silent at 0, taper', () => {
    const sr = 48000;
    const loop = drumLoop(sr, 8, 0.6);
    const send = loop.map((v) => v * 0.25); // send knob ~0.5
    const { L, R } = render(make(sr), send);
    const a = sr * 2;
    const dry = rms(loop, a);
    const wetL = db(rms(L, a) / dry);
    const wetR = db(rms(R, a) / dry);
    console.log(`defaults, 0.6-peak drum loop at send 0.25: wet RMS ${wetL.toFixed(1)} / ${wetR.toFixed(1)} dB re dry loop RMS; wet peak ${Math.max(peak(L), peak(R)).toFixed(3)}`);
    for (const w of [wetL, wetR]) {
      expect(w).toBeGreaterThan(-14);
      expect(w).toBeLessThan(-10);
    }
    // level 0: outL/outR untouched; level taper is quadratic (0.35 -> 0.7 = +12 dB)
    const r0 = make(sr, { level: 0 });
    const oL = sine(20000, 300, sr, 0.2);
    const oR = sine(20000, 500, sr, 0.2);
    const l0 = oL.slice();
    const rr0 = oR.slice();
    r0.process(send, oL, oR, 0, 20000);
    expect(oL).toEqual(l0);
    expect(oR).toEqual(rr0);
    const half = render(make(sr, { level: 0.35 }), send);
    expect(db(rms(L, a) / rms(half.L, a))).toBeCloseTo(12.04, 1);
  });

  test('outL/outR are added to, not overwritten', () => {
    const sr = 44100;
    const send = noise(20000, 0.5);
    const a = render(make(sr), send);
    const L = sine(20000, 300, sr, 0.3);
    const R = sine(20000, 500, sr, 0.3);
    const L0 = L.slice();
    const R0 = R.slice();
    make(sr).process(send, L, R, 0, 20000);
    for (let i = 0; i < 20000; i += 7) {
      expect(Math.abs(L[i] - (L0[i] + a.L[i]))).toBeLessThan(1e-6);
      expect(Math.abs(R[i] - (R0[i] + a.R[i]))).toBeLessThan(1e-6);
    }
  });

  test('decay = 1 with 60 s of loud input stays bounded; every knob flapping stays bounded', () => {
    const sr = 48000;
    const r = make(sr, { decay: 1, size: 1, damp: 0, level: 1 });
    const blk = 128;
    const send = new Float32Array(blk);
    const L = new Float32Array(blk);
    const R = new Float32Array(blk);
    const rng = new Rng(9);
    let pk = 0;
    let lateRms = 0;
    let phase = 0;
    const blocks = (60 * sr) / blk;
    for (let b = 0; b < blocks; b++) {
      for (let i = 0; i < blk; i++) {
        phase += 55 / sr;
        send[i] = 0.5 * (2 * (phase % 1) - 1) + 0.4 * rng.noise(); // peaks ~0.9
      }
      L.fill(0);
      R.fill(0);
      r.process(send, L, R, 0, blk);
      if (!allFinite(L) || !allFinite(R)) throw new Error('non-finite');
      pk = Math.max(pk, peak(L), peak(R));
      if (b > blocks - 1000) lateRms += rms(L) ** 2;
    }
    lateRms = Math.sqrt(lateRms / 999);
    console.log(`decay 1, size 1, level 1, 60 s of 0.9-peak input: wet peak ${pk.toFixed(2)}, final RMS ${lateRms.toFixed(2)}`);
    expect(pk).toBeLessThan(40); // linear steady state of a 10 s tail at full level; bounded
    // flapping: every knob jumps every block (and sometimes every sample) for 20 s
    const f = make(sr);
    let fpk = 0;
    for (let b = 0; b < (20 * sr) / blk; b++) {
      for (let i = 0; i < blk; i++) send[i] = rng.noise() * 0.9;
      L.fill(0);
      R.fill(0);
      if (b % 50 < 25) {
        for (let i = 0; i < blk; i++) {
          f.setParam('size', (i & 1) ^ (b & 1));
          f.setParam('decay', rng.next() < 0.5 ? 1 : 0);
          f.process(send, L, R, i, i + 1);
        }
      } else {
        f.setParam('size', rng.next());
        f.setParam('decay', rng.next());
        f.setParam('damp', rng.next());
        f.setParam('level', rng.next());
        f.process(send, L, R, 0, blk);
      }
      if (!allFinite(L) || !allFinite(R)) throw new Error('non-finite (flapping)');
      fpk = Math.max(fpk, peak(L), peak(R));
    }
    console.log(`knob flapping 20 s: wet peak ${fpk.toFixed(2)}`);
    expect(fpk).toBeLessThan(40);
  }, 60000);

  test('parameter changes while ringing do not click (size glides, decay / damp / level smooth)', () => {
    for (const sr of [44100, 96000]) {
      const n = sr * 6;
      const send = sine(n, 220, sr, 0.3);
      // fade the tone in: a hard onset would leave a broadband tail that the click detector sees
      for (let i = 0; i < sr * 0.2; i++) send[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / (sr * 0.2));
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      const r = make(sr, { decay: 0.6 });
      const changes: [number, () => void][] = [
        [2, () => r.setParam('size', 1)],
        [2.8, () => r.setParam('size', 0)],
        [3.4, () => r.setParam('decay', 0)],
        [3.9, () => r.setParam('damp', 1)],
        [4.4, () => r.setParam('level', 0.2)],
        [4.9, () => r.setParam('decay', 1)],
      ];
      chunked(n, 64, (a, b) => {
        for (const [t, fn] of changes) if (a <= t * sr && t * sr < b) fn();
        r.process(send, L, R, a, b);
      });
      const steady = maxClick(L, sr, 2 * sr - 64);
      const during = Math.max(maxClick(L, 2 * sr - 64, n), maxClick(R, 2 * sr - 64, n));
      for (const t of [2, 2.8, 3.4, 3.9, 4.4, 4.9]) console.log(`  change at ${t}s: ${maxClick(L, Math.round(t * sr) - 64, Math.round((t + 0.5) * sr)).toExponential(2)}`);
      const scale = peak(L, sr, 2 * sr);
      console.log(`sr=${sr}: click detector steady ${steady.toExponential(2)}, during changes ${during.toExponential(2)} (signal peak ${scale.toFixed(2)})`);
      // a 220 Hz tone's own 4th difference is ~5e-6 x amplitude; a 1 % step would read ~3e-2 x amplitude
      expect(during).toBeLessThan(1e-3 * Math.max(scale, 0.1));
    }
  });

  test('modulation: pitch wobble on a sustained tone is inaudible', () => {
    const sr = 48000;
    const n = sr * 12;
    const send = sine(n, 440, sr, 0.3);
    const { L } = render(make(sr, { decay: 0.8 }), send);
    // 8 s analysis window (0.125 Hz bins): energy within +-1.5 Hz of 440 vs the 400..480 Hz band
    const from = sr * 4;
    const N = 1 << 19; // 10.9 s zero-padded
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    const len = sr * 8;
    for (let i = 0; i < len; i++) re[i] = L[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1)));
    fft(re, im);
    let inner = 0;
    let outer = 0;
    for (let k = Math.floor((400 * N) / sr); k <= Math.ceil((480 * N) / sr); k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const f = (k * sr) / N;
      if (Math.abs(f - 440) <= 1.5) inner += p;
      outer += p;
    }
    console.log(`sustained 440 Hz: ${(100 * (inner / outer)).toFixed(3)} % of the 400..480 Hz energy within +-1.5 Hz (design: peak deviation < 0.7 cent)`);
    expect(inner / outer).toBeGreaterThan(0.995);
  });

  test('chunked processing is bit-identical (1 / 37 / 128 / 1000), instances deterministic', () => {
    const sr = 44100;
    const n = 30000;
    const send = drumLoop(sr, n / sr, 0.6);
    const run = (size: number) => {
      const r = make(sr, { size: 0.3 });
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      r.process(send, L, R, 0, 0);
      const go = (a: number, b: number) => {
        for (let i = a; i < b; i += size) r.process(send, L, R, i, Math.min(b, i + size));
      };
      go(0, 7001);
      r.setParam('size', 0.9);
      r.setParam('decay', 0.8);
      go(7001, 15003);
      r.setParam('damp', 1);
      r.setParam('level', 0.3);
      go(15003, n);
      return { L, R };
    };
    const ref = run(n);
    for (const size of [1, 37, 128, 1000]) {
      const r = run(size);
      expect(r.L).toEqual(ref.L);
      expect(r.R).toEqual(ref.R);
    }
  });

  test('reset returns to silence and to the just-constructed sound', () => {
    const sr = 48000;
    const r = make(sr, { decay: 0.9 });
    const send = drumLoop(sr, 1, 0.6);
    const a = render(r, send);
    render(r, noise(30000, 0.9, 5));
    r.reset();
    const z = render(r, new Float32Array(sr));
    expect(peak(z.L) + peak(z.R)).toBe(0);
    r.reset();
    const b = render(r, send);
    expect(b.L).toEqual(a.L);
    expect(b.R).toEqual(a.R);
    // and a fresh instance matches
    const c = render(make(sr, { decay: 0.9 }), send);
    expect(c.L).toEqual(a.L);
  });

  test('garbage input and parameters: finite, bounded, recovers', () => {
    const rng = new Rng(13);
    for (const sr of RATES) {
      const r = new Reverb(sr);
      const send = new Float32Array(128);
      const L = new Float32Array(128);
      const R = new Float32Array(128);
      for (let b = 0; b < 2000; b++) {
        for (let i = 0; i < 128; i++) send[i] = rng.noise() * (b % 50 === 0 ? 1e6 : 0.8);
        if (b % 31 === 0) send[5] = NaN;
        if (b % 37 === 0) send[9] = Infinity;
        if (b % 41 === 0) send[11] = -3e38;
        for (const name of ['size', 'decay', 'damp', 'level'] as const) if (rng.next() < 0.2) r.setParam(name, rng.next() * 6 - 3);
        if (b === 999) {
          r.setParam('decay', NaN);
          r.setParam('size', Infinity);
          r.setParam('level', -Infinity);
        }
        L.fill(0);
        R.fill(0);
        r.process(send, L, R, rng.nextU32() % 128, 128);
        expect(allFinite(L) && allFinite(R)).toBe(true);
        // sends below the 1e3 sanity limit pass through (garbage blocks hold values up to ~1e3)
        expect(Math.max(peak(L), peak(R))).toBeLessThan(1e4);
      }
    }
  });

  test('performance', () => {
    const sr = 48000;
    const n = sr * 2;
    const send = drumLoop(sr, 2, 0.6);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const r = make(sr);
    const ns = perf(n, 3, () => {
      for (let i = 0; i < n; i += 128) r.process(send, L, R, i, i + 128);
    });
    // while every knob moves (coefficient updates every 16 samples)
    const rng = new Rng(2);
    const ns2 = perf(n, 3, () => {
      for (let i = 0; i < n; i += 128) {
        r.setParam('size', rng.next());
        r.setParam('decay', rng.next());
        r.setParam('damp', rng.next());
        r.process(send, L, R, i, i + 128);
      }
    });
    console.log(`PERF Reverb: ${ns.toFixed(1)} ns/sample steady (${((ns * sr) / 1e7).toFixed(2)} % of a core at 48 kHz), ${ns2.toFixed(1)} ns/sample with all knobs moving`);
  });
});
