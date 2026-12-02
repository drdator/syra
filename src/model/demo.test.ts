import { describe, expect, it } from 'vitest';
import { STEPS_PER_BAR, TRACK_IDS } from './ids';
import { normalizeSong, songProblems } from './serialize';
import { createDemoSong } from './demo';
import { isPatternEmpty } from './ops';
import { valueAt } from './automation';

describe('demo song', () => {
  const song = createDemoSong();

  it('is valid and passes normalizeSong unchanged', () => {
    expect(songProblems(song)).toEqual([]);
    expect(normalizeSong(song)).toEqual(song);
    expect(createDemoSong()).toEqual(song); // deterministic, fresh copies
    expect(createDemoSong()).not.toBe(song);
  });

  it('is an acid track of the intended shape', () => {
    expect(song.tempo).toBeGreaterThanOrEqual(126);
    expect(song.tempo).toBeLessThanOrEqual(132);
    expect(song.arrangement.length).toBeGreaterThanOrEqual(24);
    expect(song.arrangement.length).toBeLessThanOrEqual(32);
    const nonEmpty = (t: (typeof TRACK_IDS)[number]) => song.patterns[t].filter((p) => !isPatternEmpty(p)).length;
    expect(nonEmpty('bass1')).toBeGreaterThanOrEqual(3);
    expect(nonEmpty('bass2')).toBeGreaterThanOrEqual(1);
    expect(nonEmpty('drumA')).toBeGreaterThanOrEqual(3);
    expect(nonEmpty('drumB')).toBeGreaterThanOrEqual(2);
    expect(nonEmpty('pcf')).toBeGreaterThanOrEqual(1);
    const accents = song.patterns.bass1[0].steps.filter((s) => s.gate && s.accent).length;
    const slides = song.patterns.bass1[0].steps.filter((s) => s.gate && s.slide).length;
    expect(accents).toBeGreaterThan(1);
    expect(slides).toBeGreaterThan(1);
    expect(song.params['bass1.delaySend']).toBeGreaterThan(0);
    expect(song.params['bass1.dist'] + song.params['bass2.dist'] + song.params['drumA.dist'] + song.params['drumB.dist']).toBeGreaterThan(0);
  });

  it('arrangement references only non-empty patterns and builds up', () => {
    for (const t of TRACK_IDS) {
      for (const p of song.arrangement.tracks[t]) if (p >= 0) expect(isPatternEmpty(song.patterns[t][p]), `${t} ${p}`).toBe(false);
    }
    // Intro has no second bass; peak has every track; breakdown drops the kick.
    expect(song.arrangement.tracks.bass2[0]).toBe(-1);
    expect(TRACK_IDS.every((t) => song.arrangement.tracks[t][18] >= 0)).toBe(true);
    expect(song.arrangement.tracks.drumA[25]).toBe(-1);
    // Selected patterns (pattern mode) are not empty either.
    for (const t of TRACK_IDS) expect(isPatternEmpty(song.patterns[t][song.selected[t]])).toBe(false);
  });

  it('automates the cutoff sweep and the resonance', () => {
    const cut = (bar: number) => valueAt(song.automation, 'bass1.cutoff', bar * STEPS_PER_BAR, song.params['bass1.cutoff']);
    expect(cut(0)).toBe(song.params['bass1.cutoff']);
    expect(cut(8)).toBeGreaterThan(cut(0));
    expect(cut(16)).toBeGreaterThan(cut(8));
    const reso = (bar: number) => valueAt(song.automation, 'bass1.reso', bar * STEPS_PER_BAR, song.params['bass1.reso']);
    expect(reso(27)).toBeGreaterThan(reso(23));
    expect(new Set(song.automation.map((e) => e.p))).toEqual(new Set(['bass1.cutoff', 'bass1.reso', 'bass1.envmod']));
  });
});
