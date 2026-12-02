/**
 * cb: two band-limited square oscillators (540 Hz and 800 Hz) summed through a band-pass
 * (1 kHz, Q 0.9), with a two-stage decay: a sharp strike (8 ms time constant) on top of a
 * longer ring (110 ms time constant).
 */
import { ENV_OFF, Square, Svf, VoiceBase, tauCoef } from './dsp';

export const COWBELL_LOW_HZ = 540;
export const COWBELL_HIGH_HZ = 800;
const GAIN = 0.65;
const STRIKE = 0.6;

export class Cowbell extends VoiceBase {
  private readonly o1: Square;
  private readonly o2: Square;
  private readonly bp: Svf;
  private e1 = 0;
  private e2 = 0;
  private readonly e1K: number;
  private readonly e2K: number;
  private amp = 0;

  constructor(sr: number) {
    super(sr);
    this.o1 = new Square(COWBELL_LOW_HZ, sr);
    this.o2 = new Square(COWBELL_HIGH_HZ, sr);
    this.bp = new Svf(1000, 0.9, sr);
    this.e1K = tauCoef(0.008, sr);
    this.e2K = tauCoef(0.11, sr);
  }

  setParam(_name: string, _v: number): void {}

  protected start(): void {
    this.bp.clear();
    this.o1.reset(0);
    this.o2.reset(0);
    this.e1 = STRIKE;
    this.e2 = 1 - STRIKE;
    this.amp = GAIN * this.accGain;
  }

  protected clear(): void {
    this.bp.clear();
    this.e1 = this.e2 = 0;
  }

  render(out: Float32Array, from: number, to: number): void {
    const bp = this.bp;
    for (let i = from; i < to; i++) {
      bp.tick(0.5 * (this.o1.tick() + this.o2.tick()));
      const s = bp.bp * (this.e1 + this.e2) * this.amp;
      this.e1 *= this.e1K;
      this.e2 *= this.e2K;
      out[i] += this.post(s);
      if (this.e2 < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}
