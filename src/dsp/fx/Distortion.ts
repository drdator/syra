/**
 * Waveshaping distortion, 8x oversampled.
 *
 * Signal path per input sample:
 *   x * drive -> 2x half-band up (47 taps) -> 2x up (19 taps) -> 2x up (15 taps) -> shaper at 8x
 *   -> 2x down (15) -> 2x down (19) -> 2x down (47) -> DC blocker (8 Hz) -> tone -> * makeup
 * The outer stage is steep (passband to 0.39 fs, ~80 dB stopband); the inner ones only have to
 * keep images/aliases out of the band that the outer stage keeps, so they can be short. 8x (not
 * 4x) because a 60x-driven clipper is close to a square wave: at 4x the folded-back harmonics sat
 * around -40 dB in band for a 2.5 kHz tone at full drive, at 8x they are at -52..-60 dB.
 * Cost: ~300 ns per input sample (about 1.5 % of a core per instance at 48 kHz).
 *
 * amount: drive gain, exponential 1.5x (+3.5 dB, gentle warmth on a 0.5..0.9 signal) ... 60x
 *         (+35.6 dB, hard fuzz). knob 0 / 0.5 / 1 = 1.5x / 9.5x / 60x.
 * shape:  continuous morph between three transfer curves (all bounded by |y| <= 1):
 *           0   = soft symmetric saturation x / sqrt(1 + x^2): odd harmonics only, warm.
 *           0.5 = harder asymmetric clip x / (1 + x^4)^(1/4) that limits at +1 on positive
 *                 swings but already at -0.45 on negative ones: strong even harmonics, "diode" bite.
 *           1   = folding: sin(F * sat(x / div)) with F = 2.2 + 0.9 * amount, div = F * drive^0.4
 *                 (the folder gets a gentler drive, see foldDivFor): past pi/2 the curve
 *                 folds back down, so loud parts of the wave turn into a pair of spikes around a
 *                 sinking plateau: hollow, nasal, screaming at high drive.
 *         Between those points the two neighbouring curves are crossfaded, so the knob is continuous.
 * tone:   2-pole high shelf after the shaper (TPT state-variable filter, Butterworth damping), a
 *         tilt-style tone control. 0.5 = flat: the shelf gain is exactly 0 dB and the filter output
 *         is its input, so the default sound is untouched. Below 0.5 the shelf cuts and its corner
 *         moves down: at 0 the response falls at 12 dB/oct from 1 kHz to a -36 dB floor, which
 *         acts like a low-pass and turns the fizz of a hard clip into a darker, fatter growl.
 *         Above 0.5 it lifts everything above about 3 kHz, up to +6 dB at 1.
 *         Corner (the shelf's pole frequency) and gain per knob value t:
 *           t < 0.5: d = 1 - 2t, corner 1 kHz * 16^((1 - d)^2), gain -36 dB * d
 *           t > 0.5: corner 4 kHz, gain +6 dB * (2t - 1)
 *         The make-up gain ignores tone: cutting the top of a buzzy wave hardly changes its RMS.
 * Level:  make-up gain = (RMS of a 0.6-peak sine through the static curve, DC removed) normalised
 *         back to the input RMS, minus 3 dB * amount (heavier distortion sounds louder at equal
 *         RMS). It is precomputed on an amount x shape grid (shared by all instances) and
 *         interpolated bilinearly, then capped so that a 0.9-peak sine stays below 0.88.
 * Latency: 29.25 input samples (sum of the six half-band group delays, see DISTORTION_LATENCY;
 *         0.66 ms at 44.1 kHz), harmless for an insert effect.
 * Smoothing: drive, make-up, shape and tone glide with a 10 ms one-pole per input sample; the
 *         tone filter's coefficients are recomputed only while the tone value is moving.
 */
import type { DistortionDsp } from '../types';
import { clamp01, smoothCoef } from '../util';
import { HalfbandDown, HalfbandUp } from './halfband';

const KA = 12; // outer stage: 47 taps, passband to ~0.39 fs, ~80 dB stopband
const KB = 5; // middle stage: 19 taps, its transition band can be much wider
const KC = 4; // inner stage: 15 taps, wider still
const BETA = 8;
const NEG_CLIP = 0.45;
const TONE_DARK_HZ = 1000;
const TONE_DARK_DB = -36;
const TONE_BRIGHT_HZ = 4000;
const TONE_BRIGHT_DB = 6;
/** Below this distance from its target the smoothed tone snaps onto it (and stops recomputing). */
const TONE_SNAP = 1e-5;

