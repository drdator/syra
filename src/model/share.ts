/**
 * Share-link codec: a whole song in a URL fragment.
 *
 * Format "3": '3' + base64url(deflate-raw(JSON(compact))). The compact form (see `Compact`)
 * stores only what differs from an empty song:
 *   - params at their default value are omitted;
 *   - empty patterns are omitted; bass and chord steps are packed into one integer each, drum
 *     rows into digit strings with trailing zeros trimmed, pcf steps into a 16-bit mask; the
 *     rolls and chances of drum hits follow the rows as one flat list, [place, roll, chance, ...]
 *     with place = voice * 16 + step, only for the hits that have one, and only when any has
 *     (a link made before there were rolls has no such list, and an app from before them reads
 *     a link that has one as the same pattern without them); the pitches of the hits follow
 *     that list as another, [place, semitones, ...], when any hit is pitched (the list of rolls
 *     is then there, empty if no hit is rolled or has a chance);
 *   - the arrangement is run-length encoded per track;
 *   - automation is grouped per param as flat [t, v, t, v, ...] lists, without the t = 0 anchors
 *     (normalizeSong rebuilds them from params).
 * Values are stored losslessly, so decodeShare(encodeShare(s)) equals s for any normalized song.
 * Decoding always goes through normalizeSong, so a hostile link can at worst produce a valid,
 * odd song; anything unreadable is rejected with a SongFormatError.
 *
 * Formats "1" and "2" are the same container holding a version 1 or 2 song (see SONG_VERSION);
 * such links still open, and normalizeSong brings them up to date (their automation held its
 * values; it now glides, so it is converted).
 *
 * Links made before the chord track existed list five tracks, and those from before the sampler
 * six, where there are now seven: a track a link does not mention gets what an empty song has.
 *
 * A link names the samples of the song (`sa`) and does not hold their audio: a recording is far
 * too much for a URL. The pads of a song opened from a link sound where the browser has met the
 * recordings before (see samples.ts), and are silent otherwise.
 */
import { KIT_VOICES, MAX_SONG_BARS, MAX_STEPS, PATTERN_COUNT, TRACK_IDS, type DrumId, type TrackId } from './ids';
import { PARAMS, isParamId } from './params';
import { DEFAULT_SONG_BARS, DEFAULT_TEMPO } from './factory';
import { DEFAULT_CHORD } from './chords';
import {
  SONG_VERSION,
  type BassPattern,
  type BassStep,
  type ChordPattern,
  type ChordStep,
  type DrumPattern,
  type PcfPattern,
  type Song,
} from './types';
import { SongFormatError, normalizeSong } from './serialize';
import { isPatternEmpty } from './ops';
import type { SampleRef } from './samples';
import { chanceAt, drumTable, pitchAt, rollAt } from './rolls';

export const SHARE_FORMAT = '3';
/** Refuse links whose decompressed payload is larger than this (zip-bomb guard). */
const MAX_INFLATED_BYTES = 4 * 1024 * 1024;
/** Refuse absurdly long links before doing any work. */
const MAX_ENCODED_CHARS = 2 * 1024 * 1024;

/** [index, length, ...data]; length is omitted (null) when it is MAX_STEPS. */
type PatternEntry = [number, number | null, ...unknown[]];

interface Compact {
  /** name (omitted when 'Untitled') */
  n?: string;
  /** tempo (omitted when default) */
  t?: number;
  /** shuffle (omitted when 0) */
  s?: number;
  /** non-default params */
  p?: Record<string, number>;
  /** patterns per track key: b1 b2 da db pf ch sp */
  b1?: PatternEntry[];
  b2?: PatternEntry[];
  da?: PatternEntry[];
  db?: PatternEntry[];
  pf?: PatternEntry[];
  ch?: PatternEntry[];
  sp?: PatternEntry[];
  /** the recording of each pad: [id, name, rate, frames] or null (omitted when no pad has one) */
  sa?: unknown[];
  /** selected, TRACK_IDS order (omitted when all 0) */
  sel?: number[];
  /** arrangement length (omitted when default) */
  l?: number;
  /** arrangement per track, RLE [value, count, value, count, ...], TRACK_IDS order (omitted when all 0) */
  a?: number[][];
  /** loop [enabled 0/1, start, end] (omitted when off and covering the whole song) */
  lp?: [number, number, number];
  /** sections [start, loop 1 / once 0, name, ...] (omitted when there are none) */
  sc?: (number | string)[];
  /** automation: param id -> [t, v, t, v, ...] without the t = 0 anchors */
  au?: Record<string, number[]>;
  /** tempo track [t, bpm, t, bpm, ...] without the t = 0 anchor (omitted when empty) */
  tm?: number[];
}

