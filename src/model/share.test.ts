import { describe, expect, it } from 'vitest';
import { createEmptySong } from './factory';
import { DEVICE_IDS } from './ids';
import { SongFormatError, songProblems } from './serialize';
import { decodeShare, encodeShare } from './share';
import { createDemoSong } from './demo';
import { randomSong, seeded } from './testing';

/** A share string for an arbitrary compact payload. */
async function encodeRaw(obj: unknown): Promise<string> {
  const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  return '1' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('share codec', () => {
  it('round-trips empty, demo and random songs', async () => {
    const rnd = seeded(77);
    const songs = [createEmptySong(), createDemoSong(), ...Array.from({ length: 15 }, () => randomSong(rnd))];
    for (const s of songs) {
      const text = await encodeShare(s);
      expect(text).toMatch(/^1[A-Za-z0-9_-]+$/);
      expect(await decodeShare(text)).toEqual(s);
      expect(await decodeShare(`#s=${text}`)).toEqual(s);
    }
  });

  it('keeps pitches of rests and odd lengths of empty patterns', async () => {
    const s = createEmptySong();
    s.patterns.bass2[3].steps[2] = { note: 7, oct: -1, gate: false, accent: false, slide: false };
    s.patterns.pcf[5].length = 3;
    expect(await decodeShare(await encodeShare(s))).toEqual(s);
  });

  it('is compact', async () => {
    const empty = await encodeShare(createEmptySong());
    const demo = await encodeShare(createDemoSong());
    expect(empty.length).toBeLessThan(300);
    expect(demo.length).toBeLessThan(3000);
  });

  it('rejects garbage with clear SongFormatErrors', async () => {
    const valid = await encodeShare(createDemoSong());
    const cases = [
      '', '#', '#s=', '2abc', 'x', '1!!!!', '1', '1AAAA', '1' + 'A'.repeat(50),
      valid.slice(0, valid.length >> 1), valid.slice(0, -3) + 'zzz',
    ];
    for (const c of cases) {
      await expect(decodeShare(c), JSON.stringify(c)).rejects.toBeInstanceOf(SongFormatError);
    }
  });

  it('turns hostile but decodable payloads into valid songs or SongFormatErrors', async () => {
    const payloads = [
      {},
      { t: 'fast', p: { 'bass1.cutoff': 'x', bogus: 3 }, b1: [[0, null, 999, -1, 'x'], 'junk', [99, 3]], da: [[0, 77, '9z2']] },
      { a: [[0, 1e9, 3, 1e9]], l: 1e9, lp: [1, 50, 2], au: { 'bass1.cutoff': [1, 2, 'x', 3], nope: [1, 2] } },
      { pf: [[0, null, -1]], sel: [999, -5, 'x'], n: 12 },
    ];
    for (const p of payloads) {
      const song = await decodeShare(await encodeRaw(p));
      expect(songProblems(song)).toEqual([]);
    }
    for (const p of [null, [1, 2], 'str', 5]) {
      await expect(decodeShare(await encodeRaw(p))).rejects.toBeInstanceOf(SongFormatError);
    }
  });

  it('opens links made when all devices shared one distortion setting', async () => {
    const old = await decodeShare(await encodeRaw({ p: { 'dist.amount': 0.2 }, au: { 'dist.amount': [16, 0.9], 'dist.shape': [4, 0] } }));
    expect(songProblems(old)).toEqual([]);
    for (const d of DEVICE_IDS) {
      expect(old.params[`${d}.distDrive`]).toBe(0.2);
      expect(old.automation.filter((e) => e.p === `${d}.distDrive`).map((e) => [e.t, e.v])).toEqual([[0, 0.2], [16, 0.9]]);
      expect(old.automation.filter((e) => e.p === `${d}.distShape`).map((e) => [e.t, e.v])).toEqual([[0, 0.5], [4, 0]]);
    }
  });
});
