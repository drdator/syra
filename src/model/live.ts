/**
 * Growing an arrangement while it plays: sections appended after what is there (written by an
 * agent, say), and the sections that have not played yet taken away again. Pure functions over a
 * Song; the store applies their results.
 */
import { automatedParams, chaseAt, ensureAnchor, hasAnchor, insertEvent, setAnchorValue, sortEvents, truncateEvents, valueAt } from './automation';
import { createEmptySong, emptyPattern } from './factory';
import { MAX_SECTIONS, MAX_SECTION_NAME, MAX_SONG_BARS, MAX_TEMPO, MIN_TEMPO, PATTERN_COUNT, STEPS_PER_BAR, TRACK_IDS, patternName, type TrackId } from './ids';
import { clonePattern, isPatternEmpty } from './ops';
import { clampParam, isParamId, type ParamId } from './params';
import { anchorTempo, clampTempo, insertTempo, tempoAt, truncateTempo } from './tempo';
import type { AnyPattern, Arrangement, AutomationEvent, SectionMode, Song, TempoPoint } from './types';

/** Longest section that can be added in one go. */
export const MAX_NEW_SECTION_BARS = 64;

export interface NewSection {
  name: string;
  mode: SectionMode;
  bars: number;
  /**
   * Per track, one entry per bar: a pattern to play (it goes into a free slot, or the slot that
   * already holds the same pattern), the index of a pattern already in the song, or null for
   * silence. A track that is left out is silent.
   */
  tracks: Partial<Record<TrackId, (AnyPattern | number | null)[]>>;
  /** Param values over the section: t in steps from its start (0 <= t < bars * 16); knobs glide from point to point. */
  automation: { t: number; p: ParamId; v: number }[];
  /** Tempo over the section, as automation: t in steps from its start; it ramps from point to point. */
  tempo?: { t: number; bpm: number }[];
}

export interface Appended {
  /** Patterns to write: track, slot, pattern. */
  patterns: { track: TrackId; index: number; pattern: AnyPattern }[];
  arrangement: Arrangement;
  automation: AutomationEvent[];
  /** New starting values: a section that starts the song sets them with its first points. */
  params: Partial<Record<ParamId, number>>;
  tempoMap: TempoPoint[];
  /** The song's tempo (a section that starts the song may set it). */
  tempo: number;
  /** Where the first new section starts. */
  firstBar: number;
}

/** The section `bar` is in, or -1 for the bars before the first section (all of them if there is none). */
export function sectionAt(arr: Arrangement, bar: number): number {
  let i = -1;
  while (i + 1 < arr.sections.length && arr.sections[i + 1].start <= bar) i++;
  return i;
}

/** The bar after section `i` (-1: the bars before the first section). */
export function sectionEnd(arr: Arrangement, i: number): number {
  return i + 1 < arr.sections.length ? arr.sections[i + 1].start : arr.length;
}

/** A song to start a live set from: one silent bar, which the first sections added replace. */
export function blankLiveSong(name: string, tempo: number): Song {
  const s = createEmptySong();
  s.name = name.slice(0, 60) || 'Live set';
  s.tempo = Math.max(MIN_TEMPO, Math.min(MAX_TEMPO, Number.isFinite(tempo) ? tempo : s.tempo));
  s.arrangement = { length: 1, tracks: perTrack(() => [-1]), loop: { enabled: false, start: 0, end: 1 }, sections: [] };
  return s;
}

const isBlank = (s: Song) =>
  s.arrangement.length === 1 && s.arrangement.sections.length === 0 && s.automation.length === 0 &&
  TRACK_IDS.every((t) => s.arrangement.tracks[t][0] === -1);

function perTrack<T>(make: (t: TrackId) => T): Record<TrackId, T> {
  return Object.fromEntries(TRACK_IDS.map((t) => [t, make(t)])) as Record<TrackId, T>;
}

/**
 * The song with `list` added after its last bar (or in place of the silent bar of blankLiveSong).
 * Throws an Error that says what is wrong when the sections do not fit or do not add up.
 */
