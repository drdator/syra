/**
 * Validation and JSON (de)serialization of the song document.
 *
 * normalizeSong is the single gate every song from outside passes through (autosave, file
 * import, share links). It accepts anything JSON-shaped and returns a fully valid Song, or
 * throws SongFormatError when the input is not recognisably a song at all.
 */
import { CHORD_COUNT, DEFAULT_CHORD } from './chords';
import {
  BASS_IDS,
  KIT_VOICES,
  MAX_SECTIONS,
  MAX_SECTION_NAME,
  MAX_SONG_BARS,
  MAX_STEPS,
  MAX_TEMPO,
  MAX_TEMPO_POINTS,
  MIN_TEMPO,
  PATTERN_COUNT,
  STEPS_PER_BAR,
  TRACK_IDS,
  type DrumId,
  type TrackId,
} from './ids';
import { stepsToRamps } from './automation';
import { PARAM_IDS, clampParam, isParamId, paramIndex, type ParamId } from './params';
import {
  SONG_VERSION,
  type AnyPattern,
  type Arrangement,
  type AutomationEvent,
  type BassPattern,
  type BassStep,
  type ChordPattern,
  type ChordStep,
  type DrumHit,
  type DrumPattern,
  type PcfPattern,
  type Section,
  type Song,
  type TempoPoint,
} from './types';
import { DEFAULT_SONG_BARS, DEFAULT_TEMPO } from './factory';
import { DRUM_EXTRA_KEYS, drumPattern, hasPitch, tidyRolls, type DrumExtras } from './rolls';
import { normSamples } from './samples';

export class SongFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SongFormatError';
  }
}

/**
 * Version 1 -> 2: the bass Decay knobs got a wider range, 0.02 .. 2 s where it was 0.2 .. 2 s, on
 * the same exponential curve. The old range is therefore the upper half of the new knob, and an
 * old value moves there to keep its time. (The curve is decaySecondsFor in dsp/bass/BassVoice.ts;
 * serialize.test.ts holds the two together.)
 */
const V1_BASS_DECAY: ReadonlySet<string> = new Set(BASS_IDS.map((b) => `${b}.decay`));
const bassDecayFromV1 = (v: number) => 0.5 + 0.5 * (v < 0 ? 0 : v > 1 ? 1 : v);

export const MAX_NAME_LENGTH = 100;
/** Upper bound on automation events kept (protects against absurd inputs). */
export const MAX_AUTOMATION_EVENTS = 100_000;

type Obj = Record<string, unknown>;

const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
/** Booleans also accept 1/0, a common shape of hand-written or foreign data. */
const bool = (x: unknown): boolean => x === true || x === 1;

function int(x: unknown, min: number, max: number, def: number): number {
  if (!isNum(x)) return def;
  const v = Math.round(x);
  return v < min ? min : v > max ? max : v;
}

function num(x: unknown, min: number, max: number, def: number): number {
  if (!isNum(x)) return def;
  return x < min ? min : x > max ? max : x;
}

function normBassStep(x: unknown): BassStep {
  const o = isObj(x) ? x : {};
  return {
    note: int(o.note, 0, 12, 0),
    oct: int(o.oct, -1, 1, 0) as BassStep['oct'],
    gate: bool(o.gate),
    accent: bool(o.accent),
    slide: bool(o.slide),
  };
}

const normLength = (x: unknown) => int(x, 1, MAX_STEPS, MAX_STEPS);

function normBassPattern(x: unknown): BassPattern {
  const o = isObj(x) ? x : {};
  const steps = arr(o.steps);
  return { length: normLength(o.length), steps: Array.from({ length: MAX_STEPS }, (_, i) => normBassStep(steps[i])) };
}

function normChordStep(x: unknown): ChordStep {
  const o = isObj(x) ? x : {};
  return {
    note: int(o.note, 0, 12, 0),
    oct: int(o.oct, -1, 1, 0) as ChordStep['oct'],
    // A chord this build does not know (a later one's) plays as the default rather than as a neighbour.
    chord: isNum(o.chord) && Number.isInteger(o.chord) && o.chord >= 0 && o.chord < CHORD_COUNT ? o.chord : DEFAULT_CHORD,
    gate: bool(o.gate),
    accent: bool(o.accent),
    tie: bool(o.tie),
  };
}

