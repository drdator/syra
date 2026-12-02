/**
 * The metallic family (cy, oh, ch) shares one source, as in the classic circuit design:
 * six band-limited square oscillators at inharmonic frequencies, summed. The sum is so dense in
 * partials above a few kHz that, once band-filtered, it reads as metallic noise.
 *
 *  - MetalBank: the six oscillators, summed and low-passed at 15 kHz (2-pole). The low-pass keeps
 *               the spectrum the same at every sample rate: at 96 kHz the squares' harmonics would
 *               otherwise add inaudible 20..40 kHz energy and change the level. The kit runs the
 *               bank only while a metal voice sounds.
 *  - HatPath:   band-pass 8.8 kHz + high-pass 6.2 kHz, shared by oh and ch (each has its own VCA
 *               envelope, so ch can choke oh without touching the signal path).
 *  - CymbalPath: steep high-pass, then a mid band (3..8 kHz body) and a high band (air) for cy.
 *
 * Shared-stage determinism and continuity: all shared stages run together, whenever any metal
 * voice is active, and are reset together when a metal voice is triggered while all three are
 * idle. So their state at every audible sample is independent of how `process` was chunked, and a
 * voice that starts while another metal voice sounds opens its envelope on a filter output that is
 * already settled (filters started from rest on a running input would spike).
 */
import { expMap, lerp } from '../../util';
import { ENV_OFF, Square, Svf, VoiceBase, t60Coef, tauCoef } from './dsp';

export const METAL_HZ = [227, 319, 371, 467, 563, 811] as const;

/** Longest block the shared stages render at once (the kit's internal chunk). */
export const CHUNK_MAX = 128;

export class MetalBank {
  private readonly osc: Square[];
  private readonly lp: Svf;
  /** Fixed, different start phases so the six edges never coincide on the first sample. */
  private static readonly PHASES = [0, 0.13, 0.29, 0.41, 0.57, 0.83];

  constructor(sr: number) {
    this.osc = METAL_HZ.map((f) => new Square(f, sr));
    this.lp = new Svf(15000, 0.7, sr);
    this.reset();
  }

  reset(): void {
    for (let k = 0; k < 6; k++) this.osc[k].reset(MetalBank.PHASES[k]);
    this.lp.clear();
  }

  /** Write n samples to buf[0..n). */
  render(buf: Float32Array, n: number): void {
    // Indexed access, not destructuring: array destructuring goes through the iterator protocol,
    // which can allocate on the audio thread.
    const osc = this.osc;
    const a = osc[0];
    const b = osc[1];
    const c = osc[2];
    const d = osc[3];
    const e = osc[4];
    const f = osc[5];
    const lp = this.lp;
    for (let i = 0; i < n; i++) {
      lp.tick((a.tick() + b.tick() + c.tick() + d.tick() + e.tick() + f.tick()) * (1 / 6));
      buf[i] = lp.lp;
    }
  }
}

export class HatPath {
  private readonly bp: Svf;
  private readonly hp: Svf;

  constructor(sr: number) {
    this.bp = new Svf(8800, 1.0, sr);
    this.hp = new Svf(6200, 0.7, sr);
  }

  reset(): void {
    this.bp.clear();
    this.hp.clear();
  }

  /** Filter src[0..n) into dst[0..n). */
  render(src: Float32Array, dst: Float32Array, n: number): void {
    const bp = this.bp;
    const hp = this.hp;
    for (let i = 0; i < n; i++) {
      bp.tick(src[i]);
      hp.tick(bp.bp);
      dst[i] = hp.hp;
    }
  }
}

const CY_GAIN = 3.7;
const CY_HP_HZ = 3400;
const CY_MID_HZ = 4800;
const CY_MID_Q = 0.9;
const CY_HIGH_HZ = 8000;
/** The mid band is louder than the high band for the same input; this evens them out. */
const CY_MID_NORM = 0.4;
const CY_X0 = 0.2;
const CY_X1 = 0.85;

/**
 * The cymbal's filters, run as a shared stage (like HatPath) whenever the metal bank runs, so their
 * input never jumps: a cymbal hit that starts while the bank is already running for the hats only
 * opens its envelopes on an already-settled signal.
 *
 * The squares' fundamentals and low harmonics (227 Hz .. ~2.5 kHz) are discrete steady tones, far
 * louder than the dense upper partials; heard through a gentle filter they read as an organ chord.
 * So the bank first goes through a 4th-order Butterworth high-pass at 3.4 kHz (24 dB/octave:
 * the 300 Hz..1 kHz region ends up ~55 dB below the total), then splits into
 *  - mid:  band-pass 4.8 kHz, Q 0.9 (the body, 3..8 kHz)
 *  - high: high-pass 8 kHz (the air)
 */
export class CymbalPath {
  readonly mid = new Float32Array(CHUNK_MAX);
  readonly high = new Float32Array(CHUNK_MAX);
  private readonly hp1: Svf;
  private readonly hp2: Svf;
  private readonly bp: Svf;
  private readonly hp: Svf;

  constructor(sr: number) {
    this.hp1 = new Svf(CY_HP_HZ, 0.541, sr);
    this.hp2 = new Svf(CY_HP_HZ, 1.307, sr);
    this.bp = new Svf(CY_MID_HZ, CY_MID_Q, sr);
    this.hp = new Svf(CY_HIGH_HZ, 0.7, sr);
  }

  reset(): void {
    this.hp1.clear();
    this.hp2.clear();
    this.bp.clear();
    this.hp.clear();
  }

