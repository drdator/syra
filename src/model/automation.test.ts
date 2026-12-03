import { describe, expect, it } from 'vitest';
import {
  automatedParams,
  RAMP_RESOLUTION,
  chaseAt,
  collapseRuns,
  ensureAnchor,
  eventsBetween,
  expandRamps,
  insertEvent,
  isRamped,
  paramPoints,
  removeParam,
  removeRange,
  replaceParamEvents,
  setAnchorValue,
  simplifyPoints,
  sortEvents,
  stepsToRamps,
  truncateEvents,
  valueAt,
} from './automation';
import type { AutomationEvent } from './types';

const ev = (t: number, p: AutomationEvent['p'], v: number): AutomationEvent => ({ t, p, v });
const list = Object.freeze([
  ev(0, 'bass1.cutoff', 0.4),
  ev(0, 'bass1.reso', 0.6),
  ev(4, 'bass1.cutoff', 0.5),
  ev(8, 'bass1.reso', 0.7),
  ev(8.5, 'bass1.cutoff', 0.9),
]) as readonly AutomationEvent[];

describe('automation helpers', () => {
  it('inserts in canonical order without mutating', () => {
    const out = insertEvent(list, ev(6, 'bass1.cutoff', 0.1));
    expect(out.map((e) => e.t)).toEqual([0, 0, 4, 6, 8, 8.5]);
    expect(list.length).toBe(5);
    // equal t: ordered by param index, then after existing events of the same param
    const eq = insertEvent(insertEvent(list, ev(8, 'bass1.cutoff', 0.2)), ev(8, 'bass1.reso', 0.3));
    expect(eq.filter((e) => e.t === 8).map((e) => [e.p, e.v])).toEqual([
      ['bass1.cutoff', 0.2], ['bass1.reso', 0.7], ['bass1.reso', 0.3],
    ]);
    expect(insertEvent([], ev(1, 'bass1.cutoff', 0))).toHaveLength(1);
  });

  it('removes a range but never the anchor', () => {
    expect(removeRange(list, 'bass1.cutoff', 0, 100).filter((e) => e.p === 'bass1.cutoff')).toEqual([list[0]]);
    expect(removeRange(list, 'bass1.cutoff', 4, 8.5).map((e) => e.t)).toEqual([0, 0, 4, 8]);
    expect(removeRange(list, 'bass1.cutoff', 3.9, 8)).toHaveLength(4);
    expect(removeParam(list, 'bass1.cutoff').every((e) => e.p === 'bass1.reso')).toBe(true);
  });

  it('ensures and updates anchors', () => {
    expect(ensureAnchor(list, 'bass1.cutoff', 0.99)).toEqual(list);
    const withNew = ensureAnchor(list, 'bass2.cutoff', 0.3);
    expect(withNew.filter((e) => e.t === 0).map((e) => e.p)).toEqual(['bass1.cutoff', 'bass1.reso', 'bass2.cutoff']);
    expect(setAnchorValue(list, 'bass1.cutoff', 0.11)[0]).toEqual(ev(0, 'bass1.cutoff', 0.11));
    expect(setAnchorValue(list, 'bass2.cutoff', 0.11)).toBe(list);
  });

  it('values, chase, ranges, sets', () => {
    // Knobs glide from point to point.
    expect(valueAt(list, 'bass1.cutoff', 2, -1)).toBeCloseTo(0.45, 12);
    expect(valueAt(list, 'bass1.cutoff', 4, -1)).toBe(0.5);
    expect(valueAt(list, 'bass1.cutoff', 6.25, -1)).toBeCloseTo(0.7, 12);
    expect(valueAt(list, 'bass1.cutoff', 50, -1)).toBe(0.9); // held after the last point
    expect(valueAt(list, 'bass2.cutoff', 4, -1)).toBe(-1);
    const chased = chaseAt(list, 8);
    expect([...chased.keys()]).toEqual(['bass1.cutoff', 'bass1.reso']);
    expect(chased.get('bass1.cutoff')).toBeCloseTo(0.5 + (0.4 * 4) / 4.5, 12);
    expect(chased.get('bass1.reso')).toBe(0.7);
    expect(eventsBetween(list, 4, 8.5).map((e) => e.t)).toEqual([8, 8.5]);
    expect(eventsBetween(list, -1, 0)).toHaveLength(2);
    expect([...automatedParams(list)].sort()).toEqual(['bass1.cutoff', 'bass1.reso']);
    expect(truncateEvents(list, 8).map((e) => e.t)).toEqual([0, 0, 4]);
  });
});

