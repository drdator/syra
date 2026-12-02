/**
 * The song document. This is what gets saved, shared and sent to the audio engine.
 * CONTRACT FILE: do not change without coordinating.
 *
 * It is plain JSON-serializable data: no classes, no undefined, no typed arrays.
 */
import type { TrackId } from './ids';
import type { ParamId } from './params';

export const SONG_VERSION = 1;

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

/** 0 = no hit, 1 = normal hit, 2 = accented hit. */
export type DrumHit = 0 | 1 | 2;

export interface DrumPattern {
  length: number;
  /** rows[voiceIndex][step]; one row per kit voice (KIT_A_VOICES / KIT_B_VOICES order), each MAX_STEPS long. */
  rows: DrumHit[][];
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
}

export type PatternOf<T extends TrackId> = Patterns[T][number];
export type AnyPattern = BassPattern | DrumPattern | PcfPattern;

export interface LoopRegion {
  enabled: boolean;
  /** First bar of the loop (0-based, inclusive). */
  start: number;
  /** Bar after the last bar of the loop (exclusive). start < end <= arrangement.length. */
  end: number;
}

/** Song mode: which pattern each track plays in each bar. */
export interface Arrangement {
  /** Song length in bars, 1..MAX_SONG_BARS. */
  length: number;
  /** Per track, exactly `length` entries: pattern index 0..PATTERN_COUNT-1, or -1 for silence. */
  tracks: Record<TrackId, number[]>;
  loop: LoopRegion;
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
}
