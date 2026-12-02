import { describe, expect, it } from 'vitest';
import {
  automatedParams,
  chaseAt,
  ensureAnchor,
  eventsBetween,
  insertEvent,
  removeParam,
  removeRange,
  setAnchorValue,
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
    expect(valueAt(list, 'bass1.cutoff', 3.9, -1)).toBe(0.4);
    expect(valueAt(list, 'bass1.cutoff', 4, -1)).toBe(0.5);
    expect(valueAt(list, 'bass2.cutoff', 4, -1)).toBe(-1);
    expect([...chaseAt(list, 8)]).toEqual([['bass1.cutoff', 0.5], ['bass1.reso', 0.7]]);
    expect(eventsBetween(list, 4, 8.5).map((e) => e.t)).toEqual([8, 8.5]);
    expect(eventsBetween(list, -1, 0)).toHaveLength(2);
    expect([...automatedParams(list)].sort()).toEqual(['bass1.cutoff', 'bass1.reso']);
    expect(truncateEvents(list, 8).map((e) => e.t)).toEqual([0, 0, 4]);
  });
});