const TRACK_KEYS: Record<TrackId, 'b1' | 'b2' | 'da' | 'db' | 'pf' | 'ch' | 'sp'> = {
  bass1: 'b1', bass2: 'b2', drumA: 'da', drumB: 'db', pcf: 'pf', chord: 'ch', sampler: 'sp',
};

// --- packing ---------------------------------------------------------------------------------

/** note (0..12) + 13 * (oct + 1) + 39 * gate + 78 * accent + 156 * slide, 0..311. */
function packStep(s: BassStep): number {
  return s.note + 13 * (s.oct + 1) + 39 * +s.gate + 78 * +s.accent + 156 * +s.slide;
}

/** packStep of an empty step (note 0, oct 0, all flags off). */
const EMPTY_STEP = 13;

function unpackStep(x: unknown): BassStep | null {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 311) return null;
  return {
    note: x % 13,
    oct: (Math.floor(x / 13) % 3) - 1 as BassStep['oct'],
    gate: Math.floor(x / 39) % 2 === 1,
    accent: Math.floor(x / 78) % 2 === 1,
    slide: Math.floor(x / 156) % 2 === 1,
  };
}

/** Like packStep with tie in the place of slide, plus 312 * chord. */
function packChordStep(s: ChordStep): number {
  return s.note + 13 * (s.oct + 1) + 39 * +s.gate + 78 * +s.accent + 156 * +s.tie + 312 * s.chord;
}

const EMPTY_CHORD_STEP = 13 + 312 * DEFAULT_CHORD;

function unpackChordStep(x: unknown): ChordStep | null {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= 312 * 256) return null;
  return {
    note: x % 13,
    oct: (Math.floor(x / 13) % 3) - 1 as ChordStep['oct'],
    gate: Math.floor(x / 39) % 2 === 1,
    accent: Math.floor(x / 78) % 2 === 1,
    tie: Math.floor(x / 156) % 2 === 1,
    chord: Math.floor(x / 312),
  };
}

function compactPatterns(song: Song, track: TrackId): PatternEntry[] | undefined {
  const out: PatternEntry[] = [];
  song.patterns[track].forEach((p, i) => {
    const len = p.length === MAX_STEPS ? null : p.length;
    if (track === 'bass1' || track === 'bass2') {
      const packed = (p as BassPattern).steps.map(packStep);
      // Omit only patterns identical to an empty one (rests can still carry a pitch).
      if (len === null && packed.every((x) => x === EMPTY_STEP)) return;
      out.push([i, len, ...packed]);
      return;
    }
    if (track === 'chord') {
      const packed = (p as ChordPattern).steps.map(packChordStep);
      if (len === null && packed.every((x) => x === EMPTY_CHORD_STEP)) return;
      out.push([i, len, ...packed]);
      return;
    }
    if (len === null && isPatternEmpty(p)) return;
    if (track === 'drumA' || track === 'drumB' || track === 'sampler') {
      const d = p as DrumPattern;
      const extras: number[] = [];
      d.rows.forEach((row, v) =>
        row.forEach((_, s) => {
          if (rollAt(d, v, s) !== 1 || chanceAt(d, v, s) !== 100) extras.push(v * MAX_STEPS + s, rollAt(d, v, s), chanceAt(d, v, s));
        }),
      );
      const pitches: number[] = [];
      d.rows.forEach((row, v) => row.forEach((_, s) => pitchAt(d, v, s) !== 0 && pitches.push(v * MAX_STEPS + s, pitchAt(d, v, s))));
      const rows = d.rows.map((r) => r.join('').replace(/0+$/, ''));
      out.push(pitches.length ? [i, len, ...rows, extras, pitches] : extras.length ? [i, len, ...rows, extras] : [i, len, ...rows]);
    } else {
      out.push([i, len, (p as PcfPattern).steps.reduce((m, on, k) => (on ? m | (1 << k) : m), 0)]);
    }
  });
  return out.length ? out : undefined;
}

