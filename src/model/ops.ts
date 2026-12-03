/**
 * Pattern operations. Every function is pure: it returns a NEW pattern and never mutates its
 * input. Randomizers take a `() => number` source in [0, 1) so they are deterministic in tests.
 */
import { KIT_VOICES, MAX_STEPS, type DrumId, type TrackId } from './ids';
import type { AnyPattern, BassPattern, BassStep, DrumHit, DrumPattern, PcfPattern } from './types';
import { emptyPattern } from './factory';

export type Random = () => number;

export function isBassTrack(track: TrackId): track is 'bass1' | 'bass2' {
  return track === 'bass1' || track === 'bass2';
}

export function isDrumTrack(track: TrackId): track is DrumId {
  return track === 'drumA' || track === 'drumB';
}

export function clonePattern<T extends AnyPattern>(p: T): T {
  if ('rows' in p) return { length: p.length, rows: p.rows.map((r) => r.slice()) } as T;
  if (typeof p.steps[0] === 'boolean') return { length: p.length, steps: (p.steps as boolean[]).slice() } as T;
  return { length: p.length, steps: (p as BassPattern).steps.map((s) => ({ ...s })) } as T;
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
    return { length: p.length, rows: p.rows.map((r) => rotate(r, p.length, dir, same)) } as T;
  }
  if (typeof p.steps[0] === 'boolean') {
    return { length: p.length, steps: rotate(p.steps as boolean[], p.length, dir, same) } as T;
  }
  const bp = p as BassPattern;
  return { length: bp.length, steps: rotate(bp.steps, bp.length, dir, (s) => ({ ...s })) } as T;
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
export function transposeStep(s: BassStep, delta: number): BassStep {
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
 * Intervals above the root in semitones, and their weights, of generated bass lines: a
 * minor/phrygian flavour favouring root, octave, minor third, fifth and minor seventh, with the
 * flat second (phrygian) now and then for that acid tension.
 */
const BASS_INTERVALS = [0, 12, 3, 5, 7, 10, 1, 15, -2];
const BASS_WEIGHTS = [10, 4, 4, 2, 4, 3, 1, 1, 1];

/** Pitch class 0..11 of an absolute pitch. */
const pitchClass = (pitch: number) => ((pitch % 12) + 12) % 12;

/** Weight of each pitch class above the root (index 0..11) in BASS_INTERVALS; 0 = out of scale. */
const SCALE_WEIGHTS = BASS_INTERVALS.reduce((w, iv, k) => {
  w[pitchClass(iv)] += BASS_WEIGHTS[k];
  return w;
}, new Array<number>(12).fill(0));

/** Note and octave of an absolute pitch, first folded into the playable range -12..24. */
function pitchToStep(pitch: number): Pick<BassStep, 'note' | 'oct'> {
  while (pitch > 24) pitch -= 12;
  while (pitch < -12) pitch += 12;
  const oct = (pitch >= 12 ? 1 : pitch < 0 ? -1 : 0) as BassStep['oct'];
  return { note: pitch - 12 * oct, oct };
}

/** A scale pitch above the absolute `root`, with the occasional octave jump for a bouncing line. */
function randomBassPitch(rnd: Random, root: number): number {
  let pitch = root + pick(rnd, BASS_INTERVALS, BASS_WEIGHTS);
  const jump = rnd();
  if (jump < 0.12) pitch += 12;
  else if (jump < 0.17) pitch -= 12;
  return pitch;
}

/** Whether step `i` sounds. Strong steps (on the beat) sound more often; step 0 always does. */
function randomGate(rnd: Random, i: number, density: number): boolean {
  const strength = i % 4 === 0 ? 0.25 : i % 2 === 0 ? 0.05 : -0.05;
  return i === 0 || chance(rnd, density + strength);
}

/** Accent (likelier on the beat) and slide of step `i`; a rest gets neither. */
function randomFlags(rnd: Random, i: number, gate: boolean, accentRate: number, slideRate: number) {
  return {
    accent: gate && chance(rnd, accentRate + (i % 4 === 0 ? 0.1 : 0)),
    slide: gate && chance(rnd, slideRate),
  };
}

const randomAccentRate = (rnd: Random) => 0.2 + rnd() * 0.15;
const randomSlideRate = (rnd: Random) => 0.12 + rnd() * 0.12;

/** Bass line in a minor/phrygian flavour (BASS_INTERVALS) around a random root. */
export function randomBassPattern(rnd: Random, length = MAX_STEPS): BassPattern {
  const root = pick(rnd, [0, 2, 5, 7, 9], [3, 1, 2, 1, 3]);
  const density = 0.55 + rnd() * 0.3;
  const accentRate = randomAccentRate(rnd);
  const slideRate = randomSlideRate(rnd);
  const steps: BassStep[] = [];
  for (let i = 0; i < MAX_STEPS; i++) {
    const gate = randomGate(rnd, i, density);
    const pitch = pitchToStep(randomBassPitch(rnd, root));
    steps.push({ ...pitch, gate, ...randomFlags(rnd, i, gate, accentRate, slideRate) });
  }
  return { length, steps };
}

const VOICE = {
  bd: 0, sd: 1, lt: 2, mt: 3, ht: 4, rs: 5, cp: 6, cb: 7, cy: 8, oh: 9, ch: 10,
} as const;

/**
 * A drum beat for either kit (the voice layouts share their indices: 7 is cowbell/crash,
 * 8 cymbal/ride). Built from per-voice placement rules rather than independent coin flips, so
 * the result reads as a beat: kick on the beat with occasional syncopation, hats on off-beats
 * or 16ths, claps/snares on the backbeat, sparse percussion, rare cymbals.
 */
export function randomDrumPattern(kit: DrumId, rnd: Random, length = MAX_STEPS): DrumPattern {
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

/** Randomize the pattern of any track, keeping its length. */
export function randomizePattern<T extends AnyPattern>(track: TrackId, p: T, rnd: Random): T {
  if (isBassTrack(track)) return randomBassPattern(rnd, p.length) as T;
  if (isDrumTrack(track)) return randomDrumPattern(track, rnd, p.length) as T;
  return randomPcfPattern(rnd, p.length) as T;
}

/** True when no step of the pattern sounds (within `length` or beyond). */
export function isPatternEmpty(p: AnyPattern): boolean {
  if ('rows' in p) return p.rows.every((r) => r.every((h) => h === 0));
  if (typeof p.steps[0] === 'boolean') return (p.steps as boolean[]).every((s) => !s);
  return (p as BassPattern).steps.every((s) => !s.gate);
}

// --- partial re-roll -------------------------------------------------------------------------

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

function count<E>(items: readonly E[], pred: (e: E) => boolean): number {
  return items.reduce((n, e) => n + (pred(e) ? 1 : 0), 0);
}

/**
 * The root a bass line is most likely in, as an absolute pitch at or below the middle of the
 * line's register, or null when no step sounds. Roots are ranked by how many sounding notes
 * their scale (SCALE_WEIGHTS) holds, then by being the first note (lines tend to start on their
 * root), then by how strongly the notes weigh in that scale. Only played steps count if any sounds.
 */
function inferBassRoot(p: BassPattern): number | null {
  const played = p.steps.slice(0, p.length).filter((s) => s.gate);
  const notes = (played.length ? played : p.steps.filter((s) => s.gate)).map(stepPitch);
  if (notes.length === 0) return null;
  const first = pitchClass(notes[0]);
  let root = first;
  let best = -1;
  for (let r = 0; r < 12; r++) {
    const weights = notes.map((n) => SCALE_WEIGHTS[pitchClass(n - r)]);
    // Weights sum to at most 14 * MAX_STEPS < 1000, so each criterion outranks the next.
    const score = count(weights, (w) => w > 0) * 10000 + (r === first ? 1000 : 0) + weights.reduce((a, b) => a + b, 0);
    if (score > best) {
      best = score;
      root = r;
    }
  }
  const middle = notes.slice().sort((a, b) => a - b)[(notes.length - 1) >> 1];
  return middle - pitchClass(middle - root);
}

/**
 * New pitches in the key of the line (see inferBassRoot) on every step; gate, accent and slide
 * stay exactly as they were. An empty pattern has no key and gets a random one instead.
 */
export function rerollBassNotes(p: BassPattern, rnd: Random): BassPattern {
  const root = inferBassRoot(p);
  if (root === null) return randomBassPattern(rnd, p.length);
  return { length: p.length, steps: p.steps.map((s) => ({ ...s, ...pitchToStep(randomBassPitch(rnd, root)) })) };
}

/**
 * New gates, accents and slides at about the line's current density. The sounding notes keep
 * their order: the played melody is laid over the new gates from the start, repeating if there
 * are more gates than notes. Rests keep their pitch. An empty pattern gets a random one instead.
 */
export function rerollBassRhythm(p: BassPattern, rnd: Random): BassPattern {
  const melody = p.steps.slice(0, p.length).filter((s) => s.gate);
  if (melody.length === 0) return randomBassPattern(rnd, p.length);
  // randomGate adds about 0.05 on average (strong steps), so aim that much lower.
  const density = clamp(melody.length / p.length - 0.05, 0.3, 0.85);
  const accentRate = randomAccentRate(rnd);
  const slideRate = randomSlideRate(rnd);
  let next = 0;
  const steps = p.steps.map((s, i): BassStep => {
    const gate = randomGate(rnd, i, density);
    const pitch = gate ? melody[next++ % melody.length] : s;
    return { note: pitch.note, oct: pitch.oct, gate, ...randomFlags(rnd, i, gate, accentRate, slideRate) };
  });
  return { length: p.length, steps };
}

// --- mutate ----------------------------------------------------------------------------------

/** One kind of change a mutation can make, at any of `steps`; picked by `weight`. */
interface Edit {
  weight: number;
  steps: number[];
  apply(step: number): void;
}

/** How many steps one mutation changes: two or three of 16, proportionally fewer when shorter. */
function mutationSize(rnd: Random, length: number): number {
  return Math.min(length, Math.max(1, Math.round((length * (2 + rnd())) / MAX_STEPS)));
}

/**
 * Make `size` edits among the first `length` steps, each at a different step. Every round,
 * `offer` gets the steps not edited yet and returns the possible edits; one is picked by weight
 * and applied at one of its steps.
 */
function editSteps(rnd: Random, size: number, length: number, offer: (open: number[]) => Edit[]) {
  const done = new Set<number>();
  for (let k = 0; k < size; k++) {
    const open: number[] = [];
    for (let i = 0; i < length; i++) if (!done.has(i)) open.push(i);
    const edits = offer(open).filter((e) => e.weight > 0 && e.steps.length > 0);
    if (edits.length === 0) return;
    const edit = pick(rnd, edits, edits.map((e) => e.weight));
    const step = pick(rnd, edit.steps);
    edit.apply(step);
    done.add(step);
  }
}

/**
 * Two edits that switch something on at one of the `off` steps or off at one of the `on` steps,
 * weighted so that repeated mutations pull its rate (`rate.on` of `rate.all`) towards `target`
 * rather than drifting to all or nothing: on is likelier below the target, off above it.
 */
function toggleEdits(
  weight: number,
  target: number,
  rate: { on: number; all: number },
  on: number[],
  off: number[],
  set: (step: number, on: boolean) => void,
): Edit[] {
  const r = rate.all > 0 ? rate.on / rate.all : 0;
  return [
    { weight: weight * (1 - r) * target, steps: off, apply: (i) => set(i, true) },
    { weight: weight * r * (1 - target), steps: on, apply: (i) => set(i, false) },
  ];
}

/**
 * A few bass edits: a note re-pitched within the line's key, a note added or removed, an accent
 * or slide toggled, or a note moved an octave. The first note keeps its pitch class (it only
 * moves by octaves) since it anchors the key, and the note on step 0 is never removed.
 */
function mutateBass(p: BassPattern, rnd: Random): BassPattern {
  const root = inferBassRoot(p);
  if (root === null) return randomBassPattern(rnd, p.length);
  const out = clonePattern(p);
  const steps = out.steps;
  const len = p.length;
  const inKey = (s: BassStep) => SCALE_WEIGHTS[pitchClass(stepPitch(s) - root)] > 0;
  const repitch = (i: number) => {
    for (let tries = 0; tries < 8; tries++) {
      const next = pitchToStep(randomBassPitch(rnd, root));
      if (stepPitch(next) !== stepPitch(steps[i])) {
        steps[i] = { ...steps[i], ...next };
        return;
      }
    }
  };
  const octave = (i: number) => {
    const pitch = stepPitch(steps[i]);
    const up = pitch + 12 <= 24 && (pitch < root + 12 || pitch - 12 < -12);
    steps[i] = { ...steps[i], ...pitchToStep(pitch + (up ? 12 : -12)) };
  };
  editSteps(rnd, mutationSize(rnd, len), len, (open) => {
    const gated = steps.slice(0, len).filter((s) => s.gate);
    const first = steps.findIndex((s, i) => i < len && s.gate);
    const notes = open.filter((i) => steps[i].gate);
    const rests = open.filter((i) => !steps[i].gate);
    const flag = (key: 'accent' | 'slide', weight: number, target: number) =>
      toggleEdits(
        weight,
        target,
        { on: count(gated, (s) => s[key]), all: gated.length },
        notes.filter((i) => steps[i][key]),
        notes.filter((i) => !steps[i][key]),
        (i, on) => {
          steps[i] = { ...steps[i], [key]: on };
        },
      );
    const gate = toggleEdits(4, 0.65, { on: gated.length, all: len }, notes.filter((i) => i !== 0), rests, (i, on) => {
      steps[i] = { ...steps[i], gate: on };
      if (on && !inKey(steps[i])) repitch(i);
    });
    return [
      { weight: 3, steps: notes.filter((i) => i !== first), apply: repitch },
      ...gate,
      ...flag('accent', 3, 0.3),
      ...flag('slide', 3, 0.2),
      { weight: 1, steps: notes, apply: octave },
    ];
  });
  return out;
}

/**
 * A few drum edits: a ghost snare, a closed hat added or dropped, a hat opened or closed, a rim
 * shot, a syncopated kick, or a hit's accent flipped. Closed hats tend to stay sparse or busy,
 * whichever the beat already is. Kicks on the beat and the backbeat (snare and clap on steps 4
 * and 12) are never moved or removed.
 */
function mutateDrums(kit: DrumId, p: DrumPattern, rnd: Random): DrumPattern {
  if (isPatternEmpty(p)) return randomDrumPattern(kit, rnd, p.length);
  const out = clonePattern(p);
  const rows = out.rows;
  const len = p.length;
  const played = Array.from({ length: len }, (_, i) => i);
  const offbeats = played.filter((i) => i % 4 !== 0);
  const kickPushes = [3, 7, 11, 14, 15].filter((i) => i < len);
  const swapHat = (i: number) => {
    const [from, to] = rows[VOICE.oh][i] ? [VOICE.oh, VOICE.ch] : [VOICE.ch, VOICE.oh];
    rows[to][i] = rows[from][i];
    rows[from][i] = 0;
  };
  editSteps(rnd, mutationSize(rnd, len), len, (open) => {
    /** Add or remove hits of voice `v` among `at`, towards `target` of them sounding. */
    const voice = (v: number, at: number[], weight: number, target: number, hit: (i: number) => DrumHit = () => 1) => {
      const free = at.filter((i) => open.includes(i));
      return toggleEdits(
        weight,
        target,
        { on: count(at, (i) => rows[v][i] > 0), all: at.length },
        free.filter((i) => rows[v][i] > 0),
        free.filter((i) => rows[v][i] === 0),
        (i, on) => {
          rows[v][i] = on ? hit(i) : 0;
        },
      );
    };
    const hatSteps = played.filter((i) => rows[VOICE.oh][i] === 0);
    const busyHats = count(hatSteps, (i) => rows[VOICE.ch][i] > 0) > hatSteps.length * 0.45;
    const hits = rows.flatMap((r) => r.slice(0, len)).filter((h) => h > 0);
    const flipAccent = (i: number, on: boolean) => {
      const from = on ? 1 : 2;
      const v = pick(rnd, rows.map((_, v) => v).filter((v) => rows[v][i] === from));
      rows[v][i] = on ? 2 : 1;
    };
    return [
      ...voice(VOICE.sd, offbeats, 3, 0.12),
      ...voice(VOICE.ch, hatSteps, 3, busyHats ? 0.75 : 0.2, (i) => (i % 4 === 2 ? 2 : 1)),
      { weight: 1.5, steps: open.filter((i) => i % 4 === 2 && (rows[VOICE.ch][i] || rows[VOICE.oh][i])), apply: swapHat },
      ...voice(VOICE.rs, offbeats, 2, 0.08),
      ...voice(VOICE.bd, kickPushes, 2, 0.2),
      ...toggleEdits(
        2,
        0.25,
        { on: count(hits, (h) => h === 2), all: hits.length },
        open.filter((i) => rows.some((r) => r[i] === 2)),
        open.filter((i) => rows.some((r) => r[i] === 1)),
        flipAccent,
      ),
    ];
  });
  return out;
}

/** A couple of filter triggers switched on or off, tending towards the density of generated patterns. */
function mutatePcf(p: PcfPattern, rnd: Random): PcfPattern {
  if (isPatternEmpty(p)) return randomPcfPattern(rnd, p.length);
  const out = clonePattern(p);
  const steps = out.steps;
  const len = p.length;
  editSteps(rnd, mutationSize(rnd, len), len, (open) =>
    toggleEdits(
      1,
      0.35,
      { on: count(steps.slice(0, len), Boolean), all: len },
      open.filter((i) => steps[i]),
      open.filter((i) => !steps[i]),
      (i, on) => {
        steps[i] = on;
      },
    ),
  );
  return out;
}

/**
 * Change a few played steps of the pattern (two or three of 16, fewer when shorter) and keep the
 * rest, so a line evolves rather than being replaced. Repeated mutations wander around the
 * pattern's character instead of filling or emptying it. An empty pattern has nothing to evolve
 * and gets a random one instead.
 */
export function mutatePattern<T extends AnyPattern>(track: TrackId, p: T, rnd: Random): T {
  if (isBassTrack(track)) return mutateBass(p as BassPattern, rnd) as T;
  if (isDrumTrack(track)) return mutateDrums(track, p as DrumPattern, rnd) as T;
  return mutatePcf(p as PcfPattern, rnd) as T;
}
