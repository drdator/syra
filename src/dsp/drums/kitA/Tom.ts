/**
 * lt / mt / ht: a damped sine resonator with a slight downward pitch sweep (starts 20 % sharp,
 * 25 ms time constant) and a short burst of low-passed noise for the stick.
 *
 * tune (latched at trigger): +-1/4 octave around the register's center, so the three registers
 * never overlap: lt 80..113 Hz, mt 118..166 Hz, ht 172..244 Hz.
 */
import { lerp, Rng } from '../../util';
import { ENV_OFF, VoiceBase, noiseScale, onePoleCoef, tauCoef } from './dsp';

export interface TomSpec {
  /** Center frequency (tune = 0.5) in Hz. */
  hz: number;
  /** Amplitude decay time constant in seconds. */
  tau: number;
  seed: number;
}

export const TOM_SPECS = {
  lt: { hz: 95, tau: 0.1, seed: 0x10a1 },
  mt: { hz: 140, tau: 0.085, seed: 0x10a2 },
  ht: { hz: 205, tau: 0.07, seed: 0x10a3 },
} as const satisfies Record<string, TomSpec>;

/** Fundamental (after the sweep) for a tune knob value. */
export function tomHz(spec: TomSpec, tune: number): number {
  return spec.hz * Math.pow(2, (tune - 0.5) * 0.5);
}

const GAIN = 0.59;
const TWO_PI = 2 * Math.PI;

export class Tom extends VoiceBase {
  private tune = 0.5;
  private readonly spec: TomSpec;
  private readonly rng: Rng;
  private phase = 0;
  private inc = 0;
  private env = 0;
  private readonly envK: number;
  private pe = 0;
  private readonly peK: number;
  private en = 0;
  private readonly enK: number;
  private nLp = 0;
  private readonly nLpCoef: number;
  private amp = 0;
  private gn = 0;
  private readonly nScale: number;

  constructor(sr: number, spec: TomSpec) {
    super(sr);
    this.spec = spec;
    this.rng = new Rng(spec.seed);
    this.envK = tauCoef(spec.tau, sr);
    this.peK = tauCoef(0.025, sr);
    this.enK = tauCoef(0.008, sr);
    this.nLpCoef = onePoleCoef(lerp(2500, 4000, (spec.hz - 95) / 110), sr);
    this.nScale = noiseScale(sr);
  }

  setParam(name: string, v: number): void {
    if (name === 'tune') this.tune = v;
  }

  protected start(): void {
    this.phase = 0;
    this.nLp = 0;
    // Same stick noise on every hit, so a retrigger is exactly a fresh hit (plus the de-click).
    this.rng.seed(this.spec.seed);
    this.inc = tomHz(this.spec, this.tune) / this.sr;
    this.env = this.pe = this.en = 1;
    this.amp = GAIN * this.accGain;
    this.gn = 0.25 * this.amp * this.nScale;
  }

  protected clear(): void {
    this.env = this.pe = this.en = this.nLp = 0;
  }

  render(out: Float32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) {
      const env = this.env;
      let s = Math.sin(TWO_PI * this.phase) * env * this.amp;
      this.phase += this.inc * (1 + 0.2 * this.pe);
      if (this.phase >= 1) this.phase -= 1;
      this.pe *= this.peK;
      this.nLp += this.nLpCoef * (this.rng.noise() - this.nLp);
      s += this.nLp * this.en * this.gn;
      this.en *= this.enK;
      this.env = env * this.envK;
      out[i] += this.post(s);
      if (env < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}
