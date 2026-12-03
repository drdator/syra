/**
 * SYRA bass-line voice: one oscillator, a diode-ladder low-pass with resonance, a decaying
 * filter envelope, a VCA, accent and slide, modelled on the behaviour of the classic
 * single-oscillator bass-line circuit (see DiodeLadder.ts for the filter derivation).
 *
 * Signal flow (audio part runs at an internal rate of 2x the host rate when the host rate is
 * below 80 kHz, so the internal rate is always 88.2 or 96 kHz and the sound is the same at every
 * host rate):
 *
 *   osc (saw | square) -> coupling HP -> drive -> diode ladder (ZDF, tanh, HP in feedback)
 *     -> [2:1 half-band decimator] -> level/makeup -> VCA -> output coupling HP -> soft ceiling
 *
 * Control part (once per host sample): knob smoothing, pitch/slide, filter envelope, accent
 * "wow" circuit, amplitude envelope.
 *
 * Cutoff in octaves above CUTOFF_MIN_HZ:
 *   oct = 3 * cutoffKnob + envmodOct * fenv + wowOct * wow
 * where the knob alone spans 300 Hz .. 2.4 kHz (the frequency of the resonance peak), the filter
 * envelope sweeps up to ENVMOD_MAX_OCT octaves above that, and accented notes add the smoothed
 * accent sweep.
 */
import type { BassSynthParam } from '../../model/ids';
import type { BassVoiceDsp } from '../types';
import { clamp01 } from '../util';
import { Decimator2 } from './Decimator';
import { DiodeLadder, LADDER_K_OSC } from './DiodeLadder';
import { BassOscillator } from './Oscillator';

// ---- tuning constants (all times in seconds) -------------------------------------------------

/** Cutoff knob range: resonance-peak frequency, exponential, 3 octaves. */
const CUTOFF_MIN_HZ = 300;
const CUTOFF_RANGE_OCT = 3;
/** Never put the resonance above this (same for every sample rate). */
const CUTOFF_MAX_HZ = 18000;
/** Filter-envelope depth at Env Mod = 1. */
const ENVMOD_MAX_OCT = 5;
/** Accent sweep depth at Accent = 1. */
const WOW_MAX_OCT = 3;

/** Resonance feedback gain at Reso = 1 (the loop oscillates at LADDER_K_OSC without the HP). */
const K_MAX = 0.99 * LADDER_K_OSC;
/**
 * Reso taper. Without the feedback HP, the closed-loop gain at the ringing frequency relative to
 * the (feedback-attenuated) passband is p = (1 + k) / (K_OSC - k). We make p (in dB) linear in
 * the knob, from p = 1/K_OSC at k = 0 up to its value at K_MAX, and solve for k:
 *   k = (K_OSC * p - 1) / (1 + p)
 */
const P_MIN = 1 / LADDER_K_OSC;
const P_MAX = (1 + K_MAX) / (LADDER_K_OSC - K_MAX);
/** High-pass in the resonance feedback path. */
const FEEDBACK_HP_HZ = 40;
/** Coupling high-passes before the filter and after the VCA. */
const INPUT_HP_HZ = 25;
const OUTPUT_HP_HZ = 12;
/** Oscillator level into the filter's tanh input stage. */
const FILTER_DRIVE = 0.7;
/** Output scaling: level * (1 + k)^MAKEUP_EXP partly compensates the passband loss of resonance. */
const OUTPUT_LEVEL = 0.76;
const MAKEUP_EXP = 0.7;

/**
 * Filter envelope: linear attack, exponential decay. The Decay knob sets the time to fall to 5%:
 * 20 ms at 0, 200 ms at the centre, 2 s at 1. The classic circuit only has the upper half
 * (0.2 .. 2 s), but in a sequence a note sounds for half a step, some 60 ms, and over so short a
 * stretch those times are hard to tell apart. The lower half is where the envelope closes inside
 * the note. Accented notes take ACCENT_DECAY whatever the knob says, as in the classic circuit.
 */
