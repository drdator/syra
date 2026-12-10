import { describe, expect, it } from 'vitest';
import { PAD_COUNT } from './ids';
import {
  MAX_FIT_STEPS,
  MAX_SAMPLE_FRAMES,
  MAX_SAMPLE_SECONDS,
  SAMPLE_RATE,
  MAX_CHOP,
  audioFromWav,
  chopSample,
  isSampleId,
  normSamples,
  packFrames,
  packedLength,
  pcmToBase64,
  sampleBank,
  sampleColumns,
  sampleFromAudio,
  sampleId,
  sampleName,
  samplePeaks,
  sampleRef,
  sampleRefWith,
  sampleRegion,
  toBase64,
  unpackFrames,
} from './samples';

const sine = (hz: number, seconds: number, rate: number, level = 0.8) => {
  const x = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < x.length; i++) x[i] = level * Math.cos((2 * Math.PI * hz * i) / rate);
  return x;
};
const peak = (pcm: Int16Array, from = 0, to = pcm.length) => {
  let p = 0;
  for (let i = from; i < to; i++) p = Math.max(p, Math.abs(pcm[i]));
  return p / 32768;
};

describe('a sample from a piece of audio', () => {
  it('is mono, at the sampler\'s rate, in twelve bits', () => {
    const s = sampleFromAudio([sine(440, 0.5, 44100)], 44100)!;
    expect(s.rate).toBe(SAMPLE_RATE);
    expect(s.pcm.length).toBe(Math.round(0.5 * SAMPLE_RATE));
    // Twelve bits: the low four of every frame are not used.
    expect(Array.from(s.pcm).every((v) => (v & 15) === 0)).toBe(true);
    expect(new Set(s.pcm).size).toBeGreaterThan(200);
    // The tone came through as loud as it was, at its pitch.
    expect(peak(s.pcm, 500, s.pcm.length - 500)).toBeCloseTo(0.8, 2);
    let ups = 0;
    for (let i = 1; i < s.pcm.length; i++) if (s.pcm[i - 1] <= 0 && s.pcm[i] > 0) ups++;
    expect(ups / 0.5).toBeCloseTo(440, -1);
  });

  it('sums the channels, and takes any rate: lower ones too', () => {
    const left = sine(300, 0.2, 48000, 0.6);
    const right = sine(300, 0.2, 48000, 0.2);
    const both = sampleFromAudio([left, right], 48000)!;
    expect(peak(both.pcm, 300, both.pcm.length - 300)).toBeCloseTo(0.4, 2);
    // Two channels that cancel are silence: nothing to sample.
    expect(sampleFromAudio([left, left.map((v) => -v)], 48000)).toBeNull();
    const low = sampleFromAudio([sine(300, 0.2, 8000)], 8000)!;
    expect(low.pcm.length).toBe(Math.round(0.2 * SAMPLE_RATE));
    expect(peak(low.pcm, 300, low.pcm.length - 300)).toBeCloseTo(0.8, 1);
  });

  it('takes away what its rate cannot hold, instead of folding it down', () => {
    // 18 kHz is over half of 26 kHz: as a sample it would come back as a tone of 8 kHz.
    const high = sampleFromAudio([sine(18000, 0.2, 48000)], 48000)!;
    expect(peak(high.pcm, 300, high.pcm.length - 300)).toBeLessThan(0.01);
    const kept = sampleFromAudio([sine(9000, 0.2, 48000)], 48000)!;
    expect(peak(kept.pcm, 300, kept.pcm.length - 300)).toBeGreaterThan(0.7);
  });

  it('keeps the first five seconds, from where the sound starts', () => {
    const rate = 22050;
    const long = new Float32Array(8 * rate);
    long.set(sine(200, 7, rate), rate); // a second of silence first
    const s = sampleFromAudio([long], rate)!;
    expect(s.pcm.length).toBe(MAX_SAMPLE_FRAMES);
    expect(s.pcm.length / s.rate).toBe(MAX_SAMPLE_SECONDS);
    expect(peak(s.pcm, 0, 50)).toBeGreaterThan(0.5);
    expect(sampleFromAudio([new Float32Array(1000)], rate)).toBeNull();
    expect(sampleFromAudio([], rate)).toBeNull();
    // What is not a number is silence, and what is too loud is as loud as can be.
    const odd = sampleFromAudio([Float32Array.from([0.5, NaN, 3, -3, 0.5, 0.5, 0.5, 0.5])], SAMPLE_RATE)!;
    expect(Array.from(odd.pcm).every(Number.isFinite)).toBe(true);
    expect(Math.max(...odd.pcm)).toBe(2047 << 4);
  });
});

