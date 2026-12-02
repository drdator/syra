import { describe, expect, test } from 'vitest';
import { Limiter, LIMITER_CEILING } from './Limiter';
import { RATES, allFinite, chunked, noise, peak, perf, sine } from './testutil';
import { Rng } from '../util';

/** The ceiling as stored in a Float32Array (0.98 rounds up by 2e-8 there). */
const CEIL32 = Math.fround(LIMITER_CEILING);

function run(lim: Limiter, l: Float32Array, r: Float32Array, chunk = 128): void {
  chunked(l.length, chunk, (a, b) => lim.processStereo(l, r, a, b));
}

/** Kick-heavy mix: 4-on-the-floor kick peaking `kickPeak`, plus a bass and hats. */
function kickMix(sr: number, seconds: number, kickPeak: number): [Float32Array, Float32Array] {
  const n = Math.round(sr * seconds);
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  const rng = new Rng(8);
  const beat = Math.round(sr * 0.5);
  for (let i = 0; i < n; i++) {
    const t = (i % beat) / sr;
    const kick = kickPeak * Math.sin(2 * Math.PI * (45 * t + 4 * (1 - Math.exp(-t * 40)))) * Math.exp(-t * 8);
    const bass = 0.25 * Math.sin((2 * Math.PI * 55 * i) / sr);
    const hat = 0.1 * rng.noise() * Math.exp(-(((i + beat / 2) % (beat / 2)) / sr) * 60);
    l[i] = kick + bass + hat;
    r[i] = kick + 0.8 * bass - hat;
  }
  return [l, r];
}

