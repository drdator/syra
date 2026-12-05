import { describe, expect, it } from 'vitest';
import { BASS_BASE_NOTE } from '../../model/ids';
import { bass, chord, render, setup, song } from '../test/harness';

const S = 6000; // frames per step at 120 bpm, 48 kHz
const C = BASS_BASE_NOTE;

/** The notes a bass was asked to play: [step, note above the bass's C]. */
function notes(s: ReturnType<typeof setup>, dev = 'bass1') {
  return s.rig.log.find(dev, 'noteOn').map((c) => [c.frame / S, (c.args[0] as number) - C]);
}

/** C E G on every beat, for the steps given. */
function arp(sg: ReturnType<typeof song>, dev: 'bass1' | 'bass2', steps: number[], length = 16) {
  const line = [0, 4, 7];
  bass(sg, dev, 0, Object.fromEntries(steps.map((st, k) => [st, { note: line[k % 3] }])), length);
}

describe('a bass that follows the chords', () => {
  it('plays as written with the switch off, and over the chord with it on', () => {
    const make = (follow: number) => {
      const sg = song(120);
      sg.params['bass1.follow'] = follow;
      arp(sg, 'bass1', [0, 1, 2]);
      chord(sg, 0, { 0: { note: 9, chord: 1 } }); // A minor
      const s = setup(sg);
      s.core.play();
      render(s, S * 3, 128);
      return notes(s);
    };
    expect(make(0)).toEqual([[0, 0], [1, 4], [2, 7]]);
    expect(make(1)).toEqual([[0, -3], [1, 0], [2, 4]]);
  });

  it('changes with the chords, holding each one until the next is struck', () => {
    const sg = song(120);
    sg.params['bass1.follow'] = 1;
    bass(sg, 'bass1', 0, Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map((st) => [st, { note: st % 2 ? 4 : 0 }])), 8);
    // A minor on step 0 (tied over step 1), F major 7 on step 4, a rest everywhere else.
    chord(sg, 0, { 0: { note: 9, chord: 1, tie: true }, 4: { note: 5, chord: 2 } }, 8);
    const s = setup(sg);
    s.core.play();
    render(s, S * 8, 128);
    expect(notes(s)).toEqual([[0, -3], [1, 0], [2, -3], [3, 0], [4, 5], [5, 9], [6, 5], [7, 9]]);
  });

  it('is on the first chord of the pattern before it sounds, not on the last one', () => {
    const sg = song(120);
    sg.params['bass1.follow'] = 1;
    bass(sg, 'bass1', 0, { 0: {}, 2: {}, 5: {}, 7: {} }, 8);
    // Stabs off the beat: D on step 2, G on step 6.
    chord(sg, 0, { 2: { note: 2 }, 6: { note: 7 } }, 8);
    const s = setup(sg);
    s.core.play();
    render(s, S * 10, 128);
    expect(notes(s)).toEqual([[0, 2], [2, 2], [5, 2], [7, -5], [8, 2]]);
  });

  it('follows a chord track that is muted, and one of another length', () => {
    const sg = song(120);
    sg.params['bass1.follow'] = 1;
    sg.params['chord.mute'] = 1;
    bass(sg, 'bass1', 0, { 0: {} }, 1);
    chord(sg, 0, { 0: { note: 2 }, 1: { note: 4 }, 2: { note: 5 } }, 3);
    const s = setup(sg);
    s.core.play();
    render(s, S * 7, 128);
    expect(notes(s)).toEqual([[0, 2], [1, 4], [2, 5], [3, 2], [4, 4], [5, 5], [6, 2]]);
  });

  it('ignores chords beyond the length of the chord pattern', () => {
    const sg = song(120);
    sg.params['bass1.follow'] = 1;
    bass(sg, 'bass1', 0, { 0: {}, 1: {} }, 2);
    chord(sg, 0, { 1: { note: 2 }, 3: { note: 7 } }, 2);
    const s = setup(sg);
    s.core.play();
    render(s, S * 4, 128);
    expect(notes(s)).toEqual([[0, 2], [1, 2], [2, 2], [3, 2]]);
  });

  it('plays as written when there is no chord to follow', () => {
    const sg = song(120);
    sg.params['bass1.follow'] = 1;
    arp(sg, 'bass1', [0, 1, 2]);
    let s = setup(sg);
    s.core.play();
    render(s, S * 3, 128);
    expect(notes(s)).toEqual([[0, 0], [1, 4], [2, 7]]);

    // Song mode, the chord track silent in the bar: as written there, over the chord in the next.
    chord(sg, 0, { 0: { note: 5 } });
    sg.arrangement.length = 2;
    for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf'] as const) sg.arrangement.tracks[t] = [0, 0];
    sg.arrangement.tracks.chord = [-1, 0];
    sg.arrangement.loop.end = 2;
    s = setup(sg);
    s.core.setMode('song');
    s.core.play();
    render(s, S * 19, 128);
    expect(notes(s)).toEqual([[0, 0], [1, 4], [2, 7], [16, 5], [17, 9], [18, 12]]);
  });

  it('is a switch of each bass on its own, heard from the next step', () => {
    const sg = song(120);
    sg.params['bass2.follow'] = 1;
    bass(sg, 'bass1', 0, { 0: {} }, 1);
    bass(sg, 'bass2', 0, { 0: { note: 4, oct: 1 } }, 1);
    chord(sg, 0, { 0: { note: 10, chord: 3 } }); // B flat minor 7
    const s = setup(sg);
    s.core.play();
    render(s, S * 2, 128);
    s.core.setParam('bass1.follow', 1);
    s.core.setParam('bass2.follow', 0);
    render(s, S * 2, 128);
    expect(notes(s, 'bass1')).toEqual([[0, 0], [1, 0], [2, -2], [3, -2]]);
    expect(notes(s, 'bass2')).toEqual([[0, 13], [1, 13], [2, 16], [3, 16]]);
  });

  it('hears an edit of the chord pattern at once, and slides between the notes it moved', () => {
    const sg = song(120);
    sg.params['bass1.follow'] = 1;
    bass(sg, 'bass1', 0, { 0: { slide: true }, 1: {} }, 2);
    const p = chord(sg, 0, { 0: { note: 3 } }, 2);
    const s = setup(sg);
    s.core.play();
    render(s, S * 2, 128);
    p.steps[1] = { ...p.steps[0], note: 8 };
    s.core.setPattern('chord', 0, p);
    render(s, S * 2, 128);
    expect(s.rig.log.find('bass1', 'noteOn').map((c) => [c.frame / S, (c.args[0] as number) - C, c.args[2]])).toEqual([
      [0, 3, false],
      [1, 3, true],
      [2, 3, false],
      [3, -4, true],
    ]);
  });
});
