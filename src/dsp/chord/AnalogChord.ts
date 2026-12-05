/**
 * AnalogChord: the analog engine of the chord synth.
 *
 * A voice is a pair of oscillators tuned a few cents apart (Detune), for some waves with a third
 * that is not detuned (the selector: see CHORD_WAVES), into a low-pass filter of its own. The
 * filter is what shapes a note: when the note is struck it is open ENV_OCTAVES above where the
 * Cutoff knob puts it, and it closes down to the knob at the pace of Decay. So a note has a
 * bright strike and a mellow body, as in the FM engine: short, that is a stab; long and with a
 * slow Attack, a pad. With Cutoff all the way up the filter stays open. Loudness is the gate
 * envelope of ChordEngine.
 *
 * Oscillators: sawtooth tables with as many harmonics as fit below BAND_LIMIT at the oscillator's
 * pitch (sawTables.ts), so nothing folds back. A pulse is a sawtooth minus itself a part of a
 * cycle later; for PWM that part drifts, each voice at its own pace.
 *
 * Filter: four one-pole low-passes in a row with feedback from the last to the first (a ladder,
 * 24 dB per octave), linear, solved without a delay in the loop (trapezoidal integration,
 * Zavalishin's TPT form), so it is stable however fast the cutoff moves. The resonance is fixed
 * and mild: a firm knee with a peak of 2 dB, no whistle. The cutoff follows the keyboard half
 * way (KEY_TRACK), so high notes are neither dull nor shrill next to low ones.
 *
 *   cutoff = knob * 2^(KEY_TRACK * octaves above middle C + depth * fall(t))
 *
 * with fall going from 1 at the strike to 0, and depth = ENV_OCTAVES, more on an accent.
 *
 * What keeps it clean: the filter's coefficient is worked out every PERIOD and glides in between,
 * and the cutoff reaches it through a short slew (a strike on a ringing voice, the Cutoff knob
 * and accents never step it); a change of wave waits per voice until the oscillators have been
 * faded out, and fades them back in.
 */
import { CHORD_WAVES } from '../../model/chords';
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
import { SAW_SIZE, sawTable } from './sawTables';

/** Where the filter settles: Cutoff = 0 and 1, for a note at middle C. */
const CUT_LOW_HZ = 50;
const CUT_HIGH_HZ = 20000;
/** The filter itself never goes below or above these (and not above BAND_LIMIT of the sample rate). */
const CUT_MIN_HZ = 20;
const CUT_MAX_HZ = 20000;
/** How far above the knob the filter is at the strike, and how much further on an accent at Accent = 1. */
const ENV_OCTAVES = 3;
const ACCENT_OCTAVES = 1.5;
/** Share of a note's distance from middle C that its cutoff moves along. */
const KEY_TRACK = 0.5;
const KEY_REF_HZ = 261.63;
/**
 * Feedback of the ladder (it would whistle at 4). At 1 the response rises to 2.3 dB over the
 * passband at 0.6 of the cutoff and is 3.5 dB down at the cutoff itself.
 */
const RESONANCE = 1;
/** How often the filter's coefficient is worked out. */
const PERIOD_SECONDS = 1 / 3000;
const CUT_SLEW_SECONDS = 0.0015;
/** The fade of the oscillators around a change of wave, and how far down they are when it is made. */
const WAVE_FADE_SECONDS = 0.001;
const WAVE_SWAP_LEVEL = 2e-3;
/** Harmonics are kept under this share of the sample rate. */
const BAND_LIMIT = 0.45;
/** PWM: how fast the widths drift, for the middle voice; the others are up to a third off. */
const DRIFT_HZ = 0.45;
const DRIFT_SPREAD = 0.35;

