import { expMap, Rng } from '../../util';
import { accentGain, ENV_FLOOR, knob, noiseScale, OutStage, softClip, Svf, t60Mul } from './dsp';

/**
 * Kit B tom (one class, three registers). A sine with a pitch envelope that starts 80 % above
 * the resting pitch and settles with a time constant of 22 ms, soft-clipped for punch, plus a
 * little band-passed noise on the stick attack.
 *
 * Knobs:
 *  - tune  (next trigger): +/-5 semitones around the register's centre pitch.
 *  - decay (immediate): -60 dB time, 0.15..1.0 s scaled per register (low toms ring longer).
 *  - level (immediate, smoothed).
 * Accent: louder via the kit accent gain and slightly harder clipping.
 */
export interface TomRegister {
  /** Resting pitch at tune = 0.5. */
  hz: number;
  /** Multiplier on the decay range. */
  decayScale: number;
  seed: number;
}

export const TOM_LOW: TomRegister = { hz: 92, decayScale: 1.2, seed: 0x70a10003 };
export const TOM_MID: TomRegister = { hz: 134, decayScale: 1.0, seed: 0x70a20004 };
export const TOM_HIGH: TomRegister = { hz: 190, decayScale: 0.85, seed: 0x70a30005 };

const NORM = 0.56;
const BEND = 0.8;

export class Tom {
  active = false;
  readonly out: OutStage;

  private tune = 0.5;
  private decay = 0.5;

  private readonly sr: number;
  private readonly rng: Rng;
  private readonly bp: Svf;
  private readonly nScale: number;
  private readonly bendMul: number;
  private readonly noiseMul: number;

  private phase = 0;
  private f = 100;
  private bend = 0;
  private env = 0;
  private envMul = 1;
  private noiseEnv = 0;
  private drive = 1.6;
  private driveNorm = 1;

  constructor(
    sampleRate: number,
    private readonly reg: TomRegister,
  ) {
    this.sr = sampleRate;
    this.out = new OutStage(sampleRate);
    this.rng = new Rng(reg.seed);
    this.bp = new Svf(sampleRate);
    this.nScale = noiseScale(sampleRate);
    this.bendMul = Math.exp(-1 / (0.022 * sampleRate));
    this.noiseMul = t60Mul(0.04, sampleRate);
    this.applyDecay();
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
      case 'decay':
        this.decay = v;
        this.applyDecay();
        break;
    }
  }

  private applyDecay(): void {
    this.envMul = t60Mul(expMap(this.decay, 0.15, 1.0) * this.reg.decayScale, this.sr);
  }

  trigger(accent: boolean, accentAmount: number): void {
    if (!this.active && this.out.muted) return;
    this.out.begin(this.active, accentGain(accent, accentAmount));
    const acc = accent ? accentAmount : 0;
    this.f = this.reg.hz * Math.pow(2, ((this.tune - 0.5) * 10) / 12);
    this.bp.set(Math.min(this.f * 18, 6000), 0.8);
    this.bp.clear();
    this.bend = BEND;
    this.phase = 0;
    this.env = 1;
    this.noiseEnv = 0.35;
    this.drive = 1.6 + 0.6 * acc;
    this.driveNorm = 1 / softClip(this.drive);
    this.active = true;
  }

  render(out: Float32Array, from: number, to: number): void {
    const o = this.out;
    const isr = 1 / this.sr;
    const twoPi = 2 * Math.PI;
    for (let i = from; i < to; i++) {
      this.phase += this.f * (1 + this.bend) * isr;
      if (this.phase >= 1) this.phase -= 1;
      this.bend = this.bend > 1e-9 ? this.bend * this.bendMul : 0;
      let y = softClip(this.drive * Math.sin(twoPi * this.phase)) * this.driveNorm * this.env;
      this.env *= this.envMul;
      if (this.noiseEnv > 0) {
        this.bp.tick(this.rng.noise() * this.nScale);
        y += this.bp.bp * this.noiseEnv;
        this.noiseEnv = this.noiseEnv > ENV_FLOOR ? this.noiseEnv * this.noiseMul : 0;
      }
      out[i] += o.out(y * NORM);
      if (this.env < ENV_FLOOR && this.noiseEnv === 0 && !o.busy) {
        this.stop();
        break;
      }
    }
  }

  private stop(): void {
    this.active = false;
    this.env = 0;
    this.noiseEnv = 0;
    this.out.stop();
  }

  reset(): void {
    this.stop();
    this.out.reset();
    this.rng.seed(this.reg.seed);
    this.bp.clear();
  }
}