const FENV_ATTACK = 0.003;
const DECAY_MIN = 0.02;
const DECAY_MAX = 2.0;
const ACCENT_DECAY = 0.2;
const DECAY_TO_TAU = 1 / Math.log(20);
/** Decay knob (0..1) to the time the filter envelope takes to fall to 5%, in seconds. */
export function decaySecondsFor(knob: number): number {
  return DECAY_MIN * Math.pow(DECAY_MAX / DECAY_MIN, clamp01(knob));
}

/** Amplitude envelope. */
const AMP_ATTACK = 0.003;
const AMP_DECAY_TAU = 2.5;
const AMP_RELEASE_TAU = 0.0025;
/** Final one-pole on the amp envelope to round its corners (no clicks at attack/release). */
const AMP_SMOOTH_TAU = 0.0006;

/** Accent loudness: gain = 1 + ACCENT_MAX_GAIN * accentKnob * (ACCENT_BODY + (1-ACCENT_BODY)*fenv). */
const ACCENT_MAX_GAIN = 0.9;
const ACCENT_BODY = 0.55;
/** Accent on/off smoothing (matters for slid-to notes, which do not retrigger the envelopes). */
const ACCENT_SMOOTH_TAU = 0.006;
/** Accent sweep ("wow") capacitor: charge time constant goes from fast to slow with Reso. */
const WOW_CHARGE_MIN = 0.002;
const WOW_CHARGE_MAX = 0.06;
const WOW_DISCHARGE_TAU = 0.3;

/**
 * Slide: RC glide in the pitch (log-frequency) domain. The Slide knob sets the time constant:
 * 5 ms at 0, 30 ms at the centre (the fixed value of the classic circuit), 180 ms at 1. Written
 * around the centre so that the default is exactly 30 ms.
 */
const SLIDE_TAU_MID = 0.03;
const SLIDE_TAU_SPAN = 6;
export function slideTauFor(knob: number): number {
  return SLIDE_TAU_MID * Math.pow(SLIDE_TAU_SPAN, 2 * clamp01(knob) - 1);
}
/** Knob smoothing. */
const PARAM_TAU = 0.012;
const WAVE_XFADE_TAU = 0.003;

/** Amp envelope level below which a released voice goes idle (outputs exact zeros). */
const IDLE_LEVEL = 1e-6;

/** Envelope stages. */
const IDLE = 0;
const ATTACK = 1;
const DECAY = 2;
const RELEASE = 3;

/** Reso knob (0..1) to ladder feedback gain k (see the taper notes at P_MIN). */
export function resoToFeedback(reso: number): number {
  const p = P_MIN * Math.pow(P_MAX / P_MIN, clamp01(reso));
  return (LADDER_K_OSC * p - 1) / (1 + p);
}

function coef(tau: number, rate: number): number {
  return 1 - Math.exp(-1 / (tau * rate));
}

export class BassVoice implements BassVoiceDsp {
  readonly sampleRate: number;
  private readonly os: number;
  private readonly fsi: number;

  private readonly osc: BassOscillator;
  private readonly ladder: DiodeLadder;
  private readonly decim: Decimator2 | null;

  // ---- parameter targets (normalized) and smoothed values
  private waveT = 0;
  private tuneT = 0.5;
  private cutoffT = 0.4;
  private resoT = 0.6;
  private envmodT = 0.5;
  private decayT = 0.7;
  private accentT = 0.6;
  private waveS = 0;
  private tuneS = 0.5;
  private cutoffS = 0.4;
  private resoS = 0.6;
  private envmodS = 0.5;
  private decayS = 0.7;
  private accentS = 0.6;

  // derived from smoothed params, recomputed only on change
  private resoLast = -1;
  private k = 0;
  private makeup = 1;
  private wowCharge = 0;
  private decayLast = -1;
  private decayMulKnob = 0;

