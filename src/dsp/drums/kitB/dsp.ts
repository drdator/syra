/**
 * Small DSP building blocks private to Kit B. Everything here is allocation-free after
 * construction and deterministic.
 */

/** ln(1000): an exponential that falls by this many nepers has dropped 60 dB. */
const LN1000 = 6.907755278982137;

/** Envelopes and generators below this level are treated as finished (-80 dB re. the hit's start). */
export const ENV_FLOOR = 1e-4;

/** Per-sample multiplier of an exponential decay that falls 60 dB in `t60` seconds. */
export function t60Mul(t60: number, sampleRate: number): number {
  return Math.exp(-LN1000 / (Math.max(t60, 1e-4) * sampleRate));
}

/** Knob value sanitiser: clamps to 0..1 and maps NaN to 0. */
export function knob(v: number): number {
  return v > 0 ? (v < 1 ? v : 1) : 0;
}

/**
 * Level knob taper: square law, 0 -> silence, the default 0.8 -> unity, 1 -> +3.9 dB.
 * Half travel (0.4) is -12 dB, which feels even on a fader-like knob.
 */
export function levelTaper(level: number): number {
  const l = knob(level);
  return (l * l) / 0.64;
}

/** Cheap rational soft clipper (tanh-like for |x| < 3, hard limited to +/-1 beyond). */
export function softClip(x: number): number {
  if (x > 3) return 1;
  if (x < -3) return -1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

/**
 * Topology-preserving-transform state variable filter (trapezoidal integration, so the
 * response is the same at every sample rate up to the warp). Coefficients are set with `set`,
 * which costs a `tan`; voices call it at trigger time or when a knob moves, never per sample.
 * After `tick`, `bp` and `hp` hold the band-pass and high-pass outputs; `tick` returns low-pass.
 */
export class Svf {
  private ic1 = 0;
  private ic2 = 0;
  private a1 = 0;
  private a2 = 0;
  private a3 = 0;
  private k = 1;
  bp = 0;
  hp = 0;

  constructor(private readonly sampleRate: number) {}

  set(freq: number, q: number): void {
    const f = Math.min(Math.max(freq, 10), this.sampleRate * 0.45);
    const g = Math.tan((Math.PI * f) / this.sampleRate);
    this.k = 1 / Math.max(q, 0.05);
    this.a1 = 1 / (1 + g * (g + this.k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
  }

  clear(): void {
    this.ic1 = 0;
    this.ic2 = 0;
    this.bp = 0;
    this.hp = 0;
  }

  tick(v0: number): number {
    const v3 = v0 - this.ic2;
    const v1 = this.a1 * this.ic1 + this.a2 * v3;
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    this.bp = v1;
    this.hp = v0 - this.k * v1 - v2;
    return v2;
  }
}

/** Exponentially decaying sine made by rotating a phasor: no `Math.sin` per sample. */
export class DampedSine {
  private c = 0;
  private s = 0;
  private cw = 1;
  private sw = 0;
  private r = 1;

  constructor(private readonly sampleRate: number) {}

  /** Start at amplitude `amp`, phase `phase` (radians), decaying 60 dB in `t60` seconds. */
  start(freq: number, t60: number, amp: number, phase: number): void {
    const w = (2 * Math.PI * Math.min(freq, this.sampleRate * 0.45)) / this.sampleRate;
    this.cw = Math.cos(w);
    this.sw = Math.sin(w);
    this.r = t60Mul(t60, this.sampleRate);
    this.c = amp * Math.cos(phase);
    this.s = amp * Math.sin(phase);
  }

  stop(): void {
    this.c = 0;
    this.s = 0;
  }

  tick(): number {
    const out = this.s;
    const c = this.c * this.cw - this.s * this.sw;
    const s = this.c * this.sw + this.s * this.cw;
    // Flush to exact zero well before the denormal range.
    if (s * s + c * c < 1e-20) {
      this.c = 0;
      this.s = 0;
    } else {
      this.c = c * this.r;
      this.s = s * this.r;
    }
    return out;
  }
}

/** One step of a PolyBLEP residual for a unit-height discontinuity at phase 0. */
function blep(t: number, dt: number, idt: number): number {
  if (t < dt) {
    const x = t * idt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) * idt;
    return x * x + x + x + 1;
  }
  return 0;
}

/**
 * Bank of PolyBLEP square oscillators at fixed, mutually inharmonic frequencies: the raw
 * material of the metallic voices. PolyBLEP keeps the fold-back low enough that the bank
 * sounds the same at 44.1 and 96 kHz; the grit comes from the deliberate bit reduction the
 * voices apply afterwards, not from aliasing.
 */
export class SquareBank {
  readonly n: number;
  /** Output of each oscillator after the last `tick` (+/-1 with BLEP corrections). */
  readonly v: Float64Array;
  private readonly phase: Float64Array;
  private readonly dt: Float64Array;
  private readonly idt: Float64Array;
  private readonly start: Float64Array;

  constructor(
    private readonly sampleRate: number,
    private readonly baseFreqs: readonly number[],
  ) {
    this.n = baseFreqs.length;
    this.v = new Float64Array(this.n);
    this.phase = new Float64Array(this.n);
    this.dt = new Float64Array(this.n);
    this.idt = new Float64Array(this.n);
    // Fixed, spread start phases so the first edges do not all coincide at the onset.
    this.start = new Float64Array(this.n);
    for (let i = 0; i < this.n; i++) this.start[i] = (i * 0.618034) % 1;
    this.setRatio(1);
  }

  /** Scale every frequency by `ratio` (tuning). */
  setRatio(ratio: number): void {
    for (let i = 0; i < this.n; i++) {
      const dt = Math.min((this.baseFreqs[i] * ratio) / this.sampleRate, 0.25);
      this.dt[i] = dt;
      this.idt[i] = 1 / dt;
    }
  }

  restart(): void {
    for (let i = 0; i < this.n; i++) this.phase[i] = this.start[i];
  }

  /** Advance all oscillators one sample; fills `v` and returns the sum. */
  tick(): number {
    let sum = 0;
    const n = this.n;
    for (let i = 0; i < n; i++) {
      const dt = this.dt[i];
      const idt = this.idt[i];
      let p = this.phase[i] + dt;
      if (p >= 1) p -= 1;
      this.phase[i] = p;
      let q = p + 0.5;
      if (q >= 1) q -= 1;
      const y = (p < 0.5 ? 1 : -1) + blep(p, dt, idt) - blep(q, dt, idt);
      this.v[i] = y;
      sum += y;
    }
    return sum;
  }
}

/** Quantise to `steps` levels per unit (6-bit over +/-1 is steps = 32). Clamps to +/-1 first. */
export function crush(x: number, steps: number): number {
  const c = x > 1 ? 1 : x < -1 ? -1 : x;
  return Math.round(c * steps) / steps;
}

/**
 * The part every Kit B voice shares between its synthesis and the mix bus: the smoothed
 * level gain, the accent gain latched at trigger time and the retrigger de-click.
 *
 * De-click: when a voice that is still sounding is retriggered, its new hit starts from a
 * clean state. The last output sample of the old hit is held and faded linearly to zero over
 * DECLICK seconds, added on top of the new hit. The output therefore stays continuous at the
 * retrigger instant (the step equals the new hit's own first sample, exactly as from silence).
 */
const LEVEL_SMOOTH = 0.005;
const DECLICK = 0.002;

export class OutStage {
  gain = 0;
  private target = 0;
  private readonly coef: number;
  accentGain = 1;
  private tailVal = 0;
  private tailN = 0;
  private readonly tailLen: number;
  private readonly invTailLen: number;
  private last = 0;

  constructor(sampleRate: number) {
    this.coef = 1 - Math.exp(-1 / (LEVEL_SMOOTH * sampleRate));
    this.tailLen = Math.max(1, Math.round(DECLICK * sampleRate));
    this.invTailLen = 1 / this.tailLen;
  }

  setLevel(level: number): void {
    this.target = levelTaper(level);
  }

  /** True when the level knob is at zero and nothing is smoothing towards it. */
  get muted(): boolean {
    return this.target === 0;
  }

  /**
   * Begin a hit. `sounding` = the voice was active, so we de-click from its last sample; from
   * idle the smoothed gain snaps to its target (nothing is audible to smooth).
   */
  begin(sounding: boolean, accentGain: number): void {
    if (sounding) {
      this.tailVal = this.last;
      this.tailN = this.tailLen;
    } else {
      this.gain = this.target;
      this.tailVal = 0;
      this.tailN = 0;
    }
    this.accentGain = accentGain;
  }

  /** Apply level/accent to one synthesized sample and add the de-click tail. */
  out(y: number): number {
    this.gain += (this.target - this.gain) * this.coef;
    let o = y * this.gain * this.accentGain;
    if (this.tailN > 0) {
      o += this.tailVal * this.tailN * this.invTailLen;
      this.tailN--;
    }
    this.last = o;
    return o;
  }

  /** True while the retrigger tail is still fading (the voice must keep running). */
  get busy(): boolean {
    return this.tailN > 0;
  }

  stop(): void {
    this.last = 0;
    this.tailVal = 0;
    this.tailN = 0;
  }

  /** Back to construction state, keeping the level target. */
  reset(): void {
    this.stop();
    this.gain = this.target;
    this.accentGain = 1;
  }
}

/** Accent gain: 1 for normal hits; up to 1.5x (about +3.5 dB) at accent amount 1. */
export function accentGain(accent: boolean, amount: number): number {
  return accent ? 1 + 0.5 * amount : 1;
}

/**
 * White noise is scaled by sqrt(sampleRate / 48000) so that its power per Hz (and therefore the
 * level after any fixed band-limiting filter) is the same at every sample rate.
 */
export function noiseScale(sampleRate: number): number {
  return Math.sqrt(sampleRate / 48000);
}
