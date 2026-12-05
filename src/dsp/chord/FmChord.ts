/**
 * FmChord: the FM engine of the chord synth.
 *
 * A voice is two identical FM stacks tuned a few cents apart (Detune), which is what makes a
 * held chord shimmer. A stack is a sine (the carrier, at the note) whose phase is pushed back and
 * forth by a second sine (the modulator, at Ratio times the note). How far it is pushed, the
 * index, decides how bright the tone is: no push is a pure sine, a lot is a buzz. A note starts
 * at the full index (FM) and falls towards a fifth of it (Decay), so it has a bright strike and
 * a mellow body, like an electric piano. Loudness is the gate envelope of ChordEngine.
 *
 *   out = amp(t) * 1/2 * sum over the two stacks of sin(2 pi (c + index(t) * sin(2 pi ratio c)))
 *
 * with c the stack's carrier phase in cycles. The modulator has no phase of its own: it is read
 * off the carrier's, so the two can never drift apart (a drifting pair hums at 0 Hz when the
 * ratio is 1). Every ratio is a multiple of 1/2, hence the carrier phase is kept over two cycles.
 *
 * A voice that is struck again while it rings keeps its phase and rises from the level it is at.
 *
 * What keeps it clean: the index follows its target through a short slew (strikes, the FM knob
 * and accents never step it), a change of Ratio waits per voice until the index has been pulled
 * down to nothing, and the index is capped per note so that the sidebands stay below Nyquist.
 */
import { CHORD_RATIOS } from '../../model/chords';
import type { ChordSynthParam } from '../../model/ids';
import { clamp01, smoothCoef } from '../util';
import {
  ATTACK,
  CHORD_VOICES,
  ChordEngine,
  IDLE,
  LN20,
  RELEASE,
  SILENCE,
  SUSTAIN,
  chordDecaySecondsFor,
  chordDetuneCentsFor,
  finite01,
} from './ChordEngine';

/** Index (radians of phase deviation) at FM = 1; the knob is squared, so half way is a quarter of it. */
const INDEX_MAX = 8;
/** Where the index settles while a note is held, as a share of where it started. */
const INDEX_FLOOR = 0.2;
/** Low notes are pushed a little further and high notes less, so a chord is evenly bright. */
const KEY_REF_HZ = 261.63;
const KEY_SCALE = 0.3;
const KEY_SCALE_MAX = 1.6;
const INDEX_SLEW_SECONDS = 0.0015;
/** Below this index (in cycles) a voice may change its ratio: the modulator then has no say. */
const RATIO_SWITCH_INDEX = 2e-4;
/** Sidebands reach about carrier + (index + 1) * modulator; keep that under this share of the sample rate. */
const BAND_LIMIT = 0.45;

/** An accented chord at Accent = 1 is pushed this much further (as a factor - 1). */
const ACCENT_INDEX = 0.6;

const TWO_PI = Math.PI * 2;

/** One cycle of a sine, with two guard entries so that interpolating at the very end stays inside. */
const TABLE_SIZE = 2048;
const SINE = new Float64Array(TABLE_SIZE + 2);
for (let i = 0; i < SINE.length; i++) SINE[i] = Math.sin((TWO_PI * i) / TABLE_SIZE);

/** FM knob (0..1) to the index a note starts at, in radians (before key scaling and accent). */
export function chordIndexFor(knob: number): number {
  const k = clamp01(knob);
  return INDEX_MAX * k * k;
}

export class FmChord extends ChordEngine {
  // --- params ----------------------------------------------------------------------------------
  private ratio: number = CHORD_RATIOS[1];
  /** Index at the strike, in cycles. */
  private index = 0;
  private decayMul = 0;
  private detune = 1;
  private readonly indexSlew: number;

  // --- voices ----------------------------------------------------------------------------------
  /** Carrier phase of each stack in cycles, kept in [0, 2). */
  private readonly phaseA = new Float64Array(CHORD_VOICES);
  private readonly phaseB = new Float64Array(CHORD_VOICES);
  private readonly incA = new Float64Array(CHORD_VOICES);
  private readonly incB = new Float64Array(CHORD_VOICES);
  /** The ratio a voice is playing; follows `ratio` when its index allows. */
  private readonly voiceRatio = new Float64Array(CHORD_VOICES).fill(CHORD_RATIOS[1]);
  /** Key scaling times accent: what a voice multiplies the index by. */
  private readonly push = new Float64Array(CHORD_VOICES);
  /** Highest index (cycles) that keeps a voice's sidebands in band. */
  private readonly cap = new Float64Array(CHORD_VOICES);
  /** The falling part of the index envelope, 1 at the strike towards 0. */
  private readonly fall = new Float64Array(CHORD_VOICES);
  /** The index in use (cycles), slewed. */
  private readonly cur = new Float64Array(CHORD_VOICES);

  constructor(sampleRate: number) {
    super(sampleRate);
    this.indexSlew = smoothCoef(INDEX_SLEW_SECONDS, sampleRate);
    this.setParam('fm', 0.35);
    this.setParam('decay', 0.45);
    this.setParam('attack', 0.1);
    this.setParam('release', 0.45);
    this.setParam('detune', 0.3);
  }