interface Wave {
  /** The pair: 0 = sawtooth, 1 = pulse. */
  pulse: number;
  /** The pulse: how much of the cycle it is up. */
  width: number;
  /** PWM: how far the widths of the pair drift to either side of `width`, one up while the other is down. */
  drift: number;
  /** Level of each oscillator of the pair. */
  gain: number;
  /** The third oscillator: its pitch as a multiple of the note's (0 = there is none). */
  extra: number;
  /** The third oscillator: 0 = sawtooth, 1 = square. */
  extraPulse: number;
  extraGain: number;
}

/**
 * In CHORD_WAVES order. The gains make every wave about as strong as two saws at a half each
 * (the sum of the squares of what sounds, a saw counting 1/3, a pulse 4 * width * (1 - width)).
 * The narrow pulse is kept 1.5 dB under that: it is all peak, and would be the one to clip.
 */
const WAVES: readonly Wave[] = [
  { pulse: 0, width: 0, drift: 0, gain: 0.44, extra: 0.5, extraPulse: 1, extraGain: 0.19 }, // Sub
  { pulse: 0, width: 0, drift: 0, gain: 0.5, extra: 0, extraPulse: 0, extraGain: 0 }, // Saw
  { pulse: 1, width: 0.5, drift: 0, gain: 0.29, extra: 0, extraPulse: 0, extraGain: 0 }, // Square
  { pulse: 1, width: 0.25, drift: 0, gain: 0.28, extra: 0, extraPulse: 0, extraGain: 0 }, // Pulse
  { pulse: 1, width: 0.5, drift: 0.3, gain: 0.31, extra: 0, extraPulse: 0, extraGain: 0 }, // PWM
  { pulse: 0, width: 0, drift: 0, gain: 0.42, extra: 1, extraPulse: 1, extraGain: 0.22 }, // Mix
  { pulse: 0, width: 0, drift: 0, gain: 0.44, extra: 2, extraPulse: 0, extraGain: 0.34 }, // Octave
  { pulse: 0, width: 0, drift: 0, gain: 0.44, extra: 1.5, extraPulse: 0, extraGain: 0.34 }, // Fifth
];
if (WAVES.length !== CHORD_WAVES.length) throw new Error('AnalogChord: one wave per name in CHORD_WAVES');

const CUT_LOW_OCT = Math.log2(CUT_LOW_HZ);
const CUT_SPAN_OCT = Math.log2(CUT_HIGH_HZ / CUT_LOW_HZ);

/** Cutoff knob (0..1) to where the filter settles for a note at middle C, in Hz. */
export function chordCutoffHzFor(knob: number): number {
  return CUT_LOW_HZ * Math.pow(CUT_HIGH_HZ / CUT_LOW_HZ, clamp01(knob));
}

/** How far above the Cutoff knob the filter is when a note is struck, in octaves. */
export function chordEnvOctavesFor(accented: boolean, accentKnob: number): number {
  return ENV_OCTAVES + (accented ? ACCENT_OCTAVES * clamp01(accentKnob) : 0);
}

export class AnalogChord extends ChordEngine {
  // --- params ----------------------------------------------------------------------------------
  private wave = 1;
  /** Where the filter settles for a note at middle C, in octaves above 1 Hz. */
  private baseOct = CUT_LOW_OCT;
  /** What `fall` is multiplied by every period. */
  private decayMul = 0;
  private detune = 1;
  /** Samples between two looks at the cutoff. */
  private readonly period: number;
  private readonly cutSlew: number;
  private readonly fade: number;
  private readonly cutMax: number;

