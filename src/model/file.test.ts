import { describe, expect, it } from 'vitest';
import { createEmptySong } from './factory';
import { FILE_VERSION, songFromFile, songToFile } from './file';
import { createDemoSong } from './demo';
import { PAD_COUNT } from './ids';
import { SAMPLE_RATE, sampleFromAudio, sampleId, sampleRef, type SampleData } from './samples';
import { SongFormatError, songProblems, songToJson } from './serialize';
import type { Song } from './types';

const tone = (hz: number, frames: number): SampleData => {
  const x = new Float32Array(frames);
  for (let i = 0; i < frames; i++) x[i] = 0.7 * Math.cos((2 * Math.PI * hz * i) / SAMPLE_RATE);
  return sampleFromAudio([x], SAMPLE_RATE)!;
};

/** A song with these samples on its first pads, and where their audio is. */
function withSamples(...list: SampleData[]): { song: Song; audio: Map<string, SampleData> } {
  const song = createEmptySong();
  song.name = 'With samples';
  const audio = new Map(list.map((d) => [sampleId(d), d]));
  song.samples = Array.from({ length: PAD_COUNT }, (_, i) => (list[i] ? sampleRef(sampleId(list[i]), `pad ${i + 1}`, list[i]) : null));
  song.patterns.sampler[0].rows[0][0] = 2;
  return { song, audio };
}
const text = (bytes: Uint8Array, from: number, length: number) => String.fromCharCode(...bytes.subarray(from, from + length));

describe('the song as a file', () => {
  it('holds the song and the audio of its samples, and gives both back as they were', () => {
    const a = tone(440, 1001);
    const b = tone(880, 4000);
    const { song, audio } = withSamples(a, b);
    song.samples![1]!.fit = 16;
    const bytes = songToFile(song, (id) => audio.get(id));
    expect(text(bytes, 0, 4)).toBe('SYRA');
    expect(Array.from(bytes.subarray(4, 8))).toEqual([FILE_VERSION, 0, 0, 0]);
    expect(text(bytes, 8, 4)).toBe('song');
    // Twelve bits a frame: about a byte and a half each, beside the song.
    const json = songToJson(song).length;
    expect(bytes.length).toBeGreaterThan(json + 1.5 * 5001);
    expect(bytes.length).toBeLessThan(json + 1.5 * 5001 + 200);

    const opened = songFromFile(bytes);
    expect(opened.song).toEqual(song);
    expect(songProblems(opened.song)).toEqual([]);
    expect([...opened.audio.keys()].sort()).toEqual([...audio.keys()].sort());
    for (const [id, data] of audio) {
      expect(opened.audio.get(id)!.rate).toBe(data.rate);
      expect(Array.from(opened.audio.get(id)!.pcm)).toEqual(Array.from(data.pcm));
    }
  });

  it('a recording on two pads is in the file once, and one whose audio is missing is left out', () => {
    const a = tone(440, 1000);
    const { song, audio } = withSamples(a, a, tone(660, 500));
    const all = songToFile(song, (id) => audio.get(id));
    expect(songFromFile(all).audio.size).toBe(2);
    const some = songToFile(song, (id) => (id === sampleId(a) ? a : undefined));
    const opened = songFromFile(some);
    expect(opened.audio.size).toBe(1);
    // The song still names the sample: it is silent until its audio is there again.
    expect(opened.song.samples).toEqual(song.samples);
  });

  it('a song without samples is a file with the song alone; a file from before samples is read as it was', () => {
    const demo = createDemoSong();
    const bytes = songToFile(demo, () => undefined);
    expect(songFromFile(bytes)).toEqual({ song: demo, audio: new Map() });
    const old = new TextEncoder().encode(songToJson(demo, true));
    expect(songFromFile(old)).toEqual({ song: demo, audio: new Map() });
    // Before the sampler: no track, no params, no samples. It opens with an empty sampler.
    const before = JSON.parse(songToJson(demo)) as Record<string, any>;
    delete before.patterns.sampler;
    delete before.arrangement.tracks.sampler;
    delete before.selected.sampler;
    for (const k of Object.keys(before.params)) if (k.startsWith('sampler.')) delete before.params[k];
    const opened = songFromFile(new TextEncoder().encode(JSON.stringify(before))).song;
    expect(songProblems(opened)).toEqual([]);
    expect(opened.samples).toBeUndefined();
    expect(opened.patterns.sampler[0]).toEqual(createEmptySong().patterns.sampler[0]);
    expect(opened.params['sampler.p3.decay']).toBe(1);
    expect(opened.patterns.bass1).toEqual(demo.patterns.bass1);
  });

  it('audio is kept by what it is, whatever the file calls it', () => {
    const a = tone(440, 1000);
    const { song, audio } = withSamples(a);
    const bytes = songToFile(song, (id) => audio.get(id));
    // The id in the sample chunk, changed by hand: the audio is still that of the same sample.
    const at = bytes.length - 1500 - 16;
    expect(text(bytes, at, 16)).toBe(sampleId(a));
    const forged = bytes.slice();
    forged.set(new TextEncoder().encode('0123456789abcdef'), at);
    expect([...songFromFile(forged).audio.keys()]).toEqual([sampleId(a)]);
  });

  it('skips what it does not know, and says what is wrong with a file that is no song', () => {
    const { song, audio } = withSamples(tone(440, 1000));
    const bytes = songToFile(song, (id) => audio.get(id));
    // A chunk of a later version, between the song and the sample.
    const songEnd = 16 + new DataView(bytes.buffer).getUint32(12, true);
    const extra = Uint8Array.from([...'note'].map((c) => c.charCodeAt(0)).concat([5, 0, 0, 0, 1, 2, 3, 4, 5]));
    const longer = Uint8Array.from([...bytes.subarray(0, songEnd), ...extra, ...bytes.subarray(songEnd)]);
    const opened = songFromFile(longer);
    expect(opened.song).toEqual(song);
    expect(opened.audio.size).toBe(1);
    // A sample chunk that makes no sense is passed over; the song still opens.
    const odd = bytes.slice();
    new DataView(odd.buffer).setUint32(songEnd + 8, 3, true); // a rate of 3
    expect(songFromFile(odd).audio.size).toBe(0);

    const fails = (b: Uint8Array, what: RegExp) => {
      expect(() => songFromFile(b)).toThrow(SongFormatError);
      expect(() => songFromFile(b)).toThrow(what);
    };
    fails(bytes.subarray(0, bytes.length - 10), /cut short/);
    fails(bytes.subarray(0, 8), /holds no song/);
    const newer = bytes.slice();
    newer[4] = 9;
    fails(newer, /newer kind/);
    fails(new TextEncoder().encode('hello'), /./);
    fails(Uint8Array.from([0xff, 0xfe, 0x00, 0x80, 0xc3]), /Not a song file/);
    fails(new Uint8Array(0), /./);
  });
});
