import { expMap, Rng } from '../../util';
import { accentGain, crush, DampedSine, ENV_FLOOR, knob, noiseScale, OutStage, softClip, SquareBank, Svf, t60Mul } from './dsp';

/**
 * Kit B crash and ride. Both are built from a bank of six PolyBLEP squares, a band-pass, a
 * 6-bit quantiser and a high-pass, like the hats, but tuned and enveloped differently:
 *
 * Crash: a dense wash. Three ring-modulated square pairs (sum and difference tones everywhere)
 * plus the plain squares and plenty of noise, a wide band-pass (6.5 kHz, Q 0.6), and a two-part
 * envelope: a bright 300 ms splash on top of a long wash (-60 dB in about 2.4 s).
 *
 * Ride: more tonal and "pingy". Plain squares at a narrower, higher set, a more resonant
 * band-pass (4.6 kHz, Q 2.2), little noise, plus three bell partials (damped sines around
 * 2.5..5.6 kHz) that give the stick ping, and a long envelope (about 3 s).
 *
 * Knobs:
 *  - tune (next trigger): scales every oscillator, filter and partial frequency by 0.8..1.25
 *         (-3.9..+3.9 semitones), and shortens the wash a little as it goes up.
 *  - level (immediate, smoothed).
 * Accent: louder via the kit accent gain only.
 */
const CRUSH_STEPS = 32;

const CRASH_FREQS = [227, 341, 479, 593, 827, 1151];
const CRASH_SEED = 0x0c7a5008;
const CRASH_NORM = 0.66;
const CRASH_PRE = 2.4;
const CRASH_DRIVE = 1.6;

export class Crash {
  active = false;
  readonly out: OutStage;

  private tune = 0.5;
  private readonly sr: number;
  private readonly bank: SquareBank;
  private readonly rng = new Rng(CRASH_SEED);
  private readonly nScale: number;
  private readonly bp: Svf;
  private readonly hp: Svf;
  private readonly fastMul: number;
  private slowMul = 1;
  private fast = 0;
  private slow = 0;

  constructor(sampleRate: number) {
    this.sr = sampleRate;
    this.out = new OutStage(sampleRate);
    this.bank = new SquareBank(sampleRate, CRASH_FREQS);
    this.nScale = noiseScale(sampleRate);
    this.bp = new Svf(sampleRate);
    this.hp = new Svf(sampleRate);
    this.hp.set(3500, 0.707);
    this.fastMul = t60Mul(0.3, sampleRate);
  }

  setParam(name: string, value: number): void {
    const v = knob(value);
    if (name === 'level') this.out.setLevel(v);
    else if (name === 'tune') this.tune = v;
  }

  trigger(accent: boolean, accentAmount: number): void {
    if (!this.active && this.out.muted) return;
    this.out.begin(this.active, accentGain(accent, accentAmount));
    const r = expMap(this.tune, 0.8, 1.25);
    this.bank.setRatio(r);
    this.bank.restart();
    this.bp.set(6500 * r, 0.6);
    this.bp.clear();
    this.hp.clear();
    this.slowMul = t60Mul(2.4 / Math.sqrt(r), this.sr);
    this.fast = 0.6;
    this.slow = 0.4;
    this.active = true;
  }

  render(out: Float32Array, from: number, to: number): void {
    const o = this.out;
    const v = this.bank.v;
    const ns = this.nScale;
    for (let i = from; i < to; i++) {
      const sum = this.bank.tick();
      const ring = v[0] * v[3] + v[1] * v[4] + v[2] * v[5];
      const src = ring * 0.2 + sum * 0.07 + this.rng.noise() * ns * 0.55;
      this.bp.tick(src);
      this.hp.tick(crush(this.bp.bp * CRASH_PRE, CRUSH_STEPS));
      const env = this.fast + this.slow;
      this.fast = this.fast > ENV_FLOOR ? this.fast * this.fastMul : 0;
      this.slow *= this.slowMul;
      out[i] += o.out(softClip(this.hp.hp * CRASH_DRIVE) * env * CRASH_NORM);
      if (this.slow < ENV_FLOOR && !o.busy) {
        this.stop();
        break;
      }
    }
  }

  private stop(): void {
    this.active = false;
    this.fast = 0;
    this.slow = 0;
    this.out.stop();
  }

