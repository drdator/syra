import { createEmptySong } from '../../model/factory';
import type { DrumHit, Song } from '../../model/types';

/** A small hand-written song so the preview has something to look at and hear. */
export function demoSong(): Song {
  const song = createEmptySong();
  song.name = 'Litmus test';
  song.tempo = 128;
  song.shuffle = 0.12;

  // Bass 1, A1: a classic-shaped acid line (original).
  const line: [number, number, boolean, boolean, -1 | 0 | 1][] = [
    // note, step, accent, slide, oct
    [0, 0, true, false, 0],
    [0, 1, false, false, 1],
    [3, 3, false, true, 0],
    [5, 4, true, false, 0],
    [0, 6, false, false, 0],
    [10, 7, false, true, 0],
    [12, 8, true, false, 0],
    [7, 10, false, false, -1],
    [3, 11, false, true, 0],
    [5, 12, false, false, 0],
    [0, 14, true, false, 1],
    [8, 15, false, false, 0],
  ];
  for (const [note, step, accent, slide, oct] of line) {
    song.patterns.bass1[0].steps[step] = { note, gate: true, accent, slide, oct };
  }
  // A2 variation, 12 steps long.
  song.patterns.bass1[1].length = 12;
  for (let i = 0; i < 12; i += 2) song.patterns.bass1[1].steps[i] = { note: [0, 7, 5, 3, 10, 12][i / 2], gate: true, accent: i % 4 === 0, slide: i === 6, oct: 0 };

  // Bass 2: a slower counter line.
  for (const [note, step] of [[7, 0], [7, 4], [5, 8], [3, 12], [2, 14]] as const) {
    song.patterns.bass2[0].steps[step] = { note, gate: true, accent: step === 0, slide: step === 12, oct: -1 };
  }

  // Drum A: kick, clap, hats.
  const setRow = (rows: DrumHit[][], v: number, steps: number[], accentSteps: number[] = []) => {
    for (const s of steps) rows[v][s] = accentSteps.includes(s) ? 2 : 1;
  };
  const a = song.patterns.drumA[0].rows;
  setRow(a, 0, [0, 4, 8, 12, 14], [0, 8]);
  setRow(a, 6, [4, 12], [12]);
  setRow(a, 10, [2, 6, 10, 14], [6]);
  setRow(a, 9, [7, 15]);
  setRow(a, 7, [3, 11]);
  // Drum B: busier pattern.
  const b = song.patterns.drumB[0].rows;
  setRow(b, 0, [0, 8, 10]);
  setRow(b, 1, [4, 12], [12]);
  setRow(b, 10, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [2, 6, 10, 14]);
  setRow(b, 8, [0, 8]);
  song.patterns.drumB[1].length = 8;
  setRow(song.patterns.drumB[1].rows, 0, [0, 3, 6]);

  // Filter triggers.
  for (const s of [0, 3, 6, 10, 12]) song.patterns.pcf[0].steps[s] = true;

  // Arrangement: 16 bars with some variation and gaps.
  const t = song.arrangement.tracks;
  for (let bar = 0; bar < 16; bar++) {
    t.bass1[bar] = bar < 2 ? -1 : bar % 4 === 3 ? 1 : 0;
    t.bass2[bar] = bar < 8 ? -1 : 0;
    t.drumA[bar] = 0;
    t.drumB[bar] = bar < 4 ? -1 : bar % 8 === 7 ? 1 : 0;
    t.pcf[bar] = bar >= 4 ? 0 : -1;
  }
  song.arrangement.loop = { enabled: true, start: 4, end: 12 };

  song.params['bass1.cutoff'] = 0.32;
  song.params['bass1.reso'] = 0.78;
  song.params['bass1.envmod'] = 0.66;
  song.params['bass2.wave'] = 1;
  song.params['bass2.cutoff'] = 0.5;
  song.params['pcf.target'] = 3;
  song.params['comp.target'] = 1;
  song.params['bass1.delaySend'] = 0.3;
  song.params['bass1.dist'] = 1;
  return song;
}
