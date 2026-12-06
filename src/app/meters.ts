import { DEVICE_IDS } from '../model/ids';
import type { MeterLevels } from '../engine/types';

/**
 * How the meters move. The engine reports the peak of each stretch of sound (25 times a second);
 * shown as they come, the bars jump down as fast as up and flicker. So a meter rises at once to a
 * new peak and falls back at a steady rate, in dB (a steady speed along its scale), like a peak
 * meter on a mixing desk.
 */

/** How fast a meter falls, in dB per second. */
export const METER_FALL_DB_PER_SECOND = 20;
/** Under this (-54 dB, below the foot of the scale) a falling meter is at rest: 0. */
const REST = 0.002;

/** One level: the new peak if it is higher, else the level shown, fallen for `seconds`. */
export function fallenLevel(shown: number, peak: number, seconds: number): number {
  if (!(peak >= 0)) peak = 0; // also NaN
  const fallen = shown * 10 ** ((-METER_FALL_DB_PER_SECOND * (seconds > 0 ? seconds : 0)) / 20);
  const next = peak > fallen ? peak : fallen;
  return next < REST ? 0 : next;
}

/** The levels to show: `shown` (what the meters show now) after a report of `peaks`, `seconds` later. */
export function fallenMeters(shown: MeterLevels, peaks: MeterLevels, seconds: number): MeterLevels {
  const devices = {} as MeterLevels['devices'];
  for (const d of DEVICE_IDS) devices[d] = fallenLevel(shown.devices[d], peaks.devices[d], seconds);
  return {
    devices,
    master: [fallenLevel(shown.master[0], peaks.master[0], seconds), fallenLevel(shown.master[1], peaks.master[1], seconds)],
  };
}
