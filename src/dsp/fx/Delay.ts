/**
 * Tempo delay on a send bus: mono in, stereo wet out (added to the master).
 *
 * Structure (per sample):
 *   out  = tap(d)                                   read with 4-point Hermite interpolation
 *   loop = sat(HP40(LP(tap(d - tauLP)))) * feedback
 *   line[write] = send + loop
 *   outL += out * level * panL,  outR += out * level * panR
 *
 * The loop has a one-pole low-pass (4.5 kHz) and a one-pole high-pass (40 Hz), so every repeat
 * gets a little darker and loses sub rumble; together with the soft saturator `sat` (exactly
 * linear below 0.5, then a tanh knee asymptotic to 1.0) the loop stays bounded at feedback = 1 even
 * with loud continuous input: the line can never hold more than |send| + 1.
 * The feedback tap is read tauLP samples (the low-pass's DC group delay) earlier than the output
 * tap, so repeats land on the grid instead of drifting by ~1 sample per repeat (the residual is
 * the 40 Hz high-pass's phase lead: ~6 us per repeat at 1 kHz).
 * Memory: one Float32Array line of the next power of two >= 10 s (2 MB at 44.1/48 kHz, 4 MB at
 * 88.2/96 kHz).
 *
 * Parameters:
 *   feedback  0..1 -> loop gain 0..1 (linear: 0.4 = -8 dB per repeat, 1 = endless, darkening).
 *   pan       0..1 -> equal-power (sin/cos) position of the wet signal, scaled by sqrt(2) so that
 *                     the centre gives unity on each side (hard left: L = 1.41, R = 0).
 *   level     0..1 -> wet gain 1.4 * level^2 (0 = silent, 0.5 = 0.35 (-9 dB), 0.7 = 0.69 (-3.3 dB),
 *                     1 = 1.4 (+2.9 dB)).
 *   setTime   seconds, clamped to [0.02, 10] (the line holds 10 s at every rate up to 96 kHz).
 *
 * Time changes: CROSSFADE between the old and the new tap (40 ms, equal-power gains on a
 * smoothstep-shaped position), not a slewed read pointer. Reasons: the delay time is tempo-synced and mostly jumps by large musical ratios (the
 * steps select goes 1..16 steps, triplet x4/3); a tape-style slew across such jumps would bend the
 * pitch of every repeat by octaves for a long time (or need a slew time that depends on the jump),
 * which sounds like a broken tape rather than a groovebox delay. A crossfade keeps every repeat in
 * pitch and in time. Rapid calls (knob drags) are safe: while a crossfade is running only the most
 * recent requested time is remembered and the next crossfade starts as soon as the current one ends,
 * so a drag becomes a chain of short crossfades and never more than two taps are read.
 */
import type { DelayDsp } from '../types';
import { clamp, clamp01, smoothCoef } from '../util';

const MIN_TIME = 0.02;
const MAX_TIME = 10;
const XFADE_TIME = 0.04;
const LP_HZ = 4500;
const HP_HZ = 40;
const SAT_KNEE = 0.5;

/** Soft saturation: identity for |x| <= 0.5, then a tanh knee with continuous slope towards +/-1. */
function sat(x: number): number {
  if (x > SAT_KNEE) return SAT_KNEE + (1 - SAT_KNEE) * Math.tanh((x - SAT_KNEE) / (1 - SAT_KNEE));
  if (x < -SAT_KNEE) return -SAT_KNEE - (1 - SAT_KNEE) * Math.tanh((-x - SAT_KNEE) / (1 - SAT_KNEE));
  return x;
}

export class Delay implements DelayDsp {
  private readonly line: Float32Array;
  private readonly mask: number;
  private w = 0;

  // delay times in samples
  private dCur: number;
  private dNext = 0;
  private dPending = -1;
  private fadePos = 0; // 0..1 while crossfading
  private fading = false;
  private readonly fadeInc: number;
  private fresh = true; // nothing processed since construction / reset: time changes apply instantly

  private feedbackT = 0.4;
  private panT = 0.5;
  private levelT = 0.7;
  private fb = 0.4;
  private gL = 0;
  private gR = 0;
  private gLT = 0;
  private gRT = 0;
  private readonly smooth: number;

  private readonly lpA: number;
  private readonly tauLP: number;
  private lp = 0;
  private readonly hpR: number;
  private hpX = 0;
  private hpY = 0;

  constructor(readonly sampleRate: number) {
    let size = 1;
    while (size < MAX_TIME * sampleRate + 16) size <<= 1;
    this.line = new Float32Array(size);
    this.mask = size - 1;
    this.fadeInc = 1 / Math.max(1, Math.round(XFADE_TIME * sampleRate));
    this.smooth = smoothCoef(0.02, sampleRate);
    this.lpA = Math.exp((-2 * Math.PI * LP_HZ) / sampleRate);
    this.tauLP = this.lpA / (1 - this.lpA);
    this.hpR = Math.exp((-2 * Math.PI * HP_HZ) / sampleRate);
    this.dCur = 0.375 * sampleRate;
    this.updateGains();
    this.gL = this.gLT;
    this.gR = this.gRT;
    this.fb = this.feedbackT;
  }

