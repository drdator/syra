/**
 * Helpers for `Song.automation`. All functions are pure and return new arrays.
 *
 * Canonical order: events are sorted by `t`; events with equal `t` are ordered by the param's
 * index in PARAMS, and events of the same param at the same time keep their relative order.
 * This refines the contract's "sorted by t, stable" so that a song survives the share-link
 * codec (which groups events per param) and normalizeSong unchanged.
 *
 * Meaning (song version 3): a knob glides in a straight line from each of its points to the next
 * (a ramp); a switch or a menu holds each value until its next point. Two points of a knob at the
 * same time make a jump: the first is the value it arrives with, the second the value it leaves
 * with. After its last point a control holds that value to the end of the song.
 * (Up to version 2 every control held its values; stepsToRamps converts such automation.)
 */
import { paramIndex, paramSpec, type ParamId } from './params';
import type { AutomationEvent } from './types';

/** Comparator for the canonical order (use with a stable sort). */
export function compareEvents(a: AutomationEvent, b: AutomationEvent): number {
  return a.t - b.t || paramIndex(a.p) - paramIndex(b.p);
}

/** Sort into canonical order (stable). */
export function sortEvents(events: readonly AutomationEvent[]): AutomationEvent[] {
  return events.slice().sort(compareEvents);
}

/** Insert an event at its canonical position: after every event that sorts before or equal to it. */
export function insertEvent(events: readonly AutomationEvent[], e: AutomationEvent): AutomationEvent[] {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareEvents(events[mid], e) <= 0) lo = mid + 1;
    else hi = mid;
  }
  const out = events.slice();
  out.splice(lo, 0, { t: e.t, p: e.p, v: e.v });
  return out;
}

/**
 * Remove the events of `p` with from < t <= to (half-open range, so the caller can extend a
 * range step by step without touching the event it wrote at the previous end). Anchors (t = 0)
 * are never removed here; use removeParam for that.
 */
export function removeRange(
  events: readonly AutomationEvent[],
  p: ParamId,
  from: number,
  to: number,
): AutomationEvent[] {
  return events.filter((e) => e.p !== p || e.t === 0 || e.t <= from || e.t > to);
}

/** Remove every event of `p`, anchor included. */
export function removeParam(events: readonly AutomationEvent[], p: ParamId): AutomationEvent[] {
  return events.filter((e) => e.p !== p);
}

export function hasAnchor(events: readonly AutomationEvent[], p: ParamId): boolean {
  for (const e of events) {
    if (e.t > 0) return false;
    if (e.p === p) return true;
  }
  return false;
}

/** Make sure `p` has a t = 0 event; inserts one with `value` if missing (existing anchor untouched). */
export function ensureAnchor(events: readonly AutomationEvent[], p: ParamId, value: number): AutomationEvent[] {
  return hasAnchor(events, p) ? events.slice() : insertEvent(events, { t: 0, p, v: value });
}

/**
 * Set the t = 0 value of `p` if it is automated (keeps the invariant `anchor == params[p]` when
 * the starting value changes). Returns the input unchanged when `p` has no events.
 */
export function setAnchorValue(events: readonly AutomationEvent[], p: ParamId, value: number): AutomationEvent[] {
  if (!events.some((e) => e.p === p)) return events as AutomationEvent[];
  let found = false;
  const out: AutomationEvent[] = [];
  for (const e of events) {
    if (e.p === p && e.t === 0) {
      if (found) continue; // collapse duplicate anchors
      found = true;
      out.push({ t: 0, p, v: value });
    } else out.push(e);
  }
  return found ? out : insertEvent(out, { t: 0, p, v: value });
}

/** Knobs glide from point to point; switches and menus jump. */
export function isRamped(p: ParamId): boolean {
  return paramSpec(p).kind === 'knob';
}

/** The value a ramp from (t0, v0) to (t1, v1) has at t. */
function lerpAt(t0: number, v0: number, t1: number, v1: number, t: number): number {
  return t1 > t0 ? v0 + ((v1 - v0) * (t - t0)) / (t1 - t0) : v1;
}