  reset(): void {
    this.stop();
    this.out.reset();
    this.rng.seed(CRASH_SEED);
    this.bp.clear();
    this.hp.clear();
  }
}

const RIDE_FREQS = [389, 512, 653, 761, 947, 1231];
const RIDE_PINGS = [
  { hz: 2530, t60: 1.1, amp: 0.12 },
  { hz: 3790, t60: 0.8, amp: 0.1 },
  { hz: 5610, t60: 0.5, amp: 0.07 },
] as const;
const RIDE_SEED = 0x41de0009;
const RIDE_NORM = 0.68;
const RIDE_PRE = 2.0;
const RIDE_DRIVE = 1.2;

export class Ride {
  active = false;
  readonly out: OutStage;

  private tune = 0.5;
  private readonly sr: number;
  private readonly bank: SquareBank;
  private readonly rng = new Rng(RIDE_SEED);
  private readonly nScale: number;
  private readonly bp: Svf;
  private readonly hp: Svf;
  private readonly ping0: DampedSine;
  private readonly ping1: DampedSine;
  private readonly ping2: DampedSine;
  private readonly fastMul: number;
  private slowMul = 1;
  private fast = 0;
  private slow = 0;

  constructor(sampleRate: number) {
    this.sr = sampleRate;
    this.out = new OutStage(sampleRate);
    this.bank = new SquareBank(sampleRate, RIDE_FREQS);
    this.nScale = noiseScale(sampleRate);
    this.bp = new Svf(sampleRate);
    this.hp = new Svf(sampleRate);
    this.hp.set(2500, 0.707);
    this.ping0 = new DampedSine(sampleRate);
    this.ping1 = new DampedSine(sampleRate);
    this.ping2 = new DampedSine(sampleRate);
    this.fastMul = t60Mul(0.15, sampleRate);
  }

  setParam(name: string, value: number): void {
    const v = knob(value);
    if (name === 'level') this.out.setLevel(v);
    else if (name === 'tune') this.tune = v;
  }

  trigger(accent: boolean, accentAmount: number): void {
    if (!this.active && this.out.muted) return;
    this.out.begin(this.active, accentGain(accent, accentAmount));
    const r = expMap(this.tune, 0.8, 1.25);
    this.bank.setRatio(r);
    this.bank.restart();
    this.bp.set(4600 * r, 2.2);
    this.bp.clear();
    this.hp.clear();
    this.ping0.start(RIDE_PINGS[0].hz * r, RIDE_PINGS[0].t60, RIDE_PINGS[0].amp, 0);
    this.ping1.start(RIDE_PINGS[1].hz * r, RIDE_PINGS[1].t60, RIDE_PINGS[1].amp, 0);
    this.ping2.start(RIDE_PINGS[2].hz * r, RIDE_PINGS[2].t60, RIDE_PINGS[2].amp, 0);
    this.slowMul = t60Mul(3.0 / Math.sqrt(r), this.sr);
    this.fast = 0.45;
    this.slow = 0.55;
    this.active = true;
  }

  render(out: Float32Array, from: number, to: number): void {
    const o = this.out;
    const ns = this.nScale;
    for (let i = from; i < to; i++) {
      const src = this.bank.tick() * (1 / 6) + this.rng.noise() * ns * 0.12;
      this.bp.tick(src);
      this.hp.tick(crush(this.bp.bp * RIDE_PRE, CRUSH_STEPS));
      const env = this.fast + this.slow;
      this.fast = this.fast > ENV_FLOOR ? this.fast * this.fastMul : 0;
      this.slow *= this.slowMul;
      const ping = this.ping0.tick() + this.ping1.tick() + this.ping2.tick();
      out[i] += o.out((softClip(this.hp.hp * RIDE_DRIVE) * env + ping) * RIDE_NORM);
      if (this.slow < ENV_FLOOR && !o.busy) {
        this.stop();
        break;
      }
    }
  }

  private stop(): void {
    this.active = false;
    this.fast = 0;
    this.slow = 0;
    this.ping0.stop();
    this.ping1.stop();
    this.ping2.stop();
    this.out.stop();
  }

  reset(): void {
    this.stop();
    this.out.reset();
    this.rng.seed(RIDE_SEED);
    this.bp.clear();
    this.hp.clear();
  }
}