export function appendSections(song: Song, list: readonly NewSection[]): Appended {
  if (list.length === 0) throw new Error('no sections given');
  if (list[list.length - 1].mode !== 'loop') {
    throw new Error('the last section must loop: live playback repeats it until more arrives');
  }
  const blank = isBlank(song);
  const firstBar = blank ? 0 : song.arrangement.length;
  const total = firstBar + list.reduce((n, s) => n + s.bars, 0);
  if (total > MAX_SONG_BARS) throw new Error(`the song would be ${total} bars long; at most ${MAX_SONG_BARS} fit`);
  if (song.arrangement.sections.length + list.length > MAX_SECTIONS) throw new Error(`at most ${MAX_SECTIONS} sections fit in a song`);

  const tracks = perTrack((t) => (blank ? [] : song.arrangement.tracks[t].slice()));
  const slots = perTrack((t) => song.patterns[t].slice() as AnyPattern[]);
  const written: Appended['patterns'] = [];
  const sections = song.arrangement.sections.map((s) => ({ ...s }));
  let events = song.automation.slice();
  const params: Partial<Record<ParamId, number>> = {};
  let tempo = song.tempo;
  let tempoMap = song.tempoMap.slice();

  const slotFor = (t: TrackId, p: AnyPattern): number => {
    if (isPatternEmpty(p)) return -1;
    const key = JSON.stringify(p);
    const same = slots[t].findIndex((q) => !isPatternEmpty(q) && JSON.stringify(q) === key);
    if (same >= 0) return same;
    const free = slots[t].findIndex((q, i) => isPatternEmpty(q) && i !== song.selected[t] && !tracks[t].includes(i));
    if (free < 0) throw new Error(`no free ${t} pattern slot left (all ${PATTERN_COUNT} are in use)`);
    slots[t][free] = p;
    written.push({ track: t, index: free, pattern: p });
    return free;
  };

  let bar = firstBar;
  list.forEach((sec, k) => {
    const what = `section ${k + 1} (${sec.name || 'unnamed'})`;
    if (!Number.isInteger(sec.bars) || sec.bars < 1 || sec.bars > MAX_NEW_SECTION_BARS) {
      throw new Error(`${what}: bars must be a whole number from 1 to ${MAX_NEW_SECTION_BARS}`);
    }
    for (const t of Object.keys(sec.tracks)) if (!(TRACK_IDS as readonly string[]).includes(t)) throw new Error(`${what}: unknown track ${t}`);
    for (const t of TRACK_IDS) {
      const cells = sec.tracks[t];
      if (cells && cells.length !== sec.bars) throw new Error(`${what}: ${t} has ${cells.length} bars, the section ${sec.bars}`);
      for (let b = 0; b < sec.bars; b++) {
        const c = cells?.[b] ?? null;
        if (typeof c === 'number' && !(Number.isInteger(c) && c >= 0 && c < PATTERN_COUNT)) throw new Error(`${what}: ${t} refers to slot ${c}, which does not exist`);
        if (typeof c === 'number' && isPatternEmpty(slots[t][c])) throw new Error(`${what}: ${t} slot ${patternName(c)} is empty; use - for silence`);
        tracks[t].push(c === null ? -1 : typeof c === 'number' ? c : slotFor(t, c));
      }
    }
    sections.push({ start: bar, mode: sec.mode === 'once' ? 'once' : 'loop', name: (sec.name ?? '').slice(0, MAX_SECTION_NAME) });

    const start = bar * STEPS_PER_BAR;
    const byParam = new Map<ParamId, Map<number, number>>();
    for (const e of sec.automation) {
      if (!isParamId(e.p)) throw new Error(`${what}: unknown param ${e.p}`);
      if (!(e.t >= 0 && e.t < sec.bars * STEPS_PER_BAR)) throw new Error(`${what}: ${e.p} has a point at step ${e.t}, outside the section`);
      if (!Number.isFinite(e.v)) throw new Error(`${what}: ${e.p} has a value that is not a number`);
      let pts = byParam.get(e.p);
      if (!pts) byParam.set(e.p, (pts = new Map()));
      pts.set(e.t, clampParam(e.p, e.v)); // one point per time: the last one given
    }
    for (const [p, pts] of byParam) {
      const base = params[p] ?? song.params[p];
      if (!hasAnchor(events, p)) events = ensureAnchor(events, p, base);
      // The curve so far holds still up to here, so it does not drift into what plays before.
      if (start > 0) events = insertEvent(events, { t: start, p, v: valueAt(events, p, start, base) });
      for (const [t, v] of [...pts].sort((a, b) => a[0] - b[0])) {
        if (start + t === 0) {
          params[p] = v;
          events = setAnchorValue(events, p, v);
        } else events = insertEvent(events, { t: start + t, p, v });
      }
    }

    const beats = new Map<number, number>();
    for (const p of sec.tempo ?? []) {
      if (!(p.t >= 0 && p.t < sec.bars * STEPS_PER_BAR)) throw new Error(`${what}: a tempo point at step ${p.t} is outside the section`);
      if (!Number.isFinite(p.bpm)) throw new Error(`${what}: a tempo that is not a number`);
      beats.set(p.t, clampTempo(p.bpm));
    }
    if (beats.size) {
      tempoMap = anchorTempo(tempoMap, tempo);
      if (start > 0) tempoMap = insertTempo(tempoMap, { t: start, bpm: tempoAt(tempoMap, start, tempo) });
      for (const [t, bpm] of [...beats].sort((a, b) => a[0] - b[0])) {
        if (start + t === 0) {
          tempo = bpm;
          tempoMap = anchorTempo(tempoMap, bpm);
        } else tempoMap = insertTempo(tempoMap, { t: start + t, bpm });
      }
    }
    bar += sec.bars;
  });

  const old = song.arrangement;
  const wholeSong = !old.loop.enabled && old.loop.start === 0 && old.loop.end === old.length;
  const loop = blank || wholeSong ? { enabled: false, start: 0, end: total } : { ...old.loop };
  if (tempoMap.length === 1) tempoMap = [];
  return { patterns: written, arrangement: { length: total, tracks, loop, sections }, automation: events, params, tempoMap, tempo, firstBar };
}

