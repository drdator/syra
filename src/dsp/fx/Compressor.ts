/**
 * Feed-forward compressor with soft knee, usable mono (one device) or stereo-linked (master bus).
 *
 * Detector: instantaneous peak |x| (stereo: max(|l|, |r|); keyed: |key|) -> dB -> static gain
 * computer (soft knee) -> gain-reduction smoothing in the dB domain with separate attack /
 * release one-poles ("smooth decoupled" detector: attack when more reduction is needed, release
 * otherwise). The same gain multiplies both channels in stereo mode.
 *
 * Static curve (all levels are sample-peak dBFS, so for a sine: its peak level):
 *   below T - W/2: no reduction; above T + W/2: out = T + (in - T) / R; quadratic knee between.
 *
 * Mappings:
 *   threshold 0..1 -> T = -40 * knob dB           (0 / 0.5 / 1 = 0 / -20 / -40 dBFS)
 *   ratio     0..1 -> R = 20 ^ knob               (0 / 0.5 / 1 = 1:1 / 4.5:1 / 20:1)
 *   release   0..1 -> 140 ms * 7 ^ (2 * knob - 1) (0 / 0.5 / 1 = 20 / 140 / 980 ms)
 *   knee W = 8 dB, attack 3 ms (time constants of the dB-domain smoother).
 * Make-up gain: 90 % of the static reduction that a -6 dBFS peak would receive (devices peak at
 * 0.5..0.9). Measured over ratio/threshold 0.25..1: a drum loop peaking 0.9 changes RMS by
 * -1.4..0 dB, a 0.8 saw by -4..-1 dB, a 0.3 saw is raised by +2..+5 dB (that is the compression),
 * and output peaks stay below 1.5.
 * Overshoot guard: during the attack the smoothed reduction may lag the static curve by at most
 * 8 dB (it is clamped there), so a loud hit after silence keeps a short transient "snap" but
 * cannot come out 20 dB too loud at heavy settings (without the guard a drum hit after a quiet
 * passage peaked at 4.8). At ratio 0 the slope is exactly 0, so reduction and make-up are both
 * exactly 0 dB: bit-transparent.
 * Sidechain (key != 0): the detector follows the external key signal (in practice a kick drum)
 * and make-up gain is 0 dB, so the gain never exceeds 1 and the signal only ducks while the key
 * is above threshold. Make-up exists to restore the level that self-compression takes away; with
 * an unrelated key it would instead lift the signal whenever the key is quiet, i.e. between the
 * kicks, which inverts the pump and pushes the channel louder than its fader says.
 * Threshold, ratio and make-up changes glide (20 ms) to avoid zipper noise; that includes the
 * make-up jump when the key mode changes. Release changes apply at once (they only change a rate).
 */
import type { CompressorDsp } from '../types';
import { clamp01, smoothCoef } from '../util';

const KNEE = 8;
const ATTACK = 0.003;
/** Release time at the release knob's center (default). */
const RELEASE = 0.14;
const MAKEUP_REF = -6;
const MAKEUP_FRACTION = 0.9;
const MAX_LAG = 8;
const LN_TO_DB = 20 / Math.LN10;
const DB_TO_LN = Math.LN10 / 20;

export function thresholdDbFor(knob: number): number {
  return -40 * clamp01(knob);
}

export function ratioFor(knob: number): number {
  return Math.pow(20, clamp01(knob));
}

/** Release time in seconds; exactly RELEASE at the center. */
export function releaseFor(knob: number): number {
  return RELEASE * Math.pow(7, 2 * clamp01(knob) - 1);
}

/** Static gain reduction (dB, <= 0) for an input level x (dB). slope = 1 - 1/R. */
export function staticGainDb(x: number, thr: number, slope: number): number {
  const d = x - thr;
  if (d <= -KNEE / 2) return 0;
  if (d >= KNEE / 2) return -slope * d;
  const t = d + KNEE / 2;
  return (-slope * t * t) / (2 * KNEE);
}

export class Compressor implements CompressorDsp {
  private ratioKnob = 0.5;
  private thrKnob = 0.5;
  private keyed = false;
  private thrT = 0;
  private slopeT = 0;
  private makeupT = 0;
  private thr = 0;
  private slope = 0;
  private makeup = 0;
  private gr = 0; // smoothed gain reduction, dB (<= 0)
  private readonly atk: number;
  private rel: number;
  private readonly psmooth: number;
  /** Last applied linear gain (for inspection in tests / metering). */
  lastGain = 1;