/**
 * Group delay in input samples: each half-band stage pair (up + down) delays by 2K - 1 samples of
 * its high rate: outer 23 / 2 * 2, middle 9 / 4 * 2, inner 7 / 8 * 2 = 29.25.
 */
export const DISTORTION_LATENCY = (2 * KA - 1) + (2 * KB - 1) / 2 + (2 * KC - 1) / 4;

export function driveFor(amount: number): number {
  return 1.5 * Math.pow(40, clamp01(amount));
}

/**
 * Fold depth (radians at full saturation) grows with amount: 2.2 .. 3.1. It stays below pi so the
 * folded plateau never crosses zero: the fundamental never cancels and the distortion keeps growing
 * monotonically with amount (at full amount the plateau sits near 0 and the edges become spikes).
 */
export function foldFor(amount: number): number {
  return 2.2 + 0.9 * clamp01(amount);
}

/**
 * Input divisor of the folder: F * drive^0.4, i.e. the folder sees only drive^0.6 (1.3x .. 11.7x)
 * instead of the full 60x. Folding at full drive turns every edge into an extremely narrow spike
 * whose spectrum reaches far beyond even the 8x rate (measured: aliases at -15 dB for a 5 kHz tone);
 * with the reduced drive the spikes are wide enough to stay band-limited.
 */
export function foldDivFor(amount: number): number {
  return foldFor(amount) * Math.pow(driveFor(amount), 0.4);
}

/**
 * Soft symmetric saturation: algebraic sigmoid x / sqrt(1 + x^2). Analytic on the real line with
 * its nearest complex singularity further away than tanh's, so the harmonics of a hard-driven
 * tone die off faster than with tanh (less aliasing); also much cheaper than Math.tanh at 8x.
 * Softer knee than tanh: approaches +/-1 slowly.
 */
export function softSat(x: number): number {
  return x / Math.sqrt(1 + x * x);
}

/** Harder (but still analytic) knee: x / (1 + x^4)^(1/4). */
export function hardSat(x: number): number {
  const x2 = x * x;
  return x / Math.sqrt(Math.sqrt(1 + x2 * x2));
}

/** sin(x) for |x| < 3 pi: one wrap into [-pi, pi], mirror into [-pi/2, pi/2], odd 9th-order series (err < 4e-6). */
function fastSin(x: number): number {
  if (x > Math.PI) x -= 2 * Math.PI;
  else if (x < -Math.PI) x += 2 * Math.PI;
  if (x > Math.PI / 2) x = Math.PI - x;
  else if (x < -Math.PI / 2) x = -Math.PI - x;
  const x2 = x * x;
  return x * (1 + x2 * (-1 / 6 + x2 * (1 / 120 + x2 * (-1 / 5040 + x2 * (1 / 362880)))));
}

/** Asymmetric clipper: hard knee at +1 on positive swings, at -0.45 on negative ones. */
function asymClip(x: number): number {
  return x >= 0 ? hardSat(x) : NEG_CLIP * hardSat(x / NEG_CLIP);
}

/** Wavefolder: saturates at sin(F); F > pi/2 folds the peaks back down. Small-signal slope F / div. */
function fold(x: number, F: number, div: number): number {
  return fastSin(F * softSat(x / div));
}

/** The static transfer curve for a shape value s in [0, 1], fold depth F and fold divisor div. */
export function shapeCurve(x: number, s: number, F: number, div: number): number {
  if (s <= 0.5) {
    const t = s * 2;
    if (t === 0) return softSat(x);
    return (1 - t) * softSat(x) + t * asymClip(x);
  }
  const t = (s - 0.5) * 2;
  if (t === 1) return fold(x, F, div);
  return (1 - t) * asymClip(x) + t * fold(x, F, div);
}

// ---- make-up gain table (sample-rate independent, computed once per module) ----
const NA = 33;
const NS = 21;
let makeupTable: Float64Array | null = null;