  setParam(name: 'feedback' | 'pan' | 'level', value: number): void {
    if (!(value === value)) return;
    const v = clamp01(value);
    if (name === 'feedback') this.feedbackT = v;
    else if (name === 'pan') this.panT = v;
    else if (name === 'level') this.levelT = v;
    else return;
    this.updateGains();
  }

  private updateGains(): void {
    const g = 1.4 * this.levelT * this.levelT;
    const th = (this.panT * Math.PI) / 2;
    this.gLT = g * Math.SQRT2 * Math.cos(th);
    this.gRT = g * Math.SQRT2 * Math.sin(th);
  }

  setTime(seconds: number): void {
    if (!(seconds === seconds)) return;
    const d = clamp(seconds, MIN_TIME, MAX_TIME) * this.sampleRate;
    if (this.fresh) {
      this.dCur = d;
      this.fading = false;
      this.dPending = -1;
      return;
    }
    if (this.fading) {
      this.dPending = d === this.dNext ? -1 : d;
      return;
    }
    if (d === this.dCur) return;
    this.dNext = d;
    this.fadePos = 0;
    this.fading = true;
  }

  /** Hermite (Catmull-Rom) read `d` samples behind the write head `w`. */
  private tap(d: number): number {
    const line = this.line;
    const m = this.mask;
    const pos = this.w - d;
    const ip = Math.floor(pos);
    const f = pos - ip;
    const xm1 = line[(ip - 1) & m];
    const x0 = line[ip & m];
    const x1 = line[(ip + 1) & m];
    const x2 = line[(ip + 2) & m];
    const c1 = 0.5 * (x1 - xm1);
    const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
    const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
    return ((c3 * f + c2) * f + c1) * f + x0;
  }

  process(send: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    if (from >= to) return;
    this.fresh = false;
    const k = this.smooth;
    const line = this.line;
    const m = this.mask;
    const lpA = this.lpA;
    const lpB = 1 - lpA;
    const hpR = this.hpR;
    const tau = this.tauLP;
    const fbT = this.feedbackT;
    const gLT = this.gLT;
    const gRT = this.gRT;
    let fb = this.fb;
    let gL = this.gL;
    let gR = this.gR;
    let lp = this.lp;
    let hpX = this.hpX;
    let hpY = this.hpY;
    for (let i = from; i < to; i++) {
      fb += k * (fbT - fb);
      gL += k * (gLT - gL);
      gR += k * (gRT - gR);

      let out: number;
      let fbTap: number;
      if (this.fading) {
        // equal-power gains on a smoothstep-warped position: no slope jump at either end
        const p = this.fadePos;
        const ps = p * p * (3 - 2 * p) * (Math.PI / 2);
        // (Math.cos/sin only run during a crossfade)
        const a = Math.cos(ps);
        const b = Math.sin(ps);
        out = a * this.tap(this.dCur) + b * this.tap(this.dNext);
        fbTap = a * this.tap(this.dCur - tau) + b * this.tap(this.dNext - tau);
        const np = p + this.fadeInc;
        if (np >= 1) {
          this.dCur = this.dNext;
          if (this.dPending >= 0 && this.dPending !== this.dCur) {
            this.dNext = this.dPending;
            this.fadePos = 0;
          } else {
            this.fading = false;
            this.fadePos = 0;
          }
          this.dPending = -1;
        } else {
          this.fadePos = np;
        }
      } else {
        out = this.tap(this.dCur);
        fbTap = this.tap(this.dCur - tau);
      }

      lp = lpB * fbTap + lpA * lp;
      hpY = lp - hpX + hpR * hpY;
      hpX = lp;
      if (lp < 1e-20 && lp > -1e-20) lp = 0;
      if (hpY < 1e-20 && hpY > -1e-20) hpY = 0;

      let x = send[i];
      if (!(x === x) || x > 1e3 || x < -1e3) x = 0;
      let wv = x + fb * sat(hpY);
      if (wv < 1e-20 && wv > -1e-20) wv = 0;
      line[this.w & m] = wv;
      this.w = (this.w + 1) & m;

      outL[i] += out * gL;
      outR[i] += out * gR;
    }
    this.fb = fb;
    this.gL = gL;
    this.gR = gR;
    this.lp = lp;
    this.hpX = hpX;
    this.hpY = hpY;
  }

  reset(): void {
    this.line.fill(0);
    this.w = 0;
    this.lp = 0;
    this.hpX = 0;
    this.hpY = 0;
    if (this.fading) this.dCur = this.dPending >= 0 ? this.dPending : this.dNext;
    this.fading = false;
    this.dPending = -1;
    this.fadePos = 0;
    this.fresh = true;
    this.fb = this.feedbackT;
    this.gL = this.gLT;
    this.gR = this.gRT;
  }
}