  // ---- per-rate constants
  private readonly cParam: number;
  private readonly cWave: number;
  private cSlide: number;
  private readonly cAccent: number;
  private readonly cAmpSmooth: number;
  private readonly ampAttackStep: number;
  private readonly ampDecayMul: number;
  private readonly ampReleaseMul: number;
  private readonly fenvAttackStep: number;
  private readonly decayMulAccent: number;
  private readonly wowDischarge: number;
  private readonly inHpA: number;
  private readonly outHpA: number;
  private readonly invFsi: number;

  // ---- voice state
  private gate = false;
  private noteAccent = false;
  private pitch = 48; // current (gliding) MIDI pitch
  private pitchTarget = 48;
  private gliding = false;
  private semisLast = NaN;
  private dt = 0;

  private fenv = 0;
  private fenvStage = IDLE;
  private fenvAccented = false;
  private wow = 0;
  private accSm = 0;

  private amp = 0;
  private ampStage = IDLE;
  private ampSm = 0;
  /** true when the voice is silent and the audio path is skipped */
  private idle = true;

  // coupling HP states
  private inX = 0;
  private inY = 0;
  private outX = 0;
  private outY = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.os = sampleRate < 80000 ? 2 : 1;
    this.fsi = sampleRate * this.os;
    this.invFsi = 1 / this.fsi;
    const fs = sampleRate;

    this.osc = new BassOscillator(this.fsi);
    this.ladder = new DiodeLadder(this.fsi, FEEDBACK_HP_HZ);
    this.decim = this.os === 2 ? new Decimator2() : null;

    this.cParam = coef(PARAM_TAU, fs);
    this.cWave = coef(WAVE_XFADE_TAU, fs);
    this.cSlide = coef(slideTauFor(0.5), fs);
    this.cAccent = coef(ACCENT_SMOOTH_TAU, fs);
    this.cAmpSmooth = coef(AMP_SMOOTH_TAU, fs);
    this.ampAttackStep = 1 / (AMP_ATTACK * fs);
    this.ampDecayMul = Math.exp(-1 / (AMP_DECAY_TAU * fs));
    this.ampReleaseMul = Math.exp(-1 / (AMP_RELEASE_TAU * fs));
    this.fenvAttackStep = 1 / (FENV_ATTACK * fs);
    this.decayMulAccent = Math.exp(-1 / (ACCENT_DECAY * DECAY_TO_TAU * fs));
    this.wowDischarge = coef(WOW_DISCHARGE_TAU, fs);
    this.inHpA = Math.exp((-2 * Math.PI * INPUT_HP_HZ) / this.fsi);
    this.outHpA = Math.exp((-2 * Math.PI * OUTPUT_HP_HZ) / fs);