  // --- voices ----------------------------------------------------------------------------------
  /** Phases in cycles, in [0, 1): the pair and the third oscillator. */
  private readonly phaseA = new Float64Array(CHORD_VOICES);
  private readonly phaseB = new Float64Array(CHORD_VOICES);
  private readonly phaseC = new Float64Array(CHORD_VOICES);
  private readonly incA = new Float64Array(CHORD_VOICES);
  private readonly incB = new Float64Array(CHORD_VOICES);
  private readonly incC = new Float64Array(CHORD_VOICES);
  private readonly tabA: Float32Array[] = [];
  private readonly tabB: Float32Array[] = [];
  private readonly tabC: Float32Array[] = [];
  /** The wave a voice is playing; follows `wave` when its oscillators have been faded out. */
  private readonly voiceWave = new Uint8Array(CHORD_VOICES).fill(1);
  /** Level of the oscillators: 1, but down and up again around a change of wave. */
  private readonly osc = new Float64Array(CHORD_VOICES);
  /** PWM: where a voice is in the drift of its widths, in cycles, and how fast it goes. */
  private readonly drift = new Float64Array(CHORD_VOICES);
  private readonly driftInc = new Float64Array(CHORD_VOICES);
  /** The filter: the state of its four stages, its coefficient and what that grows by per sample. */
  private readonly s1 = new Float64Array(CHORD_VOICES);
  private readonly s2 = new Float64Array(CHORD_VOICES);
  private readonly s3 = new Float64Array(CHORD_VOICES);
  private readonly s4 = new Float64Array(CHORD_VOICES);
  private readonly coef = new Float64Array(CHORD_VOICES);
  private readonly coefStep = new Float64Array(CHORD_VOICES);
  /** Samples until the cutoff is looked at again. */
  private readonly wait = new Int32Array(CHORD_VOICES);
  /** The cutoff in use, in octaves above 1 Hz, slewed. */
  private readonly cut = new Float64Array(CHORD_VOICES);
  /** What a voice adds to the knob: for its place on the keyboard, and at the strike (octaves). */
  private readonly key = new Float64Array(CHORD_VOICES);
  private readonly depth = new Float64Array(CHORD_VOICES);
  /** The falling part of the filter envelope, 1 at the strike towards 0. */
  private readonly fall = new Float64Array(CHORD_VOICES);