  setParam(name: ChordSynthParam, value: number): void {
    if (typeof value !== 'number') return;
    switch (name) {
      case 'ratio': {
        if (!Number.isFinite(value)) return;
        const i = Math.round(value);
        this.ratio = CHORD_RATIOS[i < 0 ? 0 : i >= CHORD_RATIOS.length ? CHORD_RATIOS.length - 1 : i];
        break;
      }
      case 'fm':
        this.index = chordIndexFor(finite01(value, 0)) / TWO_PI;
        break;
      case 'decay':
        this.decayMul = Math.exp(-LN20 / (chordDecaySecondsFor(finite01(value, 0.5)) * this.sr));
        break;
      case 'detune':
        this.detune = Math.pow(2, chordDetuneCentsFor(finite01(value, 0)) / 1200);
        for (let v = 0; v < CHORD_VOICES; v++) if (this.stage[v] !== IDLE) this.tune(v);
        break;
      default:
        this.setEnvelope(name, value);
    }
  }

  render(out: Float32Array, from: number, to: number): void {
    const T = SINE;
    const N = TABLE_SIZE;
    const slew = this.indexSlew;
    const want = this.ratio;
    const decay = this.decayMul;
    const attack = this.attackCoef;
    const rel = this.releaseMul;
    for (let v = 0; v < CHORD_VOICES; v++) {
      let stage = this.stage[v];
      if (stage === IDLE) continue;
      let amp = this.amp[v];
      const level = this.level[v];
      let pa = this.phaseA[v];
      let pb = this.phaseB[v];
      const da = this.incA[v];
      const db = this.incB[v];
      let ratio = this.voiceRatio[v];
      let fall = this.fall[v];
      let cur = this.cur[v];
      let cap = this.cap[v];
      const top = this.index * this.push[v];
      let i = from;
      for (; i < to; i++) {
        if (stage === ATTACK) {
          amp += (level - amp) * attack;
          const gap = level - amp;
          if (gap < 1e-3 * level && gap > -1e-3 * level) {
            amp = level;
            stage = SUSTAIN;
          }
        } else if (stage === RELEASE) {
          amp *= rel;
          if (amp < SILENCE) {
            amp = 0;
            stage = IDLE;
            break;
          }
        }

        fall *= decay;
        if (fall < 1e-9) fall = 0;
        let target = top * (INDEX_FLOOR + (1 - INDEX_FLOOR) * fall);
        if (ratio !== want) {
          // Pull the modulator out, swap its ratio while it has no say, let it back in.
          target = 0;
          if (cur < RATIO_SWITCH_INDEX) {
            ratio = want;
            cap = this.capFor(this.hz[v], ratio);
          }
        }
        if (target > cap) target = cap;
        cur += (target - cur) * slew;

        let x = ratio * pa;
        x = (x - (x | 0)) * N;
        let k = x | 0;
        let m = T[k] + (x - k) * (T[k + 1] - T[k]);
        x = pa + cur * m;
        x = (x - Math.floor(x)) * N;
        k = x | 0;
        let s = T[k] + (x - k) * (T[k + 1] - T[k]);

        x = ratio * pb;
        x = (x - (x | 0)) * N;
        k = x | 0;
        m = T[k] + (x - k) * (T[k + 1] - T[k]);
        x = pb + cur * m;
        x = (x - Math.floor(x)) * N;
        k = x | 0;
        s += T[k] + (x - k) * (T[k + 1] - T[k]);

        out[i] += amp * 0.5 * s;

        pa += da;
        if (pa >= 2) pa -= 2;
        pb += db;
        if (pb >= 2) pb -= 2;
      }
      this.stage[v] = stage;
      this.amp[v] = amp;
      this.phaseA[v] = pa;
      this.phaseB[v] = pb;
      this.voiceRatio[v] = ratio;
      this.fall[v] = fall;
      this.cur[v] = cur;
      this.cap[v] = cap;
      if (stage === IDLE) this.note[v] = -1;
    }
  }

  protected struck(v: number, fresh: boolean, accent: boolean): void {
    this.fall[v] = 1;
    const key = Math.pow(KEY_REF_HZ / this.hz[v], KEY_SCALE);
    this.push[v] = (key > KEY_SCALE_MAX ? KEY_SCALE_MAX : key) * (accent ? 1 + ACCENT_INDEX * this.accent : 1);
    if (fresh) {
      // From silence: start both stacks at zero, on the current ratio, with the index already up.
      this.phaseA[v] = 0;
      this.phaseB[v] = 0;
      this.voiceRatio[v] = this.ratio;
    }
    this.tune(v);
    if (fresh) {
      const top = this.index * this.push[v];
      this.cur[v] = top > this.cap[v] ? this.cap[v] : top;
    }
  }

  protected cleared(): void {
    this.cur.fill(0);
    this.fall.fill(0);
    this.phaseA.fill(0);
    this.phaseB.fill(0);
  }

  /** Phase increments and index cap of a voice, from its note, the detune and its ratio. */
  private tune(v: number): void {
    const cycles = this.hz[v] / this.sr;
    this.incA[v] = cycles * this.detune;
    this.incB[v] = cycles / this.detune;
    this.cap[v] = this.capFor(this.hz[v], this.voiceRatio[v]);
  }

  private capFor(hz: number, ratio: number): number {
    const radians = (BAND_LIMIT * this.sr - hz) / (hz * ratio * this.detune) - 1;
    return radians > 0 ? radians / TWO_PI : 0;
  }
}
