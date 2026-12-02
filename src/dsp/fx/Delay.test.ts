import { describe, expect, test } from 'vitest';
import { Delay } from './Delay';
import { RATES, allFinite, chunked, maxClick, maxJump, noise, peak, perf, rms, sine } from './testutil';
import { Rng } from '../util';

function make(sr: number, time: number, feedback: number, level = 1, pan = 0.5): Delay {
  const d = new Delay(sr);
  d.setParam('feedback', feedback);
  d.setParam('level', level);
  d.setParam('pan', pan);
  d.setTime(time); // before the first process(): applied instantly
  d.reset(); // jump smoothed gains to their targets
  return d;
}

/** Gaussian pulse (sigma in samples) centred at c: smooth, so interpolation error is negligible. */
function pulse(n: number, c: number, sigma: number): Float32Array {
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = Math.exp(-0.5 * ((i - c) / sigma) ** 2);
  return b;
}

/** Energy centroid of b around `around` (+- half window). */
function centroid(b: Float32Array, around: number, half: number): number {
  let s = 0;
  let sw = 0;
  const a = Math.max(0, Math.floor(around - half));
  const e = Math.min(b.length, Math.ceil(around + half));
  for (let i = a; i < e; i++) {
    const w = b[i] * b[i];
    s += w * i;
    sw += w;
  }
  return s / sw;
}

function render(d: Delay, send: Float32Array, chunk = 128): { L: Float32Array; R: Float32Array } {
  const L = new Float32Array(send.length);
  const R = new Float32Array(send.length);
  chunked(send.length, chunk, (a, b) => d.process(send, L, R, a, b));
  return { L, R };
}

