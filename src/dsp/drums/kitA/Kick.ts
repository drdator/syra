/**
 * bd: a struck, damped sine resonator around 52 Hz.
 *
 * The resonator is modeled directly as a sine oscillator (starting at phase 0, as a struck
 * resonator does) with an exponential amplitude decay. At the onset the pitch starts about 70 %
 * higher and falls back with a 7 ms time constant (the "boom" drop). A short pulse, smoothed by a
 * one-pole low-pass, adds the beater click.
 *
 * Knobs:
 *  - tone  (latched at trigger): click amount 0.12..0.6, click pulse length (time constant)
 *            1.2 ms..0.12 ms and click low-pass 500 Hz..9 kHz: low = soft thud, high = sharp tick.
 *  - decay (immediate): body T60 from 0.15 s to 2.4 s (exponential knob).
 * Accent: louder (accGain) and the click is up to 60 % stronger.
 */
import { expMap, lerp } from '../../util';
import { ENV_OFF, VoiceBase, onePoleCoef, t60Coef, tauCoef } from './dsp';

export const KICK_HZ = 52;
const GAIN = 0.62;
const TWO_PI = 2 * Math.PI;

export class Kick extends VoiceBase {
  private tone = 0.5;
  private phase = 0;
  private env = 0;
  private envK = 0;
  private pe = 0;
  private readonly peK: number;
  private readonly baseInc: number;
  private click = 0;
  private clickK = 0;
  private clickLp = 0;
  private clickA = 0;
  private clickCoef = 0;
  private amp = 0;

  constructor(sr: number) {
    super(sr);
    this.peK = tauCoef(0.007, sr);
    this.baseInc = KICK_HZ / sr;
    this.envK = t60Coef(expMap(0.5, 0.15, 2.4), sr);
  }

  setParam(name: string, v: number): void {
    if (name === 'tone') this.tone = v;
    else if (name === 'decay') {
      this.envK = t60Coef(expMap(v, 0.15, 2.4), this.sr);
    }
  }

  protected start(): void {
    this.phase = 0;
    this.env = 1;
    this.pe = 1;
    this.click = 1;
    this.clickLp = 0;
    this.clickA = lerp(0.12, 0.6, this.tone) * (1 + 0.6 * this.acc);
    this.clickK = tauCoef(expMap(this.tone, 0.0012, 0.00012), this.sr);
    this.clickCoef = onePoleCoef(expMap(this.tone, 500, 9000), this.sr);
    this.amp = GAIN * this.accGain;
  }

  protected clear(): void {
    this.env = this.pe = this.click = this.clickLp = 0;
  }

  render(out: Float32Array, from: number, to: number): void {
    const inc0 = this.baseInc;
    for (let i = from; i < to; i++) {
      const env = this.env;
      let s = Math.sin(TWO_PI * this.phase) * env;
      this.phase += inc0 * (1 + 0.7 * this.pe);
      if (this.phase >= 1) this.phase -= 1;
      this.pe *= this.peK;
      this.clickLp += this.clickCoef * (this.click * this.clickA - this.clickLp);
      this.click *= this.clickK;
      s += this.clickLp;
      this.env = env * this.envK;
      out[i] += this.post(s * this.amp);
      if (env < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}