describe('paramPoints and replaceParamEvents', () => {
  const events: AutomationEvent[] = sortEvents([
    { t: 0, p: 'bass1.cutoff', v: 0.1 },
    { t: 0, p: 'bass1.reso', v: 0.5 },
    { t: 4, p: 'bass1.cutoff', v: 0.4 },
    { t: 4, p: 'bass1.reso', v: 0.2 },
    { t: 9, p: 'bass1.cutoff', v: 0.9 },
  ]);

  it('paramPoints: the times and values of one param, in order', () => {
    expect(paramPoints(events, 'bass1.cutoff')).toEqual([{ t: 0, v: 0.1 }, { t: 4, v: 0.4 }, { t: 9, v: 0.9 }]);
    expect(paramPoints(events, 'bass2.cutoff')).toEqual([]);
  });

  it('replaceParamEvents: swaps one param\'s events, keeps the rest, in canonical order', () => {
    const out = replaceParamEvents(events, 'bass1.cutoff', [
      { t: 4, v: 0.3 },
      { t: 0, v: 0.1 },
      { t: 4, v: 0.32 }, // a third at the same time: only the first and last count (a jump)
      { t: 0, v: 0.2 }, // at the start only the last counts
      { t: 4, v: 0.35 },
    ]);
    expect(out).toEqual(sortEvents(out));
    expect(paramPoints(out, 'bass1.cutoff')).toEqual([{ t: 0, v: 0.2 }, { t: 4, v: 0.3 }, { t: 4, v: 0.35 }]);
    expect(paramPoints(out, 'bass1.reso')).toEqual(paramPoints(events, 'bass1.reso'));
    expect(replaceParamEvents(events, 'bass1.cutoff', []).some((e) => e.p === 'bass1.cutoff')).toBe(false);
  });
});

