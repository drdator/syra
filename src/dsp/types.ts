/**
 * Interfaces between the DSP units and the engine core that drives them.
 * CONTRACT FILE: do not change without coordinating.
 *
 * Rules that apply to EVERY DSP unit:
 *
 *  - Pure TypeScript. No Web Audio, DOM or Node imports: the same code runs inside an
 *    AudioWorklet, in Node tests and in the offline WAV renderer.
 *  - The constructor takes the sample rate (44100, 48000, 88200, 96000 must all work);
 *    every coefficient is derived from it.
 *  - `process` is called with arbitrary sub-block ranges [from, to), from 0 samples up to a full
 *    render quantum (128), because the engine splits blocks at sequencer events to make triggers
 *    sample-accurate. `from === to` must be a no-op.
 *  - No allocation, no closures created, no array growth inside `process`, `noteOn`, `trigger`
 *    or `setParam`: allocate everything in the constructor.
 *  - Deterministic: never use Math.random or the clock. Use `Rng` from ./util for noise, so two
 *    renders of the same song are bit-identical.
 *  - Never output NaN/Infinity, whatever the parameter values. Guard against denormals in
 *    feedback paths.
 *  - `setParam` values follow the registry in src/model/params.ts: knobs are normalized 0..1,
 *    switches 0|1, selects an integer index. The unit owns the mapping to physical units
 *    (Hz, seconds, dB) and must smooth changes that would otherwise click or zipper.
 *    Out-of-range values must be clamped, unknown names ignored.
 *  - `reset()` returns the unit to its just-constructed sound state (silence, envelopes idle,
 *    delay lines cleared) but keeps parameter values.
 *
 * Level conventions (full scale = 1.0):
 *  - A bass voice at default params peaks around 0.5 un-accented, up to about 0.9 accented.
 *  - A single drum hit at its default level peaks around 0.5..0.7 normal, up to about 0.9 accented.
 *  - A chord at default params peaks around 0.5 un-accented, up to about 0.9 accented.
 *  - Effects are roughly unity gain at their default settings.
 */
import type { BassSynthParam, ChordSynthParam } from '../model/ids';

export interface BassVoiceDsp {
  /**
   * wave: 0 = saw, 1 = square. tune: 0.5 = concert pitch (A4 = 440 Hz), 0 = -12 semitones,
   * 1 = +12 semitones. cutoff / reso / envmod / decay / accent: normalized knobs.
   */
  setParam(name: BassSynthParam, value: number): void;
  /**
   * Gate on at MIDI note `note`.
   * slide = false: a new note. Pitch jumps, envelopes retrigger.
   * slide = true : legato from the note that is currently sounding. Pitch glides to `note`,
   *                envelopes do NOT retrigger. If nothing is sounding, treat it as slide = false.
   */
  noteOn(note: number, accent: boolean, slide: boolean): void;
  /** Gate off. */
  noteOff(): void;
  /** Write (overwrite, not add) mono samples into out[from..to). */
  process(out: Float32Array, from: number, to: number): void;
  reset(): void;
}

/** The polyphonic synth of the chord track: all the notes of a chord are struck and let go together. */
export interface ChordSynthDsp {
  /**
   * mode: index into CHORD_MODES (model/chords.ts), how the sound is made: 0 = FM, 1 = VA
   * (virtual analog). It counts for the chords struck after it was set; what sounds already goes
   * on as it was struck, and rings out under the next chord.
   * ratio: a selector of eight positions. FM: index into CHORD_RATIOS, the modulator's frequency
   * as a multiple of the note's. VA: index into CHORD_WAVES, what the oscillators play.
   * fm: the brightness. FM: how far the modulator bends the carrier. VA: the filter's cutoff.
   * decay: how long the brightness of a strike takes to fall away (the FM amount, or the
   * filter's envelope). attack / release / detune / accent: normalized knobs, the same in every
   * mode. Every knob is heard in every mode, whichever is on.
   */
  setParam(name: ChordSynthParam, value: number): void;
  /**
   * Gate on for the chord notes[0..count), MIDI notes, at most MAX_CHORD_NOTES of them.
   * legato = false: a new chord. Whatever is held is let go and every note is struck.
   * legato = true : tied to the chord that is held. Notes the two share keep sounding and are
   *                 not struck again, the rest of the old chord is let go, the rest of the new
   *                 one is struck. If nothing is held, treat it as legato = false.
   * Notes that were let go earlier keep ringing out under the new chord.
   */
  noteOn(notes: ArrayLike<number>, count: number, accent: boolean, legato: boolean): void;
  /** Gate off: let go of every held note. */
  noteOff(): void;
  /** Write (overwrite, not add) mono samples into out[from..to). */
  process(out: Float32Array, from: number, to: number): void;
  reset(): void;
}

