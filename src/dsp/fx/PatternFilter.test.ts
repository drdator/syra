import { describe, expect, test } from 'vitest';
import { PatternFilter, baseHzFor, decaySecondsFor, depthOctFor, qFor } from './PatternFilter';
import { RATES, allFinite, bandlimitedSaw, chunked, db, maxClick, noise, peak, perf, rms, sine, toneAmp } from './testutil';
import { Rng } from '../util';

type Params = Partial<Record<'mode' | 'freq' | 'q' | 'amount' | 'decay', number>>;

function make(sr: number, p: Params): PatternFilter {
  const f = new PatternFilter(sr);
  for (const [k, v] of Object.entries(p)) f.setParam(k as keyof Params, v);
  f.reset();
  return f;
}

/** Expected magnitude (analog prototype at the bilinear-warped frequency ratio, plus level compensation). */
function expectedGain(mode: number, f: number, fc: number, Q: number, sr: number): number {
  const r = Math.tan((Math.PI * f) / sr) / Math.tan((Math.PI * fc) / sr);
  const den = Math.hypot(1 - r * r, r / Q);
  const c = Math.pow(Math.max(Q, 1), 0.3);
  return mode === 0 ? 1 / c / den : (c * (r / Q)) / den;
}

function measuredGain(filter: PatternFilter, f: number, sr: number, amp = 0.02): number {
  const n = Math.round(sr * 0.5);
  const x = sine(n, f, sr, amp);
  filter.process(x, 0, n);
  return toneAmp(x, f, sr, n / 2, n) / amp;
}

