import { describe, expect, it } from 'vitest';
import { IdleWatch, SILENT_PEAK } from './idle';

const silent = [0, 0, 1e-6, 0];
const tail = [0, 0.01, 0, 0];

const feed = (w: IdleWatch, peaks: number[], n: number) => {
  let rest = false;
  for (let i = 0; i < n; i++) rest = w.report(peaks) || rest;
  return rest;
};

describe('IdleWatch', () => {
  it('rests after the given number of silent reports while stopped, then counts again', () => {
    const w = new IdleWatch(5);
    expect(feed(w, silent, 4)).toBe(false);
    expect(w.report(silent)).toBe(true);
    expect(feed(w, silent, 4)).toBe(false);
  });

  it('never while playing, however quiet', () => {
    const w = new IdleWatch(5);
    w.setPlaying(true);
    expect(feed(w, silent, 50)).toBe(false);
    w.setPlaying(false);
    expect(feed(w, silent, 4)).toBe(false);
    expect(w.report(silent)).toBe(true);
  });

  it('waits for a tail (a delay or reverb still sounding) to die away', () => {
    const w = new IdleWatch(5);
    expect(feed(w, silent, 4)).toBe(false);
    expect(w.report(tail)).toBe(false);
    expect(feed(w, silent, 4)).toBe(false);
    expect(w.report(silent)).toBe(true);
    // Just above the line is sound.
    expect(feed(w, [SILENT_PEAK], 10)).toBe(false);
    // NaN is not silence.
    expect(feed(w, [NaN], 10)).toBe(false);
  });

  it('a position report that only repeats "stopped" does not restart the count', () => {
    const w = new IdleWatch(5);
    feed(w, silent, 4);
    w.setPlaying(false);
    expect(w.report(silent)).toBe(true);
  });

  it('reset starts the count over', () => {
    const w = new IdleWatch(5);
    feed(w, silent, 4);
    w.reset();
    expect(feed(w, silent, 4)).toBe(false);
    expect(w.report(silent)).toBe(true);
  });
});