/** A copy of `song` with an appendSections result in it. */
export function withAppended(song: Song, r: Appended): Song {
  const out = structuredClone(song);
  for (const w of r.patterns) (out.patterns[w.track] as AnyPattern[])[w.index] = structuredClone(w.pattern);
  for (const [p, v] of Object.entries(r.params) as [ParamId, number][]) out.params[p] = v;
  return { ...out, tempo: r.tempo, tempoMap: r.tempoMap, arrangement: r.arrangement, automation: r.automation };
}

/** The song's arrangement and automation without section `index` and every section after it. */
export function dropSections(song: Song, index: number): { arrangement: Arrangement; automation: AutomationEvent[]; tempoMap: TempoPoint[] } {
  const arr = song.arrangement;
  if (!Number.isInteger(index) || index < 0 || index >= arr.sections.length) throw new Error(`there is no section ${index}`);
  const length = arr.sections[index].start;
  if (length < 1) throw new Error('the first bar of the song cannot be taken away');
  const tracks = perTrack((t) => arr.tracks[t].slice(0, length));
  const loop = arr.loop.end > length ? { enabled: false, start: 0, end: length } : { ...arr.loop };
  return {
    arrangement: { length, tracks, loop, sections: arr.sections.slice(0, index).map((s) => ({ ...s })) },
    automation: truncateEvents(song.automation, length * STEPS_PER_BAR),
    tempoMap: truncateTempo(song.tempoMap, length * STEPS_PER_BAR),
  };
}

/**
 * Section `i` as appendSections takes it, so it can be played again: its patterns, every automated
 * knob's value where it starts and its automation inside, its tempo the same way.
 */
