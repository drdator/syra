/**
 * The core's own copy of the song's sequencing data (patterns, selection, arrangement,
 * automation), held in pre-allocated typed arrays so the audio thread never chases object
 * graphs or allocates while sequencing. Every writer sanitizes its input: indices are clamped,
 * garbage becomes a rest / silence, so a malformed message can never make playback throw.
 */
import { CHORD_COUNT, DEFAULT_CHORD } from '../../model/chords';
import { CHORD_BASE_NOTE, KIT_VOICES, MAX_SECTIONS, MAX_SONG_BARS, MAX_STEPS, MAX_TEMPO, MAX_TEMPO_POINTS, MIN_TEMPO, PATTERN_COUNT, TRACK_IDS, type TrackId } from '../../model/ids';
import { expandRamps } from '../../model/automation';
import { PARAMS, PARAM_COUNT, PARAM_IDS, isParamId, paramIndex } from '../../model/params';
import type { AnyPattern, Arrangement, AutomationEvent } from '../../model/types';
import { BASS_BASE_NOTE } from '../../model/ids';

/** Tracks by their index in TRACK_IDS. */
export const TRACK_COUNT = 6;
export const T_BASS1 = 0;
export const T_BASS2 = 1;
export const T_DRUMA = 2;
export const T_DRUMB = 3;
export const T_PCF = 4;
export const T_CHORD = 5;

/** Voices per kit (both kits have 11, but derive it from the contract). */
export const KIT_VOICE_COUNT = [KIT_VOICES.drumA.length, KIT_VOICES.drumB.length] as const;

export const BASS_GATE = 1;
export const BASS_ACCENT = 2;
export const BASS_SLIDE = 4;

export const CHORD_GATE = 1;
export const CHORD_ACCENT = 2;
export const CHORD_TIE = 4;

/** Track id or index -> index 0..5, or -1 if invalid. */
export function trackIndex(track: TrackId | number | unknown): number {
  if (typeof track === 'number') return Number.isInteger(track) && track >= 0 && track < TRACK_COUNT ? track : -1;
  return TRACK_IDS.indexOf(track as TrackId);
}

/** Clamp to an integer in [lo, hi]; non-numbers become `fallback`. */
export function clampInt(v: unknown, lo: number, hi: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const r = Math.round(v);
  return r < lo ? lo : r > hi ? hi : r;
}