describe('Delay', () => {
  test('a pulse comes back at the requested (fractional) time, at every rate', () => {
    const cases: [number, number][] = [];
    for (const sr of RATES) for (const t of [0.02, 0.0731234, 0.375, 1.23456789]) cases.push([sr, t]);
    cases.push([96000, 8], [96000, 8.5], [44100, 8.5]);
    let worst = 0;
    for (const [sr, t] of cases) {
      const d = make(sr, t, 0);
      const c0 = 100;
      const n = Math.ceil(t * sr) + 400;
      const send = pulse(n, c0, 3);
      const { L, R } = render(d, send);
      const c = centroid(L, c0 + t * sr, 40);
      const err = c - (c0 + t * sr);
      worst = Math.max(worst, Math.abs(err));
      expect(Math.abs(err), `sr=${sr} t=${t}`).toBeLessThan(0.01);
      expect(R).toEqual(L); // centre pan
    }
    console.log(`echo time error, worst case: ${worst.toFixed(5)} samples`);
  });

  test('repeats land on the grid and follow the feedback amount', () => {
    for (const sr of RATES) {
      for (const fb of [0.25, 0.5, 0.8, 1]) {
        const t = 0.1003;
        const d = make(sr, t, fb);
        const n = Math.ceil(6.5 * t * sr);
        // 1 kHz Gaussian-windowed burst: inside the loop filter's flat region
        const c0 = 200;
        const send = new Float32Array(n);
        for (let i = 0; i < 400; i++) send[i] = 0.3 * Math.exp(-0.5 * ((i - c0) / 40) ** 2) * Math.sin((2 * Math.PI * 1000 * (i - c0)) / sr);
        const { L } = render(d, send);
        const D = t * sr;
        let prevE = 0;
        for (let k = 1; k <= 6; k++) {
          const c = centroid(L, c0 + k * D, 300);
          // the first echo is exact; each pass through the loop adds the loop filters' residual
          // group delay at 1 kHz (mostly the 40 Hz high-pass's phase lead, ~6 us): allow 10 us
          const tol = k === 1 ? 0.01 : (k - 1) * 10e-6 * sr;
          expect(Math.abs(c - (c0 + k * D)), `sr=${sr} fb=${fb} k=${k}`).toBeLessThan(tol);
          const e = rms(L, Math.round(c0 + k * D - 300), Math.round(c0 + k * D + 300));
          if (k > 1) {
            // loop gain at 1 kHz: fb * |LP(1k)| (0.976) * |HP(1k)| (0.999)
            const ratio = e / prevE;
            expect(ratio / (fb * 0.975), `sr=${sr} fb=${fb} k=${k}`).toBeGreaterThan(0.97);
            expect(ratio / (fb * 0.975), `sr=${sr} fb=${fb} k=${k}`).toBeLessThan(1.03);
          }
          prevE = e;
        }
      }
    }
  });

  test('repeats darken (high frequencies decay faster than mids)', () => {
    const sr = 48000;
    const d = make(sr, 0.05, 0.9);
    const n = sr;
    const send = new Float32Array(n);
    send[10] = 0.5;
    const { L } = render(d, send);
    // 5th vs 1st repeat: spectral content at 8 kHz drops much more than at 500 Hz
    const seg = (k: number, f: number) => {
      const a = 10 + k * 2400 - 200;
      let re = 0;
      let im = 0;
      for (let i = a; i < a + 400; i++) {
        re += L[i] * Math.cos((2 * Math.PI * f * i) / sr);
        im += L[i] * Math.sin((2 * Math.PI * f * i) / sr);
      }
      return Math.hypot(re, im);
    };
    const mid = seg(5, 500) / seg(1, 500);
    const high = seg(5, 8000) / seg(1, 8000);
    expect(high).toBeLessThan(mid * 0.5);
  });

  test('feedback = 1 with 60 s of loud continuous input stays bounded', () => {
    const sr = 48000;
    const d = make(sr, 0.3, 1, 0.7);
    const block = 128;
    const send = new Float32Array(block);
    const L = new Float32Array(block);
    const R = new Float32Array(block);
    const rng = new Rng(5);
    let pk = 0;
    let phase = 0;
    for (let b = 0; b < (60 * sr) / block; b++) {
      for (let i = 0; i < block; i++) {
        phase += 110 / sr;
        // saw + noise, peaking near 0.9..1
        send[i] = 0.6 * (2 * (phase % 1) - 1) + 0.3 * rng.noise();
      }
      L.fill(0);
      R.fill(0);
      d.process(send, L, R, 0, block);
      pk = Math.max(pk, peak(L), peak(R));
      if (!allFinite(L)) throw new Error('non-finite');
    }
    // the line holds at most |send| + 1 = 1.9; wet gain at level 0.7, centre = 0.686
    console.log(`feedback 1, 60 s loud input: wet peak ${pk.toFixed(3)}`);
    expect(pk).toBeLessThan(1.9 * 0.69);
    // after the input stops the loop keeps ringing but does not grow
    send.fill(0);
    let last = 0;
    for (let b = 0; b < (10 * sr) / block; b++) {
      L.fill(0);
      R.fill(0);
      d.process(send, L, R, 0, block);
      last = Math.max(last, peak(L));
    }
    expect(last).toBeLessThan(pk);
  });

  test('pan law is equal-power, level 0 is silent, level taper', () => {
    const sr = 48000;
    for (const pan of [0, 0.25, 0.5, 0.75, 1]) {
      const d = make(sr, 0.02, 0, 0.7, pan);
      const send = pulse(2000, 50, 3);
      const { L, R } = render(d, send);
      const p = Math.hypot(rms(L), rms(R)) / rms(send);
      // total power constant: (1.4 * 0.7^2)^2 * 2
      expect(p).toBeCloseTo(1.4 * 0.49 * Math.SQRT2, 3);
      if (pan === 0) expect(peak(R)).toBe(0);
      if (pan === 1) expect(peak(L)).toBeLessThan(1e-12);
      if (pan === 0.5) expect(rms(L) / rms(send)).toBeCloseTo(1.4 * 0.49, 3);
    }
    const d = make(sr, 0.02, 0.9, 0);
    const send = noise(20000, 0.9);
    const L = sine(20000, 300, sr, 0.3);
    const R = sine(20000, 500, sr, 0.3);
    const L0 = L.slice();
    const R0 = R.slice();
    d.process(send, L, R, 0, 20000);
    expect(L).toEqual(L0);
    expect(R).toEqual(R0);
  });

  test('outL/outR are added to, not overwritten', () => {
    const sr = 44100;
    const send = noise(10000, 0.5);
    const a = render(make(sr, 0.03, 0.6), send);
    const L = sine(10000, 300, sr, 0.3);
    const R = sine(10000, 500, sr, 0.3);
    const L0 = L.slice();
    const R0 = R.slice();
    make(sr, 0.03, 0.6).process(send, L, R, 0, 10000);
    for (let i = 0; i < 10000; i++) {
      expect(Math.abs(L[i] - (L0[i] + a.L[i]))).toBeLessThan(1e-6);
      expect(Math.abs(R[i] - (R0[i] + a.R[i]))).toBeLessThan(1e-6);
    }
  });

  test('a setTime change during a sustained tone does not click', () => {
    for (const sr of RATES) {
      const d = make(sr, 0.3, 0.5, 1);
      const n = 3 * sr;
      const send = sine(n, 220, sr, 0.5);
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      chunked(n, 128, (a, b) => {
        if (a <= 1.5 * sr && b > 1.5 * sr) d.setTime(0.4567);
        d.process(send, L, R, a, b);
      });
      const steady = maxJump(L, sr, 1.5 * sr);
      const change = maxJump(L, 1.5 * sr, 1.7 * sr);
      // a hard switch of read position would jump by up to the full peak-to-peak (~2.6 here)
      expect(change, `sr=${sr}`).toBeLessThan(1.6 * steady);
      expect(maxClick(L, 1.5 * sr, 1.7 * sr), `sr=${sr}`).toBeLessThan(1e-3);
    }
  });

  test('many rapid setTime calls (knob drag) are safe and click-free', () => {
    const sr = 48000;
    const d = make(sr, 0.25, 0.7, 1);
    const n = 6 * sr;
    const send = sine(n, 330, sr, 0.5);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const rng = new Rng(11);
    let t = 0.25;
    chunked(n, 32, (a, b) => {
      if (a > sr && a < 4 * sr) {
        // a drag: small steps every 32 samples, plus some wild jumps and junk values
        t = Math.min(9, Math.max(0.02, t + (rng.next() - 0.5) * 0.02));
        d.setTime(t);
        if (rng.next() < 0.01) d.setTime(rng.next() * 12 - 1);
        if (rng.next() < 0.002) d.setTime(NaN);
      }
      d.process(send, L, R, a, b);
    });
    expect(allFinite(L) && allFinite(R)).toBe(true);
    // the sum of many repeats of a tone changes amplitude when their phases are rearranged, so
    // a sample-to-sample jump is not a fair click measure here: use the 4th-difference detector
    const click = maxClick(L, sr, n);
    const hard = new Float32Array([0, 0, 0, 0, 0.05, 0.05, 0.05, 0.05, 0.05]);
    console.log(`rapid setTime: click detector ${click.toExponential(2)} (a 0.05 step reads ${maxClick(hard).toFixed(3)})`);
    expect(click).toBeLessThan(2e-3);
    expect(peak(L)).toBeLessThan(3);
  });

  test('chunked processing is bit-identical, instances are deterministic', () => {
    const sr = 44100;
    const n = 20000;
    const send = noise(n, 0.7, 3);
    const run = (size: number) => {
      const d = make(sr, 0.05, 0.8, 0.9, 0.3);
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      d.process(send, L, R, 0, 0);
      const go = (from: number, to: number) => {
        for (let i = from; i < to; i += size) d.process(send, L, R, i, Math.min(to, i + size));
      };
      go(0, 5000);
      d.setTime(0.0711);
      d.setParam('feedback', 0.95);
      d.setParam('pan', 0.9);
      go(5000, 6000);
      d.setTime(0.03); // queued behind the running crossfade
      go(6000, n);
      return { L, R };
    };
    const ref = run(n);
    for (const size of [1, 7, 64, 128]) {
      const r = run(size);
      expect(r.L).toEqual(ref.L);
      expect(r.R).toEqual(ref.R);
    }
  });

  test('reset clears the line and keeps params', () => {
    const sr = 48000;
    const d = make(sr, 0.05, 0.8);
    const send = noise(8000, 0.5, 9);
    const a = render(d, send);
    render(d, noise(30000, 0.9, 10));
    d.reset();
    const b = render(d, send);
    expect(b.L).toEqual(a.L);
    d.reset();
    const z = render(d, new Float32Array(20000));
    expect(peak(z.L)).toBe(0);
  });

  test('parameter fuzzing gives finite output', () => {
    const rng = new Rng(77);
    for (const sr of RATES) {
      const d = new Delay(sr);
      const send = new Float32Array(128);
      const L = new Float32Array(128);
      const R = new Float32Array(128);
      for (let b = 0; b < 3000; b++) {
        for (let i = 0; i < 128; i++) send[i] = rng.noise() * (b % 100 === 0 ? 100 : 1);
        if (b % 3 === 0) d.setParam('feedback', rng.next() * 4 - 1.5);
        if (b % 4 === 0) d.setParam('pan', rng.next() * 4 - 1.5);
        if (b % 5 === 0) d.setParam('level', rng.next() * 4 - 1.5);
        if (b % 2 === 0) d.setTime(rng.next() * 20 - 5);
        if (b === 1500) {
          d.setParam('feedback', NaN);
          d.setTime(Infinity);
        }
        L.fill(0);
        R.fill(0);
        d.process(send, L, R, rng.nextU32() % 128, 128);
        expect(allFinite(L) && allFinite(R)).toBe(true);
        // line <= |send| + 1 (send clamped to 1e3) times the max wet gain 1.98
        expect(peak(L)).toBeLessThan(250);
      }
    }
  });

  test('performance', () => {
    const sr = 48000;
    const d = make(sr, 0.3, 0.6);
    const n = sr;
    const send = noise(n, 0.5);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const ns = perf(n, 3, () => {
      for (let i = 0; i < n; i += 128) d.process(send, L, R, i, i + 128);
    });
    console.log(`PERF Delay: ${ns.toFixed(1)} ns/sample (${((ns * sr) / 1e7).toFixed(2)} % of one core at 48 kHz)`);
  });
});