    this.updateReso();
    this.updateDecay();
  }

  // ---------------------------------------------------------------------------------------------
  // BassVoiceDsp

  setParam(name: BassSynthParam, value: number): void {
    if (typeof value !== 'number' || value !== value) return;
    switch (name) {
      case 'wave':
        this.waveT = value >= 0.5 ? 1 : 0;
        break;
      case 'tune':
        this.tuneT = clamp01(value);
        break;
      case 'cutoff':
        this.cutoffT = clamp01(value);
        break;
      case 'reso':
        this.resoT = clamp01(value);
        break;
      case 'envmod':
        this.envmodT = clamp01(value);
        break;
      case 'decay':
        this.decayT = clamp01(value);
        break;
      case 'accent':
        this.accentT = clamp01(value);
        break;
      case 'slide':
        // No smoothing needed: the glide's state is the pitch itself, which stays continuous
        // when its rate changes.
        this.cSlide = coef(slideTauFor(value), this.sampleRate);
        break;
      default:
        break;
    }
  }

  noteOn(note: number, accent: boolean, slide: boolean): void {
    if (!(note === note) || !isFinite(note)) return;
    this.noteAccent = accent;
    this.pitchTarget = note;
    if (slide && this.gate) {
      // legato: glide, keep envelopes running
      this.gliding = true;
      return;
    }
    this.gate = true;
    this.gliding = false;
    this.pitch = note;
    if (this.idle) this.wake();
    // retrigger both envelopes from their current level (no jump, no click)
    this.fenvStage = ATTACK;
    this.fenvAccented = accent;
    this.ampStage = ATTACK;
  }

  noteOff(): void {
    this.gate = false;
    if (this.ampStage !== IDLE) this.ampStage = RELEASE;
  }

  reset(): void {
    this.gate = false;
    this.noteAccent = false;
    this.gliding = false;
    this.pitch = this.pitchTarget = 48;
    this.semisLast = NaN;
    this.fenv = 0;
    this.fenvStage = IDLE;
    this.fenvAccented = false;
    this.wow = 0;
    this.accSm = 0;
    this.amp = 0;
    this.ampSm = 0;
    this.ampStage = IDLE;
    this.goIdle();
    // parameters keep their values, but skip any pending smoothing
    this.waveS = this.waveT;
    this.tuneS = this.tuneT;
    this.cutoffS = this.cutoffT;
    this.resoS = this.resoT;
    this.envmodS = this.envmodT;
    this.decayS = this.decayT;
    this.accentS = this.accentT;
    this.updateReso();
    this.updateDecay();
  }

  process(out: Float32Array, from: number, to: number): void {
    const cP = this.cParam;
    const ladder = this.ladder;
    const osc = this.osc;
    const decim = this.decim;

    for (let i = from; i < to; i++) {
      // ---- knob smoothing
      this.waveS += (this.waveT - this.waveS) * this.cWave;
      this.tuneS += (this.tuneT - this.tuneS) * cP;
      this.cutoffS += (this.cutoffT - this.cutoffS) * cP;
      this.resoS += (this.resoT - this.resoS) * cP;
      this.envmodS += (this.envmodT - this.envmodS) * cP;
      this.decayS += (this.decayT - this.decayS) * cP;
      this.accentS += (this.accentT - this.accentS) * cP;
      // snap when close so the derived-value updates below stop
      if (Math.abs(this.resoT - this.resoS) < 1e-7) this.resoS = this.resoT;
      if (Math.abs(this.decayT - this.decayS) < 1e-7) this.decayS = this.decayT;
      if (this.resoS !== this.resoLast) this.updateReso();
      if (this.decayS !== this.decayLast) this.updateDecay();

      // ---- filter envelope (free-running; not gated)
      let fenv = this.fenv;
      if (this.fenvStage === ATTACK) {
        fenv += this.fenvAttackStep;
        if (fenv >= 1) {
          fenv = 1;
          this.fenvStage = DECAY;
        }
      } else if (this.fenvStage === DECAY) {
        fenv *= this.fenvAccented ? this.decayMulAccent : this.decayMulKnob;
        if (fenv < 1e-9) {
          fenv = 0;
          this.fenvStage = IDLE;
        }
      }
      this.fenv = fenv;

      // ---- accent sweep capacitor: charges from the envelope of accented notes, through a
      // resistance that grows with Reso; discharges slowly, so successive accents pile up.
      const wowIn = this.noteAccent ? fenv : 0;
      let wow = this.wow;
      wow += (wowIn - wow) * (wowIn > wow ? this.wowCharge : this.wowDischarge);
      if (wow < 1e-9) wow = 0;
      this.wow = wow;

      this.accSm += ((this.noteAccent ? 1 : 0) - this.accSm) * this.cAccent;
      if (this.accSm < 1e-9) this.accSm = 0;

      // ---- amplitude envelope
      let amp = this.amp;
      switch (this.ampStage) {
        case ATTACK:
          amp += this.ampAttackStep;
          if (amp >= 1) {
            amp = 1;
            this.ampStage = DECAY;
          }
          break;
        case DECAY:
          amp *= this.ampDecayMul;
          break;
        case RELEASE:
          amp *= this.ampReleaseMul;
          break;
        default:
          break;
      }
      this.amp = amp;
      this.ampSm += (amp - this.ampSm) * this.cAmpSmooth;

      if (this.idle) {
        out[i] = 0;
        continue;
      }
      if (!this.gate && this.ampSm < IDLE_LEVEL && amp < IDLE_LEVEL) {
        this.amp = 0;
        this.ampSm = 0;
        this.ampStage = IDLE;
        this.goIdle();
        out[i] = 0;
        continue;
      }

      // ---- pitch
      if (this.gliding) {
        this.pitch += (this.pitchTarget - this.pitch) * this.cSlide;
      }
      const semis = this.pitch + (this.tuneS - 0.5) * 24;
      if (semis !== this.semisLast) {
        this.semisLast = semis;
        let f = 440 * Math.pow(2, (semis - 69) / 12);
        if (f > 5000) f = 5000;
        this.dt = f * this.invFsi;
      }

      // ---- cutoff
      const oct =
        CUTOFF_RANGE_OCT * this.cutoffS +
        ENVMOD_MAX_OCT * this.envmodS * fenv +
        WOW_MAX_OCT * this.accentS * wow;
      let fr = CUTOFF_MIN_HZ * Math.pow(2, oct);
      if (fr > CUTOFF_MAX_HZ) fr = CUTOFF_MAX_HZ;
      ladder.setCutoff(fr);
      ladder.k = this.k;

      // ---- audio path at the internal rate
      osc.mix = this.waveS;
      const dt = this.dt;
      let y: number;
      if (decim !== null) {
        const y0 = ladder.process(this.inputStage(osc.next(dt)));
        const y1 = ladder.process(this.inputStage(osc.next(dt)));
        y = decim.process(y0, y1);
      } else {
        y = ladder.process(this.inputStage(osc.next(dt)));
      }

      // ---- VCA with accent
      const accGain =
        1 + ACCENT_MAX_GAIN * this.accentS * this.accSm * (ACCENT_BODY + (1 - ACCENT_BODY) * fenv);
      let v = y * this.makeup * this.ampSm * accGain;

      // output coupling HP
      const hy = this.outHpA * (this.outY + v - this.outX);
      this.outX = v;
      this.outY = hy;
      v = hy;

      // soft ceiling: transparent below 0.8, never beyond +/-1
      if (v > 0.8) v = 0.8 + 0.2 * Math.tanh((v - 0.8) * 5);
      else if (v < -0.8) v = -0.8 - 0.2 * Math.tanh((-v - 0.8) * 5);
      out[i] = v;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Introspection for tests and meters (read-only, not part of the contract)

  get filterEnvelope(): number {
    return this.fenv;
  }
  get ampEnvelope(): number {
    return this.ampSm;
  }
  /** Current (gliding) pitch in MIDI semitones including tune. */
  get currentPitch(): number {
    return this.pitch + (this.tuneS - 0.5) * 24;
  }
  get accentSweep(): number {
    return this.wow;
  }
  get isIdle(): boolean {
    return this.idle;
  }

  // ---------------------------------------------------------------------------------------------

  /** Input coupling high-pass and drive into the ladder. */
  private inputStage(x: number): number {
    const y = this.inHpA * (this.inY + x - this.inX);
    this.inX = x;
    this.inY = y;
    return y * FILTER_DRIVE;
  }

  private updateReso(): void {
    const r = this.resoS;
    this.resoLast = r;
    const k = resoToFeedback(r);
    this.k = k;
    this.makeup = OUTPUT_LEVEL * Math.pow(1 + k, MAKEUP_EXP);
    const tau = WOW_CHARGE_MIN + (WOW_CHARGE_MAX - WOW_CHARGE_MIN) * r;
    this.wowCharge = coef(tau, this.sampleRate);
  }

  private updateDecay(): void {
    const d = this.decayS;
    this.decayLast = d;
    this.decayMulKnob = Math.exp(-1 / (decaySecondsFor(d) * DECAY_TO_TAU * this.sampleRate));
  }

  private wake(): void {
    this.idle = false;
  }

  /** Silence the audio path: clear filter, oscillator and coupling states. */
  private goIdle(): void {
    this.idle = true;
    this.ladder.reset();
    this.osc.reset();
    this.decim?.reset();
    this.inX = this.inY = 0;
    this.outX = this.outY = 0;
    this.semisLast = NaN;
  }
}
