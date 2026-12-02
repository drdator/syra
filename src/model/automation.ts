/**
 * Helpers for `Song.automation`. All functions are pure and return new arrays.
 *
 * Canonical order: events are sorted by `t`; events with equal `t` are ordered by the param's
 * index in PARAMS, and events of the same param at the same time keep their relative order.
 * This refines the contract's "sorted by t, stable" so that a song survives the share-link
 * codec (which groups events per param) and normalizeSong unchanged.
 */
import { paramIndex, type ParamId } from './params';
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

/** Value of `p` at song time `t`: its last event with time <= t, or `fallback` if none. */
export function valueAt(events: readonly AutomationEvent[], p: ParamId, t: number, fallback: number): number {
  let v = fallback;
  for (const e of events) {
    if (e.t > t) break;
    if (e.p === p) v = e.v;
  }
  return v;
}

/** Every automated param with its value at time `t` (the engine's "chase"). */
export function chaseAt(events: readonly AutomationEvent[], t: number): Map<ParamId, number> {
  const out = new Map<ParamId, number>();
  for (const e of events) {
    if (e.t > t) break;
    out.set(e.p, e.v);
  }
  return out;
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
