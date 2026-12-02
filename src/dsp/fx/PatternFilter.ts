/**
 * Pattern-controlled filter: a resonant zero-delay-feedback (TPT) state-variable filter whose
 * cutoff is pushed upward by an attack/decay envelope fired by trigger().
 *
 * Filter: trapezoidal-integrated SVF (Zavalishin's topology-preserving transform). Its
 * coefficients g = tan(pi fc / fs), k = 1/Q are recomputed every sample, and the structure stays
 * stable for any g > 0, k > 0 however fast they move, so audio-rate envelope sweeps are safe.
 * k never goes below 1/18, so the filter cannot self-oscillate.
 *
 * Mappings:
 *   freq   0..1 -> base cutoff 60 Hz * 200^knob     (0 / 0.5 / 1 = 60 Hz / 849 Hz / 12 kHz)
 *   q      0..1 -> Q = 0.6 * 30^knob                (0 / 0.5 / 1 = 0.6 / 3.3 / 18)
 *   amount 0..1 -> envelope depth 0..6 octaves      (0 / 0.5 / 1 = 0 / 3 / 6 oct; default 0.6 = 3.6)
 *   decay  0..1 -> 30 ms * 50^knob                  (0 / 0.5 / 1 = 30 ms / 212 ms / 1.5 s), the
 *                  time for the envelope to fall from its peak to 10 % (-20 dB) of it.
 *   mode   0 = low-pass, 1 = band-pass; switching crossfades the two outputs (8 ms, smoothstep).
 * Cutoff = base * 2^(depth * env), clamped to 0.45 fs (and 20 kHz).
 * Envelope: trigger() starts a 2 ms linear attack from wherever the envelope currently is up to 1
 * (so retriggers never jump), then an exponential decay.
 *
 * Level: for Q > 1 the low-pass output is scaled by Q^-0.3 (default Q = 3.3: passband -3.1 dB, peak
 * +7.2 dB; Q = 18: passband -7.5 dB, peak +17.6 dB), and the band-pass, which is the unity-peak
 * band-pass (k * bp), by Q^+0.3 (Q = 18: +7.5 dB at the peak). Below Q = 1 (no resonant peak) no
 * compensation is applied. Loudness thus changes much less with q than the raw filter's would.
 * The band-pass is still clearly quieter than the low-pass on bass material (it removes the
 * fundamental): measured on a 0.8 saw at 55 Hz, about 10..13 dB. The output then goes through a soft
 * clipper that is exactly linear up to |y| = 0.9 and saturates smoothly towards 1.4, which tames
 * resonant peaks hit by loud harmonics.
 * Knob changes glide (cutoff, depth and ln Q) with a 15 ms one-pole.
 */
import type { PatternFilterDsp } from '../types';
import { clamp01, smoothCoef } from '../util';

const F_MIN = 60;
const F_RATIO = 200;
const Q_MIN = 0.6;
const Q_RATIO = 30;
const MAX_OCT = 6;
const DECAY_MIN = 0.03;
const DECAY_RATIO = 50;
const ATTACK = 0.002;
const CLIP_KNEE = 0.9;
const CLIP_RANGE = 0.5; // output asymptote = knee + range = 1.4

export function baseHzFor(knob: number): number {
  return F_MIN * Math.pow(F_RATIO, clamp01(knob));
}
export function qFor(knob: number): number {
  return Q_MIN * Math.pow(Q_RATIO, clamp01(knob));
}
export function depthOctFor(knob: number): number {
  return MAX_OCT * clamp01(knob);
}
export function decaySecondsFor(knob: number): number {
  return DECAY_MIN * Math.pow(DECAY_RATIO, clamp01(knob));
}

function softClip(x: number): number {
  if (x > CLIP_KNEE) return CLIP_KNEE + CLIP_RANGE * Math.tanh((x - CLIP_KNEE) / CLIP_RANGE);
  if (x < -CLIP_KNEE) return -CLIP_KNEE - CLIP_RANGE * Math.tanh((-x - CLIP_KNEE) / CLIP_RANGE);
  return x;
}

export class PatternFilter implements PatternFilterDsp {
  private modeT = 0;
  private freqKnob = 0.5;
  private qKnob = 0.5;
  private amountKnob = 0.6;
  private decayKnob = 0.4;

  // smoothed values (targets in *T)
  private baseOctT = 0; // log2(Hz)
  private depthT = 0;
  private lqT = 0; // ln(Q)
  private baseOct = 0;
  private depth = 0;
  private lq = 0;
  // per-sample coefficient caches (recomputed only when their inputs change)
  private cOct = NaN;
  private cG = 0;
  private cLq = NaN;
  private cKd = 1;
  private cLpGain = 1;
  private cBpGain = 1;
  private mix = 0; // linear crossfade position 0 (LP) .. 1 (BP); smoothstep-shaped when applied
  private readonly smooth: number;
  private readonly modeInc: number;

  // envelope
  private env = 0;
  private attacking = false;
  private readonly attackInc: number;
  private decayMul = 0.99;

  // SVF state
  private ic1 = 0;
  private ic2 = 0;
  private readonly piOverFs: number;
  private readonly maxOct: number;

  /** Cutoff used for the most recent sample (Hz), for tests and metering. */
  lastCutoff = 0;