describe('PatternFilter', () => {
  test('frequency response (LP and BP) matches the SVF prototype at several freq / q settings', () => {
    let worst = 0;
    for (const sr of [44100, 96000]) {
      for (const mode of [0, 1]) {
        for (const fk of [0.2, 0.5, 0.8]) {
          for (const qk of [0, 0.5, 1]) {
            const fc = baseHzFor(fk);
            const Q = qFor(qk);
            for (const m of [0.25, 0.5, 0.9, 1, 1.1, 2, 4]) {
              const f = fc * m;
              if (f > 0.4 * sr || f < 20) continue;
              const filter = make(sr, { mode, freq: fk, q: qk, amount: 0.8 });
              const g = measuredGain(filter, f, sr);
              const e = expectedGain(mode, f, fc, Q, sr);
              const err = Math.abs(db(g) - db(e));
              worst = Math.max(worst, err);
              expect(err, `sr=${sr} mode=${mode} fc=${fc.toFixed(0)} Q=${Q.toFixed(2)} f=${f.toFixed(0)}`).toBeLessThan(0.1);
            }
          }
        }
      }
    }
    console.log(`frequency response: worst deviation from prototype ${worst.toFixed(4)} dB`);
    // sanity of the mapping endpoints
    expect(baseHzFor(0)).toBeCloseTo(60, 6);
    expect(baseHzFor(1)).toBeCloseTo(12000, 6);
    // LP slope: 12 dB/oct well above cutoff; BP: 6 dB/oct each side
    const sr = 48000;
    const lp1 = measuredGain(make(sr, { mode: 0, freq: 0.3, q: 0 }), baseHzFor(0.3) * 8, sr);
    const lp2 = measuredGain(make(sr, { mode: 0, freq: 0.3, q: 0 }), baseHzFor(0.3) * 16, sr);
    expect(db(lp1) - db(lp2)).toBeGreaterThan(11);
    expect(db(lp1) - db(lp2)).toBeLessThan(13);
  });

  test('trigger sweeps the cutoff up by the amount and decays in the decay time', () => {
    for (const sr of RATES) {
      for (const [ak, dk] of [
        [0.6, 0.4],
        [1, 0],
        [0.3, 1],
      ]) {
        const fk = 0.3;
        const f = make(sr, { freq: fk, amount: ak, decay: dk });
        const base = baseHzFor(fk);
        const depth = depthOctFor(ak);
        const T = decaySecondsFor(dk);
        const n = Math.round(sr * (T * 2 + 0.05));
        const env = new Float64Array(n);
        const buf = new Float32Array(1);
        f.trigger();
        for (let i = 0; i < n; i++) {
          buf[0] = 0;
          f.process(buf, 0, 1);
          env[i] = Math.log2(f.lastCutoff / base) / depth;
        }
        let pk = 0;
        let pkAt = 0;
        for (let i = 0; i < n; i++) if (env[i] > pk) {
          pk = env[i];
          pkAt = i;
        }
        expect(pk).toBeCloseTo(1, 6); // full depth (below the 0.45 fs clamp here)
        expect(f.lastCutoff).toBeGreaterThan(0);
        const atk = pkAt / sr;
        expect(atk).toBeGreaterThan(0.0018);
        expect(atk).toBeLessThan(0.0022);
        let t10 = 0;
        for (let i = pkAt; i < n; i++) if (env[i] <= 0.1) {
          t10 = (i - pkAt) / sr;
          break;
        }
        expect(t10 / T, `sr=${sr} decay=${dk}`).toBeGreaterThan(0.98);
        expect(t10 / T, `sr=${sr} decay=${dk}`).toBeLessThan(1.02);
        if (sr === 48000) console.log(`env: depth ${depth.toFixed(1)} oct (peak cutoff ${(base * 2 ** depth).toFixed(0)} Hz), attack ${(atk * 1000).toFixed(2)} ms, decay to 10 %: ${(t10 * 1000).toFixed(1)} ms (set ${(T * 1000).toFixed(1)})`);
      }
    }
  });

  test('acoustic sweep: a tone 3 octaves above the base cutoff opens up after a trigger', () => {
    const sr = 48000;
    const fk = 0.3;
    const base = baseHzFor(fk); // ~293 Hz
    const tone = base * 8;
    const f = make(sr, { freq: fk, q: 0.3, amount: 0.6, decay: 0.5 });
    const n = sr;
    const x = sine(n, tone, sr, 0.3);
    chunked(n, 128, (a, b) => {
      if (a === 12800) f.trigger();
      f.process(x, a, b);
    });
    const before = rms(x, 6000, 12000);
    const open = rms(x, 12800 + 100, 12800 + 600);
    const later = rms(x, 12800 + 24000, 12800 + 30000);
    console.log(`tone at 8x base: before ${db(before / 0.212).toFixed(1)} dB, just after trigger ${db(open / 0.212).toFixed(1)} dB, 0.5 s later ${db(later / 0.212).toFixed(1)} dB`);
    expect(db(open / before)).toBeGreaterThan(25);
    expect(db(later / before)).toBeLessThan(3);
  });

  test('no triggers: a static filter, independent of amount and decay', () => {
    const sr = 44100;
    const x = noise(10000, 0.5);
    const a = x.slice();
    const b = x.slice();
    make(sr, { freq: 0.4, q: 0.7, amount: 0 }).process(a, 0, a.length);
    make(sr, { freq: 0.4, q: 0.7, amount: 1, decay: 0.9 }).process(b, 0, b.length);
    expect(b).toEqual(a);
  });

  test('stability: extreme settings, loud input, rapid retriggers, audio-rate parameter flapping', () => {
    const rng = new Rng(21);
    for (const sr of RATES) {
      // extreme static settings with very loud input
      for (const mode of [0, 1]) {
        const f = make(sr, { mode, freq: 1, q: 1, amount: 1, decay: 1 });
        const x = bandlimitedSaw(sr, 3000, sr, 10);
        chunked(x.length, 64, (a, b) => {
          f.trigger();
          f.process(x, a, b);
        });
        expect(allFinite(x)).toBe(true);
        expect(peak(x)).toBeLessThanOrEqual(1.4);
      }
      // retrigger every 1..10 samples while flapping every parameter at audio rate
      const f = new PatternFilter(sr);
      const buf = new Float32Array(1);
      let pk = 0;
      for (let i = 0; i < sr * 2; i++) {
        if (rng.next() < 0.3) f.trigger();
        f.setParam('freq', i & 1);
        f.setParam('q', (i >> 1) & 1);
        f.setParam('mode', (i >> 2) & 1);
        f.setParam('amount', rng.next());
        f.setParam('decay', rng.next() * 3 - 1);
        buf[0] = rng.noise() * (i % 1000 === 0 ? 100 : 0.9);
        f.process(buf, 0, 1);
        if (!Number.isFinite(buf[0])) throw new Error('non-finite');
        pk = Math.max(pk, Math.abs(buf[0]));
      }
      expect(pk).toBeLessThanOrEqual(1.4);
    }
  });

  test('output level stays sane at high resonance', () => {
    const sr = 48000;
    for (const mode of [0, 1]) {
      const levels: string[] = [];
      for (const qk of [0, 0.5, 1]) {
        // an acid line: 0.8 saw at 55 Hz, filter swept by triggers
        const f = make(sr, { mode, freq: 0.35, q: qk, amount: 0.6, decay: 0.4 });
        const x = bandlimitedSaw(sr, 55, sr, 0.8);
        chunked(x.length, 128, (a, b) => {
          if (a % 6016 === 0) f.trigger();
          f.process(x, a, b);
        });
        levels.push(`q=${qk}: rms ${db(rms(x)).toFixed(1)} dB peak ${peak(x).toFixed(2)}`);
        expect(peak(x)).toBeLessThanOrEqual(1.4);
        expect(db(rms(x))).toBeGreaterThan(-30);
      }
      console.log(`${mode ? 'BP' : 'LP'} ${levels.join(', ')}`);
    }
  });

  test('switching mode does not click', () => {
    const sr = 48000;
    const f = make(sr, { mode: 0, freq: 0.5, q: 0.5 });
    const n = sr;
    const x = sine(n, 600, sr, 0.3);
    chunked(n, 128, (a, b) => {
      if (a === 24064) f.setParam('mode', 1);
      f.process(x, a, b);
    });
    const steady = maxClick(x, 12000, 24000);
    const sw = maxClick(x, 24064, 24064 + 2000);
    const jumpSteady = Math.max(...Array.from({ length: 12000 }, (_, i) => Math.abs(x[12000 + i] - x[11999 + i])));
    const jumpSw = Math.max(...Array.from({ length: 2000 }, (_, i) => Math.abs(x[24064 + i] - x[24063 + i])));
    console.log(`mode switch: click detector ${sw.toExponential(2)} (steady ${steady.toExponential(2)}), max step ${jumpSw.toFixed(4)} (steady ${jumpSteady.toFixed(4)})`);
    expect(sw).toBeLessThan(1e-3);
    expect(jumpSw).toBeLessThan(1.5 * jumpSteady);
  });

  test('chunked processing is bit-identical, instances deterministic', () => {
    const sr = 44100;
    const n = 20000;
    const src = bandlimitedSaw(n, 110, sr, 0.8);
    const run = (size: number) => {
      const f = make(sr, { freq: 0.3, q: 0.8, amount: 0.7, decay: 0.3 });
      const x = src.slice();
      f.process(x, 0, 0);
      const go = (from: number, to: number) => {
        for (let i = from; i < to; i += size) f.process(x, i, Math.min(to, i + size));
      };
      go(0, 3000);
      f.trigger();
      go(3000, 9000);
      f.setParam('mode', 1);
      f.setParam('freq', 0.6);
      f.trigger();
      go(9000, n);
      return x;
    };
    const ref = run(n);
    for (const size of [1, 7, 64, 128]) expect(run(size)).toEqual(ref);
  });

  test('sample rates behave the same', () => {
    const res = RATES.map((sr) => [0.5, 1, 2].map((m) => db(measuredGain(make(sr, { freq: 0.5, q: 0.7 }), baseHzFor(0.5) * m, sr))));
    for (const r of res) for (let i = 0; i < 3; i++) expect(Math.abs(r[i] - res[2][i])).toBeLessThan(0.3);
  });

  test('reset clears state and keeps params', () => {
    const f = make(48000, { freq: 0.3, q: 0.9, amount: 0.7 });
    const x = noise(5000, 0.5);
    const a = x.slice();
    f.trigger();
    f.process(a, 0, a.length);
    f.trigger();
    const junk = noise(7000, 0.9);
    f.process(junk, 0, 3000);
    f.reset();
    const b = x.slice();
    f.trigger();
    f.process(b, 0, b.length);
    expect(b).toEqual(a);
  });

  test('parameter fuzzing gives finite output', () => {
    const rng = new Rng(31);
    for (const sr of RATES) {
      const f = new PatternFilter(sr);
      const buf = new Float32Array(128);
      for (let b = 0; b < 3000; b++) {
        for (let i = 0; i < 128; i++) buf[i] = rng.noise() * (b % 100 === 0 ? 1e4 : 1);
        if (b === 77) buf[127] = NaN;
        for (const name of ['mode', 'freq', 'q', 'amount', 'decay'] as const) if (rng.next() < 0.3) f.setParam(name, rng.next() * 4 - 1.5);
        if (b === 500) f.setParam('freq', NaN);
        if (rng.next() < 0.2) f.trigger();
        f.process(buf, rng.nextU32() % 128, 128);
        expect(allFinite(buf)).toBe(true);
      }
    }
  });

  test('performance', () => {
    const sr = 48000;
    const n = sr;
    const f = make(sr, { freq: 0.4, q: 0.7, amount: 0.6 });
    const x = noise(n, 0.5);
    const ns = perf(n, 3, () => {
      for (let i = 0; i < n; i += 128) {
        if (i % 6144 === 0) f.trigger();
        f.process(x, i, i + 128);
      }
    });
    console.log(`PERF PatternFilter (sweeping): ${ns.toFixed(1)} ns/sample (${((ns * sr) / 1e7).toFixed(2)} % of one core at 48 kHz)`);
  });
});
