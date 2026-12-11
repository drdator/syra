/**
 * The song document. This is what gets saved, shared and sent to the audio engine.
 * CONTRACT FILE: do not change without coordinating.
 *
 * It is plain JSON-serializable data: no classes, no undefined, no typed arrays.
 */
import type { TrackId } from './ids';
import type { ParamId } from './params';
import type { SampleRef } from './samples';

/**
 * Version history (normalizeSong reads all of them and returns the current one):
 *   1  first format.
 *   2  the bass Decay knobs span 0.02 .. 2 s instead of 0.2 .. 2 s; a version 1 value v is 0.5 + 0.5 v.
 *      Also has the chord track (its params, patterns and arrangement row); a song without
 *      them, of either version, opens with the defaults and empty chord patterns.
 *   3  knobs glide between their automation values. Later, with the version unchanged, came the
 *      sampler (its params, patterns, arrangement row and `samples`): a song without them opens
 *      with the defaults, empty sampler patterns and no samples.
 */
export const SONG_VERSION = 3;

export interface BassStep {
  /** Semitones above C, 0..12 (12 is the C an octave up). */
  note: number;
  /** Octave transpose. */
  oct: -1 | 0 | 1;
  /** true = a note sounds on this step, false = rest. */
  gate: boolean;
  accent: boolean;
  /**
   * Slide from this step INTO the next one: the gate stays open for the whole step and, if the
   * next step is also a note, its pitch is reached by gliding with no envelope retrigger.
   */
  slide: boolean;
}

export interface BassPattern {
  /** Number of steps played before the pattern repeats, 1..MAX_STEPS. */
  length: number;
  /** Always exactly MAX_STEPS entries. */
  steps: BassStep[];
}

export interface ChordStep {
  /** Root of the chord: semitones above C, 0..12 (12 is the C an octave up). */
  note: number;
  /** Octave transpose. */
  oct: -1 | 0 | 1;
  /** Which chord is built on the root: index into CHORD_TYPES (chords.ts). */
  chord: number;
  /** true = a chord sounds on this step, false = rest. */
  gate: boolean;
  accent: boolean;
  /**
   * Tie this step INTO the next one: the chord is held for the whole step and, if the next step
   * is also a chord, the notes the two share keep sounding instead of being struck again (so
   * the same chord twice is one long chord).
   */
  tie: boolean;
}

export interface ChordPattern {
  length: number;
  /** Always exactly MAX_STEPS entries. */
  steps: ChordStep[];
}

/** 0 = no hit, 1 = normal hit, 2 = accented hit. */
export type DrumHit = 0 | 1 | 2;

export interface DrumPattern {
  length: number;
  /** rows[voiceIndex][step]; one row per kit voice (KIT_A_VOICES / KIT_B_VOICES / PAD_IDS order), each MAX_STEPS long. */
  rows: DrumHit[][];
  /**
   * rolls[voiceIndex][step]: how many times the hit plays inside its step, 1 (once) to 4. Shaped
   * like `rows`, and left out when no hit is rolled. See rolls.ts.
   */
  rolls?: number[][];
  /**
   * chance[voiceIndex][step]: the chance that the hit plays, in percent, 1 to 100 (always).
   * Shaped like `rows`, and left out when every hit always plays. See rolls.ts.
   */
  chance?: number[][];
  /**
   * pitch[voiceIndex][step]: how many semitones the hit is played higher, -12 to 12 (0: as it
   * is). The sampler's patterns only. Shaped like `rows`, and left out when no hit is pitched.
   * See rolls.ts.
   */
  pitch?: number[][];
}

/** Trigger pattern for the pattern-controlled filter's envelope. */
export interface PcfPattern {
  length: number;
  /** Always exactly MAX_STEPS entries. */
  steps: boolean[];
}

export interface Patterns {
  bass1: BassPattern[];
  bass2: BassPattern[];
  drumA: DrumPattern[];
  drumB: DrumPattern[];
  pcf: PcfPattern[];
  chord: ChordPattern[];
  /** The sampler: a drum pattern whose rows are its pads (PAD_IDS order). */
  sampler: DrumPattern[];
}

export type PatternOf<T extends TrackId> = Patterns[T][number];
export type AnyPattern = BassPattern | DrumPattern | PcfPattern | ChordPattern;

export interface LoopRegion {
  enabled: boolean;
  /** First bar of the loop (0-based, inclusive). */
  start: number;
  /** Bar after the last bar of the loop (exclusive). start < end <= arrangement.length. */
  end: number;
}

export type SectionMode = 'loop' | 'once';

/**
 * A part of the arrangement, from its first bar up to the next section's first bar (or the end of
 * the song). Sections only matter when playing live: a 'loop' section repeats until playback is
 * told to move on, a 'once' section plays through into what follows. Bars before the first
 * section play once.
 */
export interface Section {
  /** First bar, 0..length-1. */
  start: number;
  mode: SectionMode;
  /** Shown on the section's marker; may be empty. At most MAX_SECTION_NAME characters. */
  name: string;
}

/** Song mode: which pattern each track plays in each bar. */
export interface Arrangement {
  /** Song length in bars, 1..MAX_SONG_BARS. */
  length: number;
  /** Per track, exactly `length` entries: pattern index 0..PATTERN_COUNT-1, or -1 for silence. */
  tracks: Record<TrackId, number[]>;
  loop: LoopRegion;
  /** Sorted by start, at most one per bar and MAX_SECTIONS in all. Usually empty. */
  sections: Section[];
}

export interface AutomationEvent {
  /** Song time in steps (16ths) from the start of the song. May be fractional. */
  t: number;
  p: ParamId;
  v: number;
}

export type PlayMode = 'pattern' | 'song';

export interface Song {
  version: typeof SONG_VERSION;
  name: string;
  /** BPM, MIN_TEMPO..MAX_TEMPO. */
  tempo: number;
  /** 0..1. Every second 16th is delayed by shuffle * 1/3 of a step (1 = full triplet swing). */
  shuffle: number;
  /** Value of every param (every ParamId is present). For automated params this is the value at bar 0. */
  params: Record<ParamId, number>;
  /** PATTERN_COUNT patterns per track. */
  patterns: Patterns;
  /** The pattern each track plays in pattern mode (and shows in its editor). */
  selected: Record<TrackId, number>;
  arrangement: Arrangement;
  /**
   * Param changes over song time, sorted by `t` ascending (stable for equal t). Only applied in
   * song mode. Invariant: every param that appears here has an event at t = 0 whose value equals
   * params[p] (its starting value), so playback from any bar can be reconstructed from events alone.
   */
  automation: AutomationEvent[];
  /**
   * Tempo over song time (song mode only), sorted by `t`. Empty: the song plays at `tempo`
   * throughout. Otherwise its first point is at t = 0 with bpm === tempo; the tempo ramps in a
   * straight line from point to point, jumps where two points share a time, and holds after the
   * last one.
   */
  tempoMap: TempoPoint[];
  /**
   * The recording on each pad of the sampler (PAD_IDS order), or null for a pad without one. Left
   * out when no pad has one. It names the audio; the audio itself is not in the document (see
   * samples.ts), and a song file carries it beside the document (file.ts).
   */
  samples?: (SampleRef | null)[];
}

export interface TempoPoint {
  /** Song time in steps (bar * 16 + step), 0 <= t < length * 16. */
  t: number;
  /** MIN_TEMPO..MAX_TEMPO. */
  bpm: number;
}
