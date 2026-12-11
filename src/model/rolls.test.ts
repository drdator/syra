import { describe, expect, it } from 'vitest';
import { createEmptySong } from './factory';
import { KIT_VOICES, MAX_STEPS } from './ids';
import { clearPattern, clonePattern, randomizePattern, shiftPattern } from './ops';
import { CHANCES, MAX_PITCH, MAX_ROLL, ROLLS, chanceAt, drumPattern, drumPatternFor, drumTable, hasPitch, pitchAt, pitchLabel, rollAt, tidyRolls } from './rolls';
import { normalizePattern, normalizeSong, songFromJson, songProblems, songToJson } from './serialize';
import { decodeShare, encodeShare } from './share';
import { seeded } from './testing';
import type { DrumHit, DrumPattern, Song } from './types';

const VOICES = KIT_VOICES.drumA.length;
const rows = (hits: Record<number, Record<number, DrumHit>> = {}): DrumHit[][] => {
  const out = KIT_VOICES.drumA.map(() => new Array<DrumHit>(MAX_STEPS).fill(0));
  for (const [v, steps] of Object.entries(hits)) for (const [s, h] of Object.entries(steps)) out[Number(v)][Number(s)] = h;
  return out;
};
const table = (fill: number, at: Record<number, Record<number, unknown>> = {}): unknown[][] => {
  const out: unknown[][] = drumTable(VOICES, fill);
  for (const [v, steps] of Object.entries(at)) for (const [s, x] of Object.entries(steps)) out[Number(v)][Number(s)] = x;
  return out;
};

/** A pattern with a few hits, two of them rolled and two with a chance (one both). */
function rolled(): DrumPattern {
  return drumPattern(12, rows({ 0: { 0: 2, 4: 1 }, 10: { 2: 1, 3: 1, 11: 1 } }), table(1, { 10: { 2: 3, 11: 4 } }), table(100, { 0: { 4: 50 }, 10: { 11: 25 } }));
}