export interface DrumKitDsp {
  /** Voice ids in trigger-index order (KIT_A_VOICES or KIT_B_VOICES). */
  readonly voices: readonly string[];
  /** e.g. setVoiceParam('bd', 'decay', 0.7). Names per KIT_A_VOICE_PARAMS / KIT_B_VOICE_PARAMS. */
  setVoiceParam(voice: string, name: string, value: number): void;
  /** Accent amount 0..1: how much louder (and, where it suits the voice, brighter) accented hits are. */
  setAccent(value: number): void;
  /** Fire a voice by index. A closed hat must choke a ringing open hat. */
  trigger(voiceIndex: number, accent: boolean): void;
  /** Write (overwrite) the mono sum of all voices into out[from..to). */
  process(out: Float32Array, from: number, to: number): void;
  reset(): void;
}

/** Waveshaping distortion. One instance per device; all instances get the same params. */
export interface DistortionDsp {
  /** 'amount' (drive) and 'shape' (character/tone of the clipping), normalized. */
  setParam(name: 'amount' | 'shape', value: number): void;
  /** Process mono in place. */
  process(buf: Float32Array, from: number, to: number): void;
  reset(): void;
}

/** Feedback delay on a send bus: mono in, stereo wet out. */
export interface DelayDsp {
  /** feedback 0..1 (must stay stable at 1), pan 0..1 (0.5 = center) for the wet signal, level = wet return gain. */
  setParam(name: 'feedback' | 'pan' | 'level', value: number): void;
  /** Delay time in seconds (the engine derives it from tempo and the delay.steps/triplet params). Changes must not click. */
  setTime(seconds: number): void;
  /** Read mono `send[from..to)` and ADD the wet signal to outL/outR[from..to). */
  process(send: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number): void;
  reset(): void;
}

/** Reverb on a second send bus: mono in, stereo wet out (no dry signal). */
export interface ReverbDsp {
  /**
   * size  0..1: room size, small tight room .. large hall (scales the internal delay lengths).
   * decay 0..1: how long the tail rings (a fraction of a second .. many seconds; must stay stable at 1).
   * damp  0..1: high-frequency damping of the tail, bright .. dark.
   * level 0..1: wet return gain.
   * All changes must be click-free while sound is ringing.
   */
  setParam(name: 'size' | 'decay' | 'damp' | 'level', value: number): void;
  /** Read mono `send[from..to)` and ADD the stereo wet signal to outL/outR[from..to). */
  process(send: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number): void;
  reset(): void;
}

/** Compressor, usable on one device (mono) or on the master bus (stereo, linked). */
export interface CompressorDsp {
  /** 'ratio' and 'threshold', normalized. Make-up gain is automatic. */
  setParam(name: 'ratio' | 'threshold', value: number): void;
  /** Process mono in place. */
  process(buf: Float32Array, from: number, to: number): void;
  /** Process stereo in place with linked gain reduction. */
  processStereo(l: Float32Array, r: Float32Array, from: number, to: number): void;
  reset(): void;
}

/**
 * Pattern-controlled filter: a resonant filter whose cutoff is swept by an envelope that the
 * sequencer fires from the PCF pattern.
 */
export interface PatternFilterDsp {
  /** mode: 0 = low-pass, 1 = band-pass. freq = base cutoff, q = resonance, amount = envelope depth, decay = envelope decay. */
  setParam(name: 'mode' | 'freq' | 'q' | 'amount' | 'decay', value: number): void;
  /** Retrigger the envelope. */
  trigger(): void;
  /** Process mono in place. */
  process(buf: Float32Array, from: number, to: number): void;
  reset(): void;
}

/** Master output protection: transparent below the ceiling, never exceeds +/-1.0. */
export interface LimiterDsp {
  /** Process stereo in place. */
  processStereo(l: Float32Array, r: Float32Array, from: number, to: number): void;
  reset(): void;
}

/** How the engine core obtains its DSP units. Tests inject fakes; production uses the real classes. */
export interface DspFactory {
  bass(sampleRate: number): BassVoiceDsp;
  chord(sampleRate: number): ChordSynthDsp;
  kitA(sampleRate: number): DrumKitDsp;
  kitB(sampleRate: number): DrumKitDsp;
  distortion(sampleRate: number): DistortionDsp;
  delay(sampleRate: number): DelayDsp;
  reverb(sampleRate: number): ReverbDsp;
  compressor(sampleRate: number): CompressorDsp;
  patternFilter(sampleRate: number): PatternFilterDsp;
  limiter(sampleRate: number): LimiterDsp;
}
