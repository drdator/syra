/**
 * The recordings the sampler plays: what one is, how a piece of audio becomes one, and how one is
 * written down.
 *
 * A recording is short, mono and coarse: SAMPLE_RATE frames a second, SAMPLE_BITS bits a frame, at
 * most MAX_SAMPLE_SECONDS long. Whatever audio is put on a pad is brought to that first, so what a
 * song holds is small and sounds like the machines this is modelled on.
 *
 * The song names the recording of each pad (`song.samples`, a SampleRef each); the audio itself is
 * not in the song document. It is kept here, in `sampleBank`, by the id the song names it by. The
 * id is made from the audio, so the same recording has the same id wherever it comes from, and a
 * song whose recordings this browser has met before finds them again.
 */
import { PAD_COUNT } from './ids';

/** Frames a second of a recording made here. */
export const SAMPLE_RATE = 26040;
/** Bits a frame. */
export const SAMPLE_BITS = 12;
export const MAX_SAMPLE_SECONDS = 5;
export const MAX_SAMPLE_FRAMES = SAMPLE_RATE * MAX_SAMPLE_SECONDS;
export const MAX_SAMPLE_NAME = 40;
/** Rates a recording from a file may have (the engine plays any of them). */
export const MIN_SAMPLE_RATE = 4000;
export const MAX_SAMPLE_RATE = 96000;
/** The most steps a sample can be fitted to (see SampleRef.fit): four patterns of the longest kind. */
export const MAX_FIT_STEPS = 64;

/** What the song says of the recording on a pad. */
export interface SampleRef {
  /** What the audio is kept by: 16 hex digits made from it (sampleId). */
  id: string;
  /** Shown on the pad: the name of the file it came from. At most MAX_SAMPLE_NAME characters. */
  name: string;
  /** Frames a second. */
  rate: number;
  /** How many frames long it is. */
  frames: number;
  /**
   * Fitted: the pad plays the part of the recording between its In and Out marks in this many
   * steps, 1..MAX_FIT_STEPS, at whatever tempo the song is at when it is hit, so a loop lasts a
   * pattern. Its Tune knob does nothing then. Left out: the pad plays at the speed Tune says.
   */
  fit?: number;
  /** The In mark: the first frame the pad plays, 0..frames - 2. Left out: 0, the start. */
  in?: number;
  /** The Out mark: the frame after the last one the pad plays, in + 2..frames. Left out: the end. */
  out?: number;
  /** Played backwards: from the Out mark to the In mark. Left out: forwards. */
  reverse?: boolean;
  /**
   * Frames of the recording over which the sound rises from silence where it starts playing, and
   * falls to silence where it stops, in the order it plays (reversed, the fade in is at the Out
   * mark). Together at most out - in. Left out: none.
   */
  fadeIn?: number;
  fadeOut?: number;
}

/** What of a SampleRef is the recording itself; the rest is how the pad plays it. */
export type SampleBase = Pick<SampleRef, 'id' | 'name' | 'rate' | 'frames'>;

/** How a pad plays its recording: the parts of a SampleRef that can be edited. */
export type SampleEdit = Partial<Pick<SampleRef, 'fit' | 'in' | 'out' | 'reverse' | 'fadeIn' | 'fadeOut'>>;
export const SAMPLE_EDIT_KEYS: readonly (keyof SampleEdit)[] = ['fit', 'in', 'out', 'reverse', 'fadeIn', 'fadeOut'];

const wholeIn = (x: unknown, min: number, max: number): number | null =>
  Number.isInteger(x) && (x as number) >= min && (x as number) <= max ? (x as number) : null;

/**
 * A SampleRef in the one form a song keeps it in: the recording `base` names, played as `edit`
 * says, with what makes no sense for that recording left out (a mark outside it, a fade longer
 * than what is played) and what is as it would be anyway left out too, its keys in one order.
 */
export function sampleRefWith(base: SampleBase, edit: SampleEdit | Record<string, unknown> = {}): SampleRef {
  const x = edit as Record<string, unknown>;
  const { frames } = base;
  const ref: SampleRef = { id: base.id, name: base.name, rate: base.rate, frames };
  if (isFitSteps(x.fit)) ref.fit = x.fit;
  const from = wholeIn(x.in, 0, frames - 2) ?? 0;
  const to = wholeIn(x.out, from + 2, frames) ?? frames;
  if (from > 0) ref.in = from;
  if (to < frames) ref.out = to;
  if (x.reverse === true) ref.reverse = true;
  const length = to - from;
  const fadeIn = Math.min(wholeIn(x.fadeIn, 0, MAX_SAMPLE_FRAMES) ?? 0, length);
  const fadeOut = Math.min(wholeIn(x.fadeOut, 0, MAX_SAMPLE_FRAMES) ?? 0, length - fadeIn);
  if (fadeIn > 0) ref.fadeIn = fadeIn;
  if (fadeOut > 0) ref.fadeOut = fadeOut;
  return ref;
}