describe('a sample by its id', () => {
  it('the id is made from the audio: the same for the same, another for another', () => {
    const a = sampleFromAudio([sine(440, 0.1, 44100)], 44100)!;
    const again = sampleFromAudio([sine(440, 0.1, 44100)], 44100)!;
    const b = sampleFromAudio([sine(441, 0.1, 44100)], 44100)!;
    expect(sampleId(a)).toBe(sampleId(again));
    expect(sampleId(a)).not.toBe(sampleId(b));
    expect(sampleId({ rate: 22050, pcm: a.pcm })).not.toBe(sampleId(a));
    expect(sampleId({ rate: a.rate, pcm: a.pcm.subarray(1) })).not.toBe(sampleId(a));
    expect(isSampleId(sampleId(a))).toBe(true);
    // The terminal app makes the same id of the same frames (tui/src/samples.rs).
    const known = Int16Array.from({ length: 1000 }, (_, i) => (((i * 7919) % 4096) - 2048) << 4);
    expect(sampleId({ rate: SAMPLE_RATE, pcm: known })).toBe('a763fdc27d56d9da');
    expect(isSampleId('xyz')).toBe(false);
    expect(isSampleId(12)).toBe(false);
    // The bank keeps it by that.
    const id = sampleBank.add(a);
    expect(id).toBe(sampleId(a));
    expect(sampleBank.get(id)).toBe(a);
    expect(sampleBank.add(again)).toBe(id);
    expect(sampleBank.get(id)).toBe(a);
    expect(sampleBank.has('0000000000000000')).toBe(false);
    expect(sampleRef(id, 'a tone that has a very long name, longer than a pad shows', a)).toEqual({
      id,
      name: 'a tone that has a very long name, longer',
      rate: SAMPLE_RATE,
      frames: a.pcm.length,
    });
  });

  it('a file\'s name is the sample\'s, without its folder and ending', () => {
    expect(sampleName('kick.wav')).toBe('kick');
    expect(sampleName('C:\\samples\\Snare 02.AIFF')).toBe('Snare 02');
    expect(sampleName('/home/me/a.b.c.flac')).toBe('a.b.c');
    expect(sampleName('.wav')).toBe('Sample');
    expect(sampleName('x'.repeat(80) + '.mp3')).toHaveLength(40);
  });

  it('what a song says of its samples is checked: a pad each, or nothing at all', () => {
    const ref = { id: '0123456789abcdef', name: 'kick', rate: 26040, frames: 1000 };
    expect(normSamples(undefined)).toBeUndefined();
    expect(normSamples([])).toBeUndefined();
    expect(normSamples(new Array(PAD_COUNT).fill(null))).toBeUndefined();
    expect(normSamples([null, ref])).toEqual([null, ref, null, null, null, null, null, null]);
    expect(normSamples([{ ...ref, extra: 1, data: 'AAAA' }, ...new Array(20).fill(ref)])).toEqual(new Array(PAD_COUNT).fill(ref));
    for (const bad of [{ ...ref, id: 'nope' }, { ...ref, rate: 10 }, { ...ref, rate: 26040.5 }, { ...ref, frames: 0 }, { ...ref, frames: MAX_SAMPLE_FRAMES + 1 }, 'kick', 7]) {
      expect(normSamples([bad, ref]), JSON.stringify(bad)).toEqual([null, ref, null, null, null, null, null, null]);
    }
    // A fit is kept when it is a number of steps a sample can be fitted to, and left out otherwise.
    expect(normSamples([{ ...ref, fit: 16 }])![0]).toEqual({ ...ref, fit: 16 });
    expect(normSamples([{ ...ref, fit: MAX_FIT_STEPS }])![0]!.fit).toBe(MAX_FIT_STEPS);
    for (const fit of [0, -1, 2.5, MAX_FIT_STEPS + 1, '16', null, NaN]) {
      expect(normSamples([{ ...ref, fit }])![0], String(fit)).toEqual(ref);
    }
    expect(normSamples([{ ...ref, name: 5 }])![0]!.name).toBe('');
    expect(normSamples([{ ...ref, name: 'n'.repeat(99) }])![0]!.name).toHaveLength(40);
  });
});

