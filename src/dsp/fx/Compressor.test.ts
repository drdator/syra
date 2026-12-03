import { describe, expect, test } from 'vitest';
import { Compressor, ratioFor, releaseFor, staticGainDb, thresholdDbFor } from './Compressor';
import { RATES, allFinite, bandlimitedSaw, db, noise, peak, perf, rms, sine, toneAmp } from './testutil';
import { Rng } from '../util';

function make(sr: number, ratio: number, threshold: number, key = 0): Compressor {
  const c = new Compressor(sr);
  c.setParam('ratio', ratio);
  c.setParam('threshold', threshold);
  c.setParam('key', key);
  c.reset();
  return c;
}

const MAKEUP = (thr: number, slope: number) => -0.9 * staticGainDb(-6, thr, slope);

/** A crude drum loop: decaying noise/sine hits, peaks ~0.5..0.9. */
function drumLoop(sr: number, seconds: number): Float32Array {
  const n = Math.round(sr * seconds);
  const b = new Float32Array(n);
  const rng = new Rng(3);
  const step = Math.round(sr * 0.125);
  for (let s = 0; s * step < n; s++) {
    const start = s * step;
    const kick = s % 4 === 0;
    const amp = kick ? 0.9 : s % 2 ? 0.35 : 0.55;
    for (let i = 0; i < step && start + i < n; i++) {
      const t = i / sr;
      const v = kick ? Math.sin(2 * Math.PI * (50 + 150 * Math.exp(-t * 30)) * t) * Math.exp(-t * 12) : rng.noise() * Math.exp(-t * 40);
      b[start + i] += amp * v;
    }
  }
  return b;
}

/** A kick-only key: a decaying 50 Hz thump peaking ~0.8 every `beat` seconds. */
function kickKey(sr: number, n: number, beat: number): Float32Array {
  const b = new Float32Array(n);
  const step = Math.round(sr * beat);
  for (let i = 0; i < n; i++) {
    const t = (i % step) / sr;
    b[i] = 0.8 * Math.sin(2 * Math.PI * 50 * t) * Math.exp(-t * 12);
  }
  return b;
}