describe('rolls and chances of drum hits', () => {
  it('the rows of the interface are values the engine plays', () => {
    expect(ROLLS[0]).toBe(1);
    expect(Math.max(...ROLLS)).toBe(MAX_ROLL);
    expect(CHANCES[0]).toBe(100);
    for (const c of CHANCES) expect(c > 0 && c <= 100 && Number.isInteger(c)).toBe(true);
  });

  it('a pattern without them is what it was: no tables', () => {
    const plain = drumPattern(16, rows({ 0: { 0: 1 } }));
    expect(Object.keys(plain)).toEqual(['length', 'rows']);
    expect(rollAt(plain, 0, 0)).toBe(1);
    expect(chanceAt(plain, 0, 0)).toBe(100);
    // Tables that say nothing are left out, each on its own.
    expect(Object.keys(drumPattern(16, rows({ 0: { 0: 1 } }), table(1), table(100)))).toEqual(['length', 'rows']);
    expect(Object.keys(drumPattern(16, rows({ 0: { 0: 1 } }), table(1, { 0: { 0: 2 } }), table(100)))).toEqual(['length', 'rows', 'rolls']);
    expect(Object.keys(drumPattern(16, rows({ 0: { 0: 1 } }), undefined, table(100, { 0: { 0: 75 } })))).toEqual(['length', 'rows', 'chance']);
  });

  it('they belong to hits: a value where there is no hit is dropped, and garbage is put right', () => {
    const p = rolled();
    expect([rollAt(p, 10, 2), rollAt(p, 10, 3), rollAt(p, 10, 11), rollAt(p, 0, 0)]).toEqual([3, 1, 4, 1]);
    expect([chanceAt(p, 0, 4), chanceAt(p, 10, 11), chanceAt(p, 10, 2)]).toEqual([50, 25, 100]);
    expect(p.rolls!.length).toBe(VOICES);
    expect(p.rolls!.every((r) => r.length === MAX_STEPS)).toBe(true);

    // No hit on step 5: nothing is kept there, and with nothing else to say there is no table.
    expect(tidyRolls(rows({ 0: { 0: 1 } }), table(1, { 0: { 5: 4 } }), table(100, { 3: { 5: 10 } }))).toEqual({});
    // Out of range, fractions, nonsense.
    const hits = rows({ 0: { 0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 } });
    const t = tidyRolls(hits, table(1, { 0: { 0: 9, 1: 0, 2: 2.4, 3: 'x', 4: null, 5: NaN } }), table(100, { 0: { 0: 0, 1: 250, 2: 49.6, 3: -5, 4: {}, 5: Infinity } }));
    expect(t.rolls![0].slice(0, 6)).toEqual([4, 1, 2, 1, 1, 1]);
    expect(t.chance![0].slice(0, 6)).toEqual([1, 100, 50, 1, 100, 100]);
    // Tables of another shape, or no tables at all.
    expect(tidyRolls(hits, [[2]], 'no')).toEqual({ rolls: table(1, { 0: { 0: 2 } }) });
    expect(tidyRolls(hits, [null, [3]], [[], 7])).toEqual({});
    expect(tidyRolls(hits, null, 5)).toEqual({});
  });

  it('a copy is a copy, and a shift moves them with their hits', () => {
    const p = rolled();
    const copy = clonePattern(p);
    expect(copy).toEqual(p);
    expect(copy.rolls).not.toBe(p.rolls);
    expect(copy.rolls![10]).not.toBe(p.rolls![10]);
    expect(copy.chance![0]).not.toBe(p.chance![0]);
    expect(clonePattern(drumPattern(16, rows({ 0: { 0: 1 } })))).toEqual({ length: 16, rows: rows({ 0: { 0: 1 } }) });

    // The pattern is 12 steps long: step 11 comes round to step 0.
    const right = shiftPattern(p, 1);
    expect([right.rows[10][3], right.rows[10][4], right.rows[10][0]]).toEqual([1, 1, 1]);
    expect([rollAt(right, 10, 3), rollAt(right, 10, 4), rollAt(right, 10, 0)]).toEqual([3, 1, 4]);
    expect([chanceAt(right, 0, 5), chanceAt(right, 10, 0)]).toEqual([50, 25]);
    expect(shiftPattern(right, -1)).toEqual(p);
    expect(songProblems(withPattern(right))).toEqual([]);

    // Clearing and randomizing start over.
    expect(Object.keys(clearPattern('drumA', p))).toEqual(['length', 'rows']);
    expect(Object.keys(randomizePattern('drumA', p, seeded(5)))).toEqual(['length', 'rows']);
  });

  it('a pattern of one kit goes into the other by voice, with them', () => {
    const p = rolled();
    const other = drumPatternFor('drumB', p);
    expect(other).toEqual(p);
    expect(other.rows[10]).not.toBe(p.rows[10]);
    expect(drumPatternFor('drumB', drumPattern(7, rows({ 1: { 1: 2 } })))).toEqual({ length: 7, rows: rows({ 1: { 1: 2 } }) });
  });

  function withPattern(p: DrumPattern, at = 3): Song {
    const song = createEmptySong();
    song.patterns.drumA[at] = p;
    return song;
  }

  it('a song file keeps them, and a file without them is read as before', () => {
    const song = withPattern(rolled());
    expect(songProblems(song)).toEqual([]);
    const back = songFromJson(songToJson(song, true));
    expect(back).toEqual(song);
    expect(back.patterns.drumA[3].rolls![10][11]).toBe(4);
    expect(back.patterns.drumA[3].chance![0][4]).toBe(50);

    // A song that has none says nothing about them: its file is what it was before there were any.
    const plain = createEmptySong();
    plain.patterns.drumB[0].rows[0][0] = 1;
    expect(songToJson(plain)).not.toMatch(/rolls|chance/);
    expect(songFromJson(songToJson(plain))).toEqual(plain);

    // What a file says is put right on the way in: values where no hit is, values out of range.
    const raw = JSON.parse(songToJson(song)) as Song;
    raw.patterns.drumA[3].rolls![5][5] = 4; // no hit there
    raw.patterns.drumA[3].rolls![10][2] = 99;
    (raw.patterns.drumA[3] as unknown as Record<string, unknown>).chance = 'often';
    const read = normalizeSong(raw);
    expect(songProblems(read)).toEqual([]);
    expect(read.patterns.drumA[3].rolls![5][5]).toBe(1);
    expect(read.patterns.drumA[3].rolls![10][2]).toBe(4);
    expect(read.patterns.drumA[3].chance).toBeUndefined();
    expect(normalizePattern('drumA', raw.patterns.drumA[3])).toEqual(read.patterns.drumA[3]);

    // The strict check knows an untidy table from a tidy one.
    const untidy = JSON.parse(songToJson(song)) as Song;
    untidy.patterns.drumA[3].rolls![5][5] = 4;
    expect(songProblems(untidy)).toEqual(['drumA[3].rolls']);
    const empty = JSON.parse(songToJson(plain)) as Song;
    empty.patterns.drumB[0].chance = drumTable(KIT_VOICES.drumB.length, 100);
    expect(songProblems(empty)).toEqual(['drumB[0].chance']);
  });

  it('a share link keeps them, and a link of a song without them is what it was', async () => {
    const song = withPattern(rolled());
    song.patterns.drumB[30] = drumPattern(16, rows({ 9: { 15: 2 } }), table(1, { 9: { 15: 2 } }));
    const back = await decodeShare(await encodeShare(song));
    expect(back).toEqual(song);

    // Nothing is added to the pattern of a song that has no rolls and no chances.
    const plain = createEmptySong();
    plain.patterns.drumA[0].rows[0][0] = 1;
    const with1 = withPattern(drumPattern(16, rows({ 0: { 0: 1 } }), table(1, { 0: { 0: 2 } })), 0);
    const [a, b] = [await encodeShare(plain), await encodeShare(with1)];
    expect(b.length).toBeGreaterThan(a.length);
    expect(await decodeShare(a)).toEqual(plain);
    expect((await decodeShare(b)).patterns.drumA[0].rolls![0][0]).toBe(2);
  });
});