export function sectionAsNew(song: Song, i: number): NewSection {
  const arr = song.arrangement;
  const from = i < 0 ? 0 : arr.sections[i].start;
  const to = sectionEnd(arr, i);
  const a = from * STEPS_PER_BAR;
  const b = to * STEPS_PER_BAR;
  const tracks: NewSection['tracks'] = {};
  for (const t of TRACK_IDS) {
    const cells = arr.tracks[t].slice(from, to);
    if (cells.every((c) => c < 0)) continue;
    const copies = new Map<number, AnyPattern>();
    tracks[t] = cells.map((c) => {
      if (c < 0) return null;
      let p = copies.get(c);
      if (!p) copies.set(c, (p = clonePattern(song.patterns[t][c])));
      return p;
    });
  }
  const automation: NewSection['automation'] = [];
  for (const [p, v] of chaseAt(song.automation, a)) automation.push({ t: 0, p, v });
  for (const e of song.automation) if (e.t > a && e.t < b) automation.push({ t: e.t - a, p: e.p, v: e.v });
  const sec = arr.sections[i];
  const out: NewSection = { name: sec?.name ?? 'Start', mode: sec?.mode ?? 'once', bars: to - from, tracks, automation };
  if (song.tempoMap.length) {
    out.tempo = [{ t: 0, bpm: tempoAt(song.tempoMap, a, song.tempo) }];
    for (const p of song.tempoMap) if (p.t > a && p.t < b) out.tempo.push({ t: p.t - a, bpm: p.bpm });
  }
  return out;
}

export interface Trimmed {
  /** Bars cut off the front. */
  bars: number;
  /** The sections that were cut, as sectionAsNew gives them (the bars before the first section are not one). */
  cut: NewSection[];
  /** The song from section `upTo` on: arrangement, automation, tempo track and the values they start from. */
  song: Song;
  /** Pattern slots only the cut bars played, now empty. */
  freed: { track: TrackId; index: number }[];
}

/**
 * The song without the bars before section `upTo`, as a long live set sheds what has played:
 * section `upTo` starts it, automation and tempo carry on from where they were, and the pattern
 * slots nothing plays any more are emptied for new sections.
 */
export function trimSections(song: Song, upTo: number): Trimmed {
  const arr = song.arrangement;
  if (!Number.isInteger(upTo) || upTo < 0 || upTo >= arr.sections.length) throw new Error(`there is no section ${upTo}`);
  const bars = arr.sections[upTo].start;
  const cut: NewSection[] = [];
  for (let i = 0; i < upTo; i++) cut.push(sectionAsNew(song, i));
  const at = bars * STEPS_PER_BAR;
  const out = structuredClone(song);
  const length = arr.length - bars;
  const tracks = perTrack((t) => arr.tracks[t].slice(bars));
  const freed: Trimmed['freed'] = [];
  for (const t of TRACK_IDS) {
    const before = new Set(arr.tracks[t].slice(0, bars));
    for (const index of before) {
      if (index < 0 || tracks[t].includes(index)) continue;
      out.patterns[t][index] = emptyPattern(t) as never;
      freed.push({ track: t, index });
    }
  }
  const start = arr.loop.start - bars;
  out.arrangement = {
    length,
    tracks,
    loop: start >= 0 ? { ...arr.loop, start } : { enabled: false, start: 0, end: length },
    sections: arr.sections.slice(upTo).map((s) => ({ ...s, start: s.start - bars })),
  };
  out.arrangement.loop.end = Math.min(length, Math.max(out.arrangement.loop.start + 1, arr.loop.end - bars));

  const events: AutomationEvent[] = [];
  for (const p of automatedParams(song.automation)) {
    const v = valueAt(song.automation, p, at, song.params[p]);
    out.params[p] = v;
    events.push({ t: 0, p, v });
  }
  for (const e of song.automation) if (e.t > at) events.push({ t: e.t - at, p: e.p, v: e.v });
  out.automation = sortEvents(events);

  if (song.tempoMap.length) {
    out.tempo = tempoAt(song.tempoMap, at, song.tempo);
    const map = [{ t: 0, bpm: out.tempo }, ...song.tempoMap.filter((p) => p.t > at).map((p) => ({ t: p.t - at, bpm: p.bpm }))];
    out.tempoMap = map.length > 1 ? map : [];
  }
  return { bars, cut, song: out, freed };
}