function rle(cells: readonly number[]): number[] {
  const out: number[] = [];
  for (const c of cells) {
    if (out.length && out[out.length - 2] === c) out[out.length - 1]++;
    else out.push(c, 1);
  }
  return out;
}

function toCompact(song: Song): Compact {
  const c: Compact = {};
  if (song.name !== 'Untitled') c.n = song.name;
  if (song.tempo !== DEFAULT_TEMPO) c.t = song.tempo;
  if (song.shuffle !== 0) c.s = song.shuffle;
  const p: Record<string, number> = {};
  for (const spec of PARAMS) if (song.params[spec.id] !== spec.def) p[spec.id] = song.params[spec.id];
  if (Object.keys(p).length) c.p = p;
  for (const t of TRACK_IDS) {
    const entries = compactPatterns(song, t);
    if (entries) c[TRACK_KEYS[t]] = entries;
  }
  const sel = TRACK_IDS.map((t) => song.selected[t]);
  if (sel.some((x) => x !== 0)) c.sel = sel;
  const arr = song.arrangement;
  if (arr.length !== DEFAULT_SONG_BARS) c.l = arr.length;
  const a = TRACK_IDS.map((t) => rle(arr.tracks[t]));
  if (TRACK_IDS.some((t) => arr.tracks[t].some((x) => x !== 0))) c.a = a;
  const { enabled, start, end } = arr.loop;
  if (enabled || start !== 0 || end !== arr.length) c.lp = [enabled ? 1 : 0, start, end];
  if (arr.sections.length) c.sc = arr.sections.flatMap((s) => [s.start, s.mode === 'loop' ? 1 : 0, s.name]);
  const au: Record<string, number[]> = {};
  for (const e of song.automation) {
    if (e.t === 0) {
      // Anchors are implied by params; still record that the param is automated.
      au[e.p] ??= [];
      continue;
    }
    (au[e.p] ??= []).push(e.t, e.v);
  }
  if (Object.keys(au).length) c.au = au;
  if (song.tempoMap.length) c.tm = song.tempoMap.slice(1).flatMap((p) => [p.t, p.bpm]);
  if (song.samples) c.sa = song.samples.map((s) => (s ? sampleTuple(s) : null));
  return c;
}

