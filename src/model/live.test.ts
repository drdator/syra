import { describe, expect, it } from 'vitest';
import { valueAt } from './automation';
import { createDemoSong } from './demo';
import { PATTERN_COUNT, TRACK_IDS } from './ids';
import { appendSections, blankLiveSong, dropSections, sectionAt, trimSections, withAppended, type NewSection } from './live';
import { isPatternEmpty } from './ops';
import { tempoAt } from './tempo';
import { parseBass, parseDrums } from './notation';
import { songProblems } from './serialize';
import type { Song } from './types';

const apply = (song: Song, list: NewSection[]): Song => withAppended(song, appendSections(song, list));

const kick = parseDrums('drumB', { bd: 'x...x...x...x...' });
const hats = parseDrums('drumB', { bd: 'x...x...x...x...', oh: '..x...x...x...x.' });
const riff = parseBass('A2^ - A2 C3 - A2 - -');

describe('appendSections', () => {
  it('starts a blank live song in its first bar; patterns go into free slots, the same pattern into one', () => {
    const song = apply(blankLiveSong('Set', 132), [
      { name: 'Intro', mode: 'once', bars: 4, tracks: { drumB: [kick, kick, kick, hats] }, automation: [] },
      { name: 'Riff', mode: 'loop', bars: 2, tracks: { drumB: [hats, hats], bass1: [riff, null] }, automation: [] },
    ]);
    expect(songProblems(song)).toEqual([]);
    expect(song.tempo).toBe(132);
    expect(song.arrangement.length).toBe(6);
    // Slot 0 is what pattern mode plays (selected), so the first free one is 1.
    expect(song.arrangement.tracks.drumB).toEqual([1, 1, 1, 2, 2, 2]);
    expect(song.arrangement.tracks.bass1).toEqual([-1, -1, -1, -1, 1, -1]);
    expect(song.arrangement.tracks.chord).toEqual([-1, -1, -1, -1, -1, -1]);
    expect(song.arrangement.sections).toEqual([
      { start: 0, mode: 'once', name: 'Intro' },
      { start: 4, mode: 'loop', name: 'Riff' },
    ]);
    expect(song.arrangement.loop).toEqual({ enabled: false, start: 0, end: 6 });
    expect(song.patterns.drumB[1]).toEqual(kick);
    expect(sectionAt(song.arrangement, 5)).toBe(1);
  });

  it('adds after the last bar of a song, and can play patterns the song already has', () => {
    const demo = createDemoSong();
    const len = demo.arrangement.length;
    const song = apply(demo, [{ name: 'More', mode: 'loop', bars: 2, tracks: { bass1: [0, 0], drumB: [hats, hats] }, automation: [] }]);
    expect(songProblems(song)).toEqual([]);
    expect(song.arrangement.length).toBe(len + 2);
    expect(song.arrangement.tracks.bass1.slice(len)).toEqual([0, 0]);
    expect(song.arrangement.tracks.drumA.slice(len)).toEqual([-1, -1]);
    expect(song.arrangement.sections).toEqual([{ start: len, mode: 'loop', name: 'More' }]);
    // The demo's patterns are untouched.
    expect(song.patterns.bass1.slice(0, 4)).toEqual(demo.patterns.bass1.slice(0, 4));
  });

  it('automation starts where the section starts and leaves the curve before it alone', () => {
    let song = blankLiveSong('Set', 130);
    song.params['bass1.cutoff'] = 0.3;
    song = apply(song, [
      { name: 'A', mode: 'loop', bars: 2, tracks: { bass1: [riff, riff] }, automation: [] },
      {
        name: 'B', mode: 'loop', bars: 2, tracks: { bass1: [riff, riff] },
        automation: [{ t: 0, p: 'bass1.cutoff', v: 0.5 }, { t: 16, p: 'bass1.cutoff', v: 0.9 }, { t: 16, p: 'bass1.cutoff', v: 0.7 }],
      },
    ]);
    expect(songProblems(song)).toEqual([]);
    const at = (t: number) => valueAt(song.automation, 'bass1.cutoff', t, NaN);
    // Section A keeps the song's value all the way; B jumps to its first point and glides on.
    expect([at(0), at(20), at(31.9)]).toEqual([0.3, 0.3, 0.3]);
    expect(at(32)).toBe(0.5);
    expect(at(40)).toBeCloseTo(0.6, 12);
    expect(at(48)).toBe(0.7); // two points at one time: the last one given counts
    expect(song.params['bass1.cutoff']).toBe(0.3);
  });

  it('says what does not add up', () => {
    const blank = blankLiveSong('Set', 130);
    const one = (s: Partial<NewSection>): NewSection => ({ name: 'X', mode: 'loop', bars: 2, tracks: {}, automation: [], ...s });
    expect(() => appendSections(blank, [])).toThrow(/no sections/);
    expect(() => appendSections(blank, [one({ mode: 'once' })])).toThrow(/last section must loop/);
    expect(() => appendSections(blank, [one({ bars: 0 })])).toThrow(/bars must be/);
    expect(() => appendSections(blank, [one({ tracks: { bass1: [riff] } })])).toThrow(/bass1 has 1 bars, the section 2/);
    expect(() => appendSections(blank, [one({ tracks: { bass3: [riff, riff] } as never })])).toThrow(/unknown track bass3/);
    expect(() => appendSections(blank, [one({ tracks: { bass1: [40, 40] } })])).toThrow(/slot 40/);
    expect(() => appendSections(blank, [one({ automation: [{ t: 32, p: 'bass1.cutoff', v: 1 }] })])).toThrow(/outside the section/);
    expect(() => appendSections(blank, [one({ automation: [{ t: 0, p: 'bass1.nope' as never, v: 1 }] })])).toThrow(/unknown param/);
    expect(() => appendSections(blank, Array.from({ length: 9 }, () => one({ bars: 64 })))).toThrow(/at most 512 fit/);
    const notes = ['C2', 'D2', 'E2', 'F2', 'G2', 'A2', 'B2', 'C3'];
    const many = Array.from({ length: PATTERN_COUNT }, (_, k) => parseBass(`${notes[k % 8]} - ${notes[k >> 3]}`));
    expect(() => appendSections(blank, [one({ bars: PATTERN_COUNT, tracks: { bass1: many } })])).toThrow(/no free bass1 pattern slot/);
  });
});

