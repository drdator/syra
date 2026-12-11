/**
 * What a drum hit can have beside being a hit: a roll, a chance and, on the sampler, a pitch.
 *
 * A roll plays the hit two, three or four times, evenly over its step: 32nd notes, a triplet, a
 * buzz. A chance makes the hit play only some of the times it comes round, so a pattern is not
 * the same on every pass. A pitch plays a pad's sample up to an octave higher or lower, in
 * semitones, so a sample can play a tune; the drum kits have none. All belong to the hit:
 * taking the hit away takes them away.
 *
 * A pattern keeps them in `rolls`, `chance` and `pitch`, tables shaped like its `rows`. A table
 * that would say nothing (no hit is rolled; every hit always plays; none is pitched) is left out,
 * so a pattern without them is what it was before there were any, and so is its song file. Older
 * versions of the app play such a song as it is written, without what they do not know.
 */
import { KIT_VOICES, MAX_STEPS, type DrumId } from './ids';
import type { DrumHit, DrumPattern } from './types';

/** The most semitones a hit can be pitched up or down (the engine's MAX_PITCH). */
export const MAX_PITCH = 12;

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
/** The semitones the hit of voice `v` on step `s` is pitched up (or down, below 0) by (0: as it is). */
export const pitchAt = (p: DrumPattern, v: number, s: number): number => p.pitch?.[v]?.[s] ?? 0;
/** A pitch in words for a label: "+3", "−5" (with a minus sign), "0". */
export const pitchLabel = (semitones: number): string => (semitones > 0 ? `+${semitones}` : semitones < 0 ? `\u2212${-semitones}` : '0');

/** A table shaped like a kit's rows, with the same value everywhere. */
export function drumTable(voices: number, fill: number): number[][] {
  return Array.from({ length: voices }, () => new Array<number>(MAX_STEPS).fill(fill));
}

const whole = (x: unknown, lo: number, hi: number, fallback: number): number =>
  typeof x === 'number' && Number.isFinite(x) ? Math.max(lo, Math.min(hi, Math.round(x))) : fallback;

/** What a hit can have beside being a hit, as a pattern keeps it. */
export type DrumExtras = Pick<DrumPattern, 'rolls' | 'chance' | 'pitch'>;
/** The tables of DrumExtras, with their range and the value that says nothing. */
export const DRUM_EXTRAS = {
  rolls: { lo: 1, hi: MAX_ROLL, plain: 1 },
  chance: { lo: 1, hi: 100, plain: 100 },
  pitch: { lo: -MAX_PITCH, hi: MAX_PITCH, plain: 0 },
} as const;
export type DrumExtra = keyof typeof DRUM_EXTRAS;
export const DRUM_EXTRA_KEYS = Object.keys(DRUM_EXTRAS) as DrumExtra[];

/**
 * The rolls, chances and pitches of a pattern as it keeps them, from tables of any shape and
 * content: a value only where there is a hit (elsewhere the plain 1, 100 and 0), each a whole
 * number in range, and a table only when one of its values says something.
 */
export function tidyRolls(rows: readonly (readonly DrumHit[])[], rolls: unknown, chance: unknown, pitch?: unknown): DrumExtras {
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
  const out: DrumExtras = {};
  const given: Record<DrumExtra, unknown> = { rolls, chance, pitch };
  for (const key of DRUM_EXTRA_KEYS) {
    const { lo, hi, plain } = DRUM_EXTRAS[key];
    const t = table(given[key], lo, hi, plain);
    if (t) out[key] = t;
  }
  return out;
}

/** A drum pattern from its parts, with its rolls, chances and pitches tidied (see tidyRolls). */
export function drumPattern(length: number, rows: DrumHit[][], rolls?: unknown, chance?: unknown, pitch?: unknown): DrumPattern {
  return { length, rows, ...tidyRolls(rows, rolls, chance, pitch) };
}

/** Whether the hits of a kit can be pitched: only the sampler's. */
export const hasPitch = (kit: DrumId): boolean => kit === 'sampler';

/**
 * A pattern of one kit as a pattern of another: rows go by voice index, with what belongs to
 * their hits (a pitch only where the kit can have one).
 */
export function drumPatternFor(kit: DrumId, src: DrumPattern): DrumPattern {
  const rows = KIT_VOICES[kit].map((_, v) => (src.rows[v] ? src.rows[v].slice() : new Array<DrumHit>(MAX_STEPS).fill(0)));
  return drumPattern(src.length, rows, src.rolls, src.chance, hasPitch(kit) ? src.pitch : undefined);
}
