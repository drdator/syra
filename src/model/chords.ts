/**
 * The chords a chord step can play, and the FM ratios of the chord synth.
 * CONTRACT FILE: both lists are saved by index (ChordStep.chord, the chord.ratio param), so
 * entries are only ever added at the end and never reordered.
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

// --- following a chord -----------------------------------------------------------------------

/** How far a bass line moves for a chord on each root, C to B: to the nearest one, a tritone goes up. */
function followShift(root: number): number {
  const pc = ((root % 12) + 12) % 12;
  return pc > 6 ? pc - 12 : pc;
}

/**
 * The interval `pc` (semitones above the root, 0..11) of a line written over C, as it is played
 * over a chord with these notes: the third, the fifth and the seventh take the chord's.
 *  - a third (minor or major) becomes the chord's third; over a chord that has neither it becomes
 *    the second or the fourth the chord has in its place (sus 2, sus 4);
 *  - the fifth becomes the chord's diminished or augmented fifth when it has that and no perfect one;
 *  - a seventh (minor or major) becomes the chord's seventh.
 * Everything else, and whatever the chord says nothing about, is played as written.
 */
function fitInterval(pc: number, notes: readonly number[]): number {
  const has = (iv: number) => notes.some((n) => n % 12 === iv);
  if (has(pc)) return pc;
  if (pc === 3 || pc === 4) {
    if (has(7 - pc)) return 7 - pc;
    // No third at all: the suspension nearest to the one written.
    if (pc === 3) return has(2) ? 2 : has(5) ? 5 : pc;
    return has(5) ? 5 : has(2) ? 2 : pc;
  }
  if (pc === 7) return has(6) ? 6 : has(8) ? 8 : pc;
  if (pc === 10 || pc === 11) return has(21 - pc) ? 21 - pc : pc;
  return pc;
}

/** FOLLOW_FIT[type * 12 + pc]: semitones to add to the interval pc over a chord of that type. */
const FOLLOW_FIT = new Int8Array(CHORD_COUNT * 12);
CHORD_TYPES.forEach((c, type) => {
  for (let pc = 0; pc < 12; pc++) FOLLOW_FIT[type * 12 + pc] = fitInterval(pc, c.notes) - pc;
});

/**
 * A note of a line that follows the chords: `note` (MIDI) as written, where `home` is the C the
 * line is written over, played over the chord `type` on `root` (MIDI; only its pitch class
 * counts). The note moves with the root, up or down to the nearest one (C to F sharp up, G to B
 * down), and its third, fifth and seventh take the chord's (see fitInterval). Over C major a
 * line in C major plays as written. An unknown type moves the note and changes nothing else.
 * Does not allocate.
 */
export function followChord(note: number, home: number, root: number, type: number): number {
  const pc = (((note - home) % 12) + 12) % 12;
  const fit = type >= 0 && type < CHORD_COUNT ? FOLLOW_FIT[type * 12 + pc] : 0;
  return note + fit + followShift(root);
}