// --- unpacking (defensive: input is untrusted; normalizeSong does the final validation) ------

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function fromCompact(c: unknown, version: number): unknown {
  if (!isObj(c)) throw new SongFormatError('Share link is damaged: unexpected content.');
  const song: Record<string, unknown> = { version };
  song.name = typeof c.n === 'string' ? c.n : 'Untitled';
  song.tempo = typeof c.t === 'number' ? c.t : DEFAULT_TEMPO;
  song.shuffle = typeof c.s === 'number' ? c.s : 0;
  song.params = isObj(c.p) ? c.p : {};

  const patterns: Record<string, unknown[]> = {};
  for (const t of TRACK_IDS) {
    const list: unknown[] = [];
    const entries = Array.isArray(c[TRACK_KEYS[t]]) ? (c[TRACK_KEYS[t]] as unknown[]) : [];
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [i, len, ...data] = entry as unknown[];
      if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= PATTERN_COUNT) continue;
      const length = len === null ? MAX_STEPS : len;
      if (t === 'bass1' || t === 'bass2') {
        list[i] = { length, steps: data.slice(0, MAX_STEPS).map(unpackStep) };
      } else if (t === 'chord') {
        list[i] = { length, steps: data.slice(0, MAX_STEPS).map(unpackChordStep) };
      } else if (t === 'drumA' || t === 'drumB' || t === 'sampler') {
        const voices = KIT_VOICES[t as DrumId].length;
        const pattern: Record<string, unknown> = {
          length,
          rows: KIT_VOICES[t as DrumId].map((_, v) => {
            const s = typeof data[v] === 'string' ? (data[v] as string).slice(0, MAX_STEPS) : '';
            return Array.from({ length: MAX_STEPS }, (_, k) => Number(s[k] ?? 0));
          }),
        };
        // The rolls and chances of the hits, when the pattern has any (normalizeSong checks them).
        const extras = data[voices];
        if (Array.isArray(extras)) {
          const rolls = drumTable(voices, 1);
          const chance = drumTable(voices, 100);
          for (let k = 0; k + 2 < extras.length; k += 3) {
            const place: unknown = extras[k];
            if (typeof place !== 'number' || !Number.isInteger(place) || place < 0 || place >= voices * MAX_STEPS) continue;
            rolls[Math.floor(place / MAX_STEPS)][place % MAX_STEPS] = extras[k + 1] as number;
            chance[Math.floor(place / MAX_STEPS)][place % MAX_STEPS] = extras[k + 2] as number;
          }
          pattern.rolls = rolls;
          pattern.chance = chance;
        }
        const pitches = data[voices + 1];
        if (Array.isArray(pitches)) {
          const pitch = drumTable(voices, 0);
          for (let k = 0; k + 1 < pitches.length; k += 2) {
            const place: unknown = pitches[k];
            if (typeof place !== 'number' || !Number.isInteger(place) || place < 0 || place >= voices * MAX_STEPS) continue;
            pitch[Math.floor(place / MAX_STEPS)][place % MAX_STEPS] = pitches[k + 1] as number;
          }
          pattern.pitch = pitch;
        }
        list[i] = pattern;
      } else {
        const mask = typeof data[0] === 'number' ? data[0] : 0;
        list[i] = { length, steps: Array.from({ length: MAX_STEPS }, (_, k) => ((mask >> k) & 1) === 1) };
      }
    }
    patterns[t] = list;
  }
  song.patterns = patterns;

  const sel = Array.isArray(c.sel) ? c.sel : [];
  song.selected = Object.fromEntries(TRACK_IDS.map((t, k) => [t, sel[k] ?? 0]));

  const length = typeof c.l === 'number' ? c.l : DEFAULT_SONG_BARS;
  const bars = Math.max(1, Math.min(MAX_SONG_BARS, Math.round(length) || 1));
  const tracks: Record<string, number[]> = {};
  TRACK_IDS.forEach((t, k) => {
    // No arrangement at all, or a link from before this track existed: what an empty song has.
    if (!Array.isArray(c.a) || k >= c.a.length) {
      tracks[t] = new Array<number>(bars).fill(0);
      return;
    }
    const runs = Array.isArray(c.a[k]) ? (c.a[k] as unknown[]) : [];
    const cells: number[] = [];
    for (let r = 0; r + 1 < runs.length && cells.length < bars; r += 2) {
      const value = runs[r];
      const count = runs[r + 1];
      if (typeof value !== 'number' || typeof count !== 'number' || !(count > 0)) continue;
      for (let n = 0; n < count && cells.length < bars; n++) cells.push(value);
    }
    tracks[t] = cells;
  });
  const lp = Array.isArray(c.lp) ? c.lp : [0, 0, bars];
  const sc = Array.isArray(c.sc) ? c.sc : [];
  const sections: unknown[] = [];
  for (let k = 0; k + 2 < sc.length; k += 3) sections.push({ start: sc[k], mode: sc[k + 1] === 1 ? 'loop' : 'once', name: sc[k + 2] });
  song.arrangement = { length: bars, tracks, loop: { enabled: lp[0] === 1, start: lp[1], end: lp[2] }, sections };

  const automation: unknown[] = [];
  if (isObj(c.au)) {
    for (const [p, list] of Object.entries(c.au)) {
      if (!isParamId(p)) continue;
      automation.push({ t: 0, p, v: 0 }); // anchor; normalizeSong sets its value from params
      if (!Array.isArray(list)) continue;
      for (let k = 0; k + 1 < list.length; k += 2) automation.push({ t: list[k], p, v: list[k + 1] });
    }
  }
  song.automation = automation;
  const tm = Array.isArray(c.tm) ? c.tm : [];
  const tempoMap: unknown[] = [];
  for (let k = 0; k + 1 < tm.length; k += 2) tempoMap.push({ t: tm[k], bpm: tm[k + 1] });
  song.tempoMap = tempoMap;
  if (Array.isArray(c.sa)) {
    song.samples = c.sa.map((s: unknown) =>
      Array.isArray(s)
        ? { id: s[0], name: s[1], rate: s[2], frames: s[3], fit: s[4], in: s[5], out: s[6], reverse: s[7] === 1, fadeIn: s[8], fadeOut: s[9] }
        : null,
    );
  }
  return song;
}

