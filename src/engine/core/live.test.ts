import { describe, expect, it } from 'vitest';
import type { Section, Song } from '../../model/types';
import { GLIDE_STEPS } from './SynthCore';
import { render, setup, song } from '../test/harness';

const S = 6000; // 120 bpm at 48 kHz
const BAR = 16 * S;

/** Six bars: A (bars 0-1, loops), B (bar 2, once), C (bars 3-5, loops). */
function liveSong(sections: Section[] = [
  { start: 0, mode: 'loop', name: 'A' },
  { start: 2, mode: 'once', name: 'B' },
  { start: 3, mode: 'loop', name: 'C' },
]): Song {
  const sg = song(120);
  sg.arrangement.length = 6;
  sg.arrangement.sections = sections;
  return sg;
}

function playLive(sg: Song) {
  const s = setup(sg);
  s.core.setMode('song');
  s.core.setLive(true);
  s.core.play(0);
  return s;
}

/** The bar each bar line played since `from` (an index into the positions). */
const barsPlayed = (s: ReturnType<typeof setup>, from = 0) => s.positions.slice(from).filter((p) => p.playing && p.step % 16 === 0).map((p) => p.step / 16);

describe('live sections', () => {
  it('streams from section to section, and the last one starts over until more arrives', () => {
    const s = playLive(liveSong([{ start: 0, mode: 'loop', name: 'A' }]));
    render(s, 8 * BAR);
    expect(barsPlayed(s)).toEqual([0, 1, 2, 3, 4, 5, 0, 1]);
    // More arrives while it plays: playback goes on into it at the end of the pass.
    s.core.loadSong(liveSong());
    const mark = s.positions.length;
    render(s, 6 * BAR);
    expect(barsPlayed(s, mark)).toEqual([2, 3, 4, 5, 3, 4]);
    expect(s.core.playing).toBe(true);
  });

  it('without live the sections are only marks: the song plays through and ends', () => {
    const s = setup(liveSong());
    s.core.setMode('song');
    s.core.play(0);
    render(s, 7 * BAR);
    expect(barsPlayed(s)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(s.core.playing).toBe(false);
  });

  it('hold keeps a loop section until advance, which is used up by leaving; a once section is never held', () => {
    const s = playLive(liveSong([
      { start: 0, mode: 'once', name: 'build' },
      { start: 2, mode: 'loop', name: 'drop' },
      { start: 4, mode: 'loop', name: 'next' },
    ]));
    s.core.setHold(true);
    render(s, 6 * BAR);
    expect(barsPlayed(s)).toEqual([0, 1, 2, 3, 2, 3]);
    s.core.setAdvance(true);
    const mark = s.positions.length;
    render(s, 6 * BAR);
    expect(barsPlayed(s, mark)).toEqual([4, 5, 4, 5, 4, 5]);
  });

  it('skip goes to the next section at the next bar line', () => {
    const s = playLive(liveSong());
    render(s, 5 * S);
    s.core.skipSection();
    render(s, 2 * BAR);
    // Bar 1, the rest of section A, is left out.
    expect(barsPlayed(s)).toEqual([0, 2, 3]);
  });

  it('cutting played bars off the front goes on from the same place, without a gap or a doubled step', () => {
    const sg = liveSong([{ start: 0, mode: 'once', name: 'A' }, { start: 2, mode: 'loop', name: 'B' }]);
    sg.arrangement.length = 4;
    sg.arrangement.tracks.bass1 = [0, 1, 2, 3];
    const s = playLive(sg);
    render(s, 3 * BAR + 5 * S + S / 2);
    const mark = s.positions.length;
    // What the store sends when playback is in B: B alone, two bars earlier.
    s.core.shiftBack(2);
    s.core.setArrangement({ length: 2, tracks: { ...sg.arrangement.tracks, bass1: [2, 3] }, loop: sg.arrangement.loop, sections: [{ start: 0, mode: 'loop', name: 'B' }] });
    render(s, 4 * BAR);
    const after = s.positions.slice(mark - 1).filter((p) => p.playing);
    // The step before the cut is bar 3, step 5; the next one is the same bar's step 6, as bar 1.
    expect(after.map((p) => p.step).slice(0, 3)).toEqual([3 * 16 + 5, 16 + 6, 16 + 7]);
    expect(after.slice(1).every((p) => p.trimmed === 2)).toBe(true);
    for (let i = 1; i < after.length; i++) expect(after[i].frame - after[i - 1].frame).toBe(S);
    // B keeps looping, playing the same patterns as before the cut.
    expect(barsPlayed(s, mark)).toEqual([0, 1, 0, 1]);
    expect(s.positions.slice(mark).filter((p) => p.step % 16 === 0).map((p) => p.active[0])).toEqual([2, 3, 2, 3]);
  });

  describe('knobs', () => {
    /** Bass 1 Cutoff: 0.2, then 0.8 from section C on. */
    function autoSong() {
      const sg = liveSong();
      sg.automation = [
        { t: 0, p: 'bass1.cutoff', v: 0.2 },
        { t: 48, p: 'bass1.cutoff', v: 0.2 },
        { t: 48, p: 'bass1.cutoff', v: 0.8 },
      ];
      return sg;
    }
    const cutoff = (s: ReturnType<typeof setup>) =>
      s.rig.log.find('bass1', 'setParam').filter((c) => c.args[0] === 'cutoff').map((c) => [c.frame / S, c.args[1] as number]);

    it('glide onto the automation of the section playback enters, instead of jumping', () => {
      const s = playLive(autoSong());
      render(s, 4 * BAR + S);
      const c = cutoff(s).filter(([step]) => step >= 48);
      expect(c.length).toBe(GLIDE_STEPS);
      c.forEach(([step, v], k) => {
        expect(step).toBe(48 + k);
        expect(v).toBeCloseTo(0.2 + (0.6 * (k + 1)) / GLIDE_STEPS, 12);
      });
    });

    it('a knob the player holds stays while its section repeats, then glides from the hand onto the next automation', () => {
      const s = playLive(autoSong());
      s.core.setHold(true);
      render(s, 4 * S);
      s.core.latchParam('bass1.cutoff', 0.5);
      render(s, 3 * BAR);
      // Section A started over twice without touching it.
      expect(cutoff(s).filter(([step]) => step > 4)).toEqual([]);
      s.core.setAdvance(true);
      render(s, 3 * BAR);
      // B has no automation for it: it keeps the hand's value. C glides it from there.
      const c = cutoff(s).filter(([step]) => step > 4);
      expect(c[0][1]).toBeCloseTo(0.5 + 0.3 / GLIDE_STEPS, 12);
      expect(c[c.length - 1][1]).toBe(0.8);
    });
  });

  describe('tempo', () => {
    const SR = 48000;
    const stepLen = (bpm: number) => (SR * 60) / bpm / 4;
    /** [step, frames until the next step, tempo reported] for every step played. */
    const steps = (s: ReturnType<typeof setup>) =>
      s.positions.filter((p) => p.playing).map((p, i, all) => [p.step, all[i + 1] ? all[i + 1].frame - p.frame : NaN, p.tempo] as const);

    it('the tempo track ramps step by step, and every step lasts as long as the tempo at its start says', () => {
      const sg = liveSong([]);
      sg.tempoMap = [{ t: 0, bpm: 120 }, { t: 16, bpm: 120 }, { t: 48, bpm: 180 }];
      const s = setup(sg);
      s.core.setMode('song');
      s.core.play(0);
      render(s, 5 * BAR);
      for (const [step, len, tempo] of steps(s).slice(0, -1)) {
        const want = step < 16 ? 120 : step < 48 ? 120 + (60 * (step - 16)) / 32 : 180;
        expect(tempo).toBeCloseTo(want, 9);
        expect(Math.abs(len - stepLen(want))).toBeLessThanOrEqual(1);
      }
    });

    it('the player\'s tempo glides in, holds while the section repeats, and gives way to a section with tempo of its own', () => {
      const sg = liveSong([{ start: 0, mode: 'loop', name: 'A' }, { start: 2, mode: 'loop', name: 'B' }]);
      sg.tempo = 120;
      sg.tempoMap = [{ t: 0, bpm: 120 }, { t: 32, bpm: 120 }, { t: 32, bpm: 150 }];
      const s = playLive(sg);
      s.core.setHold(true);
      render(s, 4 * S);
      s.core.latchTempo(140);
      render(s, 3 * BAR);
      const held = steps(s).filter(([step]) => step >= 0);
      const after = held.slice(4);
      // A straight glide from 120 to 140 over GLIDE_STEPS steps, then 140 through A's repeats.
      after.slice(0, GLIDE_STEPS).forEach(([, , tempo], k) => expect(tempo).toBeCloseTo(120 + (20 * (k + 1)) / GLIDE_STEPS, 9));
      expect(after.slice(GLIDE_STEPS).every(([, , tempo]) => tempo === 140)).toBe(true);
      s.core.setAdvance(true);
      const mark = s.positions.length;
      render(s, 2 * BAR);
      // Into B, which sets 150: from the hand's 140 onto it.
      const b = s.positions.slice(mark).filter((p) => p.playing && p.step >= 32);
      expect(b[0].tempo).toBeCloseTo(140 + 10 / GLIDE_STEPS, 9);
      expect(b[GLIDE_STEPS].tempo).toBe(150);
    });

    it('releasing the hand glides back to the tempo track; stopping goes back to the song\'s tempo', () => {
      const s = playLive(liveSong([{ start: 0, mode: 'loop', name: 'A' }]));
      render(s, 2 * S);
      s.core.latchTempo(100);
      render(s, 2 * BAR);
      expect(s.core.tempo).toBe(100);
      const mark = s.positions.length;
      s.core.releaseLatches();
      render(s, 2 * BAR);
      const back = s.positions.slice(mark).map((p) => p.tempo);
      back.slice(0, GLIDE_STEPS).forEach((tempo, k) => expect(tempo).toBeCloseTo(100 + (20 * (k + 1)) / GLIDE_STEPS, 9));
      expect(back.slice(GLIDE_STEPS).every((t) => t === 120)).toBe(true);
      s.core.latchTempo(90);
      render(s, BAR);
      s.core.stop();
      expect(s.core.tempo).toBe(120);
    });
  });
});
