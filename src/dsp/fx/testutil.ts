/** Measurement helpers for the fx tests (not used by the DSP code). */
import { Rng } from '../util';

export const RATES = [44100, 48000, 96000] as const;

export function sine(n: number, freq: number, sr: number, amp = 1, phase = 0): Float32Array {
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr + phase);
  return b;
}

/** Naive (aliasing) saw is fine as a test signal where only levels matter; this one is band-limited. */
export function bandlimitedSaw(n: number, freq: number, sr: number, amp = 1): Float32Array {
  const b = new Float32Array(n);
  const H = Math.floor(sr / 2 / freq);
  for (let h = 1; h <= H; h++) {
    const a = (2 / Math.PI) * (h % 2 ? 1 : -1) / h;
    const w = (2 * Math.PI * freq * h) / sr;
    for (let i = 0; i < n; i++) b[i] += a * Math.sin(w * i);
  }
  let pk = 0;
  for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(b[i]));
  for (let i = 0; i < n; i++) b[i] *= amp / pk;
  return b;
}

export function noise(n: number, amp: number, seed = 1): Float32Array {
  const r = new Rng(seed);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = amp * r.noise();
  return b;
}

export function rms(b: ArrayLike<number>, from = 0, to = b.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += b[i] * b[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

export function peak(b: ArrayLike<number>, from = 0, to = b.length): number {
  let p = 0;
  for (let i = from; i < to; i++) p = Math.max(p, Math.abs(b[i]));
  return p;
}

export function mean(b: ArrayLike<number>, from = 0, to = b.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += b[i];
  return s / Math.max(1, to - from);
}

export function db(x: number): number {
  return 20 * Math.log10(Math.max(x, 1e-30));
}

/**
 * Amplitude of the component at `freq` in b[from..to) (Hann-windowed single-bin DFT, amplitude
 * corrected for the window's coherent gain). Choose windows of many periods.
 */
export function toneAmp(b: ArrayLike<number>, freq: number, sr: number, from = 0, to = b.length): number {
  const n = to - from;
  let re = 0;
  let im = 0;
  let wsum = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const ph = (2 * Math.PI * freq * i) / sr;
    re += w * b[from + i] * Math.cos(ph);
    im -= w * b[from + i] * Math.sin(ph);
    wsum += w;
  }
  return (2 * Math.sqrt(re * re + im * im)) / wsum;
}

/** In-place radix-2 FFT. re/im length must be a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(ang * k);
        const wi = Math.sin(ang * k);
        const ar = re[i + k + len / 2];
        const ai = im[i + k + len / 2];
        const tr = ar * wr - ai * wi;
        const ti = ar * wi + ai * wr;
        re[i + k + len / 2] = re[i + k] - tr;
        im[i + k + len / 2] = im[i + k] - ti;
        re[i + k] += tr;
        im[i + k] += ti;
      }
    }
  }
}

/** Blackman-Harris windowed power spectrum (|X|^2) of b[from .. from + n), n a power of two. */
export function powerSpectrum(b: ArrayLike<number>, from: number, n: number): Float64Array {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = (2 * Math.PI * i) / (n - 1);
    const w = 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x);
    re[i] = b[from + i] * w;
  }
  fft(re, im);
  const p = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) p[i] = re[i] * re[i] + im[i] * im[i];
  return p;
}

/** Run `fn(from, to)` over [0, n) in chunks of `size`. */
export function chunked(n: number, size: number, fn: (from: number, to: number) => void): void {
  for (let i = 0; i < n; i += size) fn(i, Math.min(n, i + size));
}

export function allFinite(b: ArrayLike<number>): boolean {
  for (let i = 0; i < b.length; i++) if (!Number.isFinite(b[i])) return false;
  return true;
}

export function maxJump(b: ArrayLike<number>, from = 1, to = b.length): number {
  let m = 0;
  for (let i = Math.max(1, from); i < to; i++) m = Math.max(m, Math.abs(b[i] - b[i - 1]));
  return m;
}

/** Wall-clock nanoseconds per sample for `fn` processing `n` samples (best of `reps`). */
export function perf(n: number, reps: number, fn: () => void): number {
  let best = Infinity;
  for (let r = 0; r < reps; r++) {
    const t0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - t0);
  }
  return (best * 1e6) / n;
}