describe('a sample written down', () => {
  it('twelve bits a frame in a file: two frames in three bytes, and back the same', () => {
    for (const frames of [2, 3, 4, 5, 1000, 1001]) {
      const pcm = Int16Array.from({ length: frames }, (_, i) => ((((i * 7919) % 4096) - 2048) << 4));
      const packed = packFrames(pcm);
      expect(packed.length, String(frames)).toBe(packedLength(frames));
      expect(packed.length).toBe(Math.ceil(frames * 1.5));
      expect(Array.from(unpackFrames(packed, frames)), String(frames)).toEqual(Array.from(pcm));
    }
    // The ends of the range, and the bits a sample does not use are not written.
    const edge = Int16Array.from([-32768, 32752, -16, 16, 0, 15]);
    expect(Array.from(unpackFrames(packFrames(edge), 6))).toEqual([-32768, 32752, -16, 16, 0, 0]);
    expect(Array.from(packFrames(Int16Array.from([0x1230, 0x4560])))).toEqual([0x23, 0x61, 0x45]);
    // A file that is cut short gives silence where it ends.
    expect(Array.from(unpackFrames(Uint8Array.from([0x23, 0x61]), 3))).toEqual([0x1230, 0x0060, 0]);
  });

  it('base64 of 16-bit little-endian frames for the engine', () => {
    expect(toBase64(new Uint8Array(0))).toBe('');
    expect(toBase64(Uint8Array.from([1]))).toBe('AQ==');
    expect(toBase64(Uint8Array.from([1, 2]))).toBe('AQI=');
    expect(toBase64(Uint8Array.from([1, 2, 3]))).toBe('AQID');
    expect(toBase64(Uint8Array.from([255, 254, 253, 252]))).toBe(Buffer.from([255, 254, 253, 252]).toString('base64'));
    const pcm = Int16Array.from([0, 1, -1, 32767, -32768, 0x1234]);
    expect(Array.from(Buffer.from(pcmToBase64(pcm), 'base64'))).toEqual([0, 0, 1, 0, 255, 255, 255, 127, 0, 128, 0x34, 0x12]);
  });

  it('how loud it is along its length, for drawing it', () => {
    const pcm = new Int16Array(1000);
    pcm.fill(16384, 0, 250);
    pcm.fill(-32768, 500, 750);
    expect(samplePeaks({ rate: SAMPLE_RATE, pcm }, 4)).toEqual([0.5, 0, 1, 0]);
    expect(samplePeaks({ rate: SAMPLE_RATE, pcm: pcm.subarray(0, 2) }, 4)).toEqual([0.5, 0.5, 0.5, 0.5]);
  });
});