function buildMakeupTable(): Float64Array {
  const table = new Float64Array(NA * NS);
  const P = 1024;
  const ref = 0.6;
  const refRms = ref / Math.SQRT2;
  for (let ia = 0; ia < NA; ia++) {
    const amount = ia / (NA - 1);
    const drive = driveFor(amount);
    const F = foldFor(amount);
    const div = foldDivFor(amount);
    for (let is = 0; is < NS; is++) {
      const s = is / (NS - 1);
      let mean = 0;
      let mean9 = 0;
      for (let i = 0; i < P; i++) {
        const ph = Math.sin((2 * Math.PI * (i + 0.5)) / P);
        mean += shapeCurve(drive * ref * ph, s, F, div);
        mean9 += shapeCurve(drive * 0.9 * ph, s, F, div);
      }
      mean /= P;
      mean9 /= P;
      let ss = 0;
      let peak9 = 0;
      for (let i = 0; i < P; i++) {
        const ph = Math.sin((2 * Math.PI * (i + 0.5)) / P);
        const y = shapeCurve(drive * ref * ph, s, F, div) - mean;
        ss += y * y;
        const y9 = Math.abs(shapeCurve(drive * 0.9 * ph, s, F, div) - mean9);
        if (y9 > peak9) peak9 = y9;
      }
      const rms = Math.sqrt(ss / P);
      let g = (refRms / Math.max(rms, 1e-6)) * Math.pow(10, (-3 * amount) / 20);
      const cap = 0.88 / Math.max(peak9, 1e-6);
      if (g > cap) g = cap;
      table[ia * NS + is] = g;
    }
  }
  return table;
}

export function makeupFor(amount: number, shape: number): number {
  if (!makeupTable) makeupTable = buildMakeupTable();
  const fa = clamp01(amount) * (NA - 1);
  const fs = clamp01(shape) * (NS - 1);
  const ia = Math.min(NA - 2, Math.floor(fa));
  const is = Math.min(NS - 2, Math.floor(fs));
  const ta = fa - ia;
  const ts = fs - is;
  const t = makeupTable;
  const a = t[ia * NS + is] * (1 - ts) + t[ia * NS + is + 1] * ts;
  const b = t[(ia + 1) * NS + is] * (1 - ts) + t[(ia + 1) * NS + is + 1] * ts;
  return a * (1 - ta) + b * ta;
}

export class Distortion implements DistortionDsp {
  private amount = 0.5;
  private shape = 0.5;
  private tone = 0.5;
  // targets and smoothed values
  private driveT = 1;
  private makeupT = 1;
  private foldT = 2.5;
  private fold = 2.5;
  private foldDivT = 2.5;
  private foldDiv = 2.5;
  private drive = 1;
  private makeup = 1;
  private shapeS = 0.5;
  private readonly smooth: number;

  // tone shelf: smoothed knob value, the value the coefficients were computed for, SVF state
  private toneS = 0.5;
  private toneC = -1;
  private ta1 = 1;
  private ta2 = 0;
  private ta3 = 0;
  private tm0 = 1;
  private tm1 = 0;
  private tm2 = 0;
  private ic1 = 0;
  private ic2 = 0;

  private readonly upA = new HalfbandUp(KA, BETA);
  private readonly upB = new HalfbandUp(KB, BETA);
  private readonly downB = new HalfbandDown(KB, BETA);
  private readonly upC = new HalfbandUp(KC, BETA);
  private readonly downC = new HalfbandDown(KC, BETA);
  private readonly downA = new HalfbandDown(KA, BETA);

  // DC blocker
  private readonly dcR: number;
  private dcX = 0;
  private dcY = 0;

  constructor(readonly sampleRate: number) {
    this.smooth = smoothCoef(0.01, sampleRate);
    this.dcR = Math.exp((-2 * Math.PI * 8) / sampleRate);
    this.updateTargets();
    this.drive = this.driveT;
    this.makeup = this.makeupT;
    this.fold = this.foldT;
    this.foldDiv = this.foldDivT;
    this.shapeS = this.shape;
    this.toneS = this.tone;
    this.toneCoefs(this.toneS);
  }

  setParam(name: 'amount' | 'shape' | 'tone', value: number): void {
    if (!(value === value)) return; // NaN
    if (name === 'amount') this.amount = clamp01(value);
    else if (name === 'shape') this.shape = clamp01(value);
    else if (name === 'tone') this.tone = clamp01(value);
    else return;
    this.updateTargets();
  }

  /**
   * High-shelf coefficients (Simper's trapezoidal SVF) for a tone value. With A = 10^(dB/40):
   * H(s) = (A^2 s^2 + A k s + 1) / (s^2 + k s + 1), s normalised to the corner, k = sqrt 2.
   * Output = m0 * x + m1 * band + m2 * low; at 0 dB that is m0 = 1, m1 = m2 = 0, i.e. exactly x.
   */
  private toneCoefs(tone: number): void {
    const d = 1 - 2 * tone;
    const hz = d > 0 ? TONE_DARK_HZ * Math.pow(16, (1 - d) * (1 - d)) : TONE_BRIGHT_HZ;
    const db = d > 0 ? TONE_DARK_DB * d : -TONE_BRIGHT_DB * d;
    const A = Math.pow(10, db / 40);
    const k = Math.SQRT2;
    const g = Math.tan((Math.PI * Math.min(hz, 0.45 * this.sampleRate)) / this.sampleRate);
    this.ta1 = 1 / (1 + g * (g + k));
    this.ta2 = g * this.ta1;
    this.ta3 = g * this.ta2;
    this.tm0 = A * A;
    this.tm1 = k * (1 - A) * A;
    this.tm2 = 1 - A * A;
    this.toneC = tone;
  }