/**
 * Click detector: max |4th-order difference|. Its gain is (2 sin(w/2))^4, i.e. about 3.5e-6 for a
 * 330 Hz tone at 48 kHz, but a step of height J shows up as ~6 J (4th difference of a step: 1,3,3,1
 * pattern, peak 3..6 J depending on alignment), so it isolates discontinuities from any mix of
 * low-frequency tones regardless of their phases.
 */
export function maxClick(b: ArrayLike<number>, from = 4, to = b.length): number {
  let m = 0;
  for (let i = Math.max(4, from); i < to; i++) {
    const d = b[i] - 4 * b[i - 1] + 6 * b[i - 2] - 4 * b[i - 3] + b[i - 4];
    m = Math.max(m, Math.abs(d));
  }
  return m;
}

/** RBJ band-pass (constant 0 dB peak) applied to a copy of b. */
export function bandpass(b: ArrayLike<number>, f0: number, Q: number, sr: number): Float64Array {
  const w0 = (2 * Math.PI * f0) / sr;
  const alpha = Math.sin(w0) / (2 * Q);
  const a0 = 1 + alpha;
  const b0 = alpha / a0;
  const b2 = -alpha / a0;
  const a1 = (-2 * Math.cos(w0)) / a0;
  const a2 = (1 - alpha) / a0;
  const y = new Float64Array(b.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const v = b0 * x + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

/**
 * RT60 from an impulse response by Schroeder backward integration of the energy, fitting a line to
 * the decay curve between -5 and -25 dB (T20 x 3). `irs` may hold several channels (energies summed).
 */
export function rt60(irs: ArrayLike<number>[], sr: number): number {
  const n = irs[0].length;
  const e = new Float64Array(n);
  let acc = 0;
  for (let i = n - 1; i >= 0; i--) {
    for (const ir of irs) acc += ir[i] * ir[i];
    e[i] = acc;
  }
  const total = e[0];
  // least-squares fit of dB vs time within [-5, -25] dB
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    const d = 10 * Math.log10(e[i] / total);
    if (d > -5) continue;
    if (d < -25) break;
    const t = i / sr;
    sx += t;
    sy += d;
    sxx += t * t;
    sxy += t * d;
    cnt++;
  }
  const slope = (cnt * sxy - sx * sy) / (cnt * sxx - sx * sx);
  return -60 / slope;
}

/** Excess-free kurtosis E[x^4] / E[x^2]^2 of b[from..to) (Gaussian noise: 3). */
export function kurtosis(b: ArrayLike<number>, from: number, to: number): number {
  let m2 = 0;
  let m4 = 0;
  for (let i = from; i < to; i++) {
    const x2 = b[i] * b[i];
    m2 += x2;
    m4 += x2 * x2;
  }
  const n = to - from;
  m2 /= n;
  m4 /= n;
  return m4 / (m2 * m2);
}

export function correlation(a: ArrayLike<number>, b: ArrayLike<number>, from: number, to: number): number {
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = from; i < to; i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb);
}

/** A crude acid-techno drum loop (kick, clap/snare noise, hats) at 125 BPM, normalised to `pk`. */
export function drumLoop(sr: number, seconds: number, pk: number, seed = 3): Float32Array {
  const n = Math.round(sr * seconds);
  const b = new Float32Array(n);
  const rng = new Rng(seed);
  const step = Math.round((sr * 60) / 125 / 4);
  for (let s = 0; s * step < n; s++) {
    const start = s * step;
    for (let i = 0; i < 4 * step && start + i < n; i++) {
      const t = i / sr;
      let v = 0;
      if (s % 4 === 0) v += Math.sin(2 * Math.PI * (50 * t + 3 * (1 - Math.exp(-t * 35)))) * Math.exp(-t * 9);
      if (s % 8 === 4) v += 0.6 * rng.noise() * Math.exp(-t * 25);
      if (s % 2 === 1) v += 0.25 * rng.noise() * Math.exp(-t * 90);
      b[start + i] += v;
    }
  }
  let p = 0;
  for (let i = 0; i < n; i++) p = Math.max(p, Math.abs(b[i]));
  for (let i = 0; i < n; i++) b[i] *= pk / p;
  return b;
}

/** Steep band filter: `order` cascaded RBJ band-passes (skirts fall order x 6 dB/oct). */
export function band(b: ArrayLike<number>, f0: number, sr: number, Q = 4, order = 3): Float64Array {
  let y: ArrayLike<number> = b;
  for (let k = 0; k < order; k++) y = bandpass(y, f0, Q, sr);
  return y as Float64Array;
}