function normChordPattern(x: unknown): ChordPattern {
  const o = isObj(x) ? x : {};
  const steps = arr(o.steps);
  return { length: normLength(o.length), steps: Array.from({ length: MAX_STEPS }, (_, i) => normChordStep(steps[i])) };
}

function normHit(x: unknown): DrumHit {
  if (x === true) return 1;
  return int(x, 0, 2, 0) as DrumHit;
}

function normDrumPattern(kit: DrumId, x: unknown): DrumPattern {
  const o = isObj(x) ? x : {};
  const rows = arr(o.rows);
  return drumPattern(
    normLength(o.length),
    KIT_VOICES[kit].map((_, v) => {
      const row = arr(rows[v]);
      return Array.from({ length: MAX_STEPS }, (_, i) => normHit(row[i]));
    }),
    o.rolls,
    o.chance,
    hasPitch(kit) ? o.pitch : undefined,
  );
}

function normPcfPattern(x: unknown): PcfPattern {
  const o = isObj(x) ? x : {};
  const steps = arr(o.steps);
  return { length: normLength(o.length), steps: Array.from({ length: MAX_STEPS }, (_, i) => bool(steps[i])) };
}

/**
 * A valid pattern of `track` from anything (a pattern that came from outside the app: another
 * window, another version): what is missing or out of range becomes what an empty pattern has.
 */
export function normalizePattern(track: TrackId, x: unknown): AnyPattern {
  if (track === 'bass1' || track === 'bass2') return normBassPattern(x);
  if (track === 'drumA' || track === 'drumB' || track === 'sampler') return normDrumPattern(track, x);
  return track === 'pcf' ? normPcfPattern(x) : normChordPattern(x);
}

function normPatternList<T>(x: unknown, make: (p: unknown) => T): T[] {
  const list = arr(x);
  return Array.from({ length: PATTERN_COUNT }, (_, i) => make(list[i]));
}

function normArrangement(x: unknown): Arrangement {
  const o = isObj(x) ? x : null;
  const tracksIn = o && isObj(o.tracks) ? o.tracks : null;
  // Without a usable length, infer it from the longest track (or the default).
  let inferred = 0;
  if (tracksIn) for (const t of TRACK_IDS) inferred = Math.max(inferred, arr(tracksIn[t]).length);
  const length = int(o?.length, 1, MAX_SONG_BARS, inferred > 0 ? Math.min(inferred, MAX_SONG_BARS) : DEFAULT_SONG_BARS);
  const tracks = {} as Record<TrackId, number[]>;
  for (const t of TRACK_IDS) {
    if (!tracksIn || !Array.isArray(tracksIn[t])) {
      // Missing track: same default as createEmptySong (every bar plays pattern A1).
      tracks[t] = new Array<number>(length).fill(0);
      continue;
    }
    const cells = tracksIn[t] as unknown[];
    // Short track: the missing bars are silent; invalid cells become silent.
    tracks[t] = Array.from({ length }, (_, b) => int(cells[b], -1, PATTERN_COUNT - 1, -1));
  }
  const loopIn = o && isObj(o.loop) ? o.loop : {};
  const start = int(loopIn.start, 0, length - 1, 0);
  const end = int(loopIn.end, start + 1, length, length);
  return { length, tracks, loop: { enabled: bool(loopIn.enabled), start, end }, sections: normSections(o?.sections, length) };
}

/** Sections inside the song, sorted, one per bar (the first one given wins), at most MAX_SECTIONS. */
export function normSections(x: unknown, length: number): Section[] {
  const byStart = new Map<number, Section>();
  for (const s of arr(x)) {
    if (!isObj(s) || !Number.isInteger(s.start) || (s.start as number) < 0 || (s.start as number) >= length) continue;
    const start = s.start as number;
    if (byStart.has(start)) continue;
    byStart.set(start, {
      start,
      mode: s.mode === 'once' ? 'once' : 'loop',
      name: typeof s.name === 'string' ? s.name.slice(0, MAX_SECTION_NAME) : '',
    });
  }
  return [...byStart.values()].sort((a, b) => a.start - b.start).slice(0, MAX_SECTIONS);
}

