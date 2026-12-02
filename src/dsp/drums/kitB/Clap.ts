import { Rng } from '../../util';
import { accentGain, ENV_FLOOR, knob, noiseScale, OutStage, softClip, Svf, t60Mul } from './dsp';

/**
 * Kit B clap: white noise through a band-pass centred at 1.6 kHz (Q 1.6) mixed with a little
 * high-passed "air" above 4 kHz, shaped by an envelope of four fast bursts (at 0, 7, 14.5 and
 * 23 ms, each decaying with a 2.5 ms time constant) followed by a short tail (-60 dB in 220 ms)
 * that starts with the last burst. The envelope passes through a 0.12 ms smoother so each burst
 * starts with a fast ramp instead of a hard step. Only `level` (immediate, smoothed).
 */
const BURST_MS = [0, 7, 14.5, 23] as const;
const NORM = 0.63;
const DRIVE = 1.6;
const SEED = 0x0c1a9007;

export class Clap {
  active = false;
  readonly out: OutStage;

  private readonly rng = new Rng(SEED);
  private readonly bp: Svf;
  private readonly air: Svf;
  private readonly nScale: number;
  private readonly burstAt: Int32Array;
  private readonly burstMul: number;
  private readonly tailMul: number;
  private readonly smooth: number;

  private n = 0;
  private nextBurst = 0;
  private burst = 0;
  private tail = 0;
  private env = 0;

  constructor(sampleRate: number) {
    this.out = new OutStage(sampleRate);
    this.bp = new Svf(sampleRate);
    this.bp.set(1600, 1.6);
    this.air = new Svf(sampleRate);
    this.air.set(4200, 0.707);
    this.nScale = noiseScale(sampleRate);
    this.burstAt = new Int32Array(BURST_MS.length);
    for (let i = 0; i < BURST_MS.length; i++) this.burstAt[i] = Math.round((BURST_MS[i] / 1000) * sampleRate);
    this.burstMul = Math.exp(-1 / (0.0025 * sampleRate));
    this.tailMul = t60Mul(0.22, sampleRate);
    this.smooth = 1 - Math.exp(-1 / (0.00012 * sampleRate));
  }

  setParam(name: string, value: number): void {
    if (name === 'level') this.out.setLevel(knob(value));
  }

  trigger(accent: boolean, accentAmount: number): void {
    if (!this.active && this.out.muted) return;
    const sounding = this.active;
    this.out.begin(sounding, accentGain(accent, accentAmount));
    this.n = 0;
    this.nextBurst = 0;
    this.burst = 0;
    this.tail = 0;
    this.env = 0;
    this.bp.clear();
    this.air.clear();
    this.active = true;
  }

  render(out: Float32Array, from: number, to: number): void {
    const o = this.out;
    const last = this.burstAt.length - 1;
    for (let i = from; i < to; i++) {
      if (this.nextBurst <= last && this.n === this.burstAt[this.nextBurst]) {
        this.burst = 1;
        if (this.nextBurst === last) this.tail = 0.55;
        this.nextBurst++;
      }
      this.n++;
      const target = this.burst + this.tail;
      this.env += (target - this.env) * this.smooth;
      this.burst = this.burst > ENV_FLOOR ? this.burst * this.burstMul : 0;
      this.tail = this.tail > ENV_FLOOR ? this.tail * this.tailMul : 0;

      const w = this.rng.noise() * this.nScale;
      this.bp.tick(w);
      this.air.tick(w);
      const y = softClip((this.bp.bp * 1.4 + this.air.hp * 0.25) * this.env * DRIVE);

      out[i] += o.out(y * NORM);
      if (this.nextBurst > last && this.env < ENV_FLOOR && this.tail === 0 && !o.busy) {
        this.stop();
        break;
      }
    }
  }

  private stop(): void {
    this.active = false;
    this.burst = 0;
    this.tail = 0;
    this.env = 0;
    this.out.stop();
  }

  reset(): void {
    this.stop();
    this.out.reset();
    this.rng.seed(SEED);
    this.bp.clear();
    this.air.clear();
  }
}