describe('Limiter', () => {
  test('output never exceeds the ceiling for nasty inputs', () => {
    const rng = new Rng(4);
    for (const sr of RATES) {
      const n = sr;
      const cases: [string, Float32Array, Float32Array][] = [];
      for (const f of [30, 1000, 9000]) cases.push([`+12 dB sine ${f}`, sine(n, f, sr, 3.98), sine(n, f, sr, 3.98, 1)]);
      const sq = new Float32Array(n).map((_, i) => (Math.floor((i * 2 * 100) / sr) % 2 ? 4 : -4));
      cases.push(['square +12 dB', sq, sq.slice()]);
      const imp = new Float32Array(n);
      const imp2 = new Float32Array(n);
      for (let i = 100; i < n; i += 37 + (i % 101)) imp[i] = (i % 3 ? 1 : -1) * (1 + 30 * rng.next());
      imp2[5000] = 1000;
      imp2[5001] = -1000;
      cases.push(['impulses', imp, imp2]);
      const burst = noise(n, 8, 9);
      for (let i = 0; i < n; i++) if (Math.floor(i / 2000) % 2) burst[i] *= 0.05;
      cases.push(['noise bursts', burst, noise(n, 0.5, 10)]);
      cases.push(['one channel only', new Float32Array(n), sine(n, 220, sr, 6)]);
      cases.push(['DC +12 dB', new Float32Array(n).fill(4), new Float32Array(n).fill(-4)]);
      for (const [name, l, r] of cases) {
        for (const chunk of [1, 128]) {
          const lim = new Limiter(sr);
          const a = l.slice();
          const b = r.slice();
          run(lim, a, b, chunk);
          expect(Math.max(peak(a), peak(b)), `${name} sr=${sr}`).toBeLessThanOrEqual(CEIL32);
          expect(Math.max(peak(a), peak(b))).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  test('the limit is reached by the gain envelope, not by the safety clamp', () => {
    // with a sustained +12 dB sine the output should sit just at the ceiling, and the hard clamp
    // should never have had to act (output peak exactly equal to a gain-scaled input)
    const sr = 48000;
    const lim = new Limiter(sr);
    const l = sine(sr, 100, sr, 3.98);
    const r = l.slice();
    const src = l.slice();
    run(lim, l, r);
    const D = lim.latency;
    let clamped = 0;
    for (let i = D; i < sr; i++) {
      const g = l[i] / src[i - D];
      if (Math.abs(l[i]) >= LIMITER_CEILING && Math.abs(src[i - D]) * g > LIMITER_CEILING + 1e-6) clamped++;
    }
    expect(clamped).toBe(0);
    expect(peak(l, sr / 2)).toBeGreaterThan(0.95); // and it is not overly conservative
  });

  test('transparent (bit-exact, delayed) for peaks below 0.9, latency ~1.5 ms', () => {
    for (const sr of RATES) {
      const lim = new Limiter(sr);
      const [l0, r0] = kickMix(sr, 2, 0.5);
      // scale so the peak is 0.9 * ceiling-ish, i.e. under 0.9
      const s = 0.899 / Math.max(peak(l0), peak(r0));
      const l = l0.map((v) => v * s);
      const r = r0.map((v) => v * s);
      const a = l.slice();
      const b = r.slice();
      run(lim, a, b, 64);
      const D = lim.latency;
      for (let i = 0; i < D; i++) expect(a[i]).toBe(0);
      for (let i = D; i < l.length; i++) {
        if (a[i] !== l[i - D] || b[i] !== r[i - D]) throw new Error(`not transparent at ${i}`);
      }
      expect(D / sr).toBeGreaterThan(0.0014);
      expect(D / sr).toBeLessThan(0.0016);
      if (sr === 48000) console.log(`limiter latency ${D} samples at 48 kHz (${((D / sr) * 1000).toFixed(3)} ms)`);
    }
    // measured latency: an impulse comes out D samples later
    const lim = new Limiter(44100);
    const l = new Float32Array(500);
    const r = new Float32Array(500);
    l[10] = 0.5;
    lim.processStereo(l, r, 0, 500);
    expect(l.indexOf(0.5)).toBe(10 + lim.latency);
  });

  test('returns to exact transparency after a limiting event; release is smooth', () => {
    const sr = 48000;
    const lim = new Limiter(sr);
    const n = sr * 3;
    const l = sine(n, 200, sr, 0.5);
    for (let i = 4800; i < 4800 + 2400; i++) l[i] *= 4; // 50 ms at +6 dBFS
    const src = l.slice();
    const r = l.slice();
    run(lim, l, r);
    const D = lim.latency;
    // gain trajectory over the release
    const gainAt = (i: number) => {
      let best = 0;
      let at = i;
      for (let j = i; j < i + 240; j++) if (Math.abs(src[j - D]) > best) {
        best = Math.abs(src[j - D]);
        at = j;
      }
      return l[at] / src[at - D];
    };
    const g0 = gainAt(4800 + 2400 + D - 240);
    const g80 = gainAt(4800 + 2400 + D + Math.round(0.08 * sr));
    const g400 = gainAt(4800 + 2400 + D + Math.round(0.4 * sr));
    console.log(`release: gain at end of overload ${g0.toFixed(3)}, +80 ms ${g80.toFixed(3)}, +400 ms ${g400.toFixed(4)}`);
    expect(g0).toBeLessThan(0.5);
    // 80 ms time constant: 63 % of the way back
    expect((g80 - g0) / (1 - g0)).toBeGreaterThan(0.55);
    expect((g80 - g0) / (1 - g0)).toBeLessThan(0.72);
    // exactly transparent again once the release is within 1e-6 of unity (~13 time constants)
    for (let i = 2 * sr; i < n; i++) if (l[i] !== src[i - D]) throw new Error(`not transparent at ${i}`);
  });

  test('kick-heavy mix: gain reduction only around the kicks, no pumping beyond that', () => {
    const sr = 48000;
    const lim = new Limiter(sr);
    const [l, r] = kickMix(sr, 4, 1.3);
    const src = l.slice();
    const a = l.slice();
    const b = r.slice();
    run(lim, a, b);
    const D = lim.latency;
    const beat = sr / 2;
    // per beat: gain just before the next kick is close to 1 again (release 80 ms, beat 500 ms)
    for (let k = 1; k < 7; k++) {
      let i = k * beat + D - 400;
      for (let j = i; j < k * beat + D - 10; j++) if (Math.abs(src[j - D]) > Math.abs(src[i - D])) i = j;
      const g = a[i] / src[i - D];
      expect(g).toBeGreaterThan(0.995);
    }
    expect(Math.max(peak(a), peak(b))).toBeLessThanOrEqual(CEIL32);
  });

  test('chunked processing is bit-identical, instances deterministic', () => {
    const sr = 44100;
    const [l, r] = kickMix(sr, 1, 2);
    const ref = [l.slice(), r.slice()];
    new Limiter(sr).processStereo(ref[0], ref[1], 0, l.length);
    for (const size of [1, 7, 64, 128]) {
      const a = l.slice();
      const b = r.slice();
      const lim = new Limiter(sr);
      lim.processStereo(a, b, 0, 0);
      run(lim, a, b, size);
      expect(a).toEqual(ref[0]);
      expect(b).toEqual(ref[1]);
    }
  });

  test('reset clears state', () => {
    const sr = 48000;
    const lim = new Limiter(sr);
    const [l, r] = kickMix(sr, 0.5, 2);
    const a = [l.slice(), r.slice()];
    run(lim, a[0], a[1]);
    const j = [noise(3000, 5), noise(3000, 5)];
    run(lim, j[0], j[1]);
    lim.reset();
    const b = [l.slice(), r.slice()];
    run(lim, b[0], b[1]);
    expect(b[0]).toEqual(a[0]);
    expect(b[1]).toEqual(a[1]);
  });

  test('fuzz: random levels, NaN / Infinity input, random chunking', () => {
    const rng = new Rng(55);
    for (const sr of RATES) {
      const lim = new Limiter(sr);
      const l = new Float32Array(128);
      const r = new Float32Array(128);
      for (let b = 0; b < 3000; b++) {
        const amp = Math.pow(10, rng.next() * 6 - 3);
        for (let i = 0; i < 128; i++) {
          l[i] = rng.noise() * amp;
          r[i] = rng.noise() * amp;
        }
        if (b % 97 === 0) l[127] = NaN;
        if (b % 89 === 0) r[127] = -Infinity;
        if (b % 83 === 0) l[127] = 3e38;
        const from = rng.nextU32() % 128;
        lim.processStereo(l, r, from, 128);
        expect(allFinite(l) && allFinite(r)).toBe(true);
        expect(Math.max(peak(l, from), peak(r, from))).toBeLessThanOrEqual(CEIL32);
      }
    }
  });

  test('performance', () => {
    const sr = 48000;
    const [l, r] = kickMix(sr, 1, 1.5);
    const lim = new Limiter(sr);
    const ns = perf(sr, 3, () => run(lim, l, r));
    console.log(`PERF Limiter: ${ns.toFixed(1)} ns/frame (${((ns * sr) / 1e7).toFixed(2)} % of one core at 48 kHz)`);
  });
});
