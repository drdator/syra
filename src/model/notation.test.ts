import { describe, expect, it } from 'vitest';
import { DEMO_SONGS } from './demo';
import { isPatternEmpty } from './ops';
import { randomSong, seeded } from './testing';
import { formatBass, formatChords, formatDrums, formatPcf, parseBass, parseChords, parseDrums, parsePcf } from './notation';
import type { BassPattern, ChordPattern, Song } from './types';

/**
 * What a pattern plays: the pitch of each gated step (a pitch can be stored as two note/octave
 * pairs, note 12 being the next octave's 0) and its flags. Rests keep a pitch in the editor,
 * which the notation does not carry.
 */
const gated = <P extends BassPattern | ChordPattern>(p: P) => ({
  length: p.length,
  steps: p.steps.slice(0, p.length).map((s) => {
    if (!s.gate) return null;
    const { note, oct, ...flags } = s;
    return { pitch: note + 12 * oct, ...flags };
  }),
});

const songs: Song[] = [...DEMO_SONGS.map((d) => d.create()), ...Array.from({ length: 6 }, (_, k) => randomSong(seeded(k + 1)))];

describe('pattern notation', () => {
  it('every pattern of the demos and of random songs reads back as itself', () => {
    for (const song of songs) {
      for (const p of song.patterns.bass1.concat(song.patterns.bass2)) expect(gated(parseBass(formatBass(p)))).toEqual(gated(p));
      for (const p of song.patterns.chord) expect(gated(parseChords(formatChords(p)))).toEqual(gated(p));
      for (const kit of ['drumA', 'drumB'] as const) {
        for (const p of song.patterns[kit]) {
          if (isPatternEmpty(p)) continue; // an empty pattern has no rows to write
          const back = parseDrums(kit, formatDrums(kit, p));
          expect(back.length).toBe(p.length);
          expect(back.rows.map((r) => r.slice(0, p.length))).toEqual(p.rows.map((r) => r.slice(0, p.length)));
        }
      }
      for (const p of song.patterns.pcf) expect(parsePcf(formatPcf(p)).steps.slice(0, p.length)).toEqual(p.steps.slice(0, p.length));
    }
  });

  it('a pattern is as long as its text', () => {
    expect(parseBass('A2^ - C3~ D3 | - -').length).toBe(6);
    expect(parseChords('A3:min7~ A3:min7 -').length).toBe(3);
    expect(parseDrums('drumB', { bd: 'x..x..x..x..', ch: '.x.x.x.x.x.x' }).length).toBe(12);
    expect(parsePcf('x... x... x').length).toBe(9);
    expect(formatBass(parseBass('A2^ - C3~ D3 | - -'))).toBe('A2^ - C3~ D3 - -');
  });

  it('says what is wrong, so whoever wrote it can fix it', () => {
    expect(() => parseBass('')).toThrow(/1 to 16 steps/);
    expect(() => parseBass('- '.repeat(17))).toThrow(/1 to 16 steps/);
    expect(() => parseBass('H2')).toThrow(/bad bass token H2/);
    expect(() => parseBass('C5')).toThrow(/out of range/);
    expect(() => parseChords('A3:min13')).toThrow(/unknown chord min13 .*known: maj, min/);
    expect(() => parseDrums('drumA', { rd: 'x...' })).toThrow(/unknown drumA voice rd .*known: bd/);
    expect(() => parseDrums('drumB', { bd: 'x...', ch: 'x.' })).toThrow(/differ in length/);
    expect(() => parseDrums('drumB', { bd: 'x..o' })).toThrow(/bad drum cell 'o'/);
    expect(() => parseDrums('drumB', {})).toThrow(/at least one row/);
    expect(() => parsePcf('x.-.')).toThrow(/bad filter cell '-'/);
  });
});
