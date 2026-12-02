/**
 * rs: rim shot. Two inharmonic damped sines (455 Hz and 1710 Hz, 1 : 3.76) through a 2-pole
 * high-pass at 520 Hz, then a soft clipper for a hard, woody edge. Very short (T60 ~ 50 ms).
 */
import { ENV_OFF, Svf, VoiceBase, tauCoef } from './dsp';

export const RIM_LOW_HZ = 455;
export const RIM_HIGH_HZ = 1710;
const GAIN = 0.59;
const DRIVE = 1.8;
const TWO_PI = 2 * Math.PI;

export class Rim extends VoiceBase {
  private readonly hp: Svf;
  private p1 = 0;
  private p2 = 0;
  private e1 = 0;
  private e2 = 0;
  private readonly e1K: number;
  private readonly e2K: number;
  private readonly inc1: number;
  private readonly inc2: number;
  private amp = 0;

  constructor(sr: number) {
    super(sr);
    this.hp = new Svf(520, 0.8, sr);
    this.e1K = tauCoef(0.0075, sr);
    this.e2K = tauCoef(0.0045, sr);
    this.inc1 = RIM_LOW_HZ / sr;
    this.inc2 = RIM_HIGH_HZ / sr;
  }

  setParam(_name: string, _v: number): void {}

  protected start(): void {
    this.p1 = this.p2 = 0;
    this.hp.clear();
    this.e1 = this.e2 = 1;
    this.amp = (GAIN * this.accGain) / Math.tanh(DRIVE);
  }

  protected clear(): void {
    this.hp.clear();
    this.e1 = this.e2 = 0;
  }

  render(out: Float32Array, from: number, to: number): void {
    const hp = this.hp;
    for (let i = from; i < to; i++) {
      const x = Math.sin(TWO_PI * this.p1) * this.e1 + 0.8 * Math.sin(TWO_PI * this.p2) * this.e2;
      this.p1 += this.inc1;
      if (this.p1 >= 1) this.p1 -= 1;
      this.p2 += this.inc2;
      if (this.p2 >= 1) this.p2 -= 1;
      this.e1 *= this.e1K;
      this.e2 *= this.e2K;
      hp.tick(x);
      out[i] += this.post(Math.tanh(DRIVE * hp.hp) * this.amp);
      if (this.e1 < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}