/** The part of its recording a pad plays: from the In mark to the Out mark (not included). */
export function sampleRegion(ref: SampleRef): { from: number; to: number } {
  return { from: ref.in ?? 0, to: ref.out ?? ref.frames };
}

/** The most pads a sample can be chopped across. */
export const MAX_CHOP = 8;

/**
 * The part of a recording a pad plays, cut into `slices` of the same length, in the order they
 * play: a SampleRef for each, or null if the part is too short to cut so. Each slice keeps the
 * recording, its direction and, where it divides, its fit; the fades of the whole stay at its
 * ends, and every cut gets a fade of a millisecond each side, so a slice does not click in.
 */
export function chopSample(ref: SampleRef, slices: number): SampleRef[] | null {
  if (!Number.isInteger(slices) || slices < 2 || slices > MAX_CHOP) return null;
  const { from, to } = sampleRegion(ref);
  if (to - from < slices * 2) return null;
  const cut = Math.max(1, Math.round(ref.rate / 1000));
  const fit = ref.fit && ref.fit % slices === 0 ? ref.fit / slices : undefined;
  const edges = Array.from({ length: slices + 1 }, (_, k) => from + Math.round(((to - from) * k) / slices));
  const out: SampleRef[] = [];
  for (let k = 0; k < slices; k++) {
    // In the order they play: reversed, the first slice is the one at the Out mark.
    const i = ref.reverse ? slices - 1 - k : k;
    out.push(
      sampleRefWith(ref, {
        fit,
        in: edges[i],
        out: edges[i + 1],
        reverse: ref.reverse,
        fadeIn: k === 0 ? (ref.fadeIn ?? 0) : cut,
        fadeOut: k === slices - 1 ? (ref.fadeOut ?? 0) : cut,
      }),
    );
  }
  return out;
}

/** The audio of a recording: SAMPLE_BITS-bit frames in the high bits of 16-bit ones. */
export interface SampleData {
  rate: number;
  pcm: Int16Array;
}

/** Bits of a 16-bit frame that a recording does not use. */
const SPARE = 16 - SAMPLE_BITS;
const TOP = (1 << (SAMPLE_BITS - 1)) - 1;

const hex8 = (x: number) => (x >>> 0).toString(16).padStart(8, '0');

