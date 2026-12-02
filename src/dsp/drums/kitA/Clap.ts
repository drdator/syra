/**
 * cp: hand clap. White noise through a band-pass at 1 kHz (Q 2.2), gated by four fast
 * sawtooth-shaped bursts 10 ms apart (each jumps up and decays with a 2.6 ms time constant), and
 * a separate, wider band-passed noise tail (1.1 kHz, Q 1.4) that starts with the last burst and
 * decays with a 65 ms time constant: the "room" of the clap.
 */
import { Rng } from '../../util';
import { ENV_OFF, Svf, VoiceBase, noiseScale, tauCoef } from './dsp';

export const CLAP_HZ = 1000;
const BURSTS = 4;
const BURST_GAP_S = 0.01;
const GAIN = 1.42;
const TAIL_LEVEL = 0.55;
const SEED = 0xc1a9;

export class Clap extends VoiceBase {
  private readonly rng = new Rng(SEED);
  private readonly bp: Svf;
  private readonly tailBp: Svf;
  private readonly gap: number;
  private n = 0;
  private bursts = 0;
  private eb = 0;
  private et = 0;
  private readonly ebK: number;
  private readonly etK: number;
  private amp = 0;
  private readonly nScale: number;

  constructor(sr: number) {
    super(sr);
    this.bp = new Svf(CLAP_HZ, 2.2, sr);
    this.tailBp = new Svf(1100, 1.4, sr);
    this.gap = Math.round(BURST_GAP_S * sr);
    this.ebK = tauCoef(0.0026, sr);
    this.etK = tauCoef(0.065, sr);
    this.nScale = noiseScale(sr);
  }

  setParam(_name: string, _v: number): void {}

  protected start(): void {
    this.bp.clear();
    this.tailBp.clear();
    this.n = 0;
    this.bursts = 0;
    this.eb = 0;
    this.et = 0;
    this.amp = GAIN * this.accGain * this.nScale;
  }

  protected clear(): void {
    this.rng.seed(SEED);
    this.bp.clear();
    this.tailBp.clear();
    this.eb = this.et = 0;
    this.bursts = BURSTS;
  }

  render(out: Float32Array, from: number, to: number): void {
    const bp = this.bp;
    const tbp = this.tailBp;
    for (let i = from; i < to; i++) {
      if (this.bursts < BURSTS && this.n === this.bursts * this.gap) {
        this.eb = 1;
        if (++this.bursts === BURSTS) this.et = TAIL_LEVEL;
      }
      this.n++;
      const x = this.rng.noise();
      bp.tick(x);
      tbp.tick(x);
      const s = (bp.bp * this.eb + tbp.bp * this.et) * this.amp;
      this.eb *= this.ebK;
      this.et *= this.etK;
      out[i] += this.post(s);
      if (this.bursts === BURSTS && this.et < ENV_OFF && this.eb < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}
