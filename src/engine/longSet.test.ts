import { describe, expect, it } from 'vitest';
import { STEPS_PER_BAR, TRACK_IDS } from '../model/ids';
import { appendSections, blankLiveSong, sectionAt, trimSections, withAppended, type NewSection } from '../model/live';
import { randomBassPattern, randomDrumPattern } from '../model/ops';
import { songProblems } from '../model/serialize';
import { seeded } from '../model/testing';
import type { Song } from '../model/types';
import type { ToWorklet } from './protocol';
import { LiveCore } from './test/wasm';

const SR = 48000;
/** A render quantum, as the worklet renders. */
const CHUNK = 128;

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
    const core = new LiveCore(SR);
    for (const m of [{ t: 'load', song }, { t: 'mode', mode: 'song' }, { t: 'live', on: true }, { t: 'play', bar: 0 }] as ToWorklet[]) core.send(m);
    const pattern = (t: (typeof TRACK_IDS)[number], index: number): ToWorklet => ({ t: 'pat', track: TRACK_IDS.indexOf(t), index, pattern: song.patterns[t][index] });

    const entered: number[] = [];
    /** When the step after the last one reported is due, in frames (fractional, as the clock keeps it). */
    let due = 0;
    let late = 0;
    let steps = 0;
    let playing = false;
    let longest = 0;
    let cuts = 0;
    let trimmed = 0;
    const L = new Float32Array(CHUNK);
    const R = new Float32Array(CHUNK);
    const chunks = Math.ceil((30 * 60 * SR) / CHUNK);
    for (let c = 0; c < chunks; c++) {
      core.process(L, R);
      let reached = -1;
      for (const p of core.take()) {
        if (p.t === 'error') throw new Error(p.message);
        if (p.t !== 'pos') continue;
        playing = p.playing;
        if (!p.playing) continue;
        // Every step lasts as long as the tempo it started at says, across cuts and section changes:
        // it is reported by the block that renders the frame it is due on.
        const frame = Math.ceil(due - 1e-6);
        if (frame < c * CHUNK - 1 || frame > (c + 1) * CHUNK) late++;
        due += (SR * 15) / p.bpm;
        steps++;
        // Reported before the engine had the last cut: in song time from before it.
        reached = p.step - (trimmed - p.trimmed) * STEPS_PER_BAR;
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
        trimmed += r.bars;
        reached -= r.bars * STEPS_PER_BAR;
        core.send({
          t: 'batch',
          ms: [
            { t: 'shift', bars: r.bars },
            { t: 'tempo', v: song.tempo },
            { t: 'tm', p: song.tempoMap },
            ...r.freed.map((f) => pattern(f.track, f.index)),
            { t: 'arr', arrangement: song.arrangement },
            { t: 'auto', events: song.automation },
          ],
        });
        if (cuts % 10 === 0) expect(songProblems(song)).toEqual([]);
      }
      // The agent keeps a section or two ahead.
      if (song.arrangement.sections.length - sectionAt(song.arrangement, Math.floor(reached / STEPS_PER_BAR)) < 2) {
        const before = song;
        add();
        const changed: ToWorklet[] = [];
        for (const t of TRACK_IDS) song.patterns[t].forEach((p, i) => p !== before.patterns[t][i] && changed.push(pattern(t, i)));
        core.send({
          t: 'batch',
          ms: [...changed, { t: 'tempo', v: song.tempo }, { t: 'tm', p: song.tempoMap }, { t: 'arr', arrangement: song.arrangement }, { t: 'auto', events: song.automation }],
        });
      }
      longest = Math.max(longest, song.arrangement.length);
    }
    core.dispose();

    expect(playing).toBe(true);
    // Thirty minutes of sixteenths at about 130 bpm, none of them early or late.
    expect(steps).toBeGreaterThan(15000);
    expect(late).toBe(0);
    // Every section played, one after the other, none skipped or played twice.
    expect(entered.length).toBeGreaterThan(100);
    const gaps = entered.map((n, i) => [i, n]).filter(([i, n]) => i > 0 && n !== entered[i - 1] + 1);
    expect(gaps).toEqual([]);
    expect(cut.length).toBeGreaterThan(100);
    expect(longest).toBeLessThan(80);
  });
});
