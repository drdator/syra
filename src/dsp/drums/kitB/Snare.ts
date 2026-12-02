import { expMap, Rng } from '../../util';
import { accentGain, ENV_FLOOR, knob, noiseScale, OutStage, softClip, Svf, t60Mul } from './dsp';

/**
 * Kit B snare: a two-oscillator body plus band-limited noise for the snares.
 *
 * Body: two sines a ratio of 1.48 apart (a low "head" mode and a higher "shell" mode, which is
 * what makes it read as a snare rather than a tom), each bent down quickly from +50 % pitch
 * at the onset (6 ms time constant), lightly soft-clipped together for crack.
 * Snares: white noise -> 2-pole high-pass (700 Hz) -> 2-pole low-pass (tone), own envelope.
 *
 * Knobs (all at next trigger except level):
 *  - tune:   body pitch, 150..250 Hz for the low mode (192 Hz at the centre).
 *  - tone:   noise low-pass 3.5..11 kHz and noise decay (-60 dB) 140..420 ms.
 *  - snappy: noise level, 0 = body only.
 *  - level:  immediate, smoothed.
 * Accent: louder via the kit accent gain, noise filter up to 10 % brighter.
 */
const NORM = 0.37;
const NOISE_DRIVE = 2;

export class Snare {
  active = false;
  readonly out: OutStage;

  private tune = 0.5;
  private tone = 0.5;
  private snappy = 0.5;

  private readonly sr: number;
  private readonly rng = new Rng(0x5a4e0b02);
  private readonly hp: Svf;
  private readonly lp: Svf;
  private readonly nScale: number;

  private phA = 0;
  private phB = 0;
  private fA = 190;
  private bend = 0;
  private readonly bendMul: number;
  private envA = 0;
  private envB = 0;
  private readonly mulA: number;
  private readonly mulB: number;
  private envN = 0;
  private mulN = 1;
  private noiseAmt = 0;

  constructor(sampleRate: number) {
    this.sr = sampleRate;
    this.out = new OutStage(sampleRate);
    this.hp = new Svf(sampleRate);
    this.hp.set(700, 0.707);
    this.lp = new Svf(sampleRate);
    this.nScale = noiseScale(sampleRate);
    this.bendMul = Math.exp(-1 / (0.006 * sampleRate));
    this.mulA = t60Mul(0.2, sampleRate);
    this.mulB = t60Mul(0.11, sampleRate);
  }

  setParam(name: string, value: number): void {
    const v = knob(value);
    switch (name) {
      case 'level':
        this.out.setLevel(v);
        break;
      case 'tune':
        this.tune = v;
        break;
      case 'tone':
        this.tone = v;
        break;
      case 'snappy':
        this.snappy = v;
        break;
    }
  }

  trigger(accent: boolean, accentAmount: number): void {
    if (!this.active && this.out.muted) return;
    this.out.begin(this.active, accentGain(accent, accentAmount));
    const acc = accent ? accentAmount : 0;
    this.fA = expMap(this.tune, 150, 250);
    this.bend = 0.5;
    this.phA = 0;
    this.phB = 0;
    this.envA = 1;
    this.envB = 1;
    this.lp.set(expMap(this.tone, 3500, 11000) * (1 + 0.1 * acc), 0.707);
    this.mulN = t60Mul(expMap(this.tone, 0.14, 0.42), this.sr);
    this.envN = 1;
    this.noiseAmt = 1.5 * this.snappy;
    this.hp.clear();
    this.lp.clear();
    this.active = true;
  }

  render(out: Float32Array, from: number, to: number): void {
    const o = this.out;
    const isr = 1 / this.sr;
    const twoPi = 2 * Math.PI;
    for (let i = from; i < to; i++) {
      const k = 1 + this.bend;
      this.bend = this.bend > 1e-9 ? this.bend * this.bendMul : 0;
      this.phA += this.fA * k * isr;
      if (this.phA >= 1) this.phA -= 1;
      this.phB += this.fA * 1.48 * k * isr;
      if (this.phB >= 1) this.phB -= 1;
      const body = softClip(
        1.4 * (0.75 * this.envA * Math.sin(twoPi * this.phA) + 0.5 * this.envB * Math.sin(twoPi * this.phB)),
      );
      this.envA = this.envA > ENV_FLOOR ? this.envA * this.mulA : 0;
      this.envB = this.envB > ENV_FLOOR ? this.envB * this.mulB : 0;

      let noise = 0;
      if (this.envN > 0) {
        this.hp.tick(this.rng.noise() * this.nScale);
        noise = softClip(this.lp.tick(this.hp.hp) * NOISE_DRIVE) * this.envN * this.noiseAmt;
        this.envN = this.envN > ENV_FLOOR ? this.envN * this.mulN : 0;
      }

      out[i] += o.out((body + noise) * NORM);
      if (this.envA === 0 && this.envN === 0 && !o.busy) {
        this.stop();
        break;
      }
    }
  }

  private stop(): void {
    this.active = false;
    this.envA = 0;
    this.envB = 0;
    this.envN = 0;
    this.out.stop();
  }

  reset(): void {
    this.stop();
    this.out.reset();
    this.rng.seed(0x5a4e0b02);
    this.hp.clear();
    this.lp.clear();
  }
}