describe('dropSections', () => {
  it('takes a section and everything after it away, automation included', () => {
    const song = apply(blankLiveSong('Set', 130), [
      { name: 'A', mode: 'loop', bars: 2, tracks: { drumB: [kick, kick] }, automation: [] },
      { name: 'B', mode: 'once', bars: 2, tracks: { drumB: [hats, hats] }, automation: [{ t: 0, p: 'delay.feedback', v: 0.7 }] },
      { name: 'C', mode: 'loop', bars: 2, tracks: { drumB: [hats, hats] }, automation: [] },
    ]);
    const { arrangement, automation } = dropSections(song, 1);
    const cut = { ...song, arrangement, automation };
    expect(songProblems(cut)).toEqual([]);
    expect(arrangement.length).toBe(2);
    expect(arrangement.sections.map((s) => s.name)).toEqual(['A']);
    expect(automation.every((e) => e.t < 32)).toBe(true);
    expect(() => dropSections(song, 3)).toThrow(/no section 3/);
    expect(() => dropSections(song, 0)).toThrow(/first bar/);
  });
});

describe('trimSections', () => {
  /** A set of three sections: patterns shared and not, a filter sweep across the cut, a tempo ramp. */
  function set(): Song {
    return apply(blankLiveSong('Set', 130), [
      {
        name: 'Intro', mode: 'once', bars: 4, tracks: { drumB: [kick, kick, kick, hats], bass1: [riff, riff, null, riff] },
        automation: [{ t: 0, p: 'bass1.cutoff', v: 0.2 }, { t: 40, p: 'bass1.cutoff', v: 0.6 }],
        tempo: [{ t: 32, bpm: 130 }, { t: 63, bpm: 134 }],
      },
      {
        name: 'Groove', mode: 'loop', bars: 2, tracks: { drumB: [hats, hats], bass2: [riff, riff] },
        automation: [{ t: 16, p: 'bass1.cutoff', v: 0.9 }, { t: 0, p: 'delay.feedback', v: 0.5 }],
      },
      { name: 'Drop', mode: 'loop', bars: 2, tracks: { drumB: [kick, hats] }, automation: [] },
    ]);
  }

  it('the song from the section on plays as before: same patterns, knob values and tempo at every step', () => {
    const song = set();
    const r = trimSections(song, 1);
    expect(r.bars).toBe(4);
    expect(songProblems(r.song)).toEqual([]);
    expect(r.song.arrangement.sections.map((s) => [s.start, s.name])).toEqual([[0, 'Groove'], [2, 'Drop']]);
    for (let t = 0; t < 4 * 16; t++) {
      const was = t + 64;
      for (const tr of TRACK_IDS) {
        const a = song.arrangement.tracks[tr][was >> 4];
        const b = r.song.arrangement.tracks[tr][t >> 4];
        expect(b < 0 ? null : r.song.patterns[tr][b]).toEqual(a < 0 ? null : song.patterns[tr][a]);
      }
      for (const p of ['bass1.cutoff', 'delay.feedback'] as const) {
        expect(valueAt(r.song.automation, p, t, r.song.params[p])).toBeCloseTo(valueAt(song.automation, p, was, song.params[p]), 12);
      }
      expect(tempoAt(r.song.tempoMap, t, r.song.tempo)).toBe(tempoAt(song.tempoMap, was, song.tempo));
    }
  });

  it('empties the slots only the cut bars played, and the cut sections can be played again as they were', () => {
    const song = set();
    const r = trimSections(song, 1);
    // The riff on bass1 played only in the intro; the kick and hats play on.
    expect(r.freed).toEqual([{ track: 'bass1', index: song.arrangement.tracks.bass1[0] }]);
    expect(isPatternEmpty(r.song.patterns.bass1[song.arrangement.tracks.bass1[0]])).toBe(true);

    const again = apply(r.song, [{ ...r.cut[0], mode: 'loop' }]);
    const at = again.arrangement.sections[2].start;
    for (let b = 0; b < 4; b++) {
      for (const tr of TRACK_IDS) {
        const a = song.arrangement.tracks[tr][b];
        const c = again.arrangement.tracks[tr][at + b];
        expect(c < 0 ? null : again.patterns[tr][c]).toEqual(a < 0 ? null : song.patterns[tr][a]);
      }
    }
    for (let t = 0; t < 64; t++) {
      expect(valueAt(again.automation, 'bass1.cutoff', at * 16 + t, again.params['bass1.cutoff'])).toBeCloseTo(valueAt(song.automation, 'bass1.cutoff', t, song.params['bass1.cutoff']), 12);
      expect(tempoAt(again.tempoMap, at * 16 + t, again.tempo)).toBe(tempoAt(song.tempoMap, t, song.tempo));
    }
  });
});
