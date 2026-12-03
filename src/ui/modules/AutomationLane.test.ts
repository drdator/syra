// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { compactPoints, curveAt, drawOver, movePoints, whereText } from './AutomationLane';

describe('automation lane helpers', () => {
  it('whereText counts bars and steps from 1', () => {
    expect(whereText(0)).toBe('bar 1, step 1');
    expect(whereText(15.5)).toBe('bar 1, step 16');
    expect(whereText(16)).toBe('bar 2, step 1');
  });

  it('curveAt: a knob on its ramp, a switch held, a jump leaves with its second value', () => {
    const pts = [{ t: 0, v: 0 }, { t: 8, v: 1 }, { t: 12, v: 1 }, { t: 12, v: 0.2 }];
    expect(curveAt(pts, 4, true)).toBe(0.5);
    expect(curveAt(pts, 4, false)).toBe(0);
    expect(curveAt(pts, 12, true)).toBe(0.2);
    expect(curveAt(pts, 30, true)).toBe(0.2);
  });

  it('compactPoints: held curves lose repeats; ramped ones lose duplicates and points on a straight line', () => {
    expect(compactPoints([{ t: 0, v: 1 }, { t: 4, v: 0.5 }, { t: 6, v: 0.5 }, { t: 8, v: 1 }])).toEqual([
      { t: 0, v: 1 },
      { t: 4, v: 0.5 },
      { t: 8, v: 1 },
    ]);
    expect(compactPoints([{ t: 0, v: 0 }, { t: 4, v: 0.5 }, { t: 4, v: 0.5 }, { t: 8, v: 1 }], true)).toEqual([{ t: 0, v: 0 }, { t: 8, v: 1 }]);
  });

  it('drawOver (held): the drawn steps, then the old value right after them', () => {
    const base = [{ t: 0, v: 0.5 }, { t: 3, v: 0.2 }, { t: 10, v: 0.9 }];
    const drawn = new Map([[2, 0.1], [3, 0.3], [4, 0.6]]);
    expect(drawOver(base, drawn, 32)).toEqual([
      { t: 0, v: 0.5 },
      { t: 2, v: 0.1 },
      { t: 3, v: 0.3 },
      { t: 4, v: 0.6 },
      { t: 5, v: 0.2 },
      { t: 10, v: 0.9 },
    ]);
    expect(drawOver([{ t: 0, v: 0.5 }], new Map([[31, 1]]), 32)).toEqual([{ t: 0, v: 0.5 }, { t: 31, v: 1 }]);
  });

  it('drawOver (ramped): jumps onto the drawn line and back onto the old curve, keeping only the points it needs', () => {
    const base = [{ t: 0, v: 0 }, { t: 16, v: 1 }];
    const drawn = new Map([[4, 0.9], [5, 0.8], [6, 0.7], [7, 0.6], [8, 0.5]]);
    expect(drawOver(base, drawn, 32, true)).toEqual([
      { t: 0, v: 0 },
      { t: 4, v: 0.25 }, // the old curve where the drawing starts
      { t: 4, v: 0.9 },
      { t: 8, v: 0.5 }, // a straight line: the middle points go; the old curve is at 0.5 here too
      { t: 16, v: 1 },
    ]);
    // Drawing from the very start sets where the song starts.
    expect(drawOver(base, new Map([[0, 0.4], [1, 0.4]]), 32, true)[0]).toEqual({ t: 0, v: 0.4 });
  });

  it('movePoints: the selection moves as one, never past a point that stays; the first only up and down', () => {
    const pts = [{ t: 0, v: 0.5 }, { t: 4, v: 0.2 }, { t: 8, v: 0.4 }, { t: 12, v: 0.6 }];
    const both = new Set([1, 2]);
    expect(movePoints(pts, both, 2, 0.1, 32, 1, false)).toEqual([{ t: 0, v: 0.5 }, { t: 6, v: 0.3 }, { t: 10, v: 0.5 }, { t: 12, v: 0.6 }]);
    // Stopped by the point at 12 (and by the start on the other side).
    expect(movePoints(pts, both, 9, 0, 32, 1, false).map((p) => p.t)).toEqual([0, 8, 12, 12]);
    expect(movePoints(pts, both, -9, 0, 32, 1, false).map((p) => p.t)).toEqual([0, 0.001, 4.001, 12]);
    // Values stay in range; whole numbers for a switch or a menu.
    expect(movePoints(pts, new Set([3]), 0, 5, 32, 1, false)[3].v).toBe(1);
    expect(movePoints([{ t: 0, v: 1 }, { t: 4, v: 2 }], new Set([1]), 0, 0.6, 32, 3, true)[1].v).toBe(3);
    // With the first point in the selection nothing moves in time.
    expect(movePoints(pts, new Set([0, 1]), 3, 0.1, 32, 1, false).map((p) => p.t)).toEqual([0, 4, 8, 12]);
    // The last point stops before the end of the song.
    expect(movePoints(pts, new Set([3]), 100, 0, 32, 1, false)[3].t).toBe(31.999);
  });
});