describe('a WAV file read here', () => {
  /** A WAV of the given format with these frames (each a number per channel, -1..1). */
  function wav(format: 1 | 3, bits: number, rate: number, frames: number[][], extra = false): Uint8Array {
    const channels = frames[0].length;
    const width = bits / 8;
    const data = new DataView(new ArrayBuffer(frames.length * channels * width));
    frames.forEach((f, i) =>
      f.forEach((v, c) => {
        const o = (i * channels + c) * width;
        if (format === 3) data.setFloat32(o, v, true);
        else if (bits === 8) data.setUint8(o, Math.round(v * 127) + 128);
        else if (bits === 16) data.setInt16(o, Math.round(v * 32767), true);
        else if (bits === 24) {
          const n = Math.round(v * 8388607);
          data.setUint8(o, n & 255);
          data.setUint8(o + 1, (n >> 8) & 255);
          data.setInt8(o + 2, n >> 16);
        } else data.setInt32(o, Math.round(v * 2147483647), true);
      }),
    );
    const junk = extra ? [...'LIST'].map((c) => c.charCodeAt(0)).concat([3, 0, 0, 0, 1, 2, 3, 0]) : [];
    const head = new DataView(new ArrayBuffer(36));
    const put = (at: number, text: string) => [...text].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
    put(0, 'RIFF');
    head.setUint32(4, 28 + junk.length + 8 + data.byteLength, true);
    put(8, 'WAVE');
    put(12, 'fmt ');
    head.setUint32(16, 16, true);
    head.setUint16(20, format, true);
    head.setUint16(22, channels, true);
    head.setUint32(24, rate, true);
    head.setUint32(28, rate * channels * width, true);
    head.setUint16(32, channels * width, true);
    head.setUint16(34, bits, true);
    const size = new DataView(new ArrayBuffer(8));
    [...'data'].forEach((c, i) => size.setUint8(i, c.charCodeAt(0)));
    size.setUint32(4, data.byteLength, true);
    return Uint8Array.from([...new Uint8Array(head.buffer), ...junk, ...new Uint8Array(size.buffer), ...new Uint8Array(data.buffer)]);
  }
  const frames = [[0, 0.5], [0.25, -0.5], [-1, 1], [0.999, 0]];

  it('plain frames of 8, 16, 24 and 32 bits, and floats, with any chunks between', () => {
    for (const [format, bits, digits] of [[1, 8, 1], [1, 16, 4], [1, 24, 6], [1, 32, 6], [3, 32, 6]] as const) {
      const audio = audioFromWav(wav(format, bits, 22050, frames, bits === 24))!;
      expect(audio.rate, `${bits}`).toBe(22050);
      expect(audio.channels).toHaveLength(2);
      frames.forEach((f, i) => f.forEach((v, c) => expect(audio.channels[c][i], `${bits} bits, frame ${i}`).toBeCloseTo(v, digits)));
    }
  });

  it('is not what is not one: other files, compressed WAVs, a WAV without sound', () => {
    expect(audioFromWav(new Uint8Array(0))).toBeNull();
    expect(audioFromWav(new TextEncoder().encode('{"version":3}, and some more text to make it long enough'))).toBeNull();
    const adpcm = wav(1, 16, 22050, frames);
    adpcm[20] = 2;
    expect(audioFromWav(adpcm)).toBeNull();
    expect(audioFromWav(wav(1, 16, 22050, frames).subarray(0, 36))).toBeNull();
    // A file that ends before its frames do is read as far as it goes.
    expect(audioFromWav(wav(1, 16, 22050, frames).subarray(0, 44 + 8))!.channels[0]).toHaveLength(2);
  });
});

