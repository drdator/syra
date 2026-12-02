/**
 * sd: two damped sine "drum head" modes (body 180 Hz, overtone 332 Hz, both with a small pitch
 * drop at the onset) plus white noise (the snares) through a 2-pole high-pass at 1.6 kHz and a
 * tone-dependent one-pole low-pass.
 *
 * Knobs (both latched at trigger):
 *  - tone:   body/overtone balance (body 0.9 -> 0.45, overtone 0.2 -> 0.7) and noise low-pass
 *            3.5 kHz -> 12 kHz, so higher tone = brighter.
 *  - snappy: noise amount 0.08 -> 0.9 and noise decay time constant 40 -> 95 ms.
 * Accent: louder, and up to 15 % more noise.
 */
import { expMap, lerp, Rng } from '../../util';
import { ENV_OFF, Svf, VoiceBase, noiseScale, onePoleCoef, tauCoef } from './dsp';

export const SNARE_BODY_HZ = 180;
export const SNARE_OVER_HZ = 332;
const GAIN = 0.47;
const SEED = 0x51a7e;
const TWO_PI = 2 * Math.PI;

export class Snare extends VoiceBase {
  private tone = 0.5;
  private snappy = 0.5;
  private readonly rng = new Rng(SEED);
  private readonly hp: Svf;
  private nLp = 0;
  private nLpCoef = 0;
  private readonly nScale: number;
  private p1 = 0;
  private p2 = 0;
  private e1 = 0;
  private e2 = 0;
  private en = 0;
  private pe = 0;
  private readonly e1K: number;
  private readonly e2K: number;
  private enK = 0;
  private readonly peK: number;
  private g1 = 0;
  private g2 = 0;
  private gn = 0;
  private readonly inc1: number;
  private readonly inc2: number;

  constructor(sr: number) {
    super(sr);
    this.hp = new Svf(1600, 0.75, sr);
    this.nScale = noiseScale(sr);
    this.e1K = tauCoef(0.045, sr);
    this.e2K = tauCoef(0.028, sr);
    this.peK = tauCoef(0.006, sr);
    this.inc1 = SNARE_BODY_HZ / sr;
    this.inc2 = SNARE_OVER_HZ / sr;
  }

  setParam(name: string, v: number): void {
    if (name === 'tone') this.tone = v;
    else if (name === 'snappy') this.snappy = v;
  }

  protected start(): void {
    const amp = GAIN * this.accGain;
    this.p1 = this.p2 = 0;
    this.hp.clear();
    this.nLp = 0;
    this.e1 = this.e2 = this.en = this.pe = 1;
    this.g1 = lerp(0.9, 0.45, this.tone) * amp;
    this.g2 = lerp(0.2, 0.7, this.tone) * amp;
    this.gn = lerp(0.08, 0.9, this.snappy) * (1 + 0.15 * this.acc) * amp * this.nScale;
    this.enK = tauCoef(lerp(0.04, 0.095, this.snappy), this.sr);
    this.nLpCoef = onePoleCoef(expMap(this.tone, 3500, 12000), this.sr);
  }

  protected clear(): void {
    this.rng.seed(SEED);
    this.hp.clear();
    this.nLp = 0;
    this.e1 = this.e2 = this.en = 0;
  }

  render(out: Float32Array, from: number, to: number): void {
    const hp = this.hp;
    for (let i = from; i < to; i++) {
      const bend = 1 + 0.12 * this.pe;
      this.pe *= this.peK;
      let s = Math.sin(TWO_PI * this.p1) * this.e1 * this.g1 + Math.sin(TWO_PI * this.p2) * this.e2 * this.g2;
      this.p1 += this.inc1 * bend;
      if (this.p1 >= 1) this.p1 -= 1;
      this.p2 += this.inc2 * bend;
      if (this.p2 >= 1) this.p2 -= 1;
      hp.tick(this.rng.noise());
      this.nLp += this.nLpCoef * (hp.hp - this.nLp);
      s += this.nLp * this.en * this.gn;
      this.e1 *= this.e1K;
      this.e2 *= this.e2K;
      this.en *= this.enK;
      out[i] += this.post(s);
      if (this.e1 < ENV_OFF && this.en < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}