/** The id of a recording: two 32-bit FNV-1a hashes of its rate and frames. */
export function sampleId(data: SampleData): string {
  let a = 0x811c9dc5 ^ data.rate;
  let b = 0x01000193 ^ data.pcm.length;
  for (let i = 0; i < data.pcm.length; i++) {
    const v = data.pcm[i] & 0xffff;
    a = Math.imul(a ^ (v & 0xff), 0x01000193);
    a = Math.imul(a ^ (v >> 8), 0x01000193);
    b = Math.imul(b ^ v, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return hex8(a) + hex8(b);
}

export const isSampleId = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{16}$/.test(x);

const bank = new Map<string, SampleData>();

/** The audio of every recording met since the page was opened, by id. */
export const sampleBank = {
  get: (id: string): SampleData | undefined => bank.get(id),
  has: (id: string): boolean => bank.has(id),
  /** Keep a recording; returns its id. */
  add(data: SampleData): string {
    const id = sampleId(data);
    if (!bank.has(id)) bank.set(id, data);
    return id;
  },
};

/** What a song says of a recording that is kept under `id`. */
export function sampleRef(id: string, name: string, data: SampleData): SampleRef {
  return { id, name: name.slice(0, MAX_SAMPLE_NAME), rate: data.rate, frames: data.pcm.length };
}

/** A file name as the name of a recording: without its folder and its ending. */
export function sampleName(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]{1,5}$/, '');
  return (base.trim() || 'Sample').slice(0, MAX_SAMPLE_NAME);
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * `song.samples` from anything: a SampleRef or null for each pad, or nothing at all when no pad
 * has a recording (a song without the sampler says nothing of it, as before there was one).
 */
export function normSamples(x: unknown): (SampleRef | null)[] | undefined {
  if (!Array.isArray(x)) return undefined;
  const out: (SampleRef | null)[] = [];
  for (let i = 0; i < PAD_COUNT; i++) {
    const o: unknown = x[i];
    const ok =
      isObj(o) &&
      isSampleId(o.id) &&
      Number.isInteger(o.rate) &&
      (o.rate as number) >= MIN_SAMPLE_RATE &&
      (o.rate as number) <= MAX_SAMPLE_RATE &&
      Number.isInteger(o.frames) &&
      (o.frames as number) >= 2 &&
      (o.frames as number) <= MAX_SAMPLE_FRAMES;
    if (!ok) {
      out.push(null);
      continue;
    }
    const base = { id: o.id as string, name: typeof o.name === 'string' ? o.name.slice(0, MAX_SAMPLE_NAME) : '', rate: o.rate as number, frames: o.frames as number };
    out.push(sampleRefWith(base, o));
  }
  return out.some((s) => s !== null) ? out : undefined;
}

/** Whether `x` is a number of steps a sample can be fitted to. */
export const isFitSteps = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= MAX_FIT_STEPS;

/** The recording a song names for a pad, or null. */
export function sampleAt(song: { samples?: (SampleRef | null)[] }, pad: number): SampleRef | null {
  return song.samples?.[pad] ?? null;
}

// --- audio in ----------------------------------------------------------------------------------

/** Zero crossings of the resampling filter on each side of a frame. */
const SINC_ZEROS = 12;
/** Quieter than this (-60 dB) at the start of a piece of audio is not part of the sound. */
const SILENCE = 0.001;

/**
 * A recording from a piece of audio: its channels summed to one, the silence before the sound
 * cut off, the first MAX_SAMPLE_SECONDS of it kept, brought to SAMPLE_RATE (through a filter that
 * takes away what that rate cannot hold) and to SAMPLE_BITS bits. Null if there is no sound in it.
 */
export function sampleFromAudio(channels: readonly Float32Array[], rate: number): SampleData | null {
  const n = channels.reduce((m, c) => Math.max(m, c.length), 0);
  if (n === 0 || !(rate > 0)) return null;
  let from = 0;
  const at = (i: number) => {
    let s = 0;
    for (const c of channels) s += c[i] ?? 0;
    return s / channels.length;
  };
  while (from < n && !(Math.abs(at(from)) >= SILENCE)) from++;
  if (from >= n) return null;
  const length = Math.min(n - from, Math.ceil(MAX_SAMPLE_SECONDS * rate));
  const mono = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    const v = at(from + i);
    mono[i] = Number.isFinite(v) ? v : 0;
  }

  const frames = Math.min(MAX_SAMPLE_FRAMES, Math.max(2, Math.round((length * SAMPLE_RATE) / rate)));
  const step = rate / SAMPLE_RATE;
  // Going down in rate, the filter is as much wider as the rate is lower.
  const scale = Math.min(1, SAMPLE_RATE / rate);
  const reach = SINC_ZEROS / scale;
  const pcm = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    const centre = i * step;
    const lo = Math.max(0, Math.ceil(centre - reach));
    const hi = Math.min(length - 1, Math.floor(centre + reach));
    let sum = 0;
    for (let j = lo; j <= hi; j++) {
      const x = (j - centre) * scale;
      const px = Math.PI * x;
      const sinc = x === 0 ? 1 : Math.sin(px) / px;
      // A Hann window over the filter's reach.
      const w = 0.5 + 0.5 * Math.cos(px / SINC_ZEROS);
      sum += mono[j] * sinc * w;
    }
    const v = Math.round(Math.max(-1, Math.min(1, sum * scale)) * TOP);
    pcm[i] = v << SPARE;
  }
  return { rate: SAMPLE_RATE, pcm };
}

// --- writing a recording down ------------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Bytes as base64. */
export function toBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  if (i + 1 === bytes.length) {
    const n = bytes[i] << 16;
    out += B64[n >> 18] + B64[(n >> 12) & 63] + '==';
  } else if (i + 2 === bytes.length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '=';
  }
  return out;
}

/** What the engine is sent: the frames as base64 of 16-bit little-endian numbers. */
export function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    bytes[2 * i] = pcm[i] & 0xff;
    bytes[2 * i + 1] = (pcm[i] >> 8) & 0xff;
  }
  return toBase64(bytes);
}

/** Bytes that `frames` frames take in a file. */
export const packedLength = (frames: number) => Math.ceil((frames * SAMPLE_BITS) / 8);

