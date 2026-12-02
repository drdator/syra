/**
 * Tiny helpers shared by all DSP units. CONTRACT FILE: don't change behavior (renders must stay
 * bit-identical); put unit-specific helpers in your own directory.
 */

/** Deterministic PRNG (xorshift32) for noise sources. Never use Math.random in DSP code. */
export class Rng {
  private s: number;

  constructor(seed = 0x9e3779b9) {
    this.s = seed | 0 || 1;
  }

  seed(seed: number): void {
    this.s = seed | 0 || 1;
  }

  /** Next raw 32-bit unsigned integer. */
  nextU32(): number {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x;
    return x >>> 0;
  }

  /** Uniform in [0, 1). */
  next(): number {
    return this.nextU32() / 4294967296;
  }

  /** White noise sample, uniform in [-1, 1). */
  noise(): number {
    return this.nextU32() / 2147483648 - 1;
  }
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Exponential map of a normalized value onto [min, max] (both > 0): equal ratios per equal knob travel. */
export function expMap(norm: number, min: number, max: number): number {
  return min * Math.pow(max / min, clamp01(norm));
}

export function midiToHz(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  return 20 * Math.log10(gain < 1e-12 ? 1e-12 : gain);
}

/** One-pole smoothing coefficient for a time constant in seconds: y += coef * (target - y). */
export function smoothCoef(seconds: number, sampleRate: number): number {
  return seconds <= 0 ? 1 : 1 - Math.exp(-1 / (seconds * sampleRate));
}
