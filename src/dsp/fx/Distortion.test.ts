import { describe, expect, test } from 'vitest';
import { Distortion, DISTORTION_LATENCY } from './Distortion';
import {
  RATES,
  allFinite,
  bandlimitedSaw,
  chunked,
  maxClick,
  db,
  mean,
  noise,
  peak,
  perf,
  powerSpectrum,
  rms,
  sine,
  toneAmp,
} from './testutil';
import { Rng } from '../util';

function make(sr: number, amount: number, shape: number, tone = 0.5): Distortion {
  const d = new Distortion(sr);
  d.setParam('amount', amount);
  d.setParam('shape', shape);
  d.setParam('tone', tone);
  d.reset(); // jump smoothed params to their targets
  return d;
}

/** Harmonic amplitudes 1..H of a steady sine response (last `win` samples). */
function harmonics(sr: number, f: number, amount: number, shape: number, amp = 0.6, H = 12): number[] {
  const d = make(sr, amount, shape);
  const n = sr; // 1 s
  const x = sine(n, f, sr, amp);
  d.process(x, 0, n);
  const out: number[] = [];
  for (let h = 1; h <= H; h++) out.push(toneAmp(x, f * h, sr, n / 2, n));
  return out;
}

function thd(h: number[]): number {
  let s = 0;
  for (let i = 1; i < h.length; i++) s += h[i] * h[i];
  return Math.sqrt(s) / h[0];
}

function evenOdd(h: number[]): { even: number; odd: number } {
  let e = 0;
  let o = 0;
  for (let i = 1; i < h.length; i++) {
    if ((i + 1) % 2 === 0) e += h[i] * h[i];
    else o += h[i] * h[i];
  }
  return { even: Math.sqrt(e), odd: Math.sqrt(o) };
}

