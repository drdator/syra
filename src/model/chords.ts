/**
 * The chords a chord step can play, and the modes of the chord synth with what its selector
 * chooses in each: the FM ratios, the analog waves.
 * CONTRACT FILE: every list is saved by index (ChordStep.chord, the chord.ratio and chord.mode
 * params), so entries are only ever added at the end and never reordered.
 */
import { CHORD_BASE_NOTE } from './ids';

export interface ChordType {
  id: string;
  /** Name for menus and labels, e.g. "Minor 7". */
  name: string;
  /** What is printed on a step, three characters at most. */
  short: string;
  /** Semitones above the root, ascending, starting with 0. At most MAX_CHORD_NOTES. */
  notes: readonly number[];
}

/** The most notes a chord has (and the most the chord synth is asked to strike at once). */
export const MAX_CHORD_NOTES = 4;

export const CHORD_TYPES: readonly ChordType[] = [
  { id: 'maj', name: 'Major', short: 'M', notes: [0, 4, 7] },
  { id: 'min', name: 'Minor', short: 'm', notes: [0, 3, 7] },
  { id: 'maj7', name: 'Major 7', short: 'M7', notes: [0, 4, 7, 11] },
  { id: 'min7', name: 'Minor 7', short: 'm7', notes: [0, 3, 7, 10] },
  { id: 'dom7', name: 'Dominant 7', short: '7', notes: [0, 4, 7, 10] },
  { id: 'sus2', name: 'Sus 2', short: 's2', notes: [0, 2, 7] },
  { id: 'sus4', name: 'Sus 4', short: 's4', notes: [0, 5, 7] },
  // The ninths leave out the fifth, as a keyboard player would with four fingers.
  { id: 'min9', name: 'Minor 9', short: 'm9', notes: [0, 3, 10, 14] },
  { id: 'maj9', name: 'Major 9', short: 'M9', notes: [0, 4, 11, 14] },
  { id: 'dim', name: 'Diminished', short: 'dim', notes: [0, 3, 6] },
  { id: 'fifth', name: 'Fifth', short: '5', notes: [0, 7, 12] },
  { id: 'note', name: 'Single note', short: '1', notes: [0] },
];

export const CHORD_COUNT = CHORD_TYPES.length;

/** The chord of a step nobody has chosen one for: a minor seventh. */
export const DEFAULT_CHORD = 3;

/**
 * `chord.ratio` options: the frequency of the FM modulator as a multiple of the note's. Whole
 * numbers give harmonic tones (1 full, 2 hollow, higher ones glassy), 0.5 adds the octave below,
 * 3.5 is the bell.
 */
export const CHORD_RATIOS = [0.5, 1, 2, 3, 3.5, 4, 5, 7] as const;

/**
 * What `chord.ratio` chooses in analog mode: the oscillators of a voice. Every wave has a pair
 * tuned apart by Detune; three add a third oscillator that is not detuned.
 *   Sub     two saws and a square an octave below
 *   Saw     two saws
 *   Square  two squares: hollow, the odd harmonics only
 *   Pulse   two narrow pulses (a quarter wide): thin and nasal
 *   PWM     two pulses whose widths drift slowly, each voice at its own pace
 *   Mix     two saws and a square
 *   Octave  two saws and a saw an octave above
 *   Fifth   two saws and a saw a fifth above
 * There are as many as there are ratios, and the plain one is in the same place (the default).
 */
export const CHORD_WAVES = ['Sub', 'Saw', 'Square', 'Pulse', 'PWM', 'Mix', 'Octave', 'Fifth'] as const;

export interface ChordMode {
  id: string;
  /** Name for menus, and what `chord.mode` reads. */
  name: string;
  /** What the selector (`chord.ratio`) is called in this mode, and what its positions read. */
  select: string;
  options: readonly string[];
  /** What the brightness knob (`chord.fm`) is called in this mode. */
  bright: string;
}

/**
 * `chord.mode` options: how the chord synth makes its sound. The seven controls keep their place
 * and their job in every mode (a selector, how bright a note is struck, how fast it mellows,
 * Attack, Release, Detune, Accent); the first two go by the name of what they do in the mode.
 *   FM  two sines, one bending the other: electric pianos, bells, glass
 *   VA  virtual analog: sawtooth and pulse waves through a low-pass filter that closes after
 *       the strike: stabs, pads, strings
 */
export const CHORD_MODES: readonly ChordMode[] = [
  { id: 'fm', name: 'FM', select: 'Ratio', options: CHORD_RATIOS.map(String), bright: 'FM' },
  { id: 'analog', name: 'VA', select: 'Wave', options: CHORD_WAVES, bright: 'Cutoff' },
];

export const CHORD_MODE_FM = 0;
export const CHORD_MODE_ANALOG = 1;

/** The mode of a `chord.mode` value; anything that is not a mode is FM. */
export function chordMode(value: number): ChordMode {
  return CHORD_MODES[Math.round(value)] ?? CHORD_MODES[CHORD_MODE_FM];
}

/** MIDI note of a chord step's root. */
export function chordRoot(step: { note: number; oct: number }): number {
  return CHORD_BASE_NOTE + step.note + 12 * step.oct;
}

/**
 * Write the MIDI notes of chord `type` on `root` into `out` (at least MAX_CHORD_NOTES long) and
 * return how many there are. An unknown type plays the default chord. Does not allocate.
 */
export function chordNotes(root: number, type: number, out: { [i: number]: number }): number {
  const notes = (CHORD_TYPES[type] ?? CHORD_TYPES[DEFAULT_CHORD]).notes;
  for (let i = 0; i < notes.length; i++) out[i] = root + notes[i];
  return notes.length;
}
