/**
 * Offline measurement helpers for the Kit A tests (rendering, peak, decay time, pitch, spectrum).
 * Test-only code: not imported by the kit itself.
 */
import { KitA } from './KitA';

export interface Hit {
  at: number;
  voice: number;
  accent?: boolean;
}

/**
 * Render `n` samples with triggers at sample positions, calling `process` in chunks of at most
 * `chunk` samples (and always splitting at trigger positions, as the engine does).
 */
export function renderKit(kit: KitA, n: number, hits: readonly Hit[], chunk = 128, bd?: Float32Array): Float32Array {
  const out = new Float32Array(n);
  const sorted = [...hits].sort((a, b) => a.at - b.at);
  let h = 0;
  let pos = 0;
  while (pos < n) {
    while (h < sorted.length && sorted[h].at <= pos) {
      kit.trigger(sorted[h].voice, !!sorted[h].accent);
      h++;
    }
    let end = Math.min(n, pos + chunk);
    if (h < sorted.length && sorted[h].at < end) end = sorted[h].at;
    kit.process(out, pos, end, bd);
    pos = end;
  }
  return out;
}

export function peakAbs(x: Float32Array, from = 0, to = x.length): number {
  let m = 0;
  for (let i = from; i < to; i++) {
    const a = Math.abs(x[i]);
    if (a > m) m = a;
  }
  return m;
}

/** Index after the last non-zero sample (0 if all zero). */
export function soundEnd(x: Float32Array): number {
  for (let i = x.length - 1; i >= 0; i--) if (x[i] !== 0) return i + 1;
  return 0;
}

/**
 * Time (s) from `from` until the 5 ms-frame peak envelope stays below peak - 60 dB for good.
 */
export function t60(x: Float32Array, sr: number, from = 0): number {
  const frame = Math.round(0.005 * sr);
  const pk = peakAbs(x, from);
  const thr = pk / 1000;
  let last = from;
  for (let s = from; s < x.length; s += frame) {
    if (peakAbs(x, s, Math.min(x.length, s + frame)) > thr) last = s + frame;
  }
  return (last - from) / sr;
}

/** In-place radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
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
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/**
 * Hann-windowed power spectrum of x[start..start+len) zero-padded to `size` (power of 2).
 * Bin k is at k * sampleRate / size Hz.
 */
export function powerSpectrum(x: Float32Array, start: number, len: number, size = 1 << 16): Float64Array {
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  // A negative start reads zeros before the signal, so an onset can sit inside the window.
  for (let i = Math.max(0, -start); i < len && start + i < x.length; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
    re[i] = x[start + i] * w;
  }
  fft(re, im);
  const p = new Float64Array(size / 2);
  for (let k = 0; k < size / 2; k++) p[k] = re[k] * re[k] + im[k] * im[k];
  return p;
}

/** Frequency (Hz) of the strongest spectral peak between fLo and fHi, with parabolic refinement. */
export function peakFreq(
  x: Float32Array,
  sr: number,
  start: number,
  len: number,
  fLo: number,
  fHi: number,
): number {
  const size = 1 << 17;
  const p = powerSpectrum(x, start, len, size);
  const binHz = sr / size;
  let best = Math.max(1, Math.ceil(fLo / binHz));
  const hi = Math.min(p.length - 2, Math.floor(fHi / binHz));
  for (let k = best; k <= hi; k++) if (p[k] > p[best]) best = k;
  const a = Math.log(p[best - 1] + 1e-30);
  const b = Math.log(p[best] + 1e-30);
  const c = Math.log(p[best + 1] + 1e-30);
  const d = a - 2 * b + c === 0 ? 0 : (0.5 * (a - c)) / (a - 2 * b + c);
  return (best + d) * binHz;
}

/** Spectral centroid (Hz) of x[start..start+len). */
export function centroid(x: Float32Array, sr: number, start: number, len: number): number {
  const size = 1 << 14;
  const p = powerSpectrum(x, start, len, size);
  let num = 0;
  let den = 0;
  for (let k = 1; k < p.length; k++) {
    num += k * p[k];
    den += p[k];
  }
  return den === 0 ? 0 : (num / den) * (sr / size);
}

/** Fraction of the spectral energy of x[start..start+len) above fLo. */
export function energyAbove(x: Float32Array, sr: number, start: number, len: number, fLo: number): number {
  const size = 1 << 14;
  const p = powerSpectrum(x, start, len, size);
  const k0 = Math.round((fLo * size) / sr);
  let hi = 0;
  let all = 0;
  for (let k = 1; k < p.length; k++) {
    all += p[k];
    if (k >= k0) hi += p[k];
  }
  return all === 0 ? 0 : hi / all;
}

/** Total energy of x[from..to). */
export function energy(x: Float32Array, from = 0, to = x.length): number {
  let e = 0;
  for (let i = from; i < to; i++) e += x[i] * x[i];
  return e;
}

/** Largest |x[i] - x[i-1]| in [from, to). */
export function maxStep(x: Float32Array, from: number, to: number): number {
  let m = 0;
  for (let i = Math.max(1, from); i < to; i++) {
    const d = Math.abs(x[i] - x[i - 1]);
    if (d > m) m = d;
  }
  return m;
}

/** Render one hit of a voice on a fresh kit with optional voice params. */
export function renderHit(
  sr: number,
  voice: number,
  seconds: number,
  opts: { accent?: boolean; accentAmount?: number; params?: Record<string, number> } = {},
): Float32Array {
  const kit = new KitA(sr);
  if (opts.accentAmount !== undefined) kit.setAccent(opts.accentAmount);
  const id = kit.voices[voice];
  for (const [k, v] of Object.entries(opts.params ?? {})) kit.setVoiceParam(id, k, v);
  return renderKit(kit, Math.round(seconds * sr), [{ at: 0, voice, accent: opts.accent }]);
}