describe('how a pad plays its sample', () => {
  const base = { id: '0123456789abcdef', name: 'loop', rate: SAMPLE_RATE, frames: 1000 };

  it('is kept in one form: what makes no sense is brought inside the recording, what is plain left out', () => {
    expect(sampleRefWith(base)).toEqual(base);
    expect(Object.keys(sampleRefWith(base, { fadeOut: 5, reverse: true, out: 900, in: 100, fit: 8, fadeIn: 4 }))).toEqual([
      'id', 'name', 'rate', 'frames', 'fit', 'in', 'out', 'reverse', 'fadeIn', 'fadeOut',
    ]);
    // Marks that are where they would be anyway are left out.
    expect(sampleRefWith(base, { in: 0, out: 1000, reverse: false, fadeIn: 0, fadeOut: 0 })).toEqual(base);
    // A mark outside the recording, or not after the In mark by two frames, is not a mark.
    expect(sampleRefWith(base, { in: 999 }).in).toBeUndefined();
    expect(sampleRefWith(base, { in: 998 }).in).toBe(998);
    expect(sampleRefWith(base, { in: 500, out: 501 })).toEqual({ ...base, in: 500 });
    expect(sampleRefWith(base, { in: 2.5, out: 1001 })).toEqual(base);
    expect(sampleRefWith(base, { reverse: 'yes' })).toEqual(base);
    // Fades longer than the part played are cut to it: the fade in first.
    expect(sampleRefWith(base, { in: 100, out: 300, fadeIn: 150, fadeOut: 150 })).toEqual({ ...base, in: 100, out: 300, fadeIn: 150, fadeOut: 50 });
    expect(sampleRefWith(base, { fadeIn: 5000 })).toEqual({ ...base, fadeIn: 1000 });
    expect(sampleRegion(sampleRefWith(base, { in: 100 }))).toEqual({ from: 100, to: 1000 });
    expect(sampleRegion(base)).toEqual({ from: 0, to: 1000 });
    // A song keeps it so: normSamples brings any ref to this form.
    expect(normSamples([{ ...base, out: 400, in: -5, fadeIn: '3' }])![0]).toEqual({ ...base, out: 400 });
  });

  it('chops the part it plays into slices of the same length, in the order they play', () => {
    const ref = sampleRefWith(base, { in: 100, out: 900, fit: 16, fadeIn: 10, fadeOut: 20 });
    const four = chopSample(ref, 4)!;
    expect(four.map((s) => [s.in, s.out])).toEqual([[100, 300], [300, 500], [500, 700], [700, 900]]);
    // Each slice is fitted to its part of the fit; the fades of the whole stay at its ends, and
    // every cut gets a millisecond.
    expect(four.map((s) => s.fit)).toEqual([4, 4, 4, 4]);
    expect(four.map((s) => [s.fadeIn, s.fadeOut])).toEqual([[10, 26], [26, 26], [26, 26], [26, 20]]);
    expect(four.every((s) => s.id === base.id && s.name === 'loop')).toBe(true);
    // A fit that does not divide is let go; reversed, the first slice is the one at the Out mark.
    const back = chopSample({ ...ref, fit: 5, reverse: true }, 2)!;
    expect(back.map((s) => [s.in, s.out, s.reverse, s.fit])).toEqual([[500, 900, true, undefined], [100, 500, true, undefined]]);
    expect(back[0].fadeIn).toBe(10);
    // Not into one, more than MAX_CHOP, or slices of less than two frames.
    expect(chopSample(ref, 1)).toBeNull();
    expect(chopSample(ref, MAX_CHOP + 1)).toBeNull();
    expect(chopSample(sampleRefWith(base, { in: 0, out: 15 }), 8)).toBeNull();
    expect(chopSample(sampleRefWith(base, { in: 0, out: 16 }), 8)).toHaveLength(8);
  });

  it('is drawn as the lowest and highest frame of each column, zoomed in to a frame', () => {
    const pcm = Int16Array.from([0, 16384, -16384, 8192, 0, 0, 0, -32768]);
    const { lo, hi } = sampleColumns(pcm, 0, 8, 2);
    expect(Array.from(lo)).toEqual([-0.5, -1]);
    expect(Array.from(hi)).toEqual([0.5, 0]);
    // More columns than frames: each shows the frame it is on.
    const near = sampleColumns(pcm, 1, 3, 4);
    expect(Array.from(near.hi)).toEqual([0.5, 0.5, -0.5, -0.5]);
  });
});
