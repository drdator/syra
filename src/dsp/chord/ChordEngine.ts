/**
 * ChordEngine: what the sound engines of the chord synth have in common.
 *
 * An engine has eight voices. This class decides which voice plays which note and how loud each
 * is meant to be: a plain gate envelope, Attack, full level while the note is held, Release.
 * What a voice sounds like is the engine's own business (FmChord, AnalogChord): it renders the
 * voices, and with them it runs the gate envelope, a sample at a time.
 *
 * Chords: noteOn takes all the notes of a chord at once. Notes that are struck again reuse the
 * voice that still rings with them, new ones take a silent voice or else the quietest one that
 * has been let go, so the tail of the last chord sounds on under the next. A reused voice keeps
 * going from the level it is at: nothing is cut, nothing clicks.
 */
import { MAX_CHORD_NOTES } from '../../model/chords';
import type { ChordSynthParam } from '../../model/ids';
import { clamp01, expMap, midiToHz, smoothCoef } from '../util';

/** Notes that can sound at once: two full chords, so one can ring out under the next. */
export const CHORD_VOICES = 8;

/** Peak of one note played alone; a chord of n notes gets 1 / sqrt(n) of it per note. */
export const NOTE_GAIN = 0.3;
/** An accented chord at Accent = 1 is this much louder (as a factor - 1). */
const ACCENT_GAIN = 0.7;

const DECAY_MIN = 0.03;
const DECAY_MAX = 4;
const ATTACK_MIN = 0.002;
const ATTACK_MAX = 1;
const RELEASE_MIN = 0.03;
const RELEASE_MAX = 4;
/** The two halves of a voice are each off by up to this many cents, one up and one down. */
const DETUNE_CENTS = 14;

export const LN20 = Math.log(20);

export const IDLE = 0;
export const ATTACK = 1;
export const SUSTAIN = 2;
export const RELEASE = 3;
/** A released voice below this level (-100 dB) is switched off. */
export const SILENCE = 1e-5;

/**
 * Decay knob to the time a note takes to cover 95% of the way from how bright it is struck to
 * how bright it stays, in seconds.
 */
export function chordDecaySecondsFor(knob: number): number {
  return expMap(knob, DECAY_MIN, DECAY_MAX);
}

/** Attack knob to the time a note takes to reach 95% of its level, in seconds. */
export function chordAttackSecondsFor(knob: number): number {
  return expMap(knob, ATTACK_MIN, ATTACK_MAX);
}

/** Release knob to the time a note takes to fall to 5% once it is let go, in seconds. */
export function chordReleaseSecondsFor(knob: number): number {
  return expMap(knob, RELEASE_MIN, RELEASE_MAX);
}

/** Detune knob to how far each half of a voice is off, in cents. */
export function chordDetuneCentsFor(knob: number): number {
  return DETUNE_CENTS * clamp01(knob);
}

export function finite01(value: number, fallback: number): number {
  return Number.isFinite(value) ? clamp01(value) : fallback;
}

export abstract class ChordEngine {
  protected readonly sr: number;

  // --- gate envelope and accent ----------------------------------------------------------------
  protected attackCoef = 1;
  protected releaseMul = 0;
  protected accent = 0.6;

  // --- voices ----------------------------------------------------------------------------------
  protected readonly stage = new Uint8Array(CHORD_VOICES);
  protected readonly held = new Uint8Array(CHORD_VOICES);
  protected readonly note = new Int16Array(CHORD_VOICES).fill(-1);
  protected readonly hz = new Float64Array(CHORD_VOICES);
  protected readonly amp = new Float64Array(CHORD_VOICES);
  protected readonly level = new Float64Array(CHORD_VOICES);

  constructor(sampleRate: number) {
    this.sr = sampleRate;
  }

  /** A normalized knob, or for `ratio` the position of the engine's selector. */
  abstract setParam(name: ChordSynthParam, value: number): void;

  /** Add (not overwrite) the sounding voices to out[from..to). */
  abstract render(out: Float32Array, from: number, to: number): void;