/** Clamp a raw value to the param's legal range (knob 0..1, switch/select rounded). */
export function clampParamIndex(i: number, v: number): number {
  const spec = PARAMS[i];
  if (!Number.isFinite(v)) return spec.def;
  if (spec.kind === 'knob') return v < 0 ? 0 : v > 1 ? 1 : v;
  const max = spec.kind === 'select' ? (spec.options?.length ?? 1) - 1 : 1;
  const r = Math.round(v);
  return r < 0 ? 0 : r > max ? max : r;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export class SongState {
  /** Pattern lengths, [track * PATTERN_COUNT + pattern]. */
  readonly lengths = new Uint8Array(TRACK_COUNT * PATTERN_COUNT).fill(MAX_STEPS);
  /** Bass: MIDI note per step, [(bass * PATTERN_COUNT + pattern) * MAX_STEPS + step]. */
  readonly bassNote = new Uint8Array(2 * PATTERN_COUNT * MAX_STEPS).fill(BASS_BASE_NOTE);
  /** Bass: BASS_GATE | BASS_ACCENT | BASS_SLIDE per step, same indexing. */
  readonly bassFlags = new Uint8Array(2 * PATTERN_COUNT * MAX_STEPS);
  /** Drums: hit 0/1/2 per kit, [((pattern * voices) + voice) * MAX_STEPS + step]. */
  readonly drumHits = [
    new Uint8Array(PATTERN_COUNT * KIT_VOICE_COUNT[0] * MAX_STEPS),
    new Uint8Array(PATTERN_COUNT * KIT_VOICE_COUNT[1] * MAX_STEPS),
  ];
  /** PCF: 0/1 per step, [pattern * MAX_STEPS + step]. */
  readonly pcfSteps = new Uint8Array(PATTERN_COUNT * MAX_STEPS);
  /** Chords: MIDI note of the root per step, [pattern * MAX_STEPS + step]. */
  readonly chordRoot = new Uint8Array(PATTERN_COUNT * MAX_STEPS).fill(CHORD_BASE_NOTE);
  /** Chords: index into CHORD_TYPES per step, same indexing. */
  readonly chordType = new Uint8Array(PATTERN_COUNT * MAX_STEPS).fill(DEFAULT_CHORD);
  /** Chords: CHORD_GATE | CHORD_ACCENT | CHORD_TIE per step, same indexing. */
  readonly chordFlags = new Uint8Array(PATTERN_COUNT * MAX_STEPS);

  readonly selected = new Int8Array(TRACK_COUNT);

  arrLength = 1;
  /** [track * MAX_SONG_BARS + bar] = pattern index or -1. */
  readonly arr = new Int8Array(TRACK_COUNT * MAX_SONG_BARS).fill(-1);
  loopEnabled = false;
  loopStart = 0;
  loopEnd = 1;
  /** Sections: first bar and whether it loops, `secCount` of them, sorted by start. */
  secCount = 0;
  readonly secStart = new Int16Array(MAX_SECTIONS);
  readonly secLoop = new Uint8Array(MAX_SECTIONS);

  /** Tempo track: time (steps) and bpm of each point, sorted by time; none = the base tempo. */
  tempoCount = 0;
  readonly tempoT = new Float64Array(MAX_TEMPO_POINTS);
  readonly tempoV = new Float64Array(MAX_TEMPO_POINTS);

  autoCount = 0;
  autoT = new Float64Array(0);
  autoP = new Int32Array(0);
  autoV = new Float64Array(0);

  length(track: number, pattern: number): number {
    return this.lengths[track * PATTERN_COUNT + pattern];
  }

  /** Copy one pattern in (sanitized). Returns false if track/index are invalid. */
  setPattern(track: number, index: number, pattern: AnyPattern | unknown): boolean {
    if (track < 0 || track >= TRACK_COUNT) return false;
    if (!Number.isInteger(index) || index < 0 || index >= PATTERN_COUNT) return false;
    const p = (pattern ?? {}) as Record<string, unknown>;
    this.lengths[track * PATTERN_COUNT + index] = clampInt(p.length, 1, MAX_STEPS, MAX_STEPS);
    if (track === T_BASS1 || track === T_BASS2) {
      const steps = arr(p.steps);
      const base = (track * PATTERN_COUNT + index) * MAX_STEPS;
      for (let s = 0; s < MAX_STEPS; s++) {
        const st = (steps[s] ?? {}) as Record<string, unknown>;
        const note = clampInt(st.note, 0, 12, 0);
        const oct = clampInt(st.oct, -1, 1, 0);
        this.bassNote[base + s] = BASS_BASE_NOTE + note + 12 * oct;
        this.bassFlags[base + s] =
          (st.gate === true ? BASS_GATE : 0) | (st.accent === true ? BASS_ACCENT : 0) | (st.slide === true ? BASS_SLIDE : 0);
      }
    } else if (track === T_DRUMA || track === T_DRUMB) {
      const kit = track - T_DRUMA;
      const voices = KIT_VOICE_COUNT[kit];
      const rows = arr(p.rows);
      const hits = this.drumHits[kit];
      for (let v = 0; v < voices; v++) {
        const row = arr(rows[v]);
        const base = (index * voices + v) * MAX_STEPS;
        for (let s = 0; s < MAX_STEPS; s++) hits[base + s] = clampInt(row[s], 0, 2, 0);
      }
    } else if (track === T_CHORD) {
      const steps = arr(p.steps);
      const base = index * MAX_STEPS;
      for (let s = 0; s < MAX_STEPS; s++) {
        const st = (steps[s] ?? {}) as Record<string, unknown>;
        this.chordRoot[base + s] = CHORD_BASE_NOTE + clampInt(st.note, 0, 12, 0) + 12 * clampInt(st.oct, -1, 1, 0);
        const type = st.chord;
        this.chordType[base + s] = typeof type === 'number' && Number.isInteger(type) && type >= 0 && type < CHORD_COUNT ? type : DEFAULT_CHORD;
        this.chordFlags[base + s] =
          (st.gate === true ? CHORD_GATE : 0) | (st.accent === true ? CHORD_ACCENT : 0) | (st.tie === true ? CHORD_TIE : 0);
      }
    } else {
      const steps = arr(p.steps);
      for (let s = 0; s < MAX_STEPS; s++) this.pcfSteps[index * MAX_STEPS + s] = steps[s] === true ? 1 : 0;
    }
    return true;
  }

  setSelected(track: number, index: number): void {
    if (track < 0 || track >= TRACK_COUNT) return;
    this.selected[track] = clampInt(index, 0, PATTERN_COUNT - 1, 0);
  }

  setArrangement(a: Arrangement | unknown): void {
    const src = (a ?? {}) as Record<string, unknown>;
    const len = clampInt(src.length, 1, MAX_SONG_BARS, 1);
    this.arrLength = len;
    const tracks = (src.tracks ?? {}) as Record<string, unknown>;
    for (let t = 0; t < TRACK_COUNT; t++) {
      const list = arr(tracks[TRACK_IDS[t]]);
      const base = t * MAX_SONG_BARS;
      for (let b = 0; b < MAX_SONG_BARS; b++) {
        this.arr[base + b] = b < len ? clampInt(list[b], -1, PATTERN_COUNT - 1, -1) : -1;
      }
    }
    const loop = (src.loop ?? {}) as Record<string, unknown>;
    this.loopEnabled = loop.enabled === true;
    this.loopStart = clampInt(loop.start, 0, len - 1, 0);
    this.loopEnd = clampInt(loop.end, this.loopStart + 1, len, len);
    this.secCount = 0;
    for (const s of arr(src.sections)) {
      const sec = (s ?? {}) as Record<string, unknown>;
      const start = clampInt(sec.start, 0, len - 1, -1);
      const prev = this.secCount > 0 ? this.secStart[this.secCount - 1] : -1;
      if (start <= prev || this.secCount === MAX_SECTIONS) continue;
      this.secStart[this.secCount] = start;
      this.secLoop[this.secCount] = sec.mode === 'once' ? 0 : 1;
      this.secCount++;
    }
  }

  /** Replace the tempo track (see Song.tempoMap). Points out of order are dropped. Allocates nothing. */
  setTempoMap(points: unknown): void {
    this.tempoCount = 0;
    let prev = 0;
    for (const x of arr(points)) {
      const p = (x ?? {}) as Record<string, unknown>;
      const t = p.t;
      const v = p.bpm;
      if (typeof t !== 'number' || typeof v !== 'number' || !Number.isFinite(t) || !Number.isFinite(v) || t < prev) continue;
      if (this.tempoCount === MAX_TEMPO_POINTS) break;
      this.tempoT[this.tempoCount] = t;
      this.tempoV[this.tempoCount] = v < MIN_TEMPO ? MIN_TEMPO : v > MAX_TEMPO ? MAX_TEMPO : v;
      this.tempoCount++;
      prev = t;
    }
  }

  /** Tempo at step `t` (as model/tempo.ts tempoAt): ramps between points, `base` before the first. */
  tempoAt(t: number, base: number): number {
    const n = this.tempoCount;
    const T = this.tempoT;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (T[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    const i = lo - 1;
    if (i < 0) return base;
    if (i + 1 >= n || T[i + 1] === T[i]) return this.tempoV[i];
    return this.tempoV[i] + ((this.tempoV[i + 1] - this.tempoV[i]) * (t - T[i])) / (T[i + 1] - T[i]);
  }

  /** Whether a tempo point lies in steps [from, to). */
  tempoPointIn(from: number, to: number): boolean {
    for (let i = 0; i < this.tempoCount; i++) if (this.tempoT[i] >= from && this.tempoT[i] < to) return true;
    return false;
  }

  /** The section `bar` is in, or -1 for the bars before the first section (all of them if there is none). */
  sectionOf(bar: number): number {
    let i = -1;
    while (i + 1 < this.secCount && this.secStart[i + 1] <= bar) i++;
    return i;
  }

  /** First bar of section `i` (-1: the bars before the first section). */
  sectionStart(i: number): number {
    return i < 0 ? 0 : this.secStart[i];
  }

  /** The bar after section `i`: the next section's first bar, or the end of the song. */
  sectionEnd(i: number): number {
    return i + 1 < this.secCount ? this.secStart[i + 1] : this.arrLength;
  }

  /** Whether section `i` repeats; the bars before the first section play once. */
  sectionLoops(i: number): boolean {
    return i >= 0 && this.secLoop[i] === 1;
  }

  /** Pattern of `track` in `bar` of the arrangement, -1 = silent or out of range. */
  arrAt(track: number, bar: number): number {
    if (bar < 0 || bar >= this.arrLength) return -1;
    return this.arr[track * MAX_SONG_BARS + bar];
  }

  /**
   * Replace the automation list. Events with unknown params or non-finite times/values are
   * dropped; values are clamped; the list is (stably) sorted by t in case the caller did not;
   * knobs' ramps are cut into held values (expandRamps).
   * Allocates: call from message handling, never from process().
   */
  setAutomation(events: AutomationEvent[] | unknown): void {
    const list = arr(events);
    const clean: { t: number; p: number; v: number }[] = [];
    for (const e of list) {
      const ev = (e ?? {}) as Record<string, unknown>;
      const t = ev.t;
      const v = ev.v;
      const id = ev.p;
      if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) continue;
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      if (typeof id !== 'string' || !isParamId(id)) continue;
      const p = paramIndex(id);
      clean.push({ t, p, v: clampParamIndex(p, v) });
    }
    clean.sort((a, b) => a.t - b.t);
    // Knobs glide from point to point: played as values RAMP_RESOLUTION steps apart (the
    // synth's own smoothing irons out the stairs).
    const expanded = expandRamps(clean.map((e) => ({ t: e.t, p: PARAM_IDS[e.p], v: e.v })));
    clean.length = 0;
    for (const e of expanded) clean.push({ t: e.t, p: paramIndex(e.p), v: e.v });
    const n = clean.length;
    this.autoCount = n;
    this.autoT = new Float64Array(n);
    this.autoP = new Int32Array(n);
    this.autoV = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.autoT[i] = clean[i].t;
      this.autoP[i] = clean[i].p;
      this.autoV[i] = clean[i].v;
    }
  }
}

export { PARAM_COUNT };