/**
 * Value of `p` at song time `t`: on a knob's ramp, the point on it; otherwise its last event with
 * time <= t (at a jump, the value it leaves with). Before its first event: `fallback`.
 */
export function valueAt(events: readonly AutomationEvent[], p: ParamId, t: number, fallback: number): number {
  let v = fallback;
  let vt = -Infinity;
  let i = 0;
  for (; i < events.length; i++) {
    const e = events[i];
    if (e.t > t) break;
    if (e.p === p) {
      v = e.v;
      vt = e.t;
    }
  }
  if (vt === -Infinity || !isRamped(p)) return v;
  for (; i < events.length; i++) if (events[i].p === p) return lerpAt(vt, v, events[i].t, events[i].v, t);
  return v;
}

/** Every automated param with its value at time `t`, as valueAt gives it. */
export function chaseAt(events: readonly AutomationEvent[], t: number): Map<ParamId, number> {
  const last = new Map<ParamId, { t: number; v: number }>();
  let i = 0;
  for (; i < events.length; i++) {
    const e = events[i];
    if (e.t > t) break;
    last.set(e.p, { t: e.t, v: e.v });
  }
  const out = new Map<ParamId, number>();
  for (const [p, l] of last) out.set(p, l.v);
  const open = new Set([...last.keys()].filter(isRamped));
  for (; i < events.length && open.size > 0; i++) {
    const e = events[i];
    if (!open.has(e.p)) continue;
    open.delete(e.p);
    const l = last.get(e.p)!;
    out.set(e.p, lerpAt(l.t, l.v, e.t, e.v, t));
  }
  return out;
}

/** How far apart, in steps, the values are that the engine plays along a ramp. */
export const RAMP_RESOLUTION = 0.125;

/**
 * The automation as values that hold (what the engine plays): every ramp of a knob is cut into
 * values RAMP_RESOLUTION steps apart, on a grid counted from the ramp's start. Sorted by time;
 * events at the same time keep their order.
 */
export function expandRamps(events: readonly AutomationEvent[]): AutomationEvent[] {
  const next = new Array<number>(events.length).fill(-1);
  const seen = new Map<ParamId, number>();
  for (let i = events.length - 1; i >= 0; i--) {
    const p = events[i].p;
    next[i] = seen.get(p) ?? -1;
    seen.set(p, i);
  }
  const ramped = new Map<ParamId, boolean>();
  const out: AutomationEvent[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    out.push(e);
    const j = next[i];
    if (j < 0) continue;
    const n = events[j];
    if (n.t <= e.t || n.v === e.v) continue;
    let r = ramped.get(e.p);
    if (r === undefined) ramped.set(e.p, (r = isRamped(e.p)));
    if (!r) continue;
    for (let k = 1; ; k++) {
      const t = e.t + k * RAMP_RESOLUTION;
      if (t >= n.t - 1e-9) break;
      out.push({ t, p: e.p, v: lerpAt(e.t, e.v, n.t, n.v, t) });
    }
  }
  // Stable: a ramp's values come after the point they start from, before later ones.
  return out.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map((x) => x.e);
}

type Pt = { t: number; v: number };

/**
 * Leave out the points of a ramped curve that change it by at most `tolerance` (Ramer-Douglas-
 * Peucker, measured up and down). The first and last points stay, and so does the order.
 */
export function simplifyPoints<T extends Pt>(points: readonly T[], tolerance: number): T[] {
  const n = points.length;
  if (n <= 2) return points.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (b - a < 2) continue;
    const A = points[a];
    const B = points[b];
    let worst = -1;
    let at = -1;
    for (let k = a + 1; k < b; k++) {
      const P = points[k];
      // A jump inside (A.t == B.t, or P at either end's time) is measured against that end.
      const line = B.t > A.t ? lerpAt(A.t, A.v, B.t, B.v, P.t) : A.v;
      const d = Math.abs(P.v - line);
      if (d > worst) {
        worst = d;
        at = k;
      }
    }
    if (worst > tolerance) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, k) => keep[k] === 1);
}