  /** Filter src[0..n) into mid[0..n) and high[0..n). n <= CHUNK_MAX. */
  render(src: Float32Array, n: number): void {
    const hp1 = this.hp1;
    const hp2 = this.hp2;
    const bp = this.bp;
    const hp = this.hp;
    const mid = this.mid;
    const high = this.high;
    for (let i = 0; i < n; i++) {
      hp1.tick(src[i]);
      hp2.tick(hp1.hp);
      const x = hp2.hp;
      bp.tick(x);
      hp.tick(x);
      mid[i] = bp.bp;
      high[i] = hp.hp;
    }
  }
}

/**
 * cy. Envelopes on the two CymbalPath bands: the mid band rings for the full decay, the high band
 * for 55 % of it plus a short (12 ms) bright strike.
 * Knobs: tone (latched at trigger) crossfades mid -> high with equal power (high-band share 0.2 at
 * tone 0 .. 0.85 at tone 1), with a level correction so the peak stays roughly constant;
 * decay (immediate) sets the mid band T60 from 0.5 s to 3.5 s.
 */
export class Cymbal extends VoiceBase {
  private tone = 0.5;
  private readonly path: CymbalPath;
  private eA = 0;
  private eB = 0;
  private eC = 0;
  private eAK = 0;
  private eBK = 0;
  private readonly eCK: number;
  private gA = 0;
  private gB = 0;

  constructor(sr: number, path: CymbalPath) {
    super(sr);
    this.path = path;
    this.eCK = tauCoef(0.012, sr);
    this.setDecay(0.5);
  }

  private setDecay(v: number): void {
    const t = expMap(v, 0.5, 3.5);
    this.eAK = t60Coef(t, this.sr);
    this.eBK = t60Coef(0.55 * t, this.sr);
  }

  setParam(name: string, v: number): void {
    if (name === 'tone') this.tone = v;
    else if (name === 'decay') this.setDecay(v);
  }

  protected start(): void {
    const amp = CY_GAIN * this.accGain * cyToneComp(this.tone);
    this.eA = this.eB = this.eC = 1;
    const x = lerp(CY_X0, CY_X1, this.tone);
    this.gA = Math.sqrt(1 - x) * CY_MID_NORM * amp;
    this.gB = Math.sqrt(x) * amp;
  }

  protected clear(): void {
    this.eA = this.eB = this.eC = 0;
  }

  /** `srcOff` is the chunk start; the band signals come from the shared CymbalPath. */
  render(out: Float32Array, from: number, to: number, _src: Float32Array, srcOff: number): void {
    const mid = this.path.mid;
    const high = this.path.high;
    for (let i = from; i < to; i++) {
      const j = i - srcOff;
      const s = mid[j] * this.eA * this.gA + high[j] * (this.eB + 0.8 * this.eC) * this.gB;
      this.eA *= this.eAK;
      this.eB *= this.eBK;
      this.eC *= this.eCK;
      out[i] += this.post(s);
      if (this.eA < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}

/**
 * Level correction over the tone knob. The high band is spikier than the mid band, so the peak
 * of an uncorrected hit grows about linearly with tone (measured: 0.331 + 0.395 * tone, i.e.
 * 7 dB from tone 0 to 1) while its RMS grows only ~3 dB. Correcting 85 % of the peak change (in dB)
 * keeps the peak within ~1.5 dB of the default and the RMS within ~3.5 dB.
 */
function cyToneComp(tone: number): number {
  return Math.pow((0.331 + 0.395 * 0.5) / (0.331 + 0.395 * tone), 0.85);
}

const OH_GAIN = 3.37;
const CH_GAIN = 5.55;

/**
 * oh. decay (immediate) sets T60 from 0.15 s to 1.1 s. `choke()` (called when ch is triggered)
 * switches the envelope to a 4 ms time constant: a fast fade with no discontinuity.
 */
export class OpenHat extends VoiceBase {
  private env = 0;
  private envK = 0;
  private readonly chokeK: number;
  private choked = false;
  private amp = 0;

  constructor(sr: number) {
    super(sr);
    this.chokeK = tauCoef(0.004, sr);
    this.setDecay(0.5);
  }

  private setDecay(v: number): void {
    this.envK = t60Coef(expMap(v, 0.15, 1.1), this.sr);
  }

  setParam(name: string, v: number): void {
    if (name === 'decay') this.setDecay(v);
  }

  choke(): void {
    if (this.active) this.choked = true;
  }

  protected start(): void {
    this.env = 1;
    this.choked = false;
    this.amp = OH_GAIN * this.accGain;
  }

  protected clear(): void {
    this.env = 0;
    this.choked = false;
  }

  render(out: Float32Array, from: number, to: number, src: Float32Array, srcOff: number): void {
    const k = this.choked ? this.chokeK : this.envK;
    for (let i = from; i < to; i++) {
      out[i] += this.post(src[i - srcOff] * this.env * this.amp);
      this.env *= k;
      if (this.env < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}

/** ch: the hat path with a short (T60 60 ms) envelope. */
export class ClosedHat extends VoiceBase {
  private env = 0;
  private readonly envK: number;
  private amp = 0;

  constructor(sr: number) {
    super(sr);
    this.envK = t60Coef(0.06, sr);
  }

  setParam(_name: string, _v: number): void {}

  protected start(): void {
    this.env = 1;
    this.amp = CH_GAIN * this.accGain;
  }

  protected clear(): void {
    this.env = 0;
  }

  render(out: Float32Array, from: number, to: number, src: Float32Array, srcOff: number): void {
    for (let i = from; i < to; i++) {
      out[i] += this.post(src[i - srcOff] * this.env * this.amp);
      this.env *= this.envK;
      if (this.env < ENV_OFF && this.settled) {
        this.stop();
        return;
      }
    }
  }
}
