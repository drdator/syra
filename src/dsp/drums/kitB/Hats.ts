import { expMap, Rng } from '../../util';
import { accentGain, crush, ENV_FLOOR, knob, noiseScale, OutStage, softClip, SquareBank, Svf, t60Mul } from './dsp';

/**
 * Kit B open + closed hi-hat pair. Both hats read one shared metallic source (so a choked open
 * hat and the closed hat that chokes it are the same "cymbal"), and each hat has its own
 * colouring filter, bit crusher, envelope and output stage.
 *
 * Source: six PolyBLEP squares at inharmonic frequencies (331..1187 Hz) plus white noise.
 * Per hat: band-pass (closed 9.5 kHz Q 1.1, open 8 kHz Q 0.9) -> 6-bit quantiser (the gritty
 * low-bit character of the classic sampled hats, applied to a steady signal so its noise floor
 * follows the envelope) -> 2-pole high-pass at 5 kHz to remove the quantiser's low-frequency
 * hash -> exponential envelope.
 *
 * Knobs:
 *  - decay (immediate): closed -60 dB in 30..200 ms, open 0.25..1.6 s.
 *  - level (immediate, smoothed).
 * Choke: triggering the closed hat switches a ringing open hat to a 25 ms (-60 dB) fade. The
 * envelope keeps running continuously, so the choke has no step.
 * Accent: louder via the kit accent gain only.
 */
const FREQS = [331, 467, 563, 719, 853, 1187];
const SEED = 0x4a7e900a;
/** Gain into the quantiser, chosen so the band-passed source peaks near full scale. */
const PRE = 3.2;
const CRUSH_STEPS = 32;
const NORM_OPEN = 0.7;
const NORM_CLOSED = 0.67;

class HatChain {
  active = false;
  readonly out: OutStage;
  readonly bp: Svf;
  readonly hp: Svf;
  env = 0;
  mul = 1;

  constructor(sampleRate: number, bpHz: number, bpQ: number) {
    this.out = new OutStage(sampleRate);
    this.bp = new Svf(sampleRate);
    this.bp.set(bpHz, bpQ);
    this.hp = new Svf(sampleRate);
    this.hp.set(5000, 0.707);
  }

  begin(accent: boolean, amount: number): void {
    this.out.begin(this.active, accentGain(accent, amount));
    this.bp.clear();
    this.hp.clear();
    this.env = 1;
    this.active = true;
  }

  /** One sample from the shared source `src`. */
  tick(src: number, norm: number): number {
    this.bp.tick(src);
    this.hp.tick(crush(this.bp.bp * PRE, CRUSH_STEPS));
    const y = this.out.out(softClip(this.hp.hp) * this.env * norm);
    this.env *= this.mul;
    if (this.env < ENV_FLOOR && !this.out.busy) this.stop();
    return y;
  }

  stop(): void {
    this.active = false;
    this.env = 0;
    this.out.stop();
  }
}

export class Hats {
  private readonly sr: number;
  private readonly bank: SquareBank;
  private readonly rng = new Rng(SEED);
  private readonly nScale: number;
  readonly open: HatChain;
  readonly closed: HatChain;
  private openDecay = 0.5;
  private closedDecay = 0.5;
  private choked = false;
  private readonly chokeMul: number;

  constructor(sampleRate: number) {
    this.sr = sampleRate;
    this.bank = new SquareBank(sampleRate, FREQS);
    this.nScale = noiseScale(sampleRate);
    this.open = new HatChain(sampleRate, 8000, 0.9);
    this.closed = new HatChain(sampleRate, 9500, 1.1);
    this.chokeMul = t60Mul(0.025, sampleRate);
    this.applyOpenDecay();
    this.applyClosedDecay();
  }

  get active(): boolean {
    return this.open.active || this.closed.active;
  }

  setParam(closed: boolean, name: string, value: number): void {
    const v = knob(value);
    const chain = closed ? this.closed : this.open;
    if (name === 'level') chain.out.setLevel(v);
    else if (name === 'decay') {
      if (closed) {
        this.closedDecay = v;
        this.applyClosedDecay();
      } else {
        this.openDecay = v;
        this.applyOpenDecay();
      }
    }
  }

  private applyOpenDecay(): void {
    // A choked open hat keeps its fast fade whatever the knob does.
    if (!this.choked) this.open.mul = t60Mul(expMap(this.openDecay, 0.25, 1.6), this.sr);
  }

  private applyClosedDecay(): void {
    this.closed.mul = t60Mul(expMap(this.closedDecay, 0.03, 0.2), this.sr);
  }

  private wake(): void {
    if (!this.active) {
      this.bank.restart();
    }
  }

  triggerOpen(accent: boolean, amount: number): void {
    if (!this.open.active && this.open.out.muted) return;
    this.wake();
    this.choked = false;
    this.applyOpenDecay();
    this.open.begin(accent, amount);
  }

  triggerClosed(accent: boolean, amount: number): void {
    // The choke applies even when the closed hat itself is muted.
    if (this.open.active) {
      this.choked = true;
      this.open.mul = this.chokeMul;
    }
    if (!this.closed.active && this.closed.out.muted) return;
    this.wake();
    this.closed.begin(accent, amount);
  }

  render(out: Float32Array, from: number, to: number): void {
    const open = this.open;
    const closed = this.closed;
    const ns = this.nScale;
    for (let i = from; i < to; i++) {
      const src = this.bank.tick() * (0.8 / 6) + this.rng.noise() * ns * 0.45;
      let y = 0;
      if (open.active) y += open.tick(src, NORM_OPEN);
      if (closed.active) y += closed.tick(src, NORM_CLOSED);
      out[i] += y;
      if (!open.active && !closed.active) break;
    }
  }

  reset(): void {
    this.open.stop();
    this.closed.stop();
    this.open.out.reset();
    this.closed.out.reset();
    this.choked = false;
    this.applyOpenDecay();
    this.rng.seed(SEED);
    this.bank.restart();
  }
}