/** More than two points of a param at the same time: only the first and the last count. */
export function collapseRuns<T extends Pt>(points: readonly T[]): T[] {
  return points.filter((p, k) => !(k > 0 && k + 1 < points.length && points[k - 1].t === p.t && points[k + 1].t === p.t));
}

/**
 * Automation that held its values (song version 2 and before) as ramps that sound (almost) the
 * same. A knob's change that comes more than `glide` steps after its previous point becomes a
 * jump (a point with the old value at the same time): the knob was held still until then. Closer
 * points were a knob being moved, recorded as it went: they glide, which is closer to the hand
 * than the stairs were. Then points that change the curve by at most `tolerance` are left out.
 */
export function stepsToRamps(events: readonly AutomationEvent[], tolerance = 0.01, glide = 1): AutomationEvent[] {
  const byParam = new Map<ParamId, AutomationEvent[]>();
  for (const e of events) {
    let l = byParam.get(e.p);
    if (!l) byParam.set(e.p, (l = []));
    l.push(e);
  }
  const out: AutomationEvent[] = [];
  for (const [p, list] of byParam) {
    if (!isRamped(p)) {
      out.push(...list);
      continue;
    }
    const pairs: AutomationEvent[] = [];
    for (let k = 0; k < list.length; k++) {
      const e = list[k];
      const prev = pairs[pairs.length - 1];
      if (prev && prev.t + glide < e.t && prev.v !== e.v) pairs.push({ t: e.t, p, v: prev.v });
      pairs.push(e);
    }
    out.push(...simplifyPoints(pairs, tolerance));
  }
  return sortEvents(out);
}

/** The events with from < t <= to, in order (what playback reaches between two positions). */
export function eventsBetween(events: readonly AutomationEvent[], from: number, to: number): AutomationEvent[] {
  // Binary search for the first event with t > from.
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].t <= from) lo = mid + 1;
    else hi = mid;
  }
  const out: AutomationEvent[] = [];
  for (let i = lo; i < events.length && events[i].t <= to; i++) out.push(events[i]);
  return out;
}

export function automatedParams(events: readonly AutomationEvent[]): Set<ParamId> {
  return new Set(events.map((e) => e.p));
}

/** Drop events at or after `endT` (anchors are always kept). */
export function truncateEvents(events: readonly AutomationEvent[], endT: number): AutomationEvent[] {
  return events.filter((e) => e.t === 0 || e.t < endT);
}

/** The events of `p` alone, in order, as {t, v} points. */
export function paramPoints(events: readonly AutomationEvent[], p: ParamId): { t: number; v: number }[] {
  const out: { t: number; v: number }[] = [];
  for (const e of events) if (e.p === p) out.push({ t: e.t, v: e.v });
  return out;
}

/**
 * Replace every event of `p` with `points` (any order; points at the same time keep their order,
 * at t = 0 only the last one counts and elsewhere the first and the last: a jump). The other
 * params' events are kept as they are, and the result is in canonical order.
 */
export function replaceParamEvents(
  events: readonly AutomationEvent[],
  p: ParamId,
  points: readonly { t: number; v: number }[],
): AutomationEvent[] {
  const sorted = points
    .map((pt, i) => ({ pt, i }))
    .sort((a, b) => a.pt.t - b.pt.t || a.i - b.i)
    .map((x) => x.pt);
  // One point at the start; elsewhere at most a pair (a jump).
  const zero = sorted.filter((pt) => pt.t === 0).pop();
  const rest = collapseRuns(sorted.filter((pt) => pt.t !== 0));
  const mine = [...(zero ? [zero] : []), ...rest].map(({ t, v }) => ({ t, p, v }));
  return sortEvents([...removeParam(events, p), ...mine]);
}
