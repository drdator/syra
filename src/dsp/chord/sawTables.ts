/**
 * Sawtooth tables for the analog engine of the chord synth.
 *
 * A sawtooth is all the harmonics of its pitch, the h-th at 1/h of the first. Read from one table
 * at any pitch, the harmonics above half the sample rate would fold back down as tones that
 * belong to no note. So there is a table per number of harmonics, and an oscillator reads the one
 * that holds as many as fit under the limit at its pitch. A pulse wave is a sawtooth minus the
 * same sawtooth a part of a cycle later, so it comes out of the same tables.
 *
 * A table is one cycle rising from -1 to 1 with the jump at phase 0, and two guard entries so
 * that interpolating at the very end stays inside. The numbers of harmonics go 1, 2, 3, ... and,
 * once that is the bigger step (from 17 on), grow by STEP (a whole tone) at a time: what a note
 * misses for want of a table in between is no more than that far below the limit. No table holds
 * more than SAW_MAX_HARMONICS: read with linear interpolation, the last of those is 1.8 dB down
 * and the strongest tone the interpolation adds is 75 dB below the note's first harmonic. (Only
 * notes under 42 Hz at 48 kHz have more to give.)
 *
 * The tables do not depend on the sample rate. They are built the first time one is asked for
 * (a millisecond or two).
 */

export const SAW_SIZE = 2048;
export const SAW_MAX_HARMONICS = 512;
const STEP = Math.pow(2, 1 / 6);

let tables: Float32Array[] | null = null;
/** For every number of harmonics up to the most: the table with the most that are not more. */
const tableOf = new Uint8Array(SAW_MAX_HARMONICS + 1);
/** What an oscillator reads when not even its first harmonic fits. */
const SILENT = new Float32Array(SAW_SIZE + 2);

function build(): Float32Array[] {
  const counts: number[] = [];
  for (let h = 1; h <= SAW_MAX_HARMONICS; h = Math.max(h + 1, Math.floor(h * STEP))) counts.push(h);

  const sine = new Float64Array(SAW_SIZE);
  for (let i = 0; i < SAW_SIZE; i++) sine[i] = Math.sin((2 * Math.PI * i) / SAW_SIZE);

  // 2t - 1 = -(2 / pi) * sum over h of sin(2 pi h t) / h. Add a harmonic at a time and keep a
  // copy at every count.
  const out: Float32Array[] = [];
  const sum = new Float64Array(SAW_SIZE);
  for (let h = 1; out.length < counts.length; h++) {
    const a = -2 / (Math.PI * h);
    for (let i = 0; i < SAW_SIZE; i++) sum[i] += a * sine[(h * i) & (SAW_SIZE - 1)];
    if (h !== counts[out.length]) continue;
    const table = new Float32Array(SAW_SIZE + 2);
    table.set(sum);
    table[SAW_SIZE] = table[0];
    table[SAW_SIZE + 1] = table[1];
    out.push(table);
  }

  let t = 0;
  for (let h = 1; h <= SAW_MAX_HARMONICS; h++) {
    if (t + 1 < counts.length && counts[t + 1] <= h) t++;
    tableOf[h] = t;
  }
  return out;
}

/**
 * The sawtooth with as many harmonics as there is a table for, but no more than `harmonics`
 * (the number that fit under the limit at the oscillator's pitch). Fewer than one: silence.
 */
export function sawTable(harmonics: number): Float32Array {
  if (!(harmonics >= 1)) return SILENT;
  tables ??= build();
  return tables[tableOf[harmonics > SAW_MAX_HARMONICS ? SAW_MAX_HARMONICS : Math.floor(harmonics)]];
}

/** How many harmonics the table for `harmonics` holds (for tests). */
export function sawHarmonics(harmonics: number): number {
  const table = sawTable(harmonics);
  if (table === SILENT) return 0;
  const want = harmonics > SAW_MAX_HARMONICS ? SAW_MAX_HARMONICS : Math.floor(harmonics);
  let h = want;
  while (h > 1 && tableOf[h - 1] === tableOf[want]) h--;
  return h;
}