describe('the pitch of a hit of the sampler', () => {
  const PADS = KIT_VOICES.sampler.length;
  const padRows = (hits: Record<number, Record<number, DrumHit>>): DrumHit[][] => {
    const out = KIT_VOICES.sampler.map(() => new Array<DrumHit>(MAX_STEPS).fill(0));
    for (const [v, steps] of Object.entries(hits)) for (const [st, h] of Object.entries(steps)) out[Number(v)][Number(st)] = h;
    return out;
  };
  const pitches = (at: Record<number, Record<number, unknown>>): unknown[][] => {
    const out: unknown[][] = drumTable(PADS, 0);
    for (const [v, steps] of Object.entries(at)) for (const [st, x] of Object.entries(steps)) out[Number(v)][Number(st)] = x;
    return out;
  };
  /** Pad 1 on steps 0 and 4, pad 3 on step 2; pitched +7, -12 and +3. */
  const tuned = () => drumPattern(16, padRows({ 0: { 0: 1, 4: 2 }, 2: { 2: 1 } }), undefined, undefined, pitches({ 0: { 0: 7, 4: -12 }, 2: { 2: 3 } }));

  it('is a whole number of semitones, up to an octave either way, on a hit; and only the sampler has it', () => {
    expect(MAX_PITCH).toBe(12);
    expect(hasPitch('sampler')).toBe(true);
    expect(hasPitch('drumA') || hasPitch('drumB')).toBe(false);
    expect(pitchLabel(3)).toBe('+3');
    expect(pitchLabel(-5)).toBe('\u22125');
    const p = tuned();
    expect([pitchAt(p, 0, 0), pitchAt(p, 0, 4), pitchAt(p, 2, 2), pitchAt(p, 1, 1)]).toEqual([7, -12, 3, 0]);
    // Put right: where there is no hit, beyond an octave, not a number.
    const untidy = tidyRolls(padRows({ 0: { 0: 1, 1: 1, 2: 1 } }), undefined, undefined, pitches({ 0: { 0: 30, 1: -2.6, 2: 'up' }, 5: { 5: 4 } }));
    expect(untidy.pitch![0].slice(0, 3)).toEqual([12, -3, 0]);
    expect(untidy.pitch![5][5]).toBe(0);
    // Nothing pitched: no table.
    expect(tidyRolls(padRows({ 0: { 0: 1 } }), undefined, undefined, pitches({}))).toEqual({});
  });

  it('moves with its hit, and goes nowhere a drum kit is', () => {
    const p = tuned();
    expect(clonePattern(p)).toEqual(p);
    expect(pitchAt(shiftPattern(p, 1), 0, 1)).toBe(7);
    expect(pitchAt(shiftPattern(p, 1), 0, 5)).toBe(-12);
    expect(drumPatternFor('sampler', p)).toEqual(p);
    // Into a drum kit: the hits, without their pitch.
    expect(drumPatternFor('drumA', p).pitch).toBeUndefined();
    expect(drumPatternFor('drumA', p).rows[0][0]).toBe(1);
    expect(Object.keys(clearPattern('sampler', p))).toEqual(['length', 'rows']);
  });

  it('a song file and a share link keep it; a drum kit\'s pattern cannot have one', async () => {
    const song = createEmptySong();
    song.patterns.sampler[2] = tuned();
    expect(songProblems(song)).toEqual([]);
    expect(songFromJson(songToJson(song, true))).toEqual(song);
    expect(await decodeShare(await encodeShare(song))).toEqual(song);
    // With rolls and chances beside it, in a link too.
    song.patterns.sampler[3] = drumPattern(16, padRows({ 1: { 0: 1, 8: 1 } }), table(1, { 1: { 8: 3 } }), table(100, { 1: { 0: 50 } }), pitches({ 1: { 8: -4 } }));
    expect(await decodeShare(await encodeShare(song))).toEqual(song);

    // A pitch in a drum kit's pattern is not kept, and the strict check says it is wrong.
    const raw = JSON.parse(songToJson(song)) as Song;
    raw.patterns.drumA[0].rows[0][0] = 1;
    raw.patterns.drumA[0].pitch = table(0, { 0: { 0: 5 } }) as number[][];
    expect(songProblems(raw)).toEqual(['drumA[0].pitch']);
    expect(normalizeSong(raw).patterns.drumA[0].pitch).toBeUndefined();
    expect(normalizeSong(raw).patterns.sampler[2]).toEqual(tuned());
  });
});
