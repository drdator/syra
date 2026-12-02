/**
 * Small DSP building blocks used only by Kit A: filters, a band-limited square oscillator,
 * envelope coefficient helpers and the shared voice base class (level smoothing, de-click,
 * accent, idle detection).
 */
import { clamp01 } from '../../util';

/** An envelope below this (about -80 dB relative to the hit's start) ends the voice. */
export const ENV_OFF = 1e-4;

const LN_1000 = 6.907755278982137;

/** Per-sample multiplier for an exponential decay with time constant `tau` seconds. */
export function tauCoef(tau: number, sr: number): number {
  return Math.exp(-1 / (tau * sr));
}

/** Per-sample multiplier for an exponential decay that falls 60 dB in `t60` seconds. */
export function t60Coef(t60: number, sr: number): number {
  return Math.exp(-LN_1000 / (t60 * sr));
}

/** One-pole low-pass coefficient for a cutoff in Hz (y += a * (x - y)). */
export function onePoleCoef(fc: number, sr: number): number {
  return 1 - Math.exp((-2 * Math.PI * Math.min(fc, 0.45 * sr)) / sr);
}

/**
 * Level knob taper: square law normalized so the default knob position (0.8) is unity gain.
 * 0 -> silence, 0.5 -> -8 dB, 0.25 -> -20 dB, 1.0 -> +3.9 dB.
 */
export function levelTaper(v: number): number {
  const x = clamp01(v) / 0.8;
  return x * x;
}

/**
 * Gain that keeps white-noise-based sounds at the same loudness at every sample rate
 * (white noise of fixed amplitude spreads its power over 0..sr/2, so the power that lands in a
 * fixed band shrinks as the sample rate grows). Normalized to 48 kHz.
 */
export function noiseScale(sr: number): number {
  return Math.sqrt(sr / 48000);
}

/**
 * Zero-delay-feedback state variable filter (trapezoidal integration). After `tick` the
 * low-pass, band-pass (unity gain at the center) and high-pass outputs are in lp / bp / hp.
 */
export class Svf {
  lp = 0;
  bp = 0;
  hp = 0;
  private k = 1;
  private a1 = 0;
  private a2 = 0;
  private a3 = 0;
  private s1 = 0;
  private s2 = 0;

  constructor(fc: number, q: number, sr: number) {
    this.set(fc, q, sr);
  }