describe('Distortion', () => {
  test('THD rises with amount, for every shape', () => {
    for (const shape of [0, 0.5, 1]) {
      const t = [0, 0.25, 0.5, 0.75, 1].map((a) => thd(harmonics(48000, 220, a, shape)));
      console.log(`THD shape ${shape}: ${t.map((v) => (100 * v).toFixed(1) + '%').join(' ')}`);
      for (let i = 1; i < t.length; i++) expect(t[i]).toBeGreaterThan(t[i - 1]);
      expect(t[0]).toBeGreaterThan(0.005); // amount 0 still adds some warmth
    }
  });

  test('shape changes the harmonic balance', () => {
    const h0 = harmonics(48000, 220, 0.5, 0);
    const h5 = harmonics(48000, 220, 0.5, 0.5);
    const h1 = harmonics(48000, 220, 0.5, 1);
    const e0 = evenOdd(h0);
    const e5 = evenOdd(h5);
    const e1 = evenOdd(h1);
    console.log(
      `even/odd dB: shape0 ${db(e0.even / e0.odd).toFixed(1)}, shape0.5 ${db(e5.even / e5.odd).toFixed(1)}, shape1 ${db(e1.even / e1.odd).toFixed(1)}`,
    );
    // symmetric soft clip: essentially no even harmonics
    expect(e0.even / e0.odd).toBeLessThan(0.01);
    // asymmetric: strong even harmonics
    expect(e5.even / e5.odd).toBeGreaterThan(0.2);
    // folding: symmetric again, but far more harmonic energy than the soft curve at the same amount
    expect(e1.even / e1.odd).toBeLessThan(0.01);
    const t0 = thd(harmonics(48000, 220, 1, 0));
    const t1 = thd(harmonics(48000, 220, 1, 1));
    console.log(`THD at amount 1: shape0 ${(100 * t0).toFixed(1)}%, shape1 ${(100 * t1).toFixed(1)}%`);
    expect(t1).toBeGreaterThan(2 * t0);
    // continuity: the even content rises smoothly between 0 and 0.5
    let prev = -1;
    for (const s of [0, 0.1, 0.2, 0.3, 0.4, 0.5]) {
      const e = evenOdd(harmonics(48000, 220, 0.5, s));
      const r = e.even / e.odd;
      expect(r).toBeGreaterThan(prev);
      prev = r;
    }
  });

  test('peak and loudness stay bounded over the amount x shape grid (sine and saw at 0.9)', () => {
    const sr = 48000;
    const n = sr / 2;
    const refRms: number[] = [];
    let worstPeak = 0;
    for (let ia = 0; ia <= 8; ia++) {
      for (let is = 0; is <= 8; is++) {
        const a = ia / 8;
        const s = is / 8;
        for (const [name, sig] of [
          ['sine', sine(n, 110, sr, 0.9)],
          ['saw', bandlimitedSaw(n, 55, sr, 0.9)],
          ['sawHi', bandlimitedSaw(n, 440, sr, 0.9)],
        ] as const) {
          const x = sig.slice();
          make(sr, a, s).process(x, 0, n);
          const p = peak(x, 2400);
          worstPeak = Math.max(worstPeak, p);
          expect(p, `${name} a=${a} s=${s}`).toBeLessThanOrEqual(1.0);
          const g = rms(x, 2400) / rms(sig, 2400);
          // a 0.9 input is already fully saturated: it comes out at about the level of a 0.6 one
          expect(db(g), `${name} gain a=${a} s=${s}`).toBeGreaterThan(-12);
          expect(db(g), `${name} gain a=${a} s=${s}`).toBeLessThan(3);
        }
        // loudness at the 0.6 reference level: unity at amount 0, -3 dB at amount 1, +-1.5 dB
        const x = sine(n, 110, sr, 0.6);
        make(sr, a, s).process(x, 0, n);
        const g = db(rms(x, 2400) / (0.6 / Math.SQRT2));
        refRms.push(g);
        expect(Math.abs(g - -3 * a), `ref gain a=${a} s=${s}`).toBeLessThan(1.5);
      }
    }
    console.log(`worst output peak over grid: ${worstPeak.toFixed(3)}; ref gain range ${Math.min(...refRms).toFixed(2)}..${Math.max(...refRms).toFixed(2)} dB`);
  }, 120000);

  test('aliasing: non-harmonic content of a heavily driven high sine stays far below the harmonics', () => {
    // amount 1 (60x drive) on a 0.9 sine is the worst case. Only the band below 18 kHz is checked.
    const limit = (f: number, shape: number) => (f <= 1000 ? -70 : f <= 2500 ? -50 : -35);
    const rows: [string, number, number][] = [];
    for (const sr of [44100, 48000]) {
      for (const f0 of [1000, 2500, 5000]) {
        for (const shape of [0, 0.5, 1]) {
          const N = 16384;
          const f = (Math.round((f0 * N) / sr) * sr) / N; // bin-centred
          const n = 2 * N;
          const x = sine(n, f, sr, 0.9);
          make(sr, 1, shape).process(x, 0, n);
          const p = powerSpectrum(x, n - N, N);
          let maxH = 0;
          let maxA = 0;
          const top = Math.floor((18000 / sr) * N); // audible band; 18k..fs/2 is the decimator's transition band
          for (let i = 4; i < top; i++) {
            const k = (i * sr) / N / f;
            const harmonic = Math.abs(k - Math.round(k)) * f < (5 * sr) / N;
            if (harmonic) maxH = Math.max(maxH, p[i]);
            else maxA = Math.max(maxA, p[i]);
          }
          const rel = 10 * Math.log10(maxA / maxH);
          rows.push([`sr=${sr} f=${f0} shape=${shape}`, rel, limit(f0, shape)]);
        }
      }
    }
    console.log(rows.map(([k, v]) => `alias ${k}: ${v.toFixed(1)} dB`).join('\n'));
    for (const [k, v, lim] of rows) expect(v, k).toBeLessThan(lim);
  });

  test('tone: darker below the centre, brighter above, the low end stays put', () => {
    // A hard-driven 110 Hz saw; energy above 3 kHz ("fizz") and below 500 Hz (body), in dB
    // relative to the flat centre setting.
    const N = 16384;
    const bands = (sr: number, tone: number) => {
      const n = 2 * N;
      const x = bandlimitedSaw(n, 110, sr, 0.8);
      make(sr, 0.8, 0.5, tone).process(x, 0, n);
      const p = powerSpectrum(x, n - N, N);
      let lo = 0;
      let hi = 0;
      for (let i = 1; i < N / 2; i++) {
        const f = (i * sr) / N;
        if (f < 500) lo += p[i];
        else if (f > 3000 && f < 16000) hi += p[i];
      }
      return { lo, hi };
    };
    const tones = [0, 0.25, 0.4, 0.5, 0.6, 0.75, 1];
    for (const sr of RATES) {
      const ref = bands(sr, 0.5);
      const rel = tones.map((t) => {
        const b = bands(sr, t);
        return { hi: 10 * Math.log10(b.hi / ref.hi), lo: 10 * Math.log10(b.lo / ref.lo) };
      });
      console.log(`tone sr=${sr}: ` + tones.map((t, k) => `${t}: hi ${rel[k].hi.toFixed(1)} lo ${rel[k].lo.toFixed(2)} dB`).join(', '));
      for (let k = 1; k < tones.length; k++) expect(rel[k].hi, `sr=${sr} tone=${tones[k]}`).toBeGreaterThan(rel[k - 1].hi);
      expect(rel[0].hi).toBeLessThan(-20);
      expect(rel[tones.length - 1].hi).toBeGreaterThan(4);
      for (const r of rel) expect(Math.abs(r.lo)).toBeLessThan(1);
    }
  });

  test('tone: the centre is exactly transparent, also after the knob has moved', () => {
    const sr = 48000;
    const n = 24000;
    const src = noise(n, 0.7, 11);
    const ref = src.slice();
    make(sr, 0.7, 0.6).process(ref, 0, n);
    const d = make(sr, 0.7, 0.6, 0.1);
    const y = src.slice();
    d.process(y, 0, 2000);
    d.setParam('tone', 0.5);
    d.process(y, 2000, n);
    // the 10 ms glide back lands exactly on the centre; from then on the output is the flat one
    for (let i = 12000; i < n; i++) expect(y[i]).toBe(ref[i]);
  });

  test('tone changes glide without clicks', () => {
    const sr = 48000;
    const n = sr;
    const x = sine(n, 220, sr, 0.6);
    const d = make(sr, 0.7, 0.5);
    for (let i = 0; i < n; i += 128) {
      if (i === 12800) d.setParam('tone', 0);
      if (i === 25600) d.setParam('tone', 1);
      d.process(x, i, i + 128);
    }
    const y = sine(n, 220, sr, 0.6);
    make(sr, 0.7, 0.5, 1).process(y, 0, n);
    // the jumps are no rougher than the steady, brightest setting itself
    expect(maxClick(x, 12000)).toBeLessThan(1.5 * maxClick(y, 12000));
  });

  test('no DC, even for the asymmetric shape', () => {
    const sr = 48000;
    const n = sr * 2;
    const x = sine(n, 110, sr, 0.8);
    make(sr, 1, 0.5).process(x, 0, n);
    expect(Math.abs(mean(x, sr, n))).toBeLessThan(0.002);
    const y = sine(n, 110, sr, 0.8);
    make(sr, 0.5, 0.4).process(y, 0, n);
    expect(Math.abs(mean(y, sr, n))).toBeLessThan(0.002);
  });

  test('silence in gives silence out; after a signal it decays to exact zero', () => {
    const d = make(48000, 1, 0.5);
    const z = new Float32Array(4800);
    d.process(z, 0, z.length);
    expect(peak(z)).toBe(0);
    const x = sine(4800, 100, 48000, 0.9);
    d.process(x, 0, x.length);
    const tail = new Float32Array(48000 * 4);
    d.process(tail, 0, tail.length);
    expect(peak(tail, 4800)).toBeLessThan(1e-3); // DC blocker tail after 100 ms
    expect(peak(tail, tail.length - 100)).toBe(0); // flushed to exact zero eventually
  });

  test('latency is as documented', () => {
    // a small 1 kHz sine through the mild setting lines up after DISTORTION_LATENCY samples
    // (1 kHz: the 8 Hz DC blocker's phase lead there is only 0.06 samples)
    const sr = 48000;
    const n = 9600;
    const x = sine(n, 1000, sr, 0.01);
    const y = x.slice();
    make(sr, 0, 0).process(y, 0, n);
    let best = 0;
    let bestLag = 0;
    for (let lag = 20; lag < 40; lag += 0.25) {
      let c = 0;
      for (let i = 4800; i < n; i++) c += y[i] * Math.sin((2 * Math.PI * 1000 * (i - lag)) / sr);
      if (c > best) {
        best = c;
        bestLag = lag;
      }
    }
    expect(Math.abs(bestLag - DISTORTION_LATENCY)).toBeLessThan(1);
  });

  test('chunked processing is bit-identical, instances are deterministic', () => {
    const sr = 44100;
    const n = 4096;
    const src = noise(n, 0.8, 7);
    const ref = src.slice();
    const d0 = make(sr, 0.7, 0.3);
    d0.setParam('shape', 0.9); // smoothing in flight
    d0.setParam('tone', 0.2);
    d0.process(ref, 0, n);
    for (const size of [1, 7, 64, 128]) {
      const d = make(sr, 0.7, 0.3);
      d.setParam('shape', 0.9);
      d.setParam('tone', 0.2);
      const y = src.slice();
      d.process(y, 0, 0);
      let i = 0;
      while (i < n) {
        const to = Math.min(n, i + size);
        d.process(y, i, to);
        i = to;
      }
      expect(y).toEqual(ref);
    }
  });

  test('sample rates behave the same', () => {
    const r = RATES.map((sr) => harmonics(sr, 220, 0.6, 0.6));
    for (let h = 0; h < 6; h++) {
      for (const v of r) expect(Math.abs(db(v[h]) - db(r[0][h]))).toBeLessThan(0.5);
    }
  });

  test('reset clears state and keeps params', () => {
    const d = make(48000, 0.8, 0.2);
    const a = noise(2000, 0.7, 3);
    const ref = a.slice();
    d.process(ref, 0, 2000);
    const junk = noise(3000, 0.9, 4);
    d.process(junk, 0, 3000);
    d.reset();
    const b = a.slice();
    d.process(b, 0, 2000);
    expect(b).toEqual(ref);
  });

  test('parameter fuzzing gives finite, bounded output', () => {
    const rng = new Rng(99);
    for (const sr of RATES) {
      const d = new Distortion(sr);
      const buf = new Float32Array(128);
      for (let b = 0; b < 2000; b++) {
        for (let i = 0; i < 128; i++) buf[i] = rng.noise() * (b % 50 === 0 ? 50 : 0.9);
        if (b % 3 === 0) d.setParam('amount', rng.next() * 3 - 1);
        if (b % 5 === 0) d.setParam('shape', rng.next() * 3 - 1);
        if (b % 7 === 0) d.setParam('tone', rng.next() * 3 - 1);
        if (b === 1000) d.setParam('amount', NaN);
        if (b === 1001) d.setParam('tone', NaN);
        const from = rng.nextU32() % 64;
        d.process(buf, from, 128);
        expect(allFinite(buf)).toBe(true);
        // the bright tone lifts the edges of a clipped wave above the shaper's ceiling
        expect(peak(buf, from)).toBeLessThan(3);
      }
    }
  });

  test('performance', () => {
    const sr = 48000;
    const d = make(sr, 0.7, 0.7);
    const n = sr;
    const x = noise(n, 0.5);
    const ns = perf(n, 3, () => {
      for (let i = 0; i < n; i += 128) d.process(x, i, i + 128);
    });
    console.log(`PERF Distortion: ${ns.toFixed(1)} ns/sample (${((ns * sr) / 1e7).toFixed(2)} % of one core at 48 kHz)`);
  });
});
