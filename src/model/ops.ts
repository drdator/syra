/**
 * Pattern operations. Every function is pure: it returns a NEW pattern and never mutates its
 * input. Randomizers take a `() => number` source in [0, 1) so they are deterministic in tests.
 */
import { CHORD_TYPES } from './chords';
import { KIT_VOICES, MAX_STEPS, type ChordId, type DrumId, type TrackId } from './ids';
import type { AnyPattern, BassPattern, BassStep, ChordPattern, ChordStep, DrumHit, DrumPattern, PcfPattern } from './types';
import { emptyPattern } from './factory';
import { drumPattern } from './rolls';

export type Random = () => number;

export function isBassTrack(track: TrackId): track is 'bass1' | 'bass2' {
  return track === 'bass1' || track === 'bass2';
}

export function isDrumTrack(track: TrackId): track is DrumId {
  return track === 'drumA' || track === 'drumB' || track === 'sampler';
}

export function isChordTrack(track: TrackId): track is ChordId {
  return track === 'chord';
}

/** Bass and chord patterns: a list of step records (the others hold plain values). */
type NotePattern = BassPattern | ChordPattern;

export function clonePattern<T extends AnyPattern>(p: T): T {
  if ('rows' in p) return drumPattern(p.length, p.rows.map((r) => r.slice()), p.rolls, p.chance, p.pitch) as T;
  if (typeof p.steps[0] === 'boolean') return { length: p.length, steps: (p.steps as boolean[]).slice() } as T;
  return { length: p.length, steps: (p as NotePattern).steps.map((s) => ({ ...s })) } as T;
}

// --- clear ---------------------------------------------------------------------------------

/** An empty pattern of the track's kind. The pattern length is kept. */
export function clearPattern<T extends AnyPattern>(track: TrackId, p: T): T {
  const out = emptyPattern(track) as T;
  out.length = p.length;
  return out;
}

// --- shift (rotate) --------------------------------------------------------------------------

/** Rotate the first `length` entries of `arr` by `dir` (-1 = left, +1 = right); the rest is copied. */
function rotate<E>(arr: readonly E[], length: number, dir: -1 | 1, copy: (e: E) => E): E[] {
  const out = arr.map(copy);
  const n = Math.max(1, Math.min(length, arr.length));
  for (let i = 0; i < n; i++) {
    // Left: step i takes what was at i + 1. Right: step i takes what was at i - 1.
    out[i] = copy(arr[(i - dir + n) % n]);
  }
  return out;
}

const same = <E>(e: E) => e;

export function shiftPattern<T extends AnyPattern>(p: T, dir: -1 | 1): T {
  if ('rows' in p) {
    // A roll, a chance and a pitch belong to their hit: they move with it.
    const turn = <E>(table: readonly (readonly E[])[] | undefined) => table?.map((r) => rotate(r, p.length, dir, same));
    return drumPattern(p.length, turn(p.rows)!, turn(p.rolls), turn(p.chance), turn(p.pitch)) as T;
  }
  if (typeof p.steps[0] === 'boolean') {
    return { length: p.length, steps: rotate(p.steps as boolean[], p.length, dir, same) } as T;
  }
  const np = p as NotePattern;
  return { length: np.length, steps: rotate<BassStep | ChordStep>(np.steps, np.length, dir, (s) => ({ ...s })) } as T;
}

// --- transpose -------------------------------------------------------------------------------

/** Absolute pitch of a step in semitones relative to note 0 / oct 0 (range -12..24). */
export function stepPitch(s: Pick<BassStep, 'note' | 'oct'>): number {
  return s.note + 12 * s.oct;
}

/**
 * Transpose one step by `delta` semitones, carrying across octaves via `oct`. Returns the step
 * unchanged (a copy) if the result would fall outside note 0..12 x oct -1..1.
 * Pitches that can be written two ways (note 12 / oct n == note 0 / oct n+1) keep the octave
 * when possible, so a run of transposes stays in the same octave register.
 */
export function transposeStep<S extends Pick<BassStep, 'note' | 'oct'>>(s: S, delta: number): S {
  let note = s.note + delta;
  let oct: number = s.oct;
  if (note > 12) {
    note -= 12;
    oct += 1;
  } else if (note < 0) {
    note += 12;
    oct -= 1;
  }
  if (oct < -1 || oct > 1) return { ...s };
  return { ...s, note, oct: oct as BassStep['oct'] };
}