  constructor(sampleRate: number) {
    super(sampleRate);
    this.period = Math.max(1, Math.round(PERIOD_SECONDS * sampleRate));
    this.cutSlew = smoothCoef(CUT_SLEW_SECONDS, sampleRate / this.period);
    this.fade = smoothCoef(WAVE_FADE_SECONDS, sampleRate);
    this.cutMax = Math.min(CUT_MAX_HZ, BAND_LIMIT * sampleRate);
    const silent = sawTable(0);
    for (let v = 0; v < CHORD_VOICES; v++) {
      this.tabA.push(silent);
      this.tabB.push(silent);
      this.tabC.push(silent);
      this.driftInc[v] = (DRIFT_HZ * (1 + DRIFT_SPREAD * ((2 * v) / (CHORD_VOICES - 1) - 1))) / sampleRate;
    }
    this.cleared();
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
        this.wave = i < 0 ? 0 : i >= WAVES.length ? WAVES.length - 1 : i;
        break;
      }
      case 'fm':
        this.baseOct = CUT_LOW_OCT + CUT_SPAN_OCT * finite01(value, 0);
        break;
      case 'decay':
        this.decayMul = Math.exp((-LN20 * this.period) / (chordDecaySecondsFor(finite01(value, 0.5)) * this.sr));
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
    const N = SAW_SIZE;
    const period = this.period;
    const want = this.wave;
    const base = this.baseOct;
    const decay = this.decayMul;
    const cutSlew = this.cutSlew;
    const fade = this.fade;
    const attack = this.attackCoef;
    const rel = this.releaseMul;
    // The feedback takes 1 / (1 + RESONANCE) off the passband: put it back.
    const drive = 1 + RESONANCE;
    for (let v = 0; v < CHORD_VOICES; v++) {
      let stage = this.stage[v];
      if (stage === IDLE) continue;
      let amp = this.amp[v];
      const level = this.level[v];
      let pa = this.phaseA[v];
      let pb = this.phaseB[v];
      let pc = this.phaseC[v];
      let osc = this.osc[v];
      let lfo = this.drift[v];
      const lfoInc = this.driftInc[v];
      let s1 = this.s1[v];
      let s2 = this.s2[v];
      let s3 = this.s3[v];
      let s4 = this.s4[v];
      let G = this.coef[v];
      let dG = this.coefStep[v];
      let wait = this.wait[v];
      let cut = this.cut[v];
      let fall = this.fall[v];
      const open = base + this.key[v];
      const depth = this.depth[v];

      // What the voice's wave decides; read again when the wave is swapped.
      let playing = this.voiceWave[v];
      let w = WAVES[playing];
      let pulse = w.pulse;
      let wa = w.width;
      let wb = w.width;
      let gain = w.gain;
      let extraGain = w.extraGain;
      let TA = this.tabA[v];
      let TB = this.tabB[v];
      let TC = this.tabC[v];
      let da = this.incA[v];
      let db = this.incB[v];
      let dc = this.incC[v];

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

        if (wait === 0) {
          wait = period;
          if (playing !== want && osc < WAVE_SWAP_LEVEL) {
            // The oscillators are out: swap the wave, and from here they come back in.
            playing = want;
            this.voiceWave[v] = playing;
            this.tune(v);
            w = WAVES[playing];
            pulse = w.pulse;
            wa = w.width;
            wb = w.width;
            gain = w.gain;
            extraGain = w.extraGain;
            TA = this.tabA[v];
            TB = this.tabB[v];
            TC = this.tabC[v];
            da = this.incA[v];
            db = this.incB[v];
            dc = this.incC[v];
          }
          cut += (open + depth * fall - cut) * cutSlew;
          dG = (this.coefFor(cut) - G) / period;
          fall *= decay;
          if (fall < 1e-9) fall = 0;
        }
        wait--;
        G += dG;
        osc += ((playing === want ? 1 : 0) - osc) * fade;

        // The pair: a sawtooth each, less the same sawtooth later in the cycle for a pulse.
        let x = pa * N;
        let k = x | 0;
        let a = TA[k] + (x - k) * (TA[k + 1] - TA[k]);
        x = pb * N;
        k = x | 0;
        let b = TB[k] + (x - k) * (TB[k + 1] - TB[k]);
        if (pulse !== 0) {
          if (w.drift !== 0) {
            lfo += lfoInc;
            if (lfo >= 1) lfo -= 1;
            const tri = (lfo < 0.5 ? lfo : 1 - lfo) * 4 - 1;
            wa = w.width + w.drift * tri;
            wb = w.width - w.drift * tri;
          }
          x = pa + wa;
          if (x >= 1) x -= 1;
          x *= N;
          k = x | 0;
          a -= TA[k] + (x - k) * (TA[k + 1] - TA[k]);
          x = pb + wb;
          if (x >= 1) x -= 1;
          x *= N;
          k = x | 0;
          b -= TB[k] + (x - k) * (TB[k + 1] - TB[k]);
        }
        let s = gain * (a + b);
        if (extraGain !== 0) {
          x = pc * N;
          k = x | 0;
          let c = TC[k] + (x - k) * (TC[k + 1] - TC[k]);
          if (w.extraPulse !== 0) {
            x = pc + 0.5;
            if (x >= 1) x -= 1;
            x *= N;
            k = x | 0;
            c -= TC[k] + (x - k) * (TC[k + 1] - TC[k]);
          }
          s += extraGain * c;
          pc += dc;
          if (pc >= 1) pc -= 1;
        }
        pa += da;
        if (pa >= 1) pa -= 1;
        pb += db;
        if (pb >= 1) pb -= 1;

        // The ladder. Each stage is y = G x + (1 - G) s; with the feedback, the input of the
        // first is u = (x - RESONANCE * S) / (1 + RESONANCE * G^4), S being what the four states
        // put on the output.
        const G2 = G * G;
        const S = (1 - G) * (G2 * G * s1 + G2 * s2 + G * s3 + s4);
        let y = (s * osc * drive - RESONANCE * S) / (1 + RESONANCE * G2 * G2);
        let t = (y - s1) * G;
        y = t + s1;
        s1 = y + t;
        t = (y - s2) * G;
        y = t + s2;
        s2 = y + t;
        t = (y - s3) * G;
        y = t + s3;
        s3 = y + t;
        t = (y - s4) * G;
        y = t + s4;
        s4 = y + t;

        out[i] += amp * y;
      }
      this.stage[v] = stage;
      this.amp[v] = amp;
      this.phaseA[v] = pa;
      this.phaseB[v] = pb;
      this.phaseC[v] = pc;
      this.osc[v] = osc;
      this.drift[v] = lfo;
      this.s1[v] = s1;
      this.s2[v] = s2;
      this.s3[v] = s3;
      this.s4[v] = s4;
      this.coef[v] = G;
      this.coefStep[v] = dG;
      this.wait[v] = wait;
      this.cut[v] = cut;
      this.fall[v] = fall;
      if (stage === IDLE) this.note[v] = -1;
    }
  }

  protected struck(v: number, fresh: boolean, accent: boolean): void {
    this.fall[v] = 1;
    this.key[v] = KEY_TRACK * Math.log2(this.hz[v] / KEY_REF_HZ);
    this.depth[v] = chordEnvOctavesFor(accent, this.accent);
    // Look at the cutoff with the next sample: the strike does not wait for the period to end.
    this.wait[v] = 0;
    if (fresh) {
      // From silence: on the current wave, the filter empty and already open. The pair starts in
      // step (a note is fullest at its strike), every voice at a different place in the cycle
      // (the edges of the notes of a chord do not pile up).
      const start = (v * 0.6180339887) % 1;
      this.phaseA[v] = start;
      this.phaseB[v] = start;
      this.phaseC[v] = start;
      this.voiceWave[v] = this.wave;
      this.osc[v] = 1;
      this.s1[v] = 0;
      this.s2[v] = 0;
      this.s3[v] = 0;
      this.s4[v] = 0;
      this.cut[v] = this.baseOct + this.key[v] + this.depth[v];
      this.coef[v] = this.coefFor(this.cut[v]);
      this.coefStep[v] = 0;
    }
    this.tune(v);
  }

  protected cleared(): void {
    this.fall.fill(0);
    this.osc.fill(0);
    this.s1.fill(0);
    this.s2.fill(0);
    this.s3.fill(0);
    this.s4.fill(0);
    this.coef.fill(0);
    this.coefStep.fill(0);
    this.wait.fill(0);
    this.phaseA.fill(0);
    this.phaseB.fill(0);
    this.phaseC.fill(0);
    for (let v = 0; v < CHORD_VOICES; v++) this.drift[v] = v / CHORD_VOICES;
  }

  /** The filter's coefficient G = g / (1 + g), g = tan(pi * cutoff / sample rate), for a cutoff in octaves above 1 Hz. */
  private coefFor(octaves: number): number {
    let hz = Math.pow(2, octaves);
    if (!(hz > CUT_MIN_HZ)) hz = CUT_MIN_HZ;
    else if (hz > this.cutMax) hz = this.cutMax;
    const g = Math.tan((Math.PI * hz) / this.sr);
    return g / (1 + g);
  }

  /** Phase increments and tables of a voice's oscillators, from its note, the detune and its wave. */
  private tune(v: number): void {
    const cycles = this.hz[v] / this.sr;
    this.pitch(this.incA, this.tabA, v, cycles * this.detune);
    this.pitch(this.incB, this.tabB, v, cycles / this.detune);
    this.pitch(this.incC, this.tabC, v, cycles * WAVES[this.voiceWave[v]].extra);
  }

  /** An oscillator at `cycles` per sample: its increment and the table whose harmonics all fit. */
  private pitch(inc: Float64Array, tab: Float32Array[], v: number, cycles: number): void {
    const harmonics = cycles > 0 ? Math.floor(BAND_LIMIT / cycles) : 0;
    // One that does not fit at all is silent, and stands still: its phase stays in range.
    inc[v] = harmonics >= 1 ? cycles : 0;
    tab[v] = sawTable(harmonics);
  }
}
