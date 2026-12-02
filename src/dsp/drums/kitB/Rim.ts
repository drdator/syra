import { Rng } from '../../util';
import { accentGain, DampedSine, ENV_FLOOR, knob, noiseScale, OutStage, softClip, Svf, t60Mul } from './dsp';

/**
 * Kit B rim shot: three short, high, inharmonic decaying sines (a rim "ping" around 1.7 kHz
 * with partials below and above it), started at a non-zero phase for a hard edge, plus a
 * 1 ms band-passed noise tick. The sum is driven into the soft clipper, which hardens the
 * attack and adds the woody bite. Only `level` (immediate, smoothed).
 */
const PARTIALS = [
  { hz: 507, t60: 0.05, amp: 0.55 },
  { hz: 1690, t60: 0.045, amp: 0.8 },
  { hz: 2790, t60: 0.03, amp: 0.45 },
] as const;
const NORM = 0.6;
const SEED = 0x2153b006;

export class Rim {
  active = false;
  readonly out: OutStage;

  private readonly rng = new Rng(SEED);
  private readonly p0: DampedSine;
  private readonly p1: DampedSine;
  private readonly p2: DampedSine;
  private readonly bp: Svf;
  private readonly nScale: number;
  private readonly tickMul: number;
  private readonly envMul: number;
  private tick = 0;
  /** Tracks the longest partial's envelope, to know when the voice is finished. */
  private env = 0;

  constructor(sampleRate: number) {
    this.out = new OutStage(sampleRate);
    this.p0 = new DampedSine(sampleRate);
    this.p1 = new DampedSine(sampleRate);
    this.p2 = new DampedSine(sampleRate);
    this.bp = new Svf(sampleRate);
    this.bp.set(5000, 0.9);
    this.nScale = noiseScale(sampleRate);
    this.tickMul = t60Mul(0.006, sampleRate);
    this.envMul = t60Mul(PARTIALS[0].t60, sampleRate);
  }

  setParam(name: string, value: number): void {
    if (name === 'level') this.out.setLevel(knob(value));
  }

  trigger(accent: boolean, accentAmount: number): void {
    if (!this.active && this.out.muted) return;
    this.out.begin(this.active, accentGain(accent, accentAmount));
    this.p0.start(PARTIALS[0].hz, PARTIALS[0].t60, PARTIALS[0].amp, 0.6);
    this.p1.start(PARTIALS[1].hz, PARTIALS[1].t60, PARTIALS[1].amp, 0.6);
    this.p2.start(PARTIALS[2].hz, PARTIALS[2].t60, PARTIALS[2].amp, 0.6);
    this.bp.clear();
    this.tick = 0.8;
    this.env = 1;
    this.active = true;
  }

  render(out: Float32Array, from: number, to: number): void {
    const o = this.out;
    for (let i = from; i < to; i++) {
      let y = this.p0.tick() + this.p1.tick() + this.p2.tick();
      if (this.tick > 0) {
        this.bp.tick(this.rng.noise() * this.nScale);
        y += this.bp.bp * this.tick;
        this.tick = this.tick > ENV_FLOOR ? this.tick * this.tickMul : 0;
      }
      this.env *= this.envMul;
      out[i] += o.out(softClip(1.8 * y) * NORM);
      if (this.env < ENV_FLOOR && !o.busy) {
        this.stop();
        break;
      }
    }
  }

  private stop(): void {
    this.active = false;
    this.env = 0;
    this.tick = 0;
    this.p0.stop();
    this.p1.stop();
    this.p2.stop();
    this.out.stop();
  }

  reset(): void {
    this.stop();
    this.out.reset();
    this.rng.seed(SEED);
    this.bp.clear();
  }
}
