import { describe, expect, it } from 'vitest';
import { BASS_BASE_NOTE } from '../../model/ids';
import type { Song } from '../../model/types';
import { bass, chord, render, setup, song } from '../test/harness';

const S = 6000; // frames per step at 120 bpm, 48 kHz
const C = BASS_BASE_NOTE;

/** A song of `transpose.length` bars, every track on pattern A1, each bar transposed as given. */
function bars(sg: Song, transpose: number[]): Song {
  const n = transpose.length;
  sg.arrangement.length = n;
  for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord'] as const) sg.arrangement.tracks[t] = new Array(n).fill(0);
  sg.arrangement.transpose = transpose;
  sg.arrangement.loop = { enabled: false, start: 0, end: n };
  return sg;
}

const bassNotes = (s: ReturnType<typeof setup>, dev = 'bass1') =>
  s.rig.log.find(dev, 'noteOn').map((c) => [c.frame / S, (c.args[0] as number) - C]);
const chords = (s: ReturnType<typeof setup>) => s.rig.log.find('chord', 'noteOn').map((c) => [c.frame / S, c.args[0]]);

describe('transposed bars', () => {
  it('move the basses and the chords of the bar in song mode', () => {
    const sg = bars(song(120), [0, 5, -3]);
    bass(sg, 'bass1', 0, { 0: { note: 0 }, 8: { note: 7 } });
    bass(sg, 'bass2', 0, { 4: { note: 2, oct: -1 } });
    chord(sg, 0, { 0: { note: 9, chord: 1 } }); // A minor: 57 60 64
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, S * 48, 128);
    expect(bassNotes(s)).toEqual([[0, 0], [8, 7], [16, 5], [24, 12], [32, -3], [40, 4]]);
    expect(bassNotes(s, 'bass2')).toEqual([[4, -10], [20, -5], [36, -13]]);
    expect(chords(s)).toEqual([
      [0, [57, 60, 64]],
      [16, [62, 65, 69]],
      [32, [54, 57, 61]],
    ]);
  });

  it('are not heard in pattern mode', () => {
    const sg = bars(song(120), [7, 7]);
    bass(sg, 'bass1', 0, { 0: {} });
    chord(sg, 0, { 0: {} });
    const s = setup(sg);
    s.core.play();
    render(s, S * 17, 128);
    expect(bassNotes(s)).toEqual([[0, 0], [16, 0]]);
    expect(chords(s)).toEqual([[0, [48, 52, 55]], [16, [48, 52, 55]]]);
  });

  it('move a bass that follows the chords together with its chord', () => {
    const sg = bars(song(120), [0, 7]);
    sg.params['bass1.follow'] = 1;
    bass(sg, 'bass1', 0, { 0: { note: 0 }, 1: { note: 4 } });
    chord(sg, 0, { 0: { note: 9, chord: 1 } }); // A minor: the bass plays A, C
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, S * 18, 128);
    expect(bassNotes(s)).toEqual([[0, -3], [1, 0], [16, 4], [17, 7]]);
    expect(chords(s)).toEqual([[0, [57, 60, 64]], [16, [64, 67, 71]]]);
  });

  it('are heard where the song is started and when the loop jumps back', () => {
    const sg = bars(song(120), [0, 2, 4]);
    sg.arrangement.loop = { enabled: true, start: 1, end: 3 };
    bass(sg, 'bass1', 0, { 0: {} });
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play(1);
    render(s, S * 49, 128);
    // Bars 2, 3, 2, 3 of the song, a bar apart from the frame Play was pressed.
    expect(bassNotes(s)).toEqual([[0, 2], [16, 4], [32, 2], [48, 4]]);
  });

  it('follow an edit of the arrangement at the next step, and junk plays as written', () => {
    const sg = bars(song(120), [0]);
    bass(sg, 'bass1', 0, { 0: {}, 1: {}, 2: {} });
    const s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, S, 128);
    s.core.setArrangement({ ...sg.arrangement, transpose: [-12] });
    render(s, S, 128);
    s.core.setArrangement({ ...sg.arrangement, transpose: ['x', 99] as unknown as number[] });
    render(s, S, 128);
    expect(bassNotes(s)).toEqual([[0, 0], [1, -12], [2, 0]]);
    // Out of range is clamped, never an error.
    s.core.setArrangement({ ...sg.arrangement, transpose: [99] });
    s.core.play();
    render(s, 128, 128);
    expect(bassNotes(s).at(-1)![1]).toBe(12);
  });
});