  constructor(readonly sampleRate: number) {
    this.atk = smoothCoef(ATTACK, sampleRate);
    this.rel = smoothCoef(RELEASE, sampleRate);
    this.psmooth = smoothCoef(0.02, sampleRate);
    this.updateTargets();
    this.thr = this.thrT;
    this.slope = this.slopeT;
    this.makeup = this.makeupT;
  }

  setParam(name: 'ratio' | 'threshold' | 'release' | 'key', value: number): void {
    if (!(value === value)) return;
    if (name === 'ratio') this.ratioKnob = clamp01(value);
    else if (name === 'threshold') this.thrKnob = clamp01(value);
    else if (name === 'key') this.keyed = value !== 0;
    else if (name === 'release') {
      this.rel = smoothCoef(releaseFor(value), this.sampleRate);
      return;
    } else return;
    this.updateTargets();
  }

  private updateTargets(): void {
    this.thrT = thresholdDbFor(this.thrKnob);
    this.slopeT = 1 - 1 / ratioFor(this.ratioKnob);
    this.makeupT = this.keyed ? 0 : -MAKEUP_FRACTION * staticGainDb(MAKEUP_REF, this.thrT, this.slopeT);
  }

  /** One detector step for input peak level `p` (linear, >= 0); returns the linear gain. */
  private step(p: number): number {
    const ps = this.psmooth;
    // parameter glides; snap per sample (not per block) so chunking never changes the result
    this.thr += ps * (this.thrT - this.thr);
    this.slope += ps * (this.slopeT - this.slope);
    this.makeup += ps * (this.makeupT - this.makeup);
    if (Math.abs(this.slope - this.slopeT) < 1e-7) this.slope = this.slopeT;
    if (Math.abs(this.makeup - this.makeupT) < 1e-7) this.makeup = this.makeupT;
    if (Math.abs(this.thr - this.thrT) < 1e-7) this.thr = this.thrT;

    const xdb = p > 1e-6 ? Math.log(p) * LN_TO_DB : -120;
    const target = staticGainDb(xdb, this.thr, this.slope);
    let gr = this.gr;
    gr += (target < gr ? this.atk : this.rel) * (target - gr);
    // overshoot guard: the smoothed reduction may lag the static curve by at most MAX_LAG dB, so
    // a hit far above threshold still gets its attack "snap" but never a 20+ dB make-up spike
    if (gr > target + MAX_LAG) gr = target + MAX_LAG;
    if (gr > -1e-9) gr = target < 0 ? gr : 0;
    this.gr = gr;
    const db = gr + this.makeup;
    const g = db === 0 ? 1 : Math.exp(db * DB_TO_LN);
    this.lastGain = g;
    return g;
  }

  process(buf: Float32Array, from: number, to: number, key?: Float32Array): void {
    if (key !== undefined) {
      for (let i = from; i < to; i++) {
        let x = buf[i];
        if (!(x === x) || x > 1e6 || x < -1e6) x = 0;
        buf[i] = x * this.step(keyLevel(key[i]));
      }
      return;
    }
    for (let i = from; i < to; i++) {
      let x = buf[i];
      if (!(x === x) || x > 1e6 || x < -1e6) x = 0;
      buf[i] = x * this.step(x < 0 ? -x : x);
    }
  }

  processStereo(l: Float32Array, r: Float32Array, from: number, to: number, key?: Float32Array): void {
    if (key !== undefined) {
      for (let i = from; i < to; i++) {
        let a = l[i];
        let b = r[i];
        if (!(a === a) || a > 1e6 || a < -1e6) a = 0;
        if (!(b === b) || b > 1e6 || b < -1e6) b = 0;
        const g = this.step(keyLevel(key[i]));
        l[i] = a * g;
        r[i] = b * g;
      }
      return;
    }
    for (let i = from; i < to; i++) {
      let a = l[i];
      let b = r[i];
      if (!(a === a) || a > 1e6 || a < -1e6) a = 0;
      if (!(b === b) || b > 1e6 || b < -1e6) b = 0;
      const pa = a < 0 ? -a : a;
      const pb = b < 0 ? -b : b;
      const g = this.step(pa > pb ? pa : pb);
      l[i] = a * g;
      r[i] = b * g;
    }
  }

  reset(): void {
    this.gr = 0;
    this.thr = this.thrT;
    this.slope = this.slopeT;
    this.makeup = this.makeupT;
    this.lastGain = 1;
  }
}

/** Peak level of one key sample; garbage reads as silence. */
function keyLevel(k: number): number {
  if (!(k === k) || k > 1e6 || k < -1e6) return 0;
  return k < 0 ? -k : k;
}
