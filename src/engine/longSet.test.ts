import { describe, expect, it } from 'vitest';
import { STEPS_PER_BAR, TRACK_IDS } from '../model/ids';
import { appendSections, blankLiveSong, sectionAsNew, sectionAt, trimSections, withAppended, type NewSection } from '../model/live';
import { randomBassPattern, randomDrumPattern } from '../model/ops';
import { songProblems } from '../model/serialize';
import { seeded } from '../model/testing';
import type { Song } from '../model/types';
import { setup } from './test/harness';

const SR = 48000;
const CHUNK = 1024;

/**
 * A rolling live set played for 30 minutes through the engine, as the store drives it: sections
 * arrive while the last one loops, playback moves into them, and what has played is cut off the
 * front. Sometimes a cut section comes back.
 */
describe('a 30-minute rolling set', () => {
  it('streams every section in order with even steps, and the song stays small', () => {
    const rnd = seeded(7);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
    let id = 0;
    const fresh = (): NewSection => {
      const bars = pick([2, 4, 8, 16]);
      const drums = randomDrumPattern('drumB', rnd);
      const bass = randomBassPattern(rnd);
      const other = randomBassPattern(rnd);
      const sec: NewSection = {
        name: `S${id++}`,
        mode: rnd() < 0.3 ? 'once' : 'loop',
        bars,
        tracks: { drumB: Array(bars).fill(drums), bass1: Array.from({ length: bars }, (_, b) => (b % 4 === 3 ? other : bass)) },
        automation: [{ t: 0, p: 'bass1.cutoff', v: rnd() }, { t: bars * 8, p: 'bass1.cutoff', v: rnd() }],
      };
      if (rnd() < 0.2) sec.tempo = [{ t: 0, bpm: 126 + Math.round(rnd() * 8) }, { t: bars * 16 - 1, bpm: 126 + Math.round(rnd() * 8) }];
      return sec;
    };

    let song: Song = blankLiveSong('Soak', 130);
    const cut: NewSection[] = [];
    const add = () => {
      const list = [fresh()];
      if (cut.length && rnd() < 0.25) list.push({ ...structuredClone(pick(cut)), name: `S${id++}` });
      list.push(fresh());
      list[list.length - 1].mode = 'loop';
      song = withAppended(song, appendSections(song, list));
    };
    add();
    const s = setup(song, SR);
    s.core.setMode('song');
    s.core.setLive(true);
    s.core.play(0);

    const entered: number[] = [];
    let prev: { step: number; frame: number; tempo: number } | null = null;
    let longest = 0;
    let cuts = 0;
    const end = 30 * 60 * SR;
    while (s.core.now < end) {
      s.core.process(new Float32Array(CHUNK), new Float32Array(CHUNK), CHUNK);
      let reached = -1;
      for (let p = s.core.positions.shift(); p; p = s.core.positions.shift()) {
        if (!p.playing) continue;
        if (prev) {
          // Every step lasts as long as the tempo it started at says, across cuts and section changes.
          expect(Math.abs(p.frame - prev.frame - (SR * 15) / prev.tempo)).toBeLessThanOrEqual(1);
        }
        prev = { step: p.step, frame: p.frame, tempo: p.tempo };
        reached = p.step;
      }
      if (reached < 0) continue;
      const arr = song.arrangement;
      const cur = sectionAt(arr, Math.floor(reached / STEPS_PER_BAR));
      const name = Number(arr.sections[cur].name.slice(1));
      if (entered[entered.length - 1] !== name) entered.push(name);
      if (arr.sections[cur].start > 0) {
        const r = trimSections(song, cur);
        cut.push(...r.cut);
        song = r.song;
        cuts++;
        s.core.shiftBack(r.bars);
        s.core.setTempo(song.tempo);
        s.core.setTempoMap(song.tempoMap);
        for (const f of r.freed) s.core.setPattern(f.track, f.index, song.patterns[f.track][f.index]);
        s.core.setArrangement(song.arrangement);
        s.core.setAutomation(song.automation);
        if (cuts % 10 === 0) expect(songProblems(song)).toEqual([]);
      }
      // The agent keeps a section or two ahead.
      if (song.arrangement.sections.length - sectionAt(song.arrangement, Math.floor(s.core.step / STEPS_PER_BAR)) < 2) {
        const before = song;
        add();
        for (const t of TRACK_IDS) song.patterns[t].forEach((p, i) => p !== before.patterns[t][i] && s.core.setPattern(t, i, p));
        s.core.setTempo(song.tempo);
        s.core.setTempoMap(song.tempoMap);
        s.core.setArrangement(song.arrangement);
        s.core.setAutomation(song.automation);
      }
      longest = Math.max(longest, song.arrangement.length);
    }

    expect(s.core.playing).toBe(true);
    // Every section played, one after the other, none skipped or played twice.
    expect(entered.length).toBeGreaterThan(100);
    const gaps = entered.map((n, i) => [i, n]).filter(([i, n]) => i > 0 && n !== entered[i - 1] + 1);
    expect(gaps).toEqual([]);
    expect(cut.length).toBeGreaterThan(100);
    expect(longest).toBeLessThan(80);
  });
});