/**
 * Validate the automation list and enforce the invariant: canonical order (see automation.ts),
 * finite times inside the song, known params, clamped values, and exactly one t = 0 event per
 * automated param whose value equals params[p] (params win over a conflicting anchor).
 */
function normAutomation(x: unknown, params: Record<ParamId, number>, songSteps: number, v1: boolean): AutomationEvent[] {
  const list = arr(x);
  const kept: { e: AutomationEvent; i: number }[] = [];
  const automated = new Set<ParamId>();
  for (let i = 0; i < list.length && kept.length < MAX_AUTOMATION_EVENTS; i++) {
    const o = list[i];
    if (!isObj(o) || typeof o.p !== 'string' || !isParamId(o.p) || !isNum(o.t) || !isNum(o.v)) continue;
    if (o.t < 0 || o.t >= songSteps) continue;
    automated.add(o.p);
    if (o.t === 0) continue; // anchors are rebuilt below
    const v = v1 && V1_BASS_DECAY.has(o.p) ? bassDecayFromV1(o.v) : o.v;
    kept.push({ e: { t: o.t, p: o.p, v: clampParam(o.p, v) }, i });
  }
  kept.sort((a, b) => a.e.t - b.e.t || paramIndex(a.e.p) - paramIndex(b.e.p) || a.i - b.i);
  const anchors = PARAM_IDS.filter((p) => automated.has(p)).map((p) => ({ t: 0, p, v: params[p] }));
  // A param has at most two events at the same time (a jump): the first and the last.
  const events = kept.map((k) => k.e);
  const out = events.filter((e, k) => {
    const same = (j: number) => j >= 0 && j < events.length && events[j].t === e.t && events[j].p === e.p;
    let before = false;
    let after = false;
    for (let j = k - 1; j >= 0 && events[j].t === e.t; j--) if (same(j)) before = true;
    for (let j = k + 1; j < events.length && events[j].t === e.t; j++) if (same(j)) after = true;
    return !(before && after);
  });
  return [...anchors, ...out];
}

export function normalizeSong(input: unknown): Song {
  if (!isObj(input)) throw new SongFormatError('Not a song: expected an object.');
  const v1 = input.version === 1;
  // Before version 3 every control held its automation values; knobs now glide (see automation.ts).
  const heldAutomation = input.version === 1 || input.version === 2;
  if (input.version !== SONG_VERSION && !heldAutomation) {
    throw new SongFormatError(
      input.version === undefined
        ? 'Not a song: missing version.'
        : `Unsupported song version: ${JSON.stringify(input.version)} (expected ${SONG_VERSION}).`,
    );
  }

  const name = typeof input.name === 'string' ? input.name.slice(0, MAX_NAME_LENGTH) : 'Untitled';
  const tempo = num(input.tempo, MIN_TEMPO, MAX_TEMPO, DEFAULT_TEMPO);
  const shuffle = num(input.shuffle, 0, 1, 0);

  const paramsIn = isObj(input.params) ? input.params : {};
  const params = {} as Record<ParamId, number>;
  for (const id of PARAM_IDS) {
    const v = paramsIn[id];
    // A missing value takes the default, which for the bass Decay is the old default's time too.
    params[id] = clampParam(id, !isNum(v) ? NaN : v1 && V1_BASS_DECAY.has(id) ? bassDecayFromV1(v) : v);
  }

  const pIn = isObj(input.patterns) ? input.patterns : {};
  const patterns = {
    bass1: normPatternList(pIn.bass1, normBassPattern),
    bass2: normPatternList(pIn.bass2, normBassPattern),
    drumA: normPatternList(pIn.drumA, (x) => normDrumPattern('drumA', x)),
    drumB: normPatternList(pIn.drumB, (x) => normDrumPattern('drumB', x)),
    pcf: normPatternList(pIn.pcf, normPcfPattern),
    chord: normPatternList(pIn.chord, normChordPattern),
    sampler: normPatternList(pIn.sampler, (x) => normDrumPattern('sampler', x)),
  };

  const selIn = isObj(input.selected) ? input.selected : {};
  const selected = {} as Record<TrackId, number>;
  for (const t of TRACK_IDS) selected[t] = int(selIn[t], 0, PATTERN_COUNT - 1, 0);

  const arrangement = normArrangement(input.arrangement);
  let automation = normAutomation(input.automation, params, arrangement.length * STEPS_PER_BAR, v1);
  if (heldAutomation) automation = stepsToRamps(automation);
  const tempoMap = normTempoMap(input.tempoMap, tempo, arrangement.length * STEPS_PER_BAR);

  const song: Song = { version: SONG_VERSION, name, tempo, shuffle, params, patterns, selected, arrangement, automation, tempoMap };
  const samples = normSamples(input.samples);
  if (samples) song.samples = samples;
  return song;
}

