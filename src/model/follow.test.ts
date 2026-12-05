import { describe, expect, it } from 'vitest';
import { CHORD_COUNT, CHORD_TYPES, followChord } from './chords';
import { BASS_BASE_NOTE, CHORD_BASE_NOTE } from './ids';
import { PARAMS, paramSpec } from './params';

const C = BASS_BASE_NOTE;
const type = (id: string) => CHORD_TYPES.findIndex((c) => c.id === id);
/** The line `intervals` (semitones above the bass's C) over a chord on the root `root` semitones above C. */
const over = (id: string, root: number, intervals: number[]) =>
  intervals.map((iv) => followChord(C + iv, C, CHORD_BASE_NOTE + root, type(id)) - C);

describe('followChord', () => {
  it('plays a line in C major as written over C major', () => {
    const scale = [0, 2, 4, 5, 7, 9, 11, 12];
    expect(over('maj', 0, scale)).toEqual(scale);
    expect(over('maj7', 0, scale)).toEqual(scale);
  });

  it('moves the line to the root of the chord: up to F sharp, down from G', () => {
    const shift = Array.from({ length: 13 }, (_, root) => over('note', root, [0])[0]);
    expect(shift).toEqual([0, 1, 2, 3, 4, 5, 6, -5, -4, -3, -2, -1, 0]);
    // The octave of the chord's root does not move the bass, and the line keeps its own octaves.
    expect(followChord(C, C, CHORD_BASE_NOTE + 9 - 12, type('note'))).toBe(C - 3);
    expect(followChord(C, C, CHORD_BASE_NOTE + 9 + 12, type('note'))).toBe(C - 3);
    expect(over('fifth', 5, [-12, 0, 7, 12, 19, 24])).toEqual([-7, 5, 12, 17, 24, 29]);
  });

  it('gives a third, written minor or major, the third of the chord', () => {
    expect(over('min', 0, [3, 4])).toEqual([3, 3]);
    expect(over('maj', 0, [3, 4])).toEqual([4, 4]);
    expect(over('min7', 9, [0, 4, 7])).toEqual([-3, 0, 4]); // C E G over A minor: A C E
    // Below and above the home octave too.
    expect(over('min', 0, [-8, 16])).toEqual([-9, 15]);
    expect(over('maj', 0, [-9, 15])).toEqual([-8, 16]);
  });

  it('gives a seventh the seventh of the chord, and leaves it where the chord has none', () => {
    expect(over('maj7', 0, [10, 11])).toEqual([11, 11]);
    expect(over('min7', 0, [10, 11])).toEqual([10, 10]);
    expect(over('dom7', 0, [10, 11])).toEqual([10, 10]);
    expect(over('maj9', 0, [10])).toEqual([11]);
    expect(over('maj', 0, [10, 11])).toEqual([10, 11]);
    expect(over('min', 0, [10, 11])).toEqual([10, 11]);
  });

  it('follows a diminished fifth and a suspension', () => {
    expect(over('dim', 0, [4, 7])).toEqual([3, 6]);
    expect(over('sus2', 0, [3, 4, 7])).toEqual([2, 2, 7]);
    expect(over('sus4', 0, [3, 4, 7])).toEqual([5, 5, 7]);
    // The ninths leave out the fifth, and a fifth alone has no third: both stay as written.
    expect(over('min9', 0, [7])).toEqual([7]);
    expect(over('fifth', 0, [3, 4, 10, 11])).toEqual([3, 4, 10, 11]);
    expect(over('note', 0, [3, 4, 6, 7, 10, 11])).toEqual([3, 4, 6, 7, 10, 11]);
  });

  it('leaves every other interval alone, over every chord', () => {
    for (let t = 0; t < CHORD_COUNT; t++) {
      for (const iv of [0, 1, 2, 5, 6, 8, 9]) expect(followChord(C + iv, C, CHORD_BASE_NOTE, t), `${CHORD_TYPES[t].id} ${iv}`).toBe(C + iv);
    }
  });

  it('never moves a note more than a semitone or two within the chord, and keeps chord tones', () => {
    for (let t = 0; t < CHORD_COUNT; t++) {
      const tones = new Set(CHORD_TYPES[t].notes.map((n) => n % 12));
      for (let iv = 0; iv < 12; iv++) {
        const got = followChord(C + iv, C, CHORD_BASE_NOTE, t) - C;
        expect(Math.abs(got - iv), `${CHORD_TYPES[t].id} ${iv}`).toBeLessThanOrEqual(2);
        if (tones.has(iv)) expect(got, `${CHORD_TYPES[t].id} ${iv}`).toBe(iv);
      }
    }
  });

  it('only moves the note for a chord it does not know', () => {
    expect(followChord(C + 4, C, CHORD_BASE_NOTE + 2, 999)).toBe(C + 6);
    expect(followChord(C + 4, C, CHORD_BASE_NOTE + 2, -1)).toBe(C + 6);
  });
});

describe('the follow switches', () => {
  it('are there for both basses, and off in a new song', () => {
    for (const id of ['bass1.follow', 'bass2.follow'] as const) {
      expect(paramSpec(id)).toMatchObject({ kind: 'switch', def: 0, label: 'Follow' });
    }
    expect(PARAMS.filter((p) => p.id.endsWith('.follow'))).toHaveLength(2);
  });
});