/** Transpose every root of a chord pattern, like transposeBass: the chords move in parallel. */
export function transposeChord(p: ChordPattern, delta: number): ChordPattern {
  return { length: p.length, steps: p.steps.map((s) => transposeStep(s, delta)) };
}

/**
 * Transpose every step of a bass pattern (rests too, so the pitch row moves as a whole and a
 * rest that is later switched on has the expected pitch). Steps beyond `length` are transposed
 * as well: they are part of the pattern even if not currently played.
 */
export function transposeBass(p: BassPattern, delta: number): BassPattern {
  return { length: p.length, steps: p.steps.map((s) => transposeStep(s, delta)) };
}

// --- randomize -------------------------------------------------------------------------------

const chance = (rnd: Random, p: number) => rnd() < p;
function pick<E>(rnd: Random, items: readonly E[], weights?: readonly number[]): E {
  if (!weights) return items[Math.min(items.length - 1, Math.floor(rnd() * items.length))];
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rnd() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r < 0) return items[i];
  }
  return items[items.length - 1];
}

/**
 * Bass line in a minor/phrygian flavour around a root. The scale degrees and their weights
 * favour root, octave, minor third, fifth and minor seventh; the flat second (phrygian) shows
 * up now and then for that acid tension.
 */
export function randomBassPattern(rnd: Random, length = MAX_STEPS): BassPattern {
  const root = pick(rnd, [0, 2, 5, 7, 9], [3, 1, 2, 1, 3]);
  // Intervals above the root in semitones and their weights.
  const intervals = [0, 12, 3, 5, 7, 10, 1, 15, -2];
  const weights = [10, 4, 4, 2, 4, 3, 1, 1, 1];
  const density = 0.55 + rnd() * 0.3;
  const accentRate = 0.2 + rnd() * 0.15;
  const slideRate = 0.12 + rnd() * 0.12;
  const steps: BassStep[] = [];
  for (let i = 0; i < MAX_STEPS; i++) {
    // Strong steps (on the beat) sound more often than weak ones.
    const strength = i % 4 === 0 ? 0.25 : i % 2 === 0 ? 0.05 : -0.05;
    const gate = i === 0 || chance(rnd, density + strength);
    let pitch = root + pick(rnd, intervals, weights);
    // Occasional octave jump up or down for the classic bouncing line.
    const jump = rnd();
    if (jump < 0.12) pitch += 12;
    else if (jump < 0.17) pitch -= 12;
    // Bring into the playable range -12..24 keeping the pitch class.
    while (pitch > 24) pitch -= 12;
    while (pitch < -12) pitch += 12;
    const oct = (pitch >= 12 ? 1 : pitch < 0 ? -1 : 0) as BassStep['oct'];
    const step: BassStep = {
      note: pitch - 12 * oct,
      oct,
      gate,
      accent: gate && chance(rnd, accentRate + (i % 4 === 0 ? 0.1 : 0)),
      slide: gate && chance(rnd, slideRate),
    };
    steps.push(step);
  }
  return { length, steps };
}

const VOICE = {
  bd: 0, sd: 1, lt: 2, mt: 3, ht: 4, rs: 5, cp: 6, cb: 7, cy: 8, oh: 9, ch: 10,
} as const;

/**
 * Hits for the pads of the sampler. What is on a pad is anything, so no pad is a kick or a hat:
 * about half of them play, each a figure that repeats (on the beat, off it, twice a bar, once)
 * or a few hits at odd places.
 */
export function randomPadPattern(rnd: Random, length = MAX_STEPS): DrumPattern {
  const rows: DrumHit[][] = KIT_VOICES.sampler.map(() => new Array<DrumHit>(MAX_STEPS).fill(0));
  const figures = [[0, 4, 8, 12], [2, 6, 10, 14], [0, 8], [4, 12], [0], [0, 3, 6, 10], [0, 6, 12], [7, 15]];
  rows.forEach((row, v) => {
    if (!chance(rnd, v === 0 ? 0.9 : 0.45)) return;
    const steps = chance(rnd, 0.7) ? pick(rnd, figures) : [0, 1, 2].map(() => Math.floor(rnd() * MAX_STEPS));
    for (const i of steps) row[i] = chance(rnd, 0.25) ? 2 : 1;
  });
  return { length, rows };
}