/**
 * Valid points inside the song, sorted (stably), at most MAX_TEMPO_POINTS; the first one is the
 * song's tempo at t = 0. A map that would hold only that point says nothing and is left empty.
 */
export function normTempoMap(x: unknown, tempo: number, endT: number): TempoPoint[] {
  const pts: TempoPoint[] = [];
  for (const p of Array.isArray(x) ? x : []) {
    if (!isObj(p) || !isNum(p.t) || !isNum(p.bpm) || p.t <= 0 || p.t >= endT) continue;
    pts.push({ t: p.t, bpm: num(p.bpm, MIN_TEMPO, MAX_TEMPO, tempo) });
    if (pts.length === MAX_TEMPO_POINTS - 1) break;
  }
  if (pts.length === 0) return [];
  pts.sort((a, b) => a.t - b.t);
  return [{ t: 0, bpm: tempo }, ...pts];
}

/**
 * Strict check of a Song value: returns human-readable problems (empty = valid). Unlike
 * normalizeSong it repairs nothing; useful in tests and for debugging other layers.
 */
export function songProblems(song: unknown): string[] {
  const out: string[] = [];
  const bad = (m: string) => {
    if (out.length < 50) out.push(m);
  };
  if (!isObj(song)) return ['not an object'];
  const s = song as unknown as Song;
  if (s.version !== SONG_VERSION) bad('version');
  if (typeof s.name !== 'string') bad('name');
  if (!isNum(s.tempo) || s.tempo < MIN_TEMPO || s.tempo > MAX_TEMPO) bad('tempo');
  if (!isNum(s.shuffle) || s.shuffle < 0 || s.shuffle > 1) bad('shuffle');
  if (!isObj(s.params)) bad('params');
  else {
    for (const id of PARAM_IDS) if (!isNum(s.params[id]) || clampParam(id, s.params[id]) !== s.params[id]) bad(`param ${id}`);
    for (const k of Object.keys(s.params)) if (!isParamId(k)) bad(`unknown param ${k}`);
  }
  const len = (x: unknown) => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= MAX_STEPS;
  const bits = (x: unknown) => typeof x === 'boolean';
  for (const t of TRACK_IDS) {
    const list = s.patterns?.[t] as unknown[] | undefined;
    if (!Array.isArray(list) || list.length !== PATTERN_COUNT) {
      bad(`patterns.${t}`);
      continue;
    }
    list.forEach((p: any, i) => {
      if (!isObj(p) || !len(p.length)) return bad(`${t}[${i}].length`);
      if (t === 'drumA' || t === 'drumB' || t === 'sampler') {
        const rows = p.rows;
        if (!Array.isArray(rows) || rows.length !== KIT_VOICES[t].length) return bad(`${t}[${i}].rows`);
        for (const r of rows) {
          if (!Array.isArray(r) || r.length !== MAX_STEPS || r.some((h) => h !== 0 && h !== 1 && h !== 2)) bad(`${t}[${i}] row`);
        }
        // Rolls, chances and pitches: left out, or as tidyRolls leaves them.
        const kept: DrumExtras = rows.every(Array.isArray) ? tidyRolls(rows, p.rolls, p.chance, hasPitch(t) ? p.pitch : undefined) : {};
        for (const k of DRUM_EXTRA_KEYS) {
          if (k in p && JSON.stringify(p[k]) !== JSON.stringify(kept[k])) bad(`${t}[${i}].${k}`);
        }
      } else if (t === 'pcf') {
        if (!Array.isArray(p.steps) || p.steps.length !== MAX_STEPS || !p.steps.every(bits)) bad(`pcf[${i}].steps`);
      } else {
        if (!Array.isArray(p.steps) || p.steps.length !== MAX_STEPS) return bad(`${t}[${i}].steps`);
        for (const st of p.steps as any[]) {
          if (!st || typeof st !== 'object' || !Number.isInteger(st.note) || st.note < 0 || st.note > 12 || ![-1, 0, 1].includes(st.oct as number) ||
            !bits(st.gate) || !bits(st.accent)) bad(`${t}[${i}] step`);
          else if (t === 'chord' ? !bits(st.tie) || !Number.isInteger(st.chord) || st.chord < 0 || st.chord >= CHORD_COUNT : !bits(st.slide)) bad(`${t}[${i}] step`);
        }
      }
    });
    const sel = s.selected?.[t];
    if (!Number.isInteger(sel) || sel < 0 || sel >= PATTERN_COUNT) bad(`selected.${t}`);
  }
  const a = s.arrangement;
  if (!isObj(a) || !Number.isInteger(a.length) || a.length < 1 || a.length > MAX_SONG_BARS) bad('arrangement.length');
  else {
    for (const t of TRACK_IDS) {
      const cells = a.tracks?.[t];
      if (!Array.isArray(cells) || cells.length !== a.length || cells.some((c) => !Number.isInteger(c) || c < -1 || c >= PATTERN_COUNT)) {
        bad(`arrangement.${t}`);
      }
    }
    const l = a.loop;
    if (!isObj(l) || typeof l.enabled !== 'boolean' || !Number.isInteger(l.start) || !Number.isInteger(l.end) ||
      l.start < 0 || l.start >= l.end || l.end > a.length) bad('loop');
    const secs = a.sections;
    if (!Array.isArray(secs) || secs.length > MAX_SECTIONS) bad('sections');
    else {
      let prev = -1;
      for (const sec of secs) {
        if (!isObj(sec) || !Number.isInteger(sec.start) || sec.start <= prev || sec.start >= a.length ||
          (sec.mode !== 'loop' && sec.mode !== 'once') || typeof sec.name !== 'string' || sec.name.length > MAX_SECTION_NAME) {
          bad('section');
          break;
        }
        prev = sec.start;
      }
    }
  }
  if (!Array.isArray(s.automation)) bad('automation');
  else {
    const anchors = new Map<string, number>();
    const seen = new Set<string>();
    let prev = -Infinity;
    for (const e of s.automation) {
      if (!isObj(e) || !isNum(e.t) || !isNum(e.v) || typeof e.p !== 'string' || !isParamId(e.p)) {
        bad('automation event shape');
        continue;
      }
      if (e.t < prev) bad('automation order');
      prev = e.t;
      if (e.t < 0 || (isObj(a) && e.t >= a.length * STEPS_PER_BAR)) bad('automation time');
      if (clampParam(e.p, e.v) !== e.v) bad(`automation value ${e.p}`);
      seen.add(e.p);
      if (e.t === 0) anchors.set(e.p, (anchors.get(e.p) ?? 0) + 1);
      if (e.t === 0 && isObj(s.params) && e.v !== s.params[e.p]) bad(`anchor value ${e.p}`);
    }
    for (const p of seen) if (anchors.get(p) !== 1) bad(`anchor count ${p}`);
  }
  const tm = s.tempoMap;
  if (!Array.isArray(tm) || tm.length > MAX_TEMPO_POINTS) bad('tempoMap');
  else {
    let prev = -Infinity;
    tm.forEach((p: any, i: number) => {
      if (!isObj(p) || !isNum(p.t) || !isNum(p.bpm) || p.bpm < MIN_TEMPO || p.bpm > MAX_TEMPO || p.t < prev ||
        (isObj(a) && p.t >= a.length * STEPS_PER_BAR)) bad('tempo point');
      if (i === 0 && (p.t !== 0 || p.bpm !== s.tempo)) bad('tempo anchor');
      if (i > 0 && p.t === 0) bad('tempo anchor');
      prev = p.t;
    });
  }
  // The samples: left out, or as normSamples leaves them.
  if ('samples' in s && JSON.stringify(s.samples) !== JSON.stringify(normSamples(s.samples))) bad('samples');
  return out;
}

export function songToJson(song: Song, pretty = false): string {
  return JSON.stringify(song, null, pretty ? 2 : undefined);
}

export function songFromJson(text: string): Song {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SongFormatError('Not a song file: the text is not valid JSON.');
  }
  return normalizeSong(data);
}
