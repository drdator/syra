/**
 * Measurement helpers for the Kit B tests (not used by the DSP itself). Renders single hits
 * and measures peak, decay, pitch and spectral balance.
 */
import { KIT_B_VOICES } from '../../../model/ids';
import { KitB } from './KitB';

export type VoiceId = (typeof KIT_B_VOICES)[number];

export function voiceIndex(v: VoiceId): number {
  return KIT_B_VOICES.indexOf(v);
}

export interface HitOptions {
  sampleRate?: number;
  seconds?: number;
  accent?: boolean;
  accentAmount?: number;
  params?: Record<string, number>;
}

/** Render one hit of `voice` from a fresh kit with the given voice params. */
export function renderHit(voice: VoiceId, opts: HitOptions = {}): Float32Array {
  const sr = opts.sampleRate ?? 48000;
  const kit = new KitB(sr);
  if (opts.accentAmount !== undefined) kit.setAccent(opts.accentAmount);
  for (const [k, v] of Object.entries(opts.params ?? {})) kit.setVoiceParam(voice, k, v);
  const n = Math.round((opts.seconds ?? 2) * sr);
  const out = new Float32Array(n);
  kit.trigger(voiceIndex(voice), opts.accent ?? false);
  for (let i = 0; i < n; i += 128) kit.process(out, i, Math.min(n, i + 128));
  return out;
}

export interface HitEvent {
  /** Sample position. */
  at: number;
  voice: number;
  accent: boolean;
}

/**
 * Render `total` samples, firing `events` (sorted by `at`) sample-accurately, calling `process`
 * in pieces of at most `chunk` samples that are also split at every event, like the engine.
 */
export function renderEvents(kit: KitB, events: readonly HitEvent[], total: number, chunk: number, bd?: Float32Array): Float32Array {
  const out = new Float32Array(total);
  let pos = 0;
  let e = 0;
  while (pos < total) {
    while (e < events.length && events[e].at <= pos) {
      kit.trigger(events[e].voice, events[e].accent);
      e++;
    }
    const nextEvent = e < events.length ? events[e].at : total;
    const end = Math.min(total, pos + chunk, nextEvent);
    kit.process(out, pos, end, bd);
    pos = end;
  }
  return out;
}

/**
 * A busy one-bar 16-step pattern using all 11 voices, repeated `bars` times at `bpm`.
 * Voice indices follow KIT_B_VOICES.
 */
export function busyPattern(sr: number, bpm: number, bars: number): { events: HitEvent[]; total: number } {
  const rows: Record<number, string> = {
    0: 'x...x...x...x..x', // bd
    1: '....x.......x.x.', // sd
    2: '..........x.....', // lt
    3: '.......x........', // mt
    4: '.....x.........x', // ht
    5: '...x......x..x..', // rs
    6: '....x.......x...', // cp
    7: 'x...............', // cr
    8: 'x.x.x.x.x.x.x.x.', // rd
    9: '..x...x...x...x.', // oh
    10: 'xx.xxx.xxx.xxx.x', // ch
  };
  const stepLen = (60 / bpm / 4) * sr;
  const events: HitEvent[] = [];
  for (let b = 0; b < bars; b++) {
    for (let s = 0; s < 16; s++) {
      for (let v = 0; v < 11; v++) {
        if (rows[v][s] === 'x') events.push({ at: Math.round((b * 16 + s) * stepLen), voice: v, accent: s % 4 === 0 });
      }
    }
  }
  return { events, total: Math.round(bars * 16 * stepLen) };
}

export function peak(buf: Float32Array, from = 0, to = buf.length): number {
  let p = 0;
  for (let i = from; i < to; i++) {
    const a = Math.abs(buf[i]);
    if (a > p) p = a;
  }
  return p;
}

/** Index of the last non-zero sample + 1 (0 if all zero). */
export function soundEnd(buf: Float32Array): number {
  for (let i = buf.length - 1; i >= 0; i--) if (buf[i] !== 0) return i + 1;
  return 0;
}

/** RMS in consecutive windows of `win` samples. */
export function rmsEnvelope(buf: Float32Array, win: number): number[] {
  const env: number[] = [];
  for (let i = 0; i + win <= buf.length; i += win) {
    let s = 0;
    for (let j = i; j < i + win; j++) s += buf[j] * buf[j];
    env.push(Math.sqrt(s / win));
  }
  return env;
}

