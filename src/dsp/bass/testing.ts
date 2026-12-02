/**
 * Measurement helpers for the bass voice tests (not used by the production code).
 */
import type { BassSynthParam } from '../../model/ids';
import type { BassVoiceDsp } from '../types';

export interface NoteEvent {
  /** sample index */
  at: number;
  type: 'on' | 'off';
  note?: number;
  accent?: boolean;
  slide?: boolean;
}

/**
 * Render `length` samples, applying events at their sample positions. Processing is split at
 * events and additionally into chunks of at most `chunk` samples.
 */
export function render(
  voice: BassVoiceDsp,
  length: number,
  events: readonly NoteEvent[] = [],
  chunk = 128,
): Float32Array {
  const out = new Float32Array(length);
  const sorted = [...events].sort((a, b) => a.at - b.at);
  let ev = 0;
  let pos = 0;
  while (pos < length) {
    while (ev < sorted.length && sorted[ev].at <= pos) {
      const e = sorted[ev++];
      if (e.type === 'on') voice.noteOn(e.note ?? 48, e.accent ?? false, e.slide ?? false);
      else voice.noteOff();
    }
    let end = Math.min(length, pos + chunk);
    if (ev < sorted.length && sorted[ev].at < end) end = sorted[ev].at;
    voice.process(out, pos, end);
    pos = end;
  }
  return out;
}

export function setParams(voice: BassVoiceDsp, p: Partial<Record<BassSynthParam, number>>): void {
  for (const [k, v] of Object.entries(p)) voice.setParam(k as BassSynthParam, v as number);
}

export interface Step {
  note: number;
  accent?: boolean;
  slide?: boolean;
  gate?: boolean;
}

/** Events for a step sequence, following the engine's gate rules (see src/engine/types.ts). */
export function patternEvents(steps: readonly Step[], sampleRate: number, bpm: number, startAt = 0): NoteEvent[] {
  const stepLen = Math.round((60 / bpm / 4) * sampleRate);
  const ev: NoteEvent[] = [];
  let prevSlide = false;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const t = startAt + i * stepLen;
    if (s.gate === false) {
      prevSlide = false;
      continue;
    }
    ev.push({ at: t, type: 'on', note: s.note, accent: !!s.accent, slide: prevSlide });
    if (!s.slide) ev.push({ at: t + (stepLen >> 1), type: 'off' });
    prevSlide = !!s.slide;
  }
  return ev;
}

export function peak(x: Float32Array, from = 0, to = x.length): number {
  let m = 0;
  for (let i = from; i < to; i++) {
    const a = Math.abs(x[i]);
    if (a > m) m = a;
  }
  return m;
}

export function rms(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

export function mean(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i];
  return s / Math.max(1, to - from);
}

export function maxStep(x: Float32Array, from = 1, to = x.length): number {
  let m = 0;
  for (let i = Math.max(1, from); i < to; i++) {
    const d = Math.abs(x[i] - x[i - 1]);
    if (d > m) m = d;
  }
  return m;
}

/** In-place radix-2 FFT. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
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
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Hann-windowed power spectrum of x[from..from+n) (n a power of two). Bin k = k*fs/n Hz. */
export function powerSpectrum(x: Float32Array, from: number, n: number): Float64Array {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    re[i] = (x[from + i] ?? 0) * w;
  }
  fft(re, im);
  const p = new Float64Array(n / 2);
  for (let k = 0; k < n / 2; k++) p[k] = re[k] * re[k] + im[k] * im[k];
  return p;
}

/** Spectral centroid in Hz of a window of x. */
export function centroid(x: Float32Array, fs: number, from: number, n: number): number {
  const p = powerSpectrum(x, from, n);
  let num = 0;
  let den = 0;
  for (let k = 1; k < p.length; k++) {
    const m = Math.sqrt(p[k]);
    num += m * k;
    den += m;
  }
  return den > 0 ? ((num / den) * fs) / n : 0;
}

/** Fraction of power above `hz` in a window of x. */
export function fractionAbove(x: Float32Array, fs: number, from: number, n: number, hz: number): number {
  const p = powerSpectrum(x, from, n);
  const kc = Math.round((hz * n) / fs);
  let hi = 0;
  let all = 0;
  for (let k = 1; k < p.length; k++) {
    all += p[k];
    if (k >= kc) hi += p[k];
  }
  return all > 0 ? hi / all : 0;
}

/**
 * Fundamental frequency by normalized autocorrelation, searching periods for frequencies in
 * [fLo, fHi], with parabolic interpolation of the best lag.
 */
export function estimatePitch(x: Float32Array, fs: number, from: number, n: number, fLo: number, fHi: number): number {
  const minLag = Math.floor(fs / fHi);
  const maxLag = Math.ceil(fs / fLo);
  const corr = (lag: number): number => {
    let s = 0;
    let e0 = 0;
    let e1 = 0;
    for (let i = from; i < from + n; i++) {
      const a = x[i];
      const b = x[i + lag];
      s += a * b;
      e0 += a * a;
      e1 += b * b;
    }
    return s / Math.sqrt(e0 * e1 + 1e-30);
  };
  let best = -2;
  let bestLag = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const c = corr(lag);
    if (c > best) {
      best = c;
      bestLag = lag;
    }
  }
  const c0 = corr(bestLag - 1);
  const c2 = corr(bestLag + 1);
  const denom = c0 - 2 * best + c2;
  const shift = denom !== 0 ? (0.5 * (c0 - c2)) / denom : 0;
  return fs / (bestLag + shift);
}

/** Pitch track by measuring the period between successive upward zero crossings (interpolated). */
export function zeroCrossings(x: Float32Array, from: number, to: number): number[] {
  const t: number[] = [];
  for (let i = from + 1; i < to; i++) {
    if (x[i - 1] < 0 && x[i] >= 0) t.push(i - 1 + -x[i - 1] / (x[i] - x[i - 1]));
  }
  return t;
}

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

/** A busy acid line: accents, slides, rests, octave jumps. */
export const BUSY: readonly Step[] = [
  { note: 36 },
  { note: 36, accent: true },
  { note: 48, slide: true },
  { note: 43 },
  { note: 36 },
  { note: 39, accent: true },
  { note: 36, accent: true, slide: true },
  { note: 51, slide: true },
  { note: 48 },
  { note: 36, gate: false },
  { note: 46, accent: true },
  { note: 36 },
  { note: 41, slide: true },
  { note: 43, accent: true },
  { note: 60 },
  { note: 24, accent: true },
];