  /**
   * A voice has been given a note: `hz`, `level`, `stage` and `held` are set. `fresh` says it
   * starts from silence (its `amp` is 0); otherwise it still rings and must go on without a jump.
   */
  protected abstract struck(v: number, fresh: boolean, accent: boolean): void;

  /** Every voice has been silenced: clear what the engine keeps per voice. */
  protected abstract cleared(): void;

  /** The knobs every engine reads the same way: Attack, Release and Accent. */
  protected setEnvelope(name: ChordSynthParam, value: number): void {
    switch (name) {
      case 'attack':
        // Three time constants cover 95% of the way.
        this.attackCoef = smoothCoef(chordAttackSecondsFor(finite01(value, 0)) / 3, this.sr);
        break;
      case 'release':
        this.releaseMul = Math.exp(-LN20 / (chordReleaseSecondsFor(finite01(value, 0.5)) * this.sr));
        break;
      case 'accent':
        this.accent = finite01(value, 0.6);
        break;
    }
  }

  noteOn(notes: ArrayLike<number>, count: number, accent: boolean, legato: boolean): void {
    let n = Math.min(count | 0, notes.length, MAX_CHORD_NOTES);
    if (!(n > 0)) n = 0;
    let tied = false;
    if (legato) for (let v = 0; v < CHORD_VOICES; v++) if (this.held[v]) tied = true;

    // Let go of what the new chord does not hold on to.
    for (let v = 0; v < CHORD_VOICES; v++) {
      if (!this.held[v]) continue;
      let keep = false;
      if (tied) for (let j = 0; j < n; j++) if (notes[j] === this.note[v]) keep = true;
      if (!keep) this.release(v);
    }

    const level = (NOTE_GAIN / Math.sqrt(n > 0 ? n : 1)) * (accent ? 1 + ACCENT_GAIN * this.accent : 1);
    for (let j = 0; j < n; j++) {
      const note = notes[j];
      if (!(note >= 0 && note <= 127)) continue;
      let sounding = false;
      for (let v = 0; v < CHORD_VOICES; v++) if (this.held[v] && this.note[v] === note) sounding = true;
      // A tied note keeps sounding; so does the first of two equal notes in one chord.
      if (sounding) continue;
      this.strike(this.pickVoice(note), note, level, accent);
    }
  }

  noteOff(): void {
    for (let v = 0; v < CHORD_VOICES; v++) if (this.held[v]) this.release(v);
  }

  reset(): void {
    this.stage.fill(IDLE);
    this.held.fill(0);
    this.note.fill(-1);
    this.amp.fill(0);
    this.cleared();
  }

  /** Number of voices that are making sound (for tests and meters). */
  get activeVoices(): number {
    let n = 0;
    for (let v = 0; v < CHORD_VOICES; v++) if (this.stage[v] !== IDLE) n++;
    return n;
  }

  private release(v: number): void {
    this.held[v] = 0;
    if (this.stage[v] !== IDLE) this.stage[v] = RELEASE;
  }

  /**
   * The voice for a new note: the one still ringing with that note, else a silent one, else the
   * quietest that has been let go. (Held voices are never needed: a chord has at most half of them.)
   */
  private pickVoice(note: number): number {
    let idle = -1;
    let quietest = -1;
    for (let v = 0; v < CHORD_VOICES; v++) {
      if (this.held[v]) continue;
      if (this.stage[v] === IDLE) {
        if (idle < 0) idle = v;
      } else if (this.note[v] === note) return v;
      else if (quietest < 0 || this.amp[v] < this.amp[quietest]) quietest = v;
    }
    return idle >= 0 ? idle : quietest >= 0 ? quietest : 0;
  }

  private strike(v: number, note: number, level: number, accent: boolean): void {
    const fresh = this.stage[v] === IDLE;
    this.note[v] = note;
    this.hz[v] = midiToHz(note);
    this.held[v] = 1;
    this.stage[v] = ATTACK;
    this.level[v] = level;
    if (fresh) this.amp[v] = 0;
    this.struck(v, fresh, accent);
  }
}
