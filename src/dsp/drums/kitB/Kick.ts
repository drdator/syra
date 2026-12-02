import { expMap, lerp, Rng } from '../../util';
import { accentGain, ENV_FLOOR, knob, noiseScale, OutStage, softClip, Svf, t60Mul } from './dsp';

/**
 * Kit B bass drum: a sine whose pitch falls from several times the fundamental down to about
 * 50 Hz in two exponential stages (a 2.5 ms snap plus a longer sweep), soft-clipped for a
 * slightly squared body, with a band-passed noise click at the onset.
 *
 * Knobs:
 *  - tune   (next trigger): sweep depth 3.5x..9x and sweep time 12..40 ms, plus +/-1.5 semitones
 *           of the final pitch (45.9..54.5 Hz, 50 Hz at the centre).
 *  - attack (next trigger): click level, 0 = no click.
 *  - decay  (immediate): total decay (to -60 dB) 120 ms .. 1 s, as a short hold plus an
 *           exponential, so even the shortest setting keeps the first cycles at full level.
 *  - level  (immediate, smoothed).
 * Accent: louder via the kit accent gain, plus more click and slightly harder clipping.
 */
const BASE_HZ = 50;
/** Weight of the fast snap stage within the sweep. */
const SNAP_WEIGHT = 0.45;
/** The snap stage has a 2.5 ms time constant (expressed as a -60 dB time, 6.9 time constants). */
const SNAP_T60 = 0.0025 * 6.9;
/** Output scale that puts a default hit at about 0.57 peak. */
const NORM = 0.5;

export class Kick {
  active = false;
  readonly out: OutStage;

  private tune = 0.5;
  private attack = 0.5;
  private decay = 0.5;

  private readonly sr: number;
  private readonly rng = new Rng(0x6b1c4b01);
  private readonly clickBp: Svf;
  private readonly nScale: number;

  private phase = 0;
  private f0 = BASE_HZ;
  private sweepAmt = 0;
  private snap = 0;
  private snapMul = 1;
  private sweep = 0;
  private sweepMul = 1;
  private env = 0;
  private envMul = 1;
  private holdLeft = 0;
  private holdTotal = 0;
  private elapsed = 0;
  private click = 0;
  private clickMul = 1;
  private drive = 2;
  private driveNorm = 1;

  constructor(sampleRate: number) {
    this.sr = sampleRate;
    this.out = new OutStage(sampleRate);
    this.clickBp = new Svf(sampleRate);
    this.clickBp.set(3200, 0.6);
    this.nScale = noiseScale(sampleRate);
    this.clickMul = t60Mul(0.012, sampleRate);
    this.snapMul = t60Mul(SNAP_T60, sampleRate);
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
      case 'attack':
        this.attack = v;
        break;
      case 'decay':
        this.decay = v;
        this.applyDecay();
        break;
    }
  }

  private applyDecay(): void {
    const total = expMap(this.decay, 0.12, 1.0);
    const hold = Math.min(0.3 * total, 0.06);
    this.holdTotal = Math.round(hold * this.sr);
    this.holdLeft = Math.max(0, this.holdTotal - this.elapsed);
    this.envMul = t60Mul(total - hold, this.sr);
  }

  trigger(accent: boolean, accentAmount: number): void {
    if (!this.active && this.out.muted) return;
    this.out.begin(this.active, accentGain(accent, accentAmount));
    const t = this.tune;
    this.f0 = BASE_HZ * Math.pow(2, ((t - 0.5) * 3) / 12);
    this.sweepAmt = expMap(t, 3.5, 9) - 1;
    // Sweep time constant 12..40 ms.
    this.sweepMul = t60Mul(lerp(0.012, 0.04, t) * 6.9, this.sr);
    this.snap = SNAP_WEIGHT;
    this.sweep = 1 - SNAP_WEIGHT;
    this.phase = 0;
    this.env = 1;
    this.elapsed = 0;
    this.holdLeft = this.holdTotal;
    const acc = accent ? accentAmount : 0;
    const a = this.attack;
    this.click = 0.9 * a * Math.sqrt(a) * (1 + 0.2 * acc);
    this.drive = 2 + 0.8 * acc;
    this.driveNorm = 1 / softClip(this.drive);
    this.clickBp.clear();
    this.active = true;
  }

  render(out: Float32Array, from: number, to: number): void {
    const out0 = this.out;
    const isr = 1 / this.sr;
    const twoPi = 2 * Math.PI;
    for (let i = from; i < to; i++) {
      const f = this.f0 * (1 + this.sweepAmt * (this.snap + this.sweep));
      // Flushed to zero once inaudible so they never reach the denormal range.
      this.snap = this.snap > 1e-9 ? this.snap * this.snapMul : 0;
      this.sweep = this.sweep > 1e-9 ? this.sweep * this.sweepMul : 0;
      this.phase += f * isr;
      if (this.phase >= 1) this.phase -= 1;
      const body = softClip(this.drive * Math.sin(twoPi * this.phase)) * this.driveNorm;

      let y = body * this.env;
      if (this.holdLeft > 0) this.holdLeft--;
      else this.env *= this.envMul;
      this.elapsed++;

      if (this.click > ENV_FLOOR) {
        y += this.clickBpTick() * this.click;
        this.click *= this.clickMul;
      } else this.click = 0;

      out[i] += out0.out(y * NORM);
      if (this.env < ENV_FLOOR && this.click === 0 && !out0.busy) {
        this.stop();
        break;
      }
    }
  }

  private clickBpTick(): number {
    this.clickBp.tick(this.rng.noise() * this.nScale);
    return this.clickBp.bp * 2.2;
  }

  private stop(): void {
    this.active = false;
    this.env = 0;
    this.click = 0;
    this.out.stop();
  }

  reset(): void {
    this.stop();
    this.out.reset();
    this.rng.seed(0x6b1c4b01);
    this.clickBp.clear();
  }
}
