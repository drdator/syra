import { describe, expect, it } from 'vitest';
import { createEmptySong } from './factory';
import { MAX_TRANSPOSE } from './ids';
import { normalizeSong, songFromJson, songProblems, songToJson } from './serialize';
import { decodeShare, encodeShare } from './share';
import { randomSong, seeded } from './testing';

describe('the transpose row of the arrangement', () => {
  it('is all zeros in a new song, one entry per bar', () => {
    const s = createEmptySong();
    expect(s.arrangement.transpose).toEqual(new Array(s.arrangement.length).fill(0));
    expect(songProblems(s)).toEqual([]);
  });

  it('a song saved before it existed opens with no bar transposed', () => {
    const old = JSON.parse(songToJson(createEmptySong()));
    old.arrangement.length = 5;
    for (const t of Object.keys(old.arrangement.tracks)) old.arrangement.tracks[t] = [0, 1, 2, 3, 4];
    delete old.arrangement.transpose;
    const s = normalizeSong(old);
    expect(s.arrangement.transpose).toEqual([0, 0, 0, 0, 0]);
    expect(songProblems(s)).toEqual([]);
  });

  it('is repaired: rounded, clamped, junk and missing bars play as written, extra bars are dropped', () => {
    const raw = JSON.parse(songToJson(createEmptySong()));
    raw.arrangement.length = 6;
    raw.arrangement.transpose = [3.4, -99, 99, 'x', null];
    expect(normalizeSong(raw).arrangement.transpose).toEqual([3, -MAX_TRANSPOSE, MAX_TRANSPOSE, 0, 0, 0]);
    raw.arrangement.length = 2;
    expect(normalizeSong(raw).arrangement.transpose).toEqual([3, -MAX_TRANSPOSE]);
    raw.arrangement.transpose = 'junk';
    expect(normalizeSong(raw).arrangement.transpose).toEqual([0, 0]);
  });

  it('songProblems reports a row of the wrong length or with a value out of range', () => {
    const s = createEmptySong();
    s.arrangement.transpose = s.arrangement.transpose.slice(1);
    expect(songProblems(s)).toEqual(['arrangement.transpose']);
    s.arrangement.transpose = new Array(s.arrangement.length).fill(0);
    s.arrangement.transpose[2] = MAX_TRANSPOSE + 1;
    expect(songProblems(s)).toEqual(['arrangement.transpose']);
    s.arrangement.transpose[2] = 0.5;
    expect(songProblems(s)).toEqual(['arrangement.transpose']);
  });

  it('survives a file and a share link, and a link costs nothing while no bar is transposed', async () => {
    const s = createEmptySong();
    const plain = await encodeShare(s);
    s.arrangement.transpose = [0, 0, 0, 0, 5, 5, 5, 5, -2, -2, -2, -2, 12, -12, 0, 0];
    expect(songFromJson(songToJson(s))).toEqual(s);
    const link = await encodeShare(s);
    expect(link.length).toBeGreaterThan(plain.length);
    expect(await decodeShare(link)).toEqual(s);
    expect((await decodeShare(plain)).arrangement.transpose).toEqual(new Array(16).fill(0));
    // Random songs have transposed bars too (see testing.ts).
    const rnd = seeded(7);
    for (let k = 0; k < 5; k++) {
      const r = randomSong(rnd);
      expect(r.arrangement.transpose).toHaveLength(r.arrangement.length);
      expect(await decodeShare(await encodeShare(r))).toEqual(r);
    }
  });
});