  private updateTargets(): void {
    this.driveT = driveFor(this.amount);
    this.makeupT = makeupFor(this.amount, this.shape);
    this.foldT = foldFor(this.amount);
    this.foldDivT = foldDivFor(this.amount);
  }

  process(buf: Float32Array, from: number, to: number): void {
    const k = this.smooth;
    const upA = this.upA;
    const upB = this.upB;
    const downA = this.downA;
    const downB = this.downB;
    const R = this.dcR;
    let drive = this.drive;
    let makeup = this.makeup;
    let s = this.shapeS;
    let dcX = this.dcX;
    let dcY = this.dcY;
    const driveT = this.driveT;
    const makeupT = this.makeupT;
    const shapeT = this.shape;
    const toneT = this.tone;
    let toneS = this.toneS;
    let ic1 = this.ic1;
    let ic2 = this.ic2;
    for (let i = from; i < to; i++) {
      drive += k * (driveT - drive);
      makeup += k * (makeupT - makeup);
      s += k * (shapeT - s);
      this.fold += k * (this.foldT - this.fold);
      this.foldDiv += k * (this.foldDivT - this.foldDiv);
      let x = buf[i];
      if (!(x === x) || x > 1e6 || x < -1e6) x = 0;
      upA.push(x * drive);
      const a0 = upA.out0;
      const a1 = upA.out1;
      upB.push(a0);
      const b00 = upB.out0;
      const b01 = upB.out1;
      upB.push(a1);
      const b10 = upB.out0;
      const b11 = upB.out1;
      const c0 = downB.push(this.inner(b00, s), this.inner(b01, s));
      const c1 = downB.push(this.inner(b10, s), this.inner(b11, s));
      const y = downA.push(c0, c1);
      // DC blocker: y - y[n-1] + R * out[n-1]
      dcY = y - dcX + R * dcY;
      dcX = y;
      if (dcY < 1e-20 && dcY > -1e-20) dcY = 0;
      // tone shelf
      if (toneS !== toneT) {
        toneS += k * (toneT - toneS);
        if (toneS - toneT < TONE_SNAP && toneT - toneS < TONE_SNAP) toneS = toneT;
      }
      if (toneS !== this.toneC) this.toneCoefs(toneS);
      const v3 = dcY - ic2;
      const v1 = this.ta1 * ic1 + this.ta2 * v3;
      const v2 = ic2 + this.ta2 * ic1 + this.ta3 * v3;
      ic1 = 2 * v1 - ic1;
      ic2 = 2 * v2 - ic2;
      if (ic1 < 1e-20 && ic1 > -1e-20) ic1 = 0;
      if (ic2 < 1e-20 && ic2 > -1e-20) ic2 = 0;
      buf[i] = (this.tm0 * dcY + this.tm1 * v1 + this.tm2 * v2) * makeup;
    }
    this.drive = drive;
    this.makeup = makeup;
    this.shapeS = s;
    this.toneS = toneS;
    this.ic1 = ic1;
    this.ic2 = ic2;
    this.dcX = dcX;
    this.dcY = dcY;
  }

  /** One 4x-rate sample through the 8x stage: up, shape both phases, down. */
  private inner(x: number, s: number): number {
    const upC = this.upC;
    upC.push(x);
    const F = this.fold;
    const div = this.foldDiv;
    return this.downC.push(shapeCurve(upC.out0, s, F, div), shapeCurve(upC.out1, s, F, div));
  }

  reset(): void {
    this.upC.reset();
    this.downC.reset();
    this.upA.reset();
    this.upB.reset();
    this.downA.reset();
    this.downB.reset();
    this.dcX = 0;
    this.dcY = 0;
    this.ic1 = 0;
    this.ic2 = 0;
    this.drive = this.driveT;
    this.makeup = this.makeupT;
    this.fold = this.foldT;
    this.foldDiv = this.foldDivT;
    this.shapeS = this.shape;
    this.toneS = this.tone;
    this.toneCoefs(this.toneS);
  }
}