/**
 * A drum beat for either kit (the voice layouts share their indices: 7 is cowbell/crash,
 * 8 cymbal/ride). Built from per-voice placement rules rather than independent coin flips, so
 * the result reads as a beat: kick on the beat with occasional syncopation, hats on off-beats
 * or 16ths, claps/snares on the backbeat, sparse percussion, rare cymbals.
 */
export function randomDrumPattern(kit: DrumId, rnd: Random, length = MAX_STEPS): DrumPattern {
  if (kit === 'sampler') return randomPadPattern(rnd, length);
  const rows: DrumHit[][] = KIT_VOICES[kit].map(() => new Array<DrumHit>(MAX_STEPS).fill(0));
  const set = (v: number, i: number, hit: DrumHit) => {
    if (i >= 0 && i < MAX_STEPS) rows[v][i] = hit;
  };

  // Kick: mostly four on the floor; sometimes a broken beat; extra syncopated kicks.
  if (chance(rnd, 0.75)) {
    for (let i = 0; i < 16; i += 4) set(VOICE.bd, i, chance(rnd, 0.3) ? 2 : 1);
  } else {
    for (const i of pick(rnd, [[0, 6, 10], [0, 3, 8, 11], [0, 7, 10, 12], [0, 8, 10]])) set(VOICE.bd, i, 1);
    set(VOICE.bd, 0, 2);
  }
  if (chance(rnd, 0.35)) set(VOICE.bd, pick(rnd, [3, 7, 11, 14, 15]), 1);

  // Backbeat: clap and/or snare on 4 and 12 (steps 4 and 12, 0-based).
  const backbeat = pick(rnd, ['cp', 'sd', 'both', 'none'] as const, [4, 3, 2, 1]);
  for (const i of [4, 12]) {
    if (backbeat === 'cp' || backbeat === 'both') set(VOICE.cp, i, 1);
    if (backbeat === 'sd' || backbeat === 'both') set(VOICE.sd, i, chance(rnd, 0.4) ? 2 : 1);
  }
  // Ghost snares and a possible end-of-bar flam.
  for (let i = 0; i < 16; i++) if (i % 4 !== 0 && chance(rnd, 0.07)) set(VOICE.sd, i, 1);
  if (chance(rnd, 0.2)) set(VOICE.sd, 15, 1);

  // Hats: off-beat open hats, 16th closed hats with dropouts, or both.
  const hatStyle = pick(rnd, ['offbeat', 'sixteenths', 'eighths', 'both'] as const, [3, 3, 2, 2]);
  if (hatStyle === 'offbeat' || hatStyle === 'both') {
    for (let i = 2; i < 16; i += 4) set(VOICE.oh, i, chance(rnd, 0.25) ? 2 : 1);
  }
  if (hatStyle === 'sixteenths' || hatStyle === 'both') {
    for (let i = 0; i < 16; i++) {
      if (rows[VOICE.oh][i]) continue;
      if (chance(rnd, i % 2 === 0 ? 0.85 : 0.7)) set(VOICE.ch, i, i % 4 === 2 ? 2 : 1);
    }
  }
  if (hatStyle === 'eighths') {
    for (let i = 0; i < 16; i += 2) set(VOICE.ch, i, i % 4 === 2 ? 2 : 1);
    if (chance(rnd, 0.5)) set(VOICE.oh, 14, 1);
  }

  // Sparse percussion: rim shots on syncopated 16ths, a rare cowbell/crash, rare toms near the end.
  if (chance(rnd, 0.4)) for (const i of pick(rnd, [[3, 11], [6, 14], [7, 13], [10]])) set(VOICE.rs, i, 1);
  if (chance(rnd, 0.12)) set(VOICE.cb, pick(rnd, [6, 10, 14]), 1);
  if (chance(rnd, 0.08)) set(VOICE.cy, 0, 1);
  if (chance(rnd, 0.15)) {
    set(VOICE.ht, 13, 1);
    set(VOICE.mt, 14, 1);
    set(VOICE.lt, 15, 1);
  }
  return { length, rows };
}