  set(fc: number, q: number, sr: number): void {
    const g = Math.tan((Math.PI * Math.min(fc, 0.45 * sr)) / sr);
    const k = 1 / q;
    this.k = k;
    this.a1 = 1 / (1 + g * (g + k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
  }

  tick(x: number): void {
    const v3 = x - this.s2;
    const v1 = this.a1 * this.s1 + this.a2 * v3;
    const v2 = this.s2 + this.a2 * this.s1 + this.a3 * v3;
    this.s1 = 2 * v1 - this.s1;
    this.s2 = 2 * v2 - this.s2;
    this.lp = v2;
    this.bp = this.k * v1;
    this.hp = x - this.k * v1 - v2;
  }

  clear(): void {
    this.s1 = this.s2 = 0;
    this.lp = this.bp = this.hp = 0;
  }
}

/** PolyBLEP residual for a unit step at phase 0 (t = phase in [0,1), dt = increment). */
function blep(t: number, dt: number): number {
  if (t < dt) {
    t /= dt;
    return t + t - t * t - 1;
  }
  if (t > 1 - dt) {
    t = (t - 1) / dt;
    return t * t + t + t + 1;
  }
  return 0;
}

/** Band-limited (PolyBLEP) square wave, +-1, 50 % duty. Starts at +1. */
export class Square {
  private phase = 0;
  private dt = 0;

  constructor(freq: number, sr: number) {
    this.dt = freq / sr;
  }

  reset(phase = 0): void {
    this.phase = phase;
  }

  tick(): number {
    const p = this.phase;
    const dt = this.dt;
    let v = p < 0.5 ? 1 : -1;
    v += blep(p, dt);
    let p2 = p + 0.5;
    if (p2 >= 1) p2 -= 1;
    v -= blep(p2, dt);
    const n = p + dt;
    this.phase = n >= 1 ? n - 1 : n;
    return v;
  }
}

/**
 * Shared behavior of every Kit A voice.
 *
 *  - level: tapered (see levelTaper), applied immediately with a 5 ms linear ramp while the voice
 *    sounds; snapped at trigger time while it is idle.
 *  - accent: latched at trigger. `acc` is the kit accent amount for accented hits, 0 otherwise;
 *    `accGain` = 1 + 0.5 * acc (so at accent amount 1 an accented hit is +3.5 dB).
 *  - de-click: every trigger restarts the voice from rest (oscillator phases, envelopes and the
 *    voice's own filters), so a retrigger sounds exactly like a fresh hit. Cutting the old hit
 *    would jump, so the last output sample is held as an offset that ramps linearly to zero over
 *    2 ms: the waveform stays continuous. (Shared metal stages cannot be reset while another metal
 *    voice uses them; see Metal.ts.)
 *  - idle: subclasses call `stop()` once their envelopes are below ENV_OFF; render then costs
 *    nothing and the voice contributes exact zeros.
 *
 * All state changes happen per sample, so rendering in any chunk sizes is bit-identical.
 */
export abstract class VoiceBase {
  active = false;
  protected readonly sr: number;
  protected acc = 0;
  protected accGain = 1;
  private lvl: number;
  private lvlT: number;
  private lvlStep = 0;
  private lvlN = 0;
  private readonly lvlLen: number;
  private dcl = 0;
  private dclStep = 0;
  private dclN = 0;
  private readonly dclLen: number;
  private last = 0;

  constructor(sr: number) {
    this.sr = sr;
    this.lvl = this.lvlT = levelTaper(0.8);
    this.lvlLen = Math.max(1, Math.round(0.005 * sr));
    this.dclLen = Math.max(1, Math.round(0.002 * sr));
  }

  setLevel(v: number): void {
    this.lvlT = levelTaper(v);
    if (!this.active) {
      this.lvl = this.lvlT;
      this.lvlN = 0;
    } else {
      this.lvlN = this.lvlLen;
      this.lvlStep = (this.lvlT - this.lvl) / this.lvlLen;
    }
  }

  /** Non-level knobs; value already clamped to 0..1. Unknown names are ignored. */
  abstract setParam(name: string, v: number): void;

  trigger(accented: boolean, accentAmount: number): void {
    if (this.active) {
      this.dcl = this.last;
      this.dclN = this.dclLen;
      this.dclStep = this.last / this.dclLen;
    } else {
      this.lvl = this.lvlT;
      this.lvlN = 0;
      this.dcl = 0;
      this.dclN = 0;
    }
    this.acc = accented ? accentAmount : 0;
    this.accGain = 1 + 0.5 * this.acc;
    this.active = true;
    this.start();
  }

  /** Reset oscillators/envelopes for a new hit and latch trigger-time parameters. */
  protected abstract start(): void;

  /** ADD this voice into out[from..to). `src` is the shared metal signal for metal voices. */
  abstract render(out: Float32Array, from: number, to: number, src: Float32Array, srcOff: number): void;

  reset(): void {
    this.active = false;
    this.lvl = this.lvlT;
    this.lvlN = 0;
    this.dcl = 0;
    this.dclN = 0;
    this.last = 0;
    this.clear();
  }

  /** Clear voice-specific state (filters etc.). */
  protected abstract clear(): void;

  /** Apply level, de-click offset; returns the output sample. Call exactly once per sample. */
  protected post(s: number): number {
    let y = s * this.lvl;
    if (this.lvlN > 0) {
      if (--this.lvlN === 0) this.lvl = this.lvlT;
      else this.lvl += this.lvlStep;
    }
    if (this.dclN > 0) {
      y += this.dcl;
      if (--this.dclN === 0) this.dcl = 0;
      else this.dcl -= this.dclStep;
    }
    this.last = y;
    return y;
  }

  /** True when the de-click ramp has finished (the voice may stop). */
  protected get settled(): boolean {
    return this.dclN === 0;
  }

  protected stop(): void {
    this.active = false;
    this.last = 0;
    this.lvl = this.lvlT;
    this.lvlN = 0;
  }
}