  constructor(readonly sampleRate: number) {
    this.smooth = smoothCoef(0.015, sampleRate);
    this.modeInc = 1 / (0.008 * sampleRate); // 8 ms crossfade
    this.attackInc = 1 / Math.max(1, ATTACK * sampleRate);
    this.piOverFs = Math.PI / sampleRate;
    this.maxOct = Math.log2(Math.min(0.45 * sampleRate, 20000));
    this.updateTargets();
    this.baseOct = this.baseOctT;
    this.depth = this.depthT;
    this.lq = this.lqT;
    this.mix = this.modeT;
    this.lastCutoff = Math.pow(2, this.baseOct);
  }

  setParam(name: 'mode' | 'freq' | 'q' | 'amount' | 'decay', value: number): void {
    if (!(value === value)) return;
    switch (name) {
      case 'mode':
        this.modeT = value >= 0.5 ? 1 : 0;
        break;
      case 'freq':
        this.freqKnob = clamp01(value);
        break;
      case 'q':
        this.qKnob = clamp01(value);
        break;
      case 'amount':
        this.amountKnob = clamp01(value);
        break;
      case 'decay':
        this.decayKnob = clamp01(value);
        break;
      default:
        return;
    }
    this.updateTargets();
  }

  private updateTargets(): void {
    this.baseOctT = Math.log2(baseHzFor(this.freqKnob));
    this.depthT = depthOctFor(this.amountKnob);
    this.lqT = Math.log(qFor(this.qKnob));
    // fall to 10 % in T seconds: per-sample multiplier exp(-ln(10) / (T fs))
    this.decayMul = Math.exp(-Math.LN10 / (decaySecondsFor(this.decayKnob) * this.sampleRate));
  }

  trigger(): void {
    this.attacking = true;
  }

  process(buf: Float32Array, from: number, to: number): void {
    const k = this.smooth;
    const km = this.modeInc;
    let ic1 = this.ic1;
    let ic2 = this.ic2;
    let env = this.env;
    let baseOct = this.baseOct;
    let depth = this.depth;
    let lq = this.lq;
    let mix = this.mix;
    const baseOctT = this.baseOctT;
    const depthT = this.depthT;
    const lqT = this.lqT;
    const modeT = this.modeT;
    const maxOct = this.maxOct;
    let cutoff = this.lastCutoff;
    for (let i = from; i < to; i++) {
      baseOct += k * (baseOctT - baseOct);
      depth += k * (depthT - depth);
      lq += k * (lqT - lq);
      if (mix < modeT) mix = mix + km > modeT ? modeT : mix + km;
      else if (mix > modeT) mix = mix - km < modeT ? modeT : mix - km;

      if (this.attacking) {
        env += this.attackInc;
        if (env >= 1) {
          env = 1;
          this.attacking = false;
        }
      } else {
        env *= this.decayMul;
        if (env < 1e-6) env = 0;
      }

      let oct = baseOct + depth * env;
      if (oct > maxOct) oct = maxOct;
      if (oct !== this.cOct) {
        this.cOct = oct;
        cutoff = Math.pow(2, oct);
        this.cG = Math.tan(cutoff * this.piOverFs);
      }
      if (lq !== this.cLq) {
        this.cLq = lq;
        this.cKd = Math.exp(-lq);
        const lqc = lq > 0 ? lq : 0; // compensate only above Q = 1 (below it there is no peak)
        this.cLpGain = Math.exp(-0.3 * lqc);
        this.cBpGain = this.cKd * Math.exp(0.3 * lqc);
      }
      const g = this.cG;
      const kd = this.cKd;
      const a1 = 1 / (1 + g * (g + kd));
      const a2 = g * a1;
      const a3 = g * a2;

      let x = buf[i];
      if (!(x === x) || x > 1e6 || x < -1e6) x = 0;
      const v3 = x - ic2;
      const v1 = a1 * ic1 + a2 * v3;
      const v2 = ic2 + a2 * ic1 + a3 * v3;
      ic1 = 2 * v1 - ic1;
      ic2 = 2 * v2 - ic2;
      if (ic1 < 1e-20 && ic1 > -1e-20) ic1 = 0;
      if (ic2 < 1e-20 && ic2 > -1e-20) ic2 = 0;

      // level compensation: Q^-0.3 on the low-pass, Q^+0.3 on the unity-peak band-pass
      const lpOut = v2 * this.cLpGain;
      const bpOut = v1 * this.cBpGain;
      const w = mix * mix * (3 - 2 * mix); // smoothstep: no slope jump at either end
      buf[i] = softClip(lpOut + w * (bpOut - lpOut));
    }
    this.ic1 = ic1;
    this.ic2 = ic2;
    this.env = env;
    this.baseOct = baseOct;
    this.depth = depth;
    this.lq = lq;
    this.mix = mix;
    this.lastCutoff = cutoff;
  }

  /** Current envelope value 0..1 (tests / metering). */
  get envelope(): number {
    return this.env;
  }

  reset(): void {
    this.ic1 = 0;
    this.ic2 = 0;
    this.env = 0;
    this.attacking = false;
    this.baseOct = this.baseOctT;
    this.depth = this.depthT;
    this.lq = this.lqT;
    this.mix = this.modeT;
    this.lastCutoff = Math.pow(2, this.baseOct);
  }
}
