/**
 * Drum rolls and chances through the engine as the web app runs it, with the song as the app's
 * glue hands it over (plainSong, plainPattern). That a roll is its hits to the sample is the
 * business of the engine's own tests (rust/tests/core.rs); here it is that they arrive.
 */
import { describe, expect, it } from 'vitest';
import { drumPattern, drumTable } from '../model/rolls';
import { TRACK_IDS } from '../model/ids';
import type { Song } from '../model/types';
import { plainSong } from './MessageEngine';
import { drum, song as emptySong } from './test/songs';
import { LiveCore } from './test/wasm';

const FS = 48000;
/** At 120 BPM a step is 6000 frames. */
const STEP = 6000;
const HAT = 10;

/** Render `frames` frames of the song's selected patterns going round; the left channel. */
function play(song: Song, frames: number, edit?: (core: LiveCore) => void): Float32Array {
  const core = new LiveCore(FS).start(plainSong(song), 'pattern');
  edit?.(core);
  const out = new Float32Array(frames);
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  for (let done = 0; done < frames; done += 128) {
    core.process(L, R);
    out.set(L.subarray(0, Math.min(128, frames - done)), done);
  }
  core.dispose();
  return out;
}

/** The frames at which the sound starts again after near silence: the hits. */
function onsets(x: Float32Array, quiet = 300): number[] {
  const out: number[] = [];
  let silent = quiet;
  for (let i = 0; i < x.length; i++) {
    if (Math.abs(x[i]) > 0.02) {
      if (silent >= quiet) out.push(i);
      silent = 0;
    } else silent++;
  }
  return out;
}

/** A song with a short closed hat on the given steps of Drum A, and nothing else. */
function hats(steps: number[], hit: 1 | 2 = 1): Song {
  const s = emptySong(120);
  s.shuffle = 0;
  drum(s, 'drumA', 0, HAT, steps, hit);
  s.params['drumA.ch.decay'] = 0;
  s.params['drumA.reverbSend'] = 0;
  s.params['drumA.delaySend'] = 0;
  return s;
}

const withRolls = (s: Song, at: Record<number, number>, chance: Record<number, number> = {}): Song => {
  const p = s.patterns.drumA[0];
  const rolls = drumTable(p.rows.length, 1);
  const odds = drumTable(p.rows.length, 100);
  for (const [step, n] of Object.entries(at)) rolls[HAT][Number(step)] = n;
  for (const [step, c] of Object.entries(chance)) odds[HAT][Number(step)] = c;
  s.patterns.drumA[0] = drumPattern(p.length, p.rows, rolls, odds);
  return s;
};

const near = (frames: number[], want: number[]) => {
  expect(frames).toHaveLength(want.length);
  // A hit is heard a little after it is struck: the time its sound takes to rise.
  frames.forEach((f, i) => expect(Math.abs(f - want[i]), `hit ${i} at ${f}, not ${want[i]}`).toBeLessThan(200));
};

describe('drum rolls and chances in the engine of the web app', () => {
  it('a rolled hit plays that many times, evenly over its step', () => {
    // Hats on steps 0, 4 and 8; one bar.
    near(onsets(play(hats([0, 4, 8]), 16 * STEP)), [0, 4 * STEP, 8 * STEP]);
    const rolled = onsets(play(withRolls(hats([0, 4, 8]), { 0: 2, 4: 3, 8: 4 }), 16 * STEP));
    near(rolled, [0, STEP / 2, 4 * STEP, 4 * STEP + STEP / 3, 4 * STEP + (2 * STEP) / 3, 8 * STEP, 8.25 * STEP, 8.5 * STEP, 8.75 * STEP]);
  });

  it('the glue hands the rolls over with a pattern that is edited while it plays', () => {
    const s = hats([0]);
    const edited = withRolls(hats([0]), { 0: 4 });
    const live = play(s, 32 * STEP, (core) => core.send({ t: 'pat', track: TRACK_IDS.indexOf('drumA'), index: 0, pattern: plainSong(edited).patterns.drumA[0] }));
    near(onsets(live).slice(0, 4), [0, STEP / 4, STEP / 2, (3 * STEP) / 4]);
    expect(plainSong(edited).patterns.drumA[0].rolls![HAT][0]).toBe(4);
    expect(plainSong(s).patterns.drumA[0]).toEqual({ length: 16, rows: s.patterns.drumA[0].rows });
  });

  it('a hit with a chance plays some of the times round, and a roll with it plays whole or not at all', () => {
    const steps = Array.from({ length: 16 }, (_, i) => i);
    const bars = 16;
    const all = onsets(play(hats(steps), bars * 16 * STEP)).length;
    expect(all).toBe(bars * 16);
    const counts = [75, 50, 25].map((c) => onsets(play(withRolls(hats(steps), {}, Object.fromEntries(steps.map((i) => [i, c]))), bars * 16 * STEP)).length);
    // About that share of the hits, fewer the lower the chance.
    counts.forEach((n, i) => {
      const share = n / all;
      const want = [0.75, 0.5, 0.25][i];
      expect(Math.abs(share - want), `${[75, 50, 25][i]}%: ${n} of ${all}`).toBeLessThan(0.1);
    });
    expect(counts[0]).toBeGreaterThan(counts[1]);
    expect(counts[1]).toBeGreaterThan(counts[2]);
    // No bar is the bar before it: the pattern does not play the same on every pass.
    const half = play(withRolls(hats(steps), {}, Object.fromEntries(steps.map((i) => [i, 50]))), 4 * 16 * STEP);
    const bar = (n: number) => onsets(half.subarray(n * 16 * STEP, (n + 1) * 16 * STEP), 300).map((f) => Math.round(f / STEP)).join(',');
    expect(new Set([bar(0), bar(1), bar(2), bar(3)]).size).toBeGreaterThan(2);

    // A hat on every other step, each rolled into two with a chance of 50%: the hits come in pairs.
    const even = steps.filter((i) => i % 2 === 0);
    const pairs = onsets(play(withRolls(hats(even), Object.fromEntries(even.map((i) => [i, 2])), Object.fromEntries(even.map((i) => [i, 50]))), 8 * 16 * STEP));
    expect(pairs.length % 2).toBe(0);
    expect(pairs.length).toBeGreaterThan(20);
    expect(pairs.length).toBeLessThan(2 * 8 * 8 - 20);
    for (let i = 0; i < pairs.length; i += 2) expect(Math.abs(pairs[i + 1] - pairs[i] - STEP / 2)).toBeLessThan(200);
  });
});
