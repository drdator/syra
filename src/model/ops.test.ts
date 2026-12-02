import { describe, expect, it } from 'vitest';
import { KIT_VOICES, MAX_STEPS } from './ids';
import { emptyBassPattern, emptyDrumPattern, emptyPcfPattern } from './factory';
import {
  clearPattern,
  isPatternEmpty,
  randomBassPattern,
  randomDrumPattern,
  randomPcfPattern,
  randomizePattern,
  shiftPattern,
  transposeBass,
  transposeStep,
} from './ops';
import type { BassPattern, BassStep } from './types';
import { normalizeSong } from './serialize';
import { seeded } from './testing';

const note = (n: number, oct: BassStep['oct'] = 0, gate = true): BassStep => ({ note: n, oct, gate, accent: false, slide: false });

function numberedBass(length = MAX_STEPS): BassPattern {
  const p = emptyBassPattern();
  p.length = length;
  p.steps = p.steps.map((_, i) => note(i % 13, 0, i % 2 === 0));
  return p;
}

const deepFreeze = <T>(x: T): T => {
  if (x && typeof x === 'object') {
    Object.values(x).forEach(deepFreeze);
    Object.freeze(x);
  }
  return x;
};

describe('clear', () => {
  it('empties every kind, keeps length, does not mutate', () => {
    const b = deepFreeze(numberedBass(7));
    const c = clearPattern('bass1', b);
    expect(c.length).toBe(7);
    expect(isPatternEmpty(c)).toBe(true);
    expect(c.steps.every((s) => s.note === 0 && s.oct === 0 && !s.accent)).toBe(true);
    const d = emptyDrumPattern('drumB');
    d.rows[0][0] = 2;
    expect(isPatternEmpty(clearPattern('drumB', deepFreeze(d)))).toBe(true);
    const pcf = emptyPcfPattern();
    pcf.steps[3] = true;
    expect(clearPattern('pcf', deepFreeze(pcf)).steps.some(Boolean)).toBe(false);
  });
});

describe('shift', () => {
  it('rotates a full bass pattern left and right', () => {
    const p = deepFreeze(numberedBass());
    const l = shiftPattern(p, -1);
    expect(l.steps[0]).toEqual(p.steps[1]);
    expect(l.steps[15]).toEqual(p.steps[0]);
    const r = shiftPattern(p, 1);
    expect(r.steps[0]).toEqual(p.steps[15]);
    expect(r.steps[1]).toEqual(p.steps[0]);
    expect(shiftPattern(r, -1)).toEqual(p);
    expect(l.steps[0]).not.toBe(p.steps[1]); // copies, not shared objects
  });

  it('rotates only the first `length` steps of a short pattern', () => {
    const p = deepFreeze(numberedBass(5));
    const l = shiftPattern(p, -1);
    expect(l.steps.slice(0, 5).map((s) => s.note)).toEqual([1, 2, 3, 4, 0]);
    expect(l.steps.slice(5)).toEqual(p.steps.slice(5));
    const r = shiftPattern(p, 1);
    expect(r.steps.slice(0, 5).map((s) => s.note)).toEqual([4, 0, 1, 2, 3]);
    expect(r.steps.slice(5)).toEqual(p.steps.slice(5));
  });

  it('length 1 is a no-op', () => {
    const p = deepFreeze(numberedBass(1));
    expect(shiftPattern(p, -1)).toEqual(p);
    expect(shiftPattern(p, 1)).toEqual(p);
  });

  it('moves all drum rows together and leaves steps beyond length', () => {
    const d = emptyDrumPattern('drumA');
    d.length = 8;
    d.rows[0][0] = 2;
    d.rows[10][7] = 1;
    d.rows[3][12] = 1; // beyond length
    const r = shiftPattern(deepFreeze(d), 1);
    expect(r.rows[0][1]).toBe(2);
    expect(r.rows[0][0]).toBe(0);
    expect(r.rows[10][0]).toBe(1);
    expect(r.rows[3][12]).toBe(1);
    expect(r.rows.length).toBe(KIT_VOICES.drumA.length);
  });

  it('rotates pcf steps', () => {
    const p = emptyPcfPattern();
    p.steps[0] = true;
    expect(shiftPattern(deepFreeze(p), -1).steps[15]).toBe(true);
    expect(shiftPattern(p, 1).steps[1]).toBe(true);
  });
});

