/**
 * What a drum hit can have beside being a hit: a roll and a chance.
 *
 * A roll plays the hit two, three or four times, evenly over its step: 32nd notes, a triplet, a
 * buzz. A chance makes the hit play only some of the times it comes round, so a pattern is not
 * the same on every pass. Both belong to the hit: taking the hit away takes them away.
 *
 * A pattern keeps them in `rolls` and `chance`, tables shaped like its `rows`. A table that would
 * say nothing (no hit is rolled; every hit always plays) is left out, so a pattern without rolls
 * or chances is what it was before there were any, and so is its song file. Older versions of the
 * app play such a song as it is written, without the rolls and with every hit.
 */
import { KIT_VOICES, MAX_STEPS, type DrumId } from './ids';
import type { DrumHit, DrumPattern } from './types';

/** The most hits a hit can be rolled into (the engine's MAX_ROLL). */
export const MAX_ROLL = 4;
/** What the Roll row steps through. */
export const ROLLS = [1, 2, 3, 4] as const;
/** What the Chance row steps through, in percent. Any whole percent from 1 to 100 plays. */
export const CHANCES = [100, 75, 50, 25] as const;

/** How many times the hit of voice `v` on step `s` plays inside its step (1: once, as any hit). */
export const rollAt = (p: DrumPattern, v: number, s: number): number => p.rolls?.[v]?.[s] ?? 1;
/** The chance that the hit of voice `v` on step `s` plays, in percent (100: always). */
export const chanceAt = (p: DrumPattern, v: number, s: number): number => p.chance?.[v]?.[s] ?? 100;

/** A table shaped like a kit's rows, with the same value everywhere. */
export function drumTable(voices: number, fill: number): number[][] {
  return Array.from({ length: voices }, () => new Array<number>(MAX_STEPS).fill(fill));
}

const whole = (x: unknown, lo: number, hi: number, fallback: number): number =>
  typeof x === 'number' && Number.isFinite(x) ? Math.max(lo, Math.min(hi, Math.round(x))) : fallback;

/**
 * The rolls and chances of a pattern as it keeps them, from tables of any shape and content: a
 * value only where there is a hit (elsewhere the plain 1 and 100), each a whole number in range,
 * and a table only when one of its values says something.
 */
export function tidyRolls(rows: readonly (readonly DrumHit[])[], rolls: unknown, chance: unknown): Pick<DrumPattern, 'rolls' | 'chance'> {
  const table = (x: unknown, lo: number, hi: number, plain: number): number[][] | undefined => {
    if (!Array.isArray(x)) return undefined;
    let says = false;
    const out = rows.map((row, v) => {
      const from: unknown = x[v];
      return Array.from({ length: MAX_STEPS }, (_, s) => {
        const value = row[s] && Array.isArray(from) ? whole(from[s], lo, hi, plain) : plain;
        if (value !== plain) says = true;
        return value;
      });
    });
    return says ? out : undefined;
  };
  const out: Pick<DrumPattern, 'rolls' | 'chance'> = {};
  const r = table(rolls, 1, MAX_ROLL, 1);
  const c = table(chance, 1, 100, 100);
  if (r) out.rolls = r;
  if (c) out.chance = c;
  return out;
}

/** A drum pattern from its parts, with its rolls and chances tidied (see tidyRolls). */
export function drumPattern(length: number, rows: DrumHit[][], rolls?: unknown, chance?: unknown): DrumPattern {
  return { length, rows, ...tidyRolls(rows, rolls, chance) };
}

/** A pattern of one kit as a pattern of another: rows go by voice index, with what belongs to their hits. */
export function drumPatternFor(kit: DrumId, src: DrumPattern): DrumPattern {
  const rows = KIT_VOICES[kit].map((_, v) => (src.rows[v] ? src.rows[v].slice() : new Array<DrumHit>(MAX_STEPS).fill(0)));
  return drumPattern(src.length, rows, src.rolls, src.chance);
}