describe('ramps', () => {
  const cut = (t: number, v: number) => ev(t, 'bass1.cutoff', v);
  const wave = (t: number, v: number) => ev(t, 'bass1.wave', v);

  it('a knob glides; a switch jumps; two points at the same time make a knob jump', () => {
    const events = [cut(0, 0), wave(0, 0), cut(8, 1), wave(8, 1), cut(16, 1), cut(16, 0.2), cut(24, 0.6)];
    expect(isRamped('bass1.cutoff')).toBe(true);
    expect(isRamped('bass1.wave')).toBe(false);
    expect(isRamped('bass1.mute')).toBe(false);
    expect(valueAt(events, 'bass1.cutoff', 4, -1)).toBe(0.5);
    expect(valueAt(events, 'bass1.wave', 7.9, -1)).toBe(0);
    expect(valueAt(events, 'bass1.cutoff', 15.999, -1)).toBe(1);
    expect(valueAt(events, 'bass1.cutoff', 16, -1)).toBe(0.2); // at the jump: the value it leaves with
    expect(valueAt(events, 'bass1.cutoff', 20, -1)).toBeCloseTo(0.4, 12);
    expect(chaseAt(events, 4).get('bass1.cutoff')).toBe(0.5);
    expect(chaseAt(events, 4).get('bass1.wave')).toBe(0);
  });

  it('expandRamps: ramps become values RAMP_RESOLUTION steps apart; jumps and switches stay as they are', () => {
    const out = expandRamps([cut(0, 0), wave(0, 0), cut(1, 1), wave(1, 1), cut(2, 1), cut(2, 0.5), cut(3, 0.5)]);
    const c = out.filter((e) => e.p === 'bass1.cutoff').map((e) => [e.t, e.v]);
    const steps = 1 / RAMP_RESOLUTION;
    expect(c.slice(0, steps + 1)).toEqual(Array.from({ length: steps + 1 }, (_, k) => [k / steps, k / steps]));
    expect(c.slice(steps + 1)).toEqual([[2, 1], [2, 0.5], [3, 0.5]]); // held, jump, held
    expect(out.filter((e) => e.p === 'bass1.wave').map((e) => [e.t, e.v])).toEqual([[0, 0], [1, 1]]);
    for (let i = 1; i < out.length; i++) expect(out[i].t).toBeGreaterThanOrEqual(out[i - 1].t);
    // The value the engine plays at any time is never more than one stair off the ramp.
    for (let t = 0; t < 1; t += 0.01) {
      let held = 0;
      for (const e of out) if (e.p === 'bass1.cutoff' && e.t <= t) held = e.v;
      expect(Math.abs(held - t)).toBeLessThanOrEqual(RAMP_RESOLUTION + 1e-9);
    }
  });

  it('simplifyPoints leaves out what changes the curve by at most the tolerance', () => {
    const line = Array.from({ length: 17 }, (_, k) => ({ t: k, v: k / 16 }));
    expect(simplifyPoints(line, 1e-9)).toEqual([line[0], line[16]]);
    const bent = [{ t: 0, v: 0 }, { t: 4, v: 0.5 }, { t: 5, v: 0.38 }, { t: 8, v: 0 }];
    expect(simplifyPoints(bent, 0.01)).toEqual([bent[0], bent[1], bent[3]]);
    expect(simplifyPoints(bent, 1)).toEqual([bent[0], bent[3]]);
    const jump = [{ t: 0, v: 0 }, { t: 4, v: 0 }, { t: 4, v: 1 }, { t: 8, v: 1 }];
    expect(simplifyPoints(jump, 0.01)).toEqual(jump);
  });

  it('collapseRuns keeps the first and last of points at the same time', () => {
    const pts = [{ t: 0, v: 0 }, { t: 2, v: 1 }, { t: 2, v: 2 }, { t: 2, v: 3 }, { t: 5, v: 4 }];
    expect(collapseRuns(pts)).toEqual([pts[0], pts[1], pts[3], pts[4]]);
  });

  it('stepsToRamps: held automation keeps its sound; dense recordings (points under a step apart) glide', () => {
    const held = [cut(0, 0.2), wave(0, 0), cut(8, 0.8), wave(8, 1), cut(16, 0.4)];
    const out = stepsToRamps(held);
    expect(out.filter((e) => e.p === 'bass1.cutoff').map((e) => [e.t, e.v])).toEqual([[0, 0.2], [8, 0.2], [8, 0.8], [16, 0.8], [16, 0.4]]);
    expect(out.filter((e) => e.p === 'bass1.wave').map((e) => [e.t, e.v])).toEqual([[0, 0], [8, 1]]);
    for (let t = 0; t < 20; t += 0.25) expect(valueAt(out, 'bass1.cutoff', t, -1)).toBe(valueAtHeld(held, t));
    // A sweep recorded a value every 0.2 steps: a few points, close to what it was.
    const sweep = [cut(0, 0)];
    for (let k = 1; k <= 80; k++) sweep.push(cut(k * 0.2, Math.round(1000 * Math.min(1, k / 80)) / 1000));
    const ramped = stepsToRamps(sweep);
    expect(ramped.length).toBeLessThan(8);
    for (let t = 0; t < 16; t += 0.1) expect(Math.abs(valueAt(ramped, 'bass1.cutoff', t, -1) - valueAtHeld(sweep, t))).toBeLessThan(0.03);
  });
});

/** The old meaning: the last value at or before t. */
function valueAtHeld(events: readonly AutomationEvent[], t: number): number {
  let v = NaN;
  for (const e of events) if (e.p === 'bass1.cutoff' && e.t <= t) v = e.v;
  return v;
}