/**
 * The frames as a file holds them: 12 bits each, two frames in three bytes (the low eight bits of
 * the first; its high four with the low four of the second; the high eight of the second). A last
 * frame alone takes two bytes.
 */
export function packFrames(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(packedLength(pcm.length));
  let o = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const a = (pcm[i] >> SPARE) & 0xfff;
    const b = i + 1 < pcm.length ? (pcm[i + 1] >> SPARE) & 0xfff : 0;
    out[o++] = a & 0xff;
    out[o++] = (a >> 8) | ((b & 0xf) << 4);
    if (i + 1 < pcm.length) out[o++] = b >> 4;
  }
  return out;
}

/** The other way. Bytes that are missing are silence. */
export function unpackFrames(bytes: Uint8Array, frames: number): Int16Array {
  const pcm = new Int16Array(frames);
  const wide = (v: number) => ((v << 20) >> 20) << SPARE;
  let o = 0;
  for (let i = 0; i < frames; i += 2) {
    const x = bytes[o++] ?? 0;
    const y = bytes[o++] ?? 0;
    pcm[i] = wide(x | ((y & 0xf) << 8));
    if (i + 1 < frames) pcm[i + 1] = wide((y >> 4) | ((bytes[o++] ?? 0) << 4));
  }
  return pcm;
}

// --- WAV ---------------------------------------------------------------------------------------

/**
 * The audio of a WAV file with plain frames (8, 16, 24 or 32 bits, or 32-bit floats), or null if
 * it is not one. Read here, without the browser's decoder, such a file comes in exactly as it is.
 */
export function audioFromWav(bytes: Uint8Array): { channels: Float32Array[]; rate: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let format = 0;
  let count = 0;
  let rate = 0;
  let bits = 0;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ' && size >= 16) {
      format = view.getUint16(body, true);
      count = view.getUint16(body + 2, true);
      rate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      // "Extensible": the real format is the first two bytes of a longer id.
      if (format === 0xfffe && size >= 26) format = view.getUint16(body + 24, true);
    } else if (id === 'data') {
      const float = format === 3 && bits === 32;
      if (!float && !(format === 1 && (bits === 8 || bits === 16 || bits === 24 || bits === 32))) return null;
      if (count < 1 || count > 8 || rate < 1) return null;
      const width = bits / 8;
      const frames = Math.floor(Math.min(size, bytes.length - body) / (width * count));
      const channels = Array.from({ length: count }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < count; c++) {
          const o = body + (i * count + c) * width;
          channels[c][i] = float
            ? view.getFloat32(o, true)
            : bits === 8
              ? (bytes[o] - 128) / 128
              : bits === 16
                ? view.getInt16(o, true) / 32768
                : bits === 24
                  ? ((view.getInt8(o + 2) << 16) | (bytes[o + 1] << 8) | bytes[o]) / 8388608
                  : view.getInt32(o, true) / 2147483648;
        }
      }
      return { channels, rate };
    }
    at = body + size + (size & 1);
  }
  return null;
}

/** How loud a recording is along its length: `columns` numbers, 0..1, each the peak of its part. */
/**
 * The shape of frames `from`..`to` of a recording, drawn in `columns`: the lowest and the highest
 * value in each column, -1..1. A column narrower than a frame shows the frame it is on.
 */
export function sampleColumns(pcm: Int16Array, from: number, to: number, columns: number): { lo: Float32Array; hi: Float32Array } {
  const lo = new Float32Array(columns);
  const hi = new Float32Array(columns);
  const span = Math.max(0, to - from);
  for (let c = 0; c < columns && span > 0; c++) {
    const a = from + Math.floor((c * span) / columns);
    const b = Math.max(a + 1, from + Math.floor(((c + 1) * span) / columns));
    let min = Infinity;
    let max = -Infinity;
    for (let i = a; i < b && i < pcm.length; i++) {
      const v = pcm[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (min === Infinity) continue;
    lo[c] = min / 32768;
    hi[c] = max / 32768;
  }
  return { lo, hi };
}

export function samplePeaks(data: SampleData, columns: number): number[] {
  const out = new Array<number>(columns).fill(0);
  const n = data.pcm.length;
  for (let c = 0; c < columns; c++) {
    const from = Math.floor((c * n) / columns);
    const to = Math.max(from + 1, Math.floor(((c + 1) * n) / columns));
    let peak = 0;
    for (let i = from; i < to && i < n; i++) peak = Math.max(peak, Math.abs(data.pcm[i]));
    out[c] = peak / 32768;
  }
  return out;
}