describe('transpose', () => {
  it('moves by a semitone within the octave', () => {
    expect(transposeStep(note(3), 1)).toMatchObject({ note: 4, oct: 0 });
    expect(transposeStep(note(3), -1)).toMatchObject({ note: 2, oct: 0 });
  });

  it('carries across octaves', () => {
    expect(transposeStep(note(12, 0), 1)).toMatchObject({ note: 1, oct: 1 });
    expect(transposeStep(note(0, 0), -1)).toMatchObject({ note: 11, oct: -1 });
    expect(transposeStep(note(11, -1), 1)).toMatchObject({ note: 12, oct: -1 });
    expect(transposeStep(note(0, 1), -1)).toMatchObject({ note: 11, oct: 0 });
  });

  it('leaves steps at the ends of the range unchanged', () => {
    expect(transposeStep(note(12, 1), 1)).toEqual(note(12, 1));
    expect(transposeStep(note(0, -1), -1)).toEqual(note(0, -1));
  });

  it('keeps other step fields and the pitch round-trips', () => {
    const s: BassStep = { note: 5, oct: 0, gate: true, accent: true, slide: true };
    expect(transposeStep(s, 1)).toEqual({ ...s, note: 6 });
    const p = deepFreeze(numberedBass(9));
    const up = transposeBass(p, 1);
    expect(up.length).toBe(9);
    const pitch = (x: BassStep) => x.note + 12 * x.oct;
    expect(transposeBass(up, -1).steps.map(pitch)).toEqual(p.steps.map(pitch));
  });
});

describe('randomize', () => {
  it('is deterministic for a given source and keeps length', () => {
    const a = randomizePattern('bass1', numberedBass(12), seeded(1));
    const b = randomizePattern('bass1', numberedBass(12), seeded(1));
    expect(a).toEqual(b);
    expect(a.length).toBe(12);
  });

  it('produces valid patterns for every track', () => {
    const rnd = seeded(7);
    for (let i = 0; i < 50; i++) {
      const song = normalizeSong({ version: 1 });
      song.patterns.bass1[0] = randomBassPattern(rnd);
      song.patterns.drumA[0] = randomDrumPattern('drumA', rnd);
      song.patterns.drumB[0] = randomDrumPattern('drumB', rnd);
      song.patterns.pcf[0] = randomPcfPattern(rnd);
      expect(normalizeSong(song)).toEqual(song);
    }
  });

  it('bass lines are musical: density, accents, slides, scale', () => {
    const rnd = seeded(42);
    let gates = 0, accents = 0, slides = 0, total = 0, octJumps = 0;
    for (let i = 0; i < 200; i++) {
      const p = randomBassPattern(rnd);
      expect(p.steps[0].gate).toBe(true);
      const pcs = new Set<number>();
      for (const s of p.steps) {
        total++;
        if (!s.gate) continue;
        gates++;
        if (s.accent) accents++;
        if (s.slide) slides++;
        if (s.oct !== 0) octJumps++;
        pcs.add((s.note + 12 * s.oct + 120) % 12);
      }
      // At most 6 pitch classes: a scale, not chromatic noise.
      expect(pcs.size).toBeLessThanOrEqual(6);
    }
    expect(gates / total).toBeGreaterThan(0.5);
    expect(gates / total).toBeLessThan(0.95);
    expect(accents / gates).toBeGreaterThan(0.15);
    expect(accents / gates).toBeLessThan(0.5);
    expect(slides / gates).toBeGreaterThan(0.08);
    expect(slides / gates).toBeLessThan(0.35);
    expect(octJumps).toBeGreaterThan(0);
  });

  it('drum beats resemble beats', () => {
    const rnd = seeded(3);
    let kicksOnBeat = 0, kicks = 0, backbeats = 0, cymbals = 0, offbeatHats = 0, hats = 0;
    const N = 300;
    for (let i = 0; i < N; i++) {
      const p = randomDrumPattern('drumA', rnd);
      expect(p.rows[0][0]).toBeGreaterThan(0); // always a kick on the one
      p.rows[0].forEach((h, s) => {
        if (h) {
          kicks++;
          if (s % 4 === 0) kicksOnBeat++;
        }
      });
      if (p.rows[6][4] || p.rows[1][4] || p.rows[6][12] || p.rows[1][12]) backbeats++;
      if (p.rows[8].some(Boolean)) cymbals++;
      for (const v of [9, 10]) p.rows[v].forEach((h, s) => {
        if (h) {
          hats++;
          if (s % 4 !== 0) offbeatHats++;
        }
      });
    }
    expect(kicksOnBeat / kicks).toBeGreaterThan(0.75);
    expect(backbeats / N).toBeGreaterThan(0.8);
    expect(cymbals / N).toBeLessThan(0.15);
    expect(offbeatHats / hats).toBeGreaterThan(0.6);
  });

  it('pcf patterns have rhythmic triggers', () => {
    const rnd = seeded(9);
    for (let i = 0; i < 50; i++) {
      const n = randomPcfPattern(rnd).steps.filter(Boolean).length;
      expect(n).toBeGreaterThanOrEqual(3);
      expect(n).toBeLessThanOrEqual(14);
    }
  });
});
