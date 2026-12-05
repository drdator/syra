/**
 * The tempo track (Song.tempoMap): tempo points over song time, with straight ramps between
 * them. Pure helpers; the engine keeps its own copy (SongState) and reads it step by step.
 */
import { MAX_TEMPO, MIN_TEMPO } from './ids';
import type { TempoPoint } from './types';

export const clampTempo = (bpm: number) => Math.max(MIN_TEMPO, Math.min(MAX_TEMPO, bpm));

/**
 * Tempo at song time `t` (in steps): on a ramp the point on it; at a jump (two points at one
 * time) the later value; before the first point and with no points, `base`.
 */
export function tempoAt(map: readonly TempoPoint[], t: number, base: number): number {
  let i = -1;
  while (i + 1 < map.length && map[i + 1].t <= t) i++;
  if (i < 0) return base;
  const a = map[i];
  const b = map[i + 1];
  if (!b || b.t === a.t) return a.bpm;
  return a.bpm + ((b.bpm - a.bpm) * (t - a.t)) / (b.t - a.t);
}

/** The map with `p` after every point at or before its time (unless the same point is there). */
export function insertTempo(map: readonly TempoPoint[], p: TempoPoint): TempoPoint[] {
  let i = 0;
  while (i < map.length && map[i].t <= p.t) i++;
  if (i > 0 && map[i - 1].t === p.t && map[i - 1].bpm === p.bpm) return map.slice();
  return [...map.slice(0, i), { t: p.t, bpm: p.bpm }, ...map.slice(i)];
}

/** The map with a starting point: the song's tempo at t = 0 (the invariant of Song.tempoMap). */
export function anchorTempo(map: readonly TempoPoint[], base: number): TempoPoint[] {
  if (map.length === 0) return [{ t: 0, bpm: base }];
  return map.map((p, i) => (i === 0 && p.t === 0 ? { t: 0, bpm: base } : p));
}

/**
 * The map with the points after `from` and up to `to` taken out, then a ramp from the tempo at
 * `from` to `bpm` at `to`: what a tempo change while recording writes.
 */
export function rampTempo(map: readonly TempoPoint[], base: number, from: number, to: number, bpm: number): TempoPoint[] {
  const start = tempoAt(map, from, base);
  let out = anchorTempo(map, base).filter((p) => !(p.t > from && p.t <= to));
  if (from > 0) out = insertTempo(out, { t: from, bpm: start });
  return insertTempo(out, { t: to, bpm });
}

/** Only the points before `endT`. */
export function truncateTempo(map: readonly TempoPoint[], endT: number): TempoPoint[] {
  const out = map.filter((p) => p.t < endT);
  return out.length === 1 ? [] : out;
}
