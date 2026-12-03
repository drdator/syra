/**
 * Validation and JSON (de)serialization of the song document.
 *
 * normalizeSong is the single gate every song from outside passes through (autosave, file
 * import, share links). It accepts anything JSON-shaped and returns a fully valid Song, or
 * throws SongFormatError when the input is not recognisably a song at all. It also migrates
 * params that older songs store under retired ids (see SPLIT_PARAMS).
 */
import {
  DEVICE_IDS,
  KIT_VOICES,
  MAX_SONG_BARS,
  MAX_STEPS,
  MAX_TEMPO,
  MIN_TEMPO,
  PATTERN_COUNT,
  STEPS_PER_BAR,
  TRACK_IDS,
  type DrumId,
  type TrackId,
} from './ids';
import { PARAM_IDS, clampParam, isParamId, paramIndex, type ParamId } from './params';
import {
  SONG_VERSION,
  type Arrangement,
  type AutomationEvent,
  type BassPattern,
  type BassStep,
  type DrumHit,
  type DrumPattern,
  type PcfPattern,
  type Song,
} from './types';
import { DEFAULT_SONG_BARS, DEFAULT_TEMPO } from './factory';

export class SongFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SongFormatError';
  }
}

export const MAX_NAME_LENGTH = 100;
/** Upper bound on automation events kept (protects against absurd inputs). */
export const MAX_AUTOMATION_EVENTS = 100_000;

type Obj = Record<string, unknown>;

const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
/** Booleans also accept 1/0, a common shape of hand-written or foreign data. */
const bool = (x: unknown): boolean => x === true || x === 1;

/**
 * Retired param ids and the per-device ids that took over their setting. Older songs (autosave,
 * files, share links) still store them in params and automation; normalizeSong carries their
 * value and automation over to every listed id.
 */
const SPLIT_PARAMS = new Map<string, readonly ParamId[]>([
  ['dist.amount', DEVICE_IDS.map((d): ParamId => `${d}.distDrive`)],
  ['dist.shape', DEVICE_IDS.map((d): ParamId => `${d}.distShape`)],
]);
const SPLIT_FROM = new Map<string, string>([...SPLIT_PARAMS].flatMap(([old, ids]) => ids.map((id) => [id, old] as const)));

/** A param id that normalizeSong accepts: a current one, or a retired one it migrates. */
export function isStoredParamId(id: string): boolean {
  return isParamId(id) || SPLIT_PARAMS.has(id);
}

/** The stored value for a param: its own, else that of the retired id it was split from. */
function storedParam(o: Obj, id: ParamId): number {
  if (isNum(o[id])) return o[id];
  const old = SPLIT_FROM.get(id);
  return old !== undefined && isNum(o[old]) ? o[old] : NaN;
}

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

function normHit(x: unknown): DrumHit {
  if (x === true) return 1;
  return int(x, 0, 2, 0) as DrumHit;
}

function normDrumPattern(kit: DrumId, x: unknown): DrumPattern {
  const o = isObj(x) ? x : {};
  const rows = arr(o.rows);
  return {
    length: normLength(o.length),
    rows: KIT_VOICES[kit].map((_, v) => {
      const row = arr(rows[v]);
      return Array.from({ length: MAX_STEPS }, (_, i) => normHit(row[i]));
    }),
  };
}

function normPcfPattern(x: unknown): PcfPattern {
  const o = isObj(x) ? x : {};
  const steps = arr(o.steps);
  return { length: normLength(o.length), steps: Array.from({ length: MAX_STEPS }, (_, i) => bool(steps[i])) };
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
  return { length, tracks, loop: { enabled: bool(loopIn.enabled), start, end } };
}

/**
 * Validate the automation list and enforce the invariant: canonical order (see automation.ts),
 * finite times inside the song, known params, clamped values, and exactly one t = 0 event per
 * automated param whose value equals params[p] (params win over a conflicting anchor). An event
 * for a retired id becomes one event per id in SPLIT_PARAMS.
 */
function normAutomation(x: unknown, params: Record<ParamId, number>, songSteps: number): AutomationEvent[] {
  const list = arr(x);
  const kept: { e: AutomationEvent; i: number }[] = [];
  const automated = new Set<ParamId>();
  for (let i = 0; i < list.length && kept.length < MAX_AUTOMATION_EVENTS; i++) {
    const o = list[i];
    if (!isObj(o) || typeof o.p !== 'string' || !isNum(o.t) || !isNum(o.v)) continue;
    const ids = isParamId(o.p) ? [o.p] : SPLIT_PARAMS.get(o.p);
    if (!ids) continue;
    if (o.t < 0 || o.t >= songSteps) continue;
    for (const p of ids) {
      automated.add(p);
      if (o.t === 0) continue; // anchors are rebuilt below
      kept.push({ e: { t: o.t, p, v: clampParam(p, o.v) }, i });
    }
  }
  kept.sort((a, b) => a.e.t - b.e.t || paramIndex(a.e.p) - paramIndex(b.e.p) || a.i - b.i);
  const anchors = PARAM_IDS.filter((p) => automated.has(p)).map((p) => ({ t: 0, p, v: params[p] }));
  return [...anchors, ...kept.map((k) => k.e)];
}

export function normalizeSong(input: unknown): Song {
  if (!isObj(input)) throw new SongFormatError('Not a song: expected an object.');
  if (input.version !== SONG_VERSION) {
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
  for (const id of PARAM_IDS) params[id] = clampParam(id, storedParam(paramsIn, id));

  const pIn = isObj(input.patterns) ? input.patterns : {};
  const patterns = {
    bass1: normPatternList(pIn.bass1, normBassPattern),
    bass2: normPatternList(pIn.bass2, normBassPattern),
    drumA: normPatternList(pIn.drumA, (x) => normDrumPattern('drumA', x)),
    drumB: normPatternList(pIn.drumB, (x) => normDrumPattern('drumB', x)),
    pcf: normPatternList(pIn.pcf, normPcfPattern),
  };

  const selIn = isObj(input.selected) ? input.selected : {};
  const selected = {} as Record<TrackId, number>;
  for (const t of TRACK_IDS) selected[t] = int(selIn[t], 0, PATTERN_COUNT - 1, 0);

  const arrangement = normArrangement(input.arrangement);
  const automation = normAutomation(input.automation, params, arrangement.length * STEPS_PER_BAR);

  return { version: SONG_VERSION, name, tempo, shuffle, params, patterns, selected, arrangement, automation };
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
      if (t === 'drumA' || t === 'drumB') {
        const rows = p.rows;
        if (!Array.isArray(rows) || rows.length !== KIT_VOICES[t].length) return bad(`${t}[${i}].rows`);
        for (const r of rows) {
          if (!Array.isArray(r) || r.length !== MAX_STEPS || r.some((h) => h !== 0 && h !== 1 && h !== 2)) bad(`${t}[${i}] row`);
        }
      } else if (t === 'pcf') {
        if (!Array.isArray(p.steps) || p.steps.length !== MAX_STEPS || !p.steps.every(bits)) bad(`pcf[${i}].steps`);
      } else {
        if (!Array.isArray(p.steps) || p.steps.length !== MAX_STEPS) return bad(`${t}[${i}].steps`);
        for (const st of p.steps as any[]) {
          if (!st || typeof st !== 'object' || !Number.isInteger(st.note) || st.note < 0 || st.note > 12 || ![-1, 0, 1].includes(st.oct as number) ||
            !bits(st.gate) || !bits(st.accent) || !bits(st.slide)) bad(`${t}[${i}] step`);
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
