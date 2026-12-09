import { describe, expect, it } from 'vitest';
import type { MeterLevels } from '../engine/types';
import { METER_FALL_DB_PER_SECOND, fallenLevel, fallenMeters } from './meters';

const db = (level: number) => 20 * Math.log10(level);

describe('meters: up at once, down at a steady rate', () => {
  it('a higher peak is shown at once, whatever the time', () => {
    expect(fallenLevel(0, 0.8, 0.04)).toBe(0.8);
    expect(fallenLevel(0.5, 1.3, 0)).toBe(1.3);
    expect(fallenLevel(0.5, 0.5, 0.04)).toBe(0.5);
  });

  it('a lower one lets the meter fall by so many dB a second, and no further than the peak', () => {
    const after = fallenLevel(1, 0, 0.04);
    expect(db(after)).toBeCloseTo(-METER_FALL_DB_PER_SECOND * 0.04, 10);
    expect(db(fallenLevel(0.5, 0.01, 0.5))).toBeCloseTo(db(0.5) - METER_FALL_DB_PER_SECOND * 0.5, 10);
    expect(fallenLevel(1, 0.95, 0.04)).toBe(0.95);
    // In steps or in one go: the same fall.
    let level = 1;
    for (let i = 0; i < 25; i++) level = fallenLevel(level, 0, 0.04);
    expect(level).toBeCloseTo(fallenLevel(1, 0, 1), 12);
    // No time passed (or a clock that went backwards): it stays.
    expect(fallenLevel(0.7, 0.1, 0)).toBe(0.7);
    expect(fallenLevel(0.7, 0.1, -3)).toBe(0.7);
  });

  it('comes to rest at 0, under the foot of the scale', () => {
    let level = 1;
    let reports = 0;
    while (level > 0 && reports < 1000) {
      level = fallenLevel(level, 0, 0.04);
      reports++;
    }
    expect(level).toBe(0);
    // From 0 dB to -54 dB at 20 dB a second: 2.7 s of reports.
    expect(reports).toBe(68);
    expect(fallenLevel(0, 0, 0.04)).toBe(0);
    expect(fallenLevel(0.5, NaN, 0)).toBe(0.5);
    expect(fallenLevel(0, NaN, 0.04)).toBe(0);
  });

  it('every channel and both sides of the output, each on its own', () => {
    const shown: MeterLevels = { devices: { bass1: 1, bass2: 0.2, drumA: 0, drumB: 0.5, chord: 0.001, sampler: 0 }, master: [0.9, 0.1] };
    const peaks: MeterLevels = { devices: { bass1: 0, bass2: 0.6, drumA: 0.3, drumB: 0.5, chord: 0, sampler: 0 }, master: [0, 0.4] };
    const next = fallenMeters(shown, peaks, 0.1);
    expect(db(next.devices.bass1)).toBeCloseTo(-2, 10);
    expect(next.devices.bass2).toBe(0.6);
    expect(next.devices.drumA).toBe(0.3);
    expect(next.devices.drumB).toBe(0.5);
    expect(next.devices.chord).toBe(0);
    expect(db(next.master[0])).toBeCloseTo(db(0.9) - 2, 10);
    expect(next.master[1]).toBe(0.4);
    // The report and what was shown are left as they were.
    expect(shown.devices.bass1).toBe(1);
    expect(peaks.master).toEqual([0, 0.4]);
  });
});