/** Rhythmic filter triggers: a base figure (straight, off-beat or 3-3-2 style) plus a few extras. */
export function randomPcfPattern(rnd: Random, length = MAX_STEPS): PcfPattern {
  const steps = new Array<boolean>(MAX_STEPS).fill(false);
  const figure = pick(rnd, [
    [0, 4, 8, 12],
    [2, 6, 10, 14],
    [0, 3, 6, 8, 11, 14],
    [0, 3, 6, 10, 13],
    [0, 6, 12],
    [0, 2, 4, 6, 8, 10, 12, 14],
  ]);
  for (const i of figure) steps[i] = true;
  for (let i = 0; i < MAX_STEPS; i++) if (!steps[i] && chance(rnd, 0.08)) steps[i] = true;
  return { length, steps };
}

const chordIndex = (id: string) => CHORD_TYPES.findIndex((c) => c.id === id);

/** Where the chords of a random pattern fall: stabs (a list of steps) or held chords ([step, length]). */
const CHORD_FIGURES: { stabs?: number[]; held?: [number, number][] }[] = [
  { stabs: [2, 6, 10, 14] },
  { stabs: [0, 3, 6, 10, 13] },
  { stabs: [0, 3, 6, 8, 11, 14] },
  { stabs: [2, 5, 10, 13] },
  { stabs: [0, 7, 10] },
  { held: [[0, 6], [8, 6]] },
  { held: [[0, 3], [6, 2], [8, 3], [14, 2]] },
];

/**
 * Chords in a minor key: a figure of stabs or held chords, on the key's minor seventh chord
 * alone or moving between it and one or two of its neighbours (one chord per half bar).
 */
export function randomChordPattern(rnd: Random, length = MAX_STEPS): ChordPattern {
  const key = pick(rnd, [0, 2, 5, 7, 9], [3, 1, 2, 1, 3]);
  const home = pick(rnd, ['min7', 'min9', 'min'], [4, 2, 2]);
  // Semitones above the key and the chord that belongs there (iv, v, bVI, bVII, bIII).
  const neighbours: [number, string][] = [[5, 'min7'], [7, 'min7'], [8, 'maj7'], [10, 'maj'], [3, 'maj7']];
  const second = pick(rnd, neighbours, [3, 2, 3, 2, 2]);
  const third = pick(rnd, neighbours);
  // The chord of each half bar.
  const plan = pick(rnd, [[0, 0], [0, 1], [0, 2], [1, 0]], [3, 4, 1, 2]).map((k) => (k === 0 ? [0, home] : k === 1 ? second : third) as [number, string]);
  const figure = pick(rnd, CHORD_FIGURES, [3, 3, 2, 2, 1, 2, 2]);
  const accentRate = 0.15 + rnd() * 0.2;

  const steps: ChordStep[] = Array.from({ length: MAX_STEPS }, (_, i) => {
    const [above, type] = plan[i < MAX_STEPS / 2 ? 0 : 1];
    // Keep the roots within an octave of each other: everything above the fifth drops below the key.
    const pitch = key + (above > 7 ? above - 12 : above);
    const oct = (pitch < 0 ? -1 : pitch > 12 ? 1 : 0) as ChordStep['oct'];
    return { note: pitch - 12 * oct, oct, chord: chordIndex(type), gate: false, accent: false, tie: false };
  });
  for (const i of figure.stabs ?? []) {
    steps[i].gate = true;
    steps[i].accent = chance(rnd, accentRate);
  }
  for (const [start, len] of figure.held ?? []) {
    for (let i = start; i < start + len && i < MAX_STEPS; i++) {
      steps[i].gate = true;
      steps[i].tie = i < start + len - 1;
    }
  }
  return { length, steps };
}

/** Randomize the pattern of any track, keeping its length. */
export function randomizePattern<T extends AnyPattern>(track: TrackId, p: T, rnd: Random): T {
  if (isBassTrack(track)) return randomBassPattern(rnd, p.length) as T;
  if (isDrumTrack(track)) return randomDrumPattern(track, rnd, p.length) as T;
  if (isChordTrack(track)) return randomChordPattern(rnd, p.length) as T;
  return randomPcfPattern(rnd, p.length) as T;
}

/** True when no step of the pattern sounds (within `length` or beyond). */
export function isPatternEmpty(p: AnyPattern): boolean {
  if ('rows' in p) return p.rows.every((r) => r.every((h) => h === 0));
  if (typeof p.steps[0] === 'boolean') return (p.steps as boolean[]).every((s) => !s);
  return (p as NotePattern).steps.every((s) => !s.gate);
}