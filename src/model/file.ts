/**
 * The song as a file: the song document and the audio of its samples, in one.
 *
 *   "SYRA"            four bytes
 *   version           one byte (FILE_VERSION), then three that are zero
 *   chunks            to the end of the file, each: a tag of four letters, the length of what
 *                     follows as a 32-bit little-endian number, and that many bytes
 *
 *   "song"            the song document as JSON (UTF-8): what a .syra.json file held
 *   "smpl"            a recording: its rate and its number of frames (32 bits each), the bits of
 *                     a frame (one byte, 12), the length of its id (one byte), the id, and the
 *                     frames (packFrames in samples.ts)
 *
 * A reader skips the chunks it does not know. A file from before there were samples is the JSON
 * alone, and is still read.
 */
import { SongFormatError, songFromJson, songToJson } from './serialize';
import { MAX_SAMPLE_FRAMES, MAX_SAMPLE_RATE, MIN_SAMPLE_RATE, SAMPLE_BITS, packFrames, packedLength, sampleId, unpackFrames, type SampleData } from './samples';
import type { Song } from './types';

export const FILE_MAGIC = 'SYRA';
export const FILE_VERSION = 1;
/** What a song file's name ends in; the ending of the files from before there were samples. */
export const FILE_ENDING = '.syra';
export const OLD_FILE_ENDING = '.syra.json';
export const FILE_TYPE = 'application/octet-stream';

const tagBytes = (tag: string) => Uint8Array.from(tag, (c) => c.charCodeAt(0));

/** The file of a song. `audio` gives the recording an id names; a pad whose audio is missing is written without it. */
export function songToFile(song: Song, audio: (id: string) => SampleData | undefined): Uint8Array {
  const parts: Uint8Array[] = [];
  const chunk = (tag: string, body: Uint8Array) => {
    const head = new Uint8Array(8);
    head.set(tagBytes(tag));
    new DataView(head.buffer).setUint32(4, body.length, true);
    parts.push(head, body);
  };
  parts.push(Uint8Array.from([...tagBytes(FILE_MAGIC), FILE_VERSION, 0, 0, 0]));
  chunk('song', new TextEncoder().encode(songToJson(song)));
  const written = new Set<string>();
  for (const ref of song.samples ?? []) {
    if (!ref || written.has(ref.id)) continue;
    const data = audio(ref.id);
    if (!data) continue;
    written.add(ref.id);
    const id = tagBytes(ref.id);
    const frames = packFrames(data.pcm);
    const body = new Uint8Array(10 + id.length + frames.length);
    const view = new DataView(body.buffer);
    view.setUint32(0, data.rate, true);
    view.setUint32(4, data.pcm.length, true);
    body[8] = SAMPLE_BITS;
    body[9] = id.length;
    body.set(id, 10);
    body.set(frames, 10 + id.length);
    chunk('smpl', body);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export interface OpenedFile {
  song: Song;
  /** The recordings the file holds, by the id the song names them by. */
  audio: Map<string, SampleData>;
}

const isBinary = (bytes: Uint8Array) => FILE_MAGIC.split('').every((c, i) => bytes[i] === c.charCodeAt(0));

/** Read a song file: this format, or the JSON of the files before it. Throws SongFormatError. */
export function songFromFile(bytes: Uint8Array): OpenedFile {
  const audio = new Map<string, SampleData>();
  if (!isBinary(bytes)) {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new SongFormatError('Not a song file.');
    }
    return { song: songFromJson(text), audio };
  }
  if (bytes[4] !== FILE_VERSION) throw new SongFormatError(`This file is of a newer kind (${bytes[4]}) than this version of the app reads.`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let song: Song | null = null;
  let at = 8;
  while (at + 8 <= bytes.length) {
    const tag = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    const length = view.getUint32(at + 4, true);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (body.length < length) throw new SongFormatError('The file is cut short.');
    at += 8 + length;
    if (tag === 'song') {
      song = songFromJson(new TextDecoder().decode(body));
    } else if (tag === 'smpl' && body.length >= 10) {
      const b = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const rate = b.getUint32(0, true);
      const frames = b.getUint32(4, true);
      const idLength = body[9];
      const rest = body.subarray(10 + idLength);
      if (body[8] !== SAMPLE_BITS || rate < MIN_SAMPLE_RATE || rate > MAX_SAMPLE_RATE) continue;
      if (frames < 2 || frames > MAX_SAMPLE_FRAMES || rest.length < packedLength(frames)) continue;
      const data = { rate, pcm: unpackFrames(rest, frames) };
      // Kept by what it is, not by what the file calls it: a file cannot name audio falsely.
      audio.set(sampleId(data), data);
    }
  }
  if (!song) throw new SongFormatError('Not a song file: it holds no song.');
  return { song, audio };
}
