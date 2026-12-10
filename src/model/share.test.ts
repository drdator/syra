import { describe, expect, it } from 'vitest';
import { createEmptySong } from './factory';
import { SongFormatError, songProblems } from './serialize';
import { decodeShare, encodeShare } from './share';
import { createDemoSong } from './demo';
import { randomSong, seeded } from './testing';

describe('share codec', () => {
  it('round-trips empty, demo and random songs', async () => {
    const rnd = seeded(77);
    const songs = [createEmptySong(), createDemoSong(), ...Array.from({ length: 15 }, () => randomSong(rnd))];
    for (const s of songs) {
      const text = await encodeShare(s);
      expect(text).toMatch(/^3[A-Za-z0-9_-]+$/);
      expect(await decodeShare(text)).toEqual(s);
      expect(await decodeShare(`#s=${text}`)).toEqual(s);
    }
  });

  it('carries the Duck knobs, and costs nothing while they are off', async () => {
    const plain = createDemoSong();
    const s = createDemoSong();
    s.params['bass1.duck'] = 0.55;
    s.params['chord.duck'] = 0.8;
    s.params['duck.source'] = 1;
    const link = await encodeShare(s);
    expect(await decodeShare(link)).toEqual(s);
    // Off is the default, and defaults are not written: a link from before the knob reads the same.
    const before = await encodeShare(plain);
    expect((await decodeShare(before)).params['bass1.duck']).toBe(0);
    expect((await decodeShare(before)).params['duck.source']).toBe(0);
    expect(link.length - before.length).toBeLessThan(80);
  });

  it('keeps pitches of rests and odd lengths of empty patterns', async () => {
    const s = createEmptySong();
    s.patterns.bass2[3].steps[2] = { note: 7, oct: -1, gate: false, accent: false, slide: false };
    s.patterns.pcf[5].length = 3;
    expect(await decodeShare(await encodeShare(s))).toEqual(s);
  });

  it('names the samples of the song, and how each is played', async () => {
    const s = createEmptySong();
    const ref = { id: '0123456789abcdef', name: 'loop', rate: 26040, frames: 52080 };
    s.samples = [{ ...ref, fit: 16 }, null, ref, { ...ref, in: 100, out: 2000, reverse: true, fadeIn: 30, fadeOut: 5 }, { ...ref, fadeOut: 9 }, null, null, null];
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
      '', '#', '#s=', '3abc', '2abc', 'x', '1!!!!', '1', '1AAAA', '1' + 'A'.repeat(50), '2', '2AAAA',
      valid.slice(0, valid.length >> 1), valid.slice(0, -3) + 'zzz',
    ];
    for (const c of cases) {
      await expect(decodeShare(c), JSON.stringify(c)).rejects.toBeInstanceOf(SongFormatError);
    }
  });

  it('still opens format 1 links, with the bass Decay moved to the knob position of the same time', async () => {
    const encodeV1 = async (obj: unknown) => {
      const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      return '1' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
    // bass2.decay is left out, as a format 1 link did for a value at the default of its time (0.4).
    const song = await decodeShare(await encodeV1({ n: 'Old', p: { 'bass1.decay': 0.2, 'bass1.cutoff': 0.9 }, au: { 'bass1.decay': [8, 1] } }));
    expect(songProblems(song)).toEqual([]);
    expect(song.name).toBe('Old');
    expect(song.params['bass1.decay']).toBeCloseTo(0.6, 12);
    expect(song.params['bass2.decay']).toBe(0.7);
    expect(song.params['bass1.cutoff']).toBe(0.9);
    // Its automation held its values: a jump now.
    expect(song.automation).toEqual([
      { t: 0, p: 'bass1.decay', v: song.params['bass1.decay'] },
      { t: 8, p: 'bass1.decay', v: song.params['bass1.decay'] },
      { t: 8, p: 'bass1.decay', v: 1 },
    ]);
  });

  it('still opens format 2 links; their held automation becomes jumps', async () => {
    const s = createEmptySong();
    s.params['bass1.cutoff'] = 0.2;
    s.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 8, p: 'bass1.cutoff', v: 0.7 },
    ];
    const three = await encodeShare(s);
    const song = await decodeShare('2' + three.slice(1));
    expect(song.automation.map((e) => [e.t, e.v])).toEqual([[0, 0.2], [8, 0.2], [8, 0.7]]);
    // And a jump survives a format 3 link as it is.
    expect(await decodeShare(await encodeShare(song))).toEqual(song);
  });

  it('turns hostile but decodable payloads into valid songs or SongFormatErrors', async () => {
    const encodeRaw = async (obj: unknown) => {
      const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      return '1' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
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
});