/** Seconds from the loudest 5 ms window until the RMS envelope stays below peak - `db`. */
export function decayTime(buf: Float32Array, sr: number, db = 60): number {
  const win = Math.round(0.005 * sr);
  const env = rmsEnvelope(buf, win);
  let pk = 0;
  let pkAt = 0;
  env.forEach((e, i) => {
    if (e > pk) {
      pk = e;
      pkAt = i;
    }
  });
  const thr = pk * Math.pow(10, -db / 20);
  let last = pkAt;
  for (let i = pkAt; i < env.length; i++) if (env[i] >= thr) last = i;
  return ((last + 1 - pkAt) * win) / sr;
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
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/**
 * Power spectrum of buf[from .. from + duration) (Hann window, zero-padded to a power of two
 * of at least `minSize`). Returns bin powers and the bin width in Hz.
 */
export function powerSpectrum(
  buf: Float32Array,
  sr: number,
  from: number,
  len: number,
  minSize = 0,
): { power: Float64Array; binHz: number } {
  let n = 1;
  while (n < Math.max(len, minSize)) n <<= 1;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < len && from + i < buf.length; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
    re[i] = buf[from + i] * w;
  }
  fft(re, im);
  const power = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) power[i] = re[i] * re[i] + im[i] * im[i];
  return { power, binHz: sr / n };
}

/** Power-weighted mean frequency of a segment, counting only bins up to `maxHz`. */
export function centroid(buf: Float32Array, sr: number, from: number, len: number, maxHz = 20000): number {
  const { power, binHz } = powerSpectrum(buf, sr, from, len);
  let s = 0;
  let w = 0;
  for (let i = 1; i < power.length && i * binHz <= maxHz; i++) {
    s += power[i];
    w += power[i] * i * binHz;
  }
  return s > 0 ? w / s : 0;
}

/** Energy of a segment in the band [lo, hi) Hz. */
export function bandEnergy(buf: Float32Array, sr: number, from: number, len: number, lo: number, hi: number): number {
  const { power, binHz } = powerSpectrum(buf, sr, from, len);
  let s = 0;
  for (let i = 0; i < power.length; i++) {
    const f = i * binHz;
    if (f >= lo && f < hi) s += power[i];
  }
  return s;
}

/**
 * Mean-square level of a segment restricted to [lo, hi) Hz, independent of the sample rate
 * and FFT size (Parseval, corrected for the Hann window).
 */
export function bandPower(buf: Float32Array, sr: number, from: number, len: number, lo: number, hi: number): number {
  const { power } = powerSpectrum(buf, sr, from, len);
  const n = power.length * 2;
  let w2 = 0;
  for (let i = 0; i < len; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
    w2 += w * w;
  }
  return (2 * bandEnergy(buf, sr, from, len, lo, hi)) / (n * w2);
}

/** Frequency of the strongest spectral peak in [lo, hi) Hz, refined by parabolic interpolation. */
export function peakFreq(buf: Float32Array, sr: number, from: number, len: number, lo: number, hi: number): number {
  const { power, binHz } = powerSpectrum(buf, sr, from, len, 1 << 16);
  let best = -1;
  let bi = 0;
  for (let i = 1; i < power.length - 1; i++) {
    const f = i * binHz;
    if (f < lo || f >= hi) continue;
    if (power[i] > best) {
      best = power[i];
      bi = i;
    }
  }
  const a = Math.log(power[bi - 1] + 1e-30);
  const b = Math.log(power[bi] + 1e-30);
  const c = Math.log(power[bi + 1] + 1e-30);
  const d = a - 2 * b + c;
  const off = d !== 0 ? (0.5 * (a - c)) / d : 0;
  return (bi + off) * binHz;
}

/** Mean frequency from upward zero crossings in buf[from, to) (for clean, low-pitched signals). */
export function zeroCrossingFreq(buf: Float32Array, sr: number, from: number, to: number): number {
  let first = -1;
  let last = -1;
  let count = 0;
  for (let i = from + 1; i < to; i++) {
    if (buf[i - 1] < 0 && buf[i] >= 0) {
      // Sub-sample position by linear interpolation.
      const t = i - 1 + buf[i - 1] / (buf[i - 1] - buf[i]);
      if (first < 0) first = t;
      else count++;
      last = t;
    }
  }
  return count > 0 ? (count * sr) / (last - first) : 0;
}

/** Largest absolute sample-to-sample step in buf[from, to). */
export function maxStep(buf: Float32Array, from: number, to: number): number {
  let m = 0;
  for (let i = Math.max(1, from); i < to; i++) {
    const d = Math.abs(buf[i] - buf[i - 1]);
    if (d > m) m = d;
  }
  return m;
}