/**
 * A sample in a link: [id, name, rate, frames, fit, in, out, reverse, fadeIn, fadeOut], with what is
 * as it would be anyway left off the end (a sample played as it is: the first four alone).
 */
function sampleTuple(s: SampleRef): (string | number)[] {
  const t = [s.id, s.name, s.rate, s.frames, s.fit ?? 0, s.in ?? 0, s.out ?? s.frames, s.reverse ? 1 : 0, s.fadeIn ?? 0, s.fadeOut ?? 0];
  const plain = [0, 0, s.frames, 0, 0, 0];
  while (t.length > 4 && t[t.length - 1] === plain[t.length - 5]) t.pop();
  return t;
}

// --- bytes & base64url -----------------------------------------------------------------------

async function pipe(bytes: Uint8Array, transform: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array> {
  // Feed the transform directly (not via Blob.stream(), which some DOM shims lack). A write
  // error resurfaces on the read side, so it is swallowed here.
  const writer = transform.writable.getWriter();
  writer.write(bytes as Uint8Array<ArrayBuffer>).then(() => writer.close()).catch(() => {});
  const reader = transform.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      throw new SongFormatError('Share link is too large.');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.length;
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new SongFormatError('Share link is damaged: invalid characters.');
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new SongFormatError('Share link is damaged: bad encoding.');
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// --- public API ------------------------------------------------------------------------------

export async function encodeShare(song: Song): Promise<string> {
  const json = JSON.stringify(toCompact(song));
  const deflated = await pipe(new TextEncoder().encode(json), new CompressionStream('deflate-raw'), Infinity);
  return SHARE_FORMAT + toBase64Url(deflated);
}

/**
 * Decode a share string (the part after `#s=`; a leading '#', 's=' or '#s=' is tolerated).
 * Throws SongFormatError with a user-presentable message on anything that is not a valid link.
 */
export async function decodeShare(text: string): Promise<Song> {
  if (typeof text !== 'string') throw new SongFormatError('Share link is empty.');
  let s = text.trim().replace(/^#/, '').replace(/^s=/, '');
  if (!s) throw new SongFormatError('Share link is empty.');
  if (s.length > MAX_ENCODED_CHARS) throw new SongFormatError('Share link is too large.');
  const version = s[0] === SHARE_FORMAT ? SONG_VERSION : s[0] === '2' ? 2 : s[0] === '1' ? 1 : 0;
  if (!version) {
    throw new SongFormatError('Share link uses an unknown format (made with a newer version?).');
  }
  s = s.slice(1);
  const bytes = fromBase64Url(s);
  let inflated: Uint8Array;
  try {
    inflated = await pipe(bytes, new DecompressionStream('deflate-raw'), MAX_INFLATED_BYTES);
  } catch (err) {
    if (err instanceof SongFormatError) throw err;
    throw new SongFormatError('Share link is damaged: it could not be decompressed.');
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(inflated));
  } catch {
    throw new SongFormatError('Share link is damaged: unreadable content.');
  }
  return normalizeSong(fromCompact(data, version));
}