describe('Compressor', () => {
  test('measured static curve matches the mapped threshold / ratio', () => {
    const sr = 48000;
    for (const [rk, tk] of [
      [0.5, 0.5],
      [1, 0.25],
      [0.3, 0.75],
      [1, 1],
    ]) {
      const thr = thresholdDbFor(tk);
      const slope = 1 - 1 / ratioFor(rk);
      let worst = 0;
      for (let L = -48; L <= 0; L += 4) {
        const c = make(sr, rk, tk);
        const n = sr;
        const a = Math.pow(10, L / 20);
        const x = sine(n, 1000, sr, a);
        c.process(x, 0, n);
        const outDb = db(toneAmp(x, 1000, sr, n / 2, n));
        const expected = L + staticGainDb(L, thr, slope) + MAKEUP(thr, slope);
        worst = Math.max(worst, Math.abs(outDb - expected));
        // the peak detector relaxes a little between peaks, so it compresses slightly less
        expect(outDb - expected, `ratio ${rk} thr ${tk} level ${L}`).toBeGreaterThan(-0.25);
        expect(outDb - expected, `ratio ${rk} thr ${tk} level ${L}`).toBeLessThan(1.0);
      }
      console.log(`static curve ratio=${ratioFor(rk).toFixed(2)}:1 thr=${thr} dB: worst deviation ${worst.toFixed(2)} dB`);
    }
  });

  test('ratio 0 is exactly unity (any threshold)', () => {
    for (const tk of [0, 0.5, 1]) {
      const c = make(44100, 0, tk);
      const x = drumLoop(44100, 1);
      const y = x.slice();
      c.process(y, 0, y.length);
      expect(y).toEqual(x);
      const l = x.slice();
      const r = noise(x.length, 0.9);
      const r0 = r.slice();
      c.processStereo(l, r, 0, x.length);
      expect(l).toEqual(x);
      expect(r).toEqual(r0);
    }
  });

  test('attack and release times', () => {
    expect(releaseFor(0.5)).toBe(0.14);
    for (const sr of RATES) {
      for (const [knob, seconds] of [
        [0.5, 0.14],
        [0, 0.02],
        [1, 0.98],
      ]) {
        const c = make(sr, 1, 0.5); // 20:1, -20 dB
        c.setParam('release', knob);
        // DC steps give a ripple-free detector: -40 dB -> -11 dB -> -40 dB (8.5 dB of reduction,
        // inside the 8 dB overshoot guard's range once the knee is counted, so the pure one-pole shows)
        const n = sr * 6;
        const gains = new Float64Array(n);
        const buf = new Float32Array(1);
        for (let i = 0; i < n; i++) {
          buf[0] = i < sr / 2 ? 0.01 : i < sr ? 0.28 : 0.01;
          c.process(buf, 0, 1);
          gains[i] = db(c.lastGain);
        }
        const g0 = gains[sr / 2 - 1];
        const g1 = gains[sr - 1];
        // time to cover 63 % of the dB change
        const t63 = (from: number, a: number, b: number) => {
          for (let i = from; i < n; i++) if (Math.abs(gains[i] - a) >= 0.632 * Math.abs(b - a)) return (i - from + 1) / sr;
          return Infinity;
        };
        const atk = t63(sr / 2, g0, g1);
        const rel = t63(sr, g1, gains[n - 1]);
        if (sr === 48000) console.log(`release knob ${knob}: attack ${(atk * 1000).toFixed(2)} ms, release ${(rel * 1000).toFixed(1)} ms, GR ${(g0 - g1).toFixed(1)} dB`);
        expect(atk).toBeGreaterThan(0.0025);
        expect(atk).toBeLessThan(0.0035);
        expect(rel).toBeGreaterThan(seconds * 0.85);
        expect(rel).toBeLessThan(seconds * 1.15);
      }
    }
  });

  test('sidechain key: ducks under the key, never above unity, and ignores the input level', () => {
    const sr = 48000;
    const beat = 0.5; // 120 BPM quarter notes
    const n = sr * 4;
    const x = bandlimitedSaw(n, 55, sr, 0.3);
    const key = kickKey(sr, n, beat);
    const c = make(sr, 0.5, 0.5, 1);
    const y = x.slice();
    c.process(y, 0, n, key);
    let over = 0;
    for (let i = 0; i < n; i++) over = Math.max(over, Math.abs(y[i]) - Math.abs(x[i]));
    expect(over).toBe(0);
    // average over the beats after the first: just after each kick vs just before the next one
    const win = (a: number, b: number) => {
      let sum = 0;
      for (let k = 1; k < n / sr / beat; k++) {
        const s = Math.round((k * beat + a) * sr);
        const e = Math.round((k * beat + b) * sr);
        sum += db(rms(y, s, e) / rms(x, s, e));
      }
      return sum / (n / sr / beat - 1);
    };
    const early = win(0.01, 0.06);
    const late = win(beat - 0.06, beat - 0.005);
    console.log(`sidechain at defaults, 120 BPM: ${early.toFixed(1)} dB just after the kick, ${late.toFixed(1)} dB before the next`);
    expect(early).toBeLessThan(-6);
    expect(late).toBeGreaterThan(-1.5);

    // stereo, linked: same gain as mono, however loud the program is (only the key is detected)
    const s = make(sr, 0.5, 0.5, 1);
    const l = x.slice();
    const r = noise(n, 0.9);
    s.processStereo(l, r, 0, n, key);
    expect(l).toEqual(y);

    // a silent key leaves the signal untouched: no make-up gain between the kicks
    const q = make(sr, 1, 1, 1);
    const z = x.slice();
    q.process(z, 0, n, new Float32Array(n));
    expect(z).toEqual(x);
  });

  test('stereo link: both channels get the same gain', () => {
    const sr = 48000;
    const c = make(sr, 0.7, 0.6);
    const n = sr;
    const l = drumLoop(sr, 1);
    const r = sine(n, 300, sr, 0.05);
    const l0 = l.slice();
    const r0 = r.slice();
    c.processStereo(l, r, 0, n);
    let checked = 0;
    for (let i = 0; i < n; i++) {
      if (Math.abs(l0[i]) > 1e-3 && Math.abs(r0[i]) > 1e-3) {
        expect(Math.abs(l[i] / l0[i] - r[i] / r0[i])).toBeLessThan(1e-5);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1000);
    // and the quiet channel is pumped by the loud one
    expect(Math.abs(db(rms(r) / rms(r0)))).toBeGreaterThan(1);
  });

  test('make-up gain: loudness roughly preserved, no wild overshoot', () => {
    const sr = 48000;
    const sigs: [string, Float32Array][] = [
      ['drums', drumLoop(sr, 2)],
      ['bass', bandlimitedSaw(sr * 2, 55, sr, 0.8)],
      ['quietBass', bandlimitedSaw(sr * 2, 55, sr, 0.3)],
    ];
    const lines: string[] = [];
    for (const [name, sig] of sigs) {
      let lo = Infinity;
      let hi = -Infinity;
      let pk = 0;
      for (const rk of [0.25, 0.5, 0.75, 1]) {
        for (const tk of [0.25, 0.5, 0.75, 1]) {
          const y = sig.slice();
          make(sr, rk, tk).process(y, 0, y.length);
          const g = db(rms(y, sr / 4) / rms(sig, sr / 4));
          lo = Math.min(lo, g);
          hi = Math.max(hi, g);
          pk = Math.max(pk, peak(y));
          expect(g, `${name} r=${rk} t=${tk}`).toBeGreaterThan(-6);
          expect(g, `${name} r=${rk} t=${tk}`).toBeLessThan(8);
        }
      }
      lines.push(`${name}: RMS change ${lo.toFixed(1)}..${hi.toFixed(1)} dB, max peak ${pk.toFixed(2)} (input ${peak(sig).toFixed(2)})`);
      expect(pk).toBeLessThan(1.6);
    }
    console.log(lines.join('\n'));
  });

  test('chunked processing is bit-identical (mono and stereo), instances deterministic', () => {
    const sr = 44100;
    const n = 20000;
    const src = drumLoop(sr, n / sr);
    const src2 = noise(n, 0.4);
    const run = (size: number) => {
      const c = make(sr, 0.6, 0.6);
      const a = src.slice();
      const l = src.slice();
      const r = src2.slice();
      c.process(a, 0, 0);
      for (let i = 0; i < n; i += size) {
        if (i <= 7000 && i + size > 7000) c.setParam('threshold', 0.9);
        c.process(a, i, Math.min(n, i + size));
      }
      const c2 = make(sr, 0.6, 0.6);
      for (let i = 0; i < n; i += size) c2.processStereo(l, r, i, Math.min(n, i + size));
      const k = make(sr, 0.6, 0.6, 1);
      const k2 = make(sr, 0.6, 0.6, 1);
      k.setParam('release', 0.3);
      k2.setParam('release', 0.3);
      const km = src2.slice();
      const kl = src2.slice();
      const kr = src.slice();
      for (let i = 0; i < n; i += size) {
        k.process(km, i, Math.min(n, i + size), src);
        k2.processStereo(kl, kr, i, Math.min(n, i + size), src);
      }
      return { a, l, r, km, kl, kr };
    };
    // param change at exactly sample 7000 for every chunk size
    const runExact = (size: number) => {
      const c = make(sr, 0.6, 0.6);
      const a = src.slice();
      const go = (from: number, to: number) => {
        for (let i = from; i < to; i += size) c.process(a, i, Math.min(to, i + size));
      };
      go(0, 7000);
      c.setParam('threshold', 0.9);
      c.setParam('ratio', 0);
      go(7000, n);
      return a;
    };
    const ref = run(n);
    const refE = runExact(n);
    for (const size of [1, 7, 64, 128]) {
      const r = run(size);
      expect(r.l).toEqual(ref.l);
      expect(r.r).toEqual(ref.r);
      expect(r.km).toEqual(ref.km);
      expect(r.kl).toEqual(ref.kl);
      expect(r.kr).toEqual(ref.kr);
      expect(runExact(size)).toEqual(refE);
    }
  });

  test('sample rates behave the same', () => {
    const res = RATES.map((sr) => {
      const x = drumLoop(sr, 2);
      const y = x.slice();
      make(sr, 0.7, 0.6).process(y, 0, y.length);
      return db(rms(y) / rms(x));
    });
    for (const v of res) expect(Math.abs(v - res[0])).toBeLessThan(0.2);
  });

  test('reset clears state and keeps params', () => {
    const c = make(48000, 0.8, 0.8);
    const x = drumLoop(48000, 0.5);
    const a = x.slice();
    c.process(a, 0, a.length);
    const junk = noise(10000, 0.9);
    c.process(junk, 0, junk.length);
    c.reset();
    const b = x.slice();
    c.process(b, 0, b.length);
    expect(b).toEqual(a);
  });

  test('parameter fuzzing gives finite output', () => {
    const rng = new Rng(17);
    for (const sr of RATES) {
      const c = new Compressor(sr);
      const l = new Float32Array(128);
      const r = new Float32Array(128);
      const key = new Float32Array(128);
      for (let b = 0; b < 3000; b++) {
        for (let i = 0; i < 128; i++) {
          l[i] = rng.noise() * (b % 100 === 0 ? 1000 : 1);
          r[i] = b % 7 === 0 ? 0 : rng.noise();
          key[i] = rng.noise() * (b % 90 === 0 ? 1e7 : 1);
        }
        if (b === 50) l[127] = NaN;
        if (b === 52) r[127] = Infinity;
        if (b === 54) key[127] = NaN;
        if (b % 3 === 0) c.setParam('ratio', rng.next() * 4 - 1.5);
        if (b % 4 === 0) c.setParam('threshold', rng.next() * 4 - 1.5);
        if (b % 5 === 0) c.setParam('release', rng.next() * 4 - 1.5);
        if (b % 11 === 0) c.setParam('key', rng.nextU32() % 3);
        if (b === 1000) c.setParam('ratio', NaN);
        if (b === 1001) c.setParam('release', NaN);
        const from = rng.nextU32() % 128;
        const k = b % 3 === 0 ? key : undefined;
        if (b % 2) c.process(l, from, 128, k);
        else c.processStereo(l, r, from, 128, k);
        expect(allFinite(l) && allFinite(r)).toBe(true);
      }
    }
  });

  test('performance', () => {
    const sr = 48000;
    const n = sr;
    const c = make(sr, 0.6, 0.6);
    const x = drumLoop(sr, 1);
    const ns = perf(n, 3, () => {
      for (let i = 0; i < n; i += 128) c.process(x, i, i + 128);
    });
    const l = x.slice();
    const r = x.slice();
    const ns2 = perf(n, 3, () => {
      for (let i = 0; i < n; i += 128) c.processStereo(l, r, i, i + 128);
    });
    console.log(`PERF Compressor: mono ${ns.toFixed(1)} ns/sample, stereo ${ns2.toFixed(1)} ns/frame (${((ns2 * sr) / 1e7).toFixed(2)} % of one core at 48 kHz)`);
  });
});
