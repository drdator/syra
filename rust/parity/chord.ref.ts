/**
 * Parity references for the chord synth: scenarios rendered by the TypeScript ChordSynth, for
 * rust/tests/parity_chord.rs to replay on the Rust one. See rust/PORTING.md.
 *
 * A scenario is a sample rate and a list of operations (set a param, strike a chord, let go,
 * render n samples, reset). For each one three files are written: the scenario itself
 * (`<name>.json`), the samples (`<name>.f32`) and what every voice of every engine was doing
 * after every operation (`<name>_voices.f32`: the FM engine's eight, then the analog engine's),
 * so the Rust test can tell that it picked the same voices in the same order. `chord_index.json`
 * lists the scenarios by group, with counts of what they made the synth do.
 *
 * The groups `default`, `ratio`, `fuzz`, `steal` and `junk` never set `mode`: they are the FM
 * sound, as it was before there were modes. The others play the analog engine (`va_*`) or go
 * from one mode to the other (`switch`, `mode`).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { CHORD_VOICES, ChordSynth, chordCutoffHzFor } from '../../src/dsp/chord/ChordSynth';
import { SAW_MAX_HARMONICS, SAW_SIZE, sawHarmonics, sawTable } from '../../src/dsp/chord/sawTables';
import { midiToHz } from '../../src/dsp/util';
import {
  CHORD_MODES,
  CHORD_MODE_ANALOG,
  CHORD_MODE_FM,
  CHORD_RATIOS,
  CHORD_TYPES,
  CHORD_WAVES,
  MAX_CHORD_NOTES,
} from '../../src/model/chords';
import type { ChordSynthParam } from '../../src/model/ids';
import { scenarioRng, writeF32, writeJson } from './ref';

/** JSON has no NaN and no infinities: those travel as their names. */
type Num = number | 'NaN' | 'Infinity' | '-Infinity';

type Op =
  | { op: 'param'; name: string; value: Num }
  | { op: 'noteOn'; notes: Num[]; count: number; accent: boolean; legato: boolean }
  | { op: 'noteOff' }
  | { op: 'process'; n: number }
  | { op: 'reset' };

interface Scenario {
  sampleRate: number;
  ops: Op[];
}

const enc = (x: number): Num => (Number.isFinite(x) ? x : (String(x) as Num));
const dec = (x: Num): number => (typeof x === 'number' ? x : Number(x));

/** Six decimals: short enough for any JSON parser to read back exactly. */
const q = (x: number): number => Math.round(x * 1e6) / 1e6;

const BLOCK = 128;

/** Builds a scenario and keeps track of where in time it is. */
class Script {
  readonly ops: Op[] = [];
  pos = 0;

  constructor(readonly sampleRate: number) {}

  param(name: string, value: number): this {
    this.ops.push({ op: 'param', name, value: enc(value) });
    return this;
  }

  on(notes: number[], accent = false, legato = false, count = notes.length): this {
    this.ops.push({ op: 'noteOn', notes: notes.map(enc), count, accent, legato });
    return this;
  }

  off(): this {
    this.ops.push({ op: 'noteOff' });
    return this;
  }

  reset(): this {
    this.ops.push({ op: 'reset' });
    return this;
  }

  /** One process call of `n` samples. */
  process(n: number): this {
    this.ops.push({ op: 'process', n });
    this.pos += n;
    return this;
  }

  /** Render up to `seconds` the way the engine does: blocks of 128, cut where something happens. */
  until(seconds: number): this {
    const sample = Math.round(seconds * this.sampleRate);
    while (this.pos < sample) this.process(Math.min(sample, (Math.floor(this.pos / BLOCK) + 1) * BLOCK) - this.pos);
    return this;
  }

  /** Render `n` samples in calls of any size: none, one, a full block, odd ones, now and then a long one. */
  ragged(n: number, rnd: () => number): this {
    let left = n;
    while (left > 0) {
      const r = rnd();
      let size: number;
      if (r < 0.06) size = 0;
      else if (r < 0.12) size = 1;
      else if (r < 0.2) size = BLOCK;
      else if (r < 0.9) size = 1 + Math.floor(rnd() * BLOCK);
      else size = 1 + Math.floor(rnd() * 1500);
      if (size > left) size = left;
      this.process(size);
      left -= size;
    }
    return this;
  }

  scenario(): Scenario {
    return { sampleRate: this.sampleRate, ops: this.ops };
  }
}

// --- rendering -------------------------------------------------------------------------------

/** The voice state of an engine, which it keeps to itself. */
interface Voices {
  stage: Uint8Array;
  held: Uint8Array;
  note: Int16Array;
  hz: Float64Array;
}

/** What the analog engine keeps per voice besides: the wave it plays, the pace of its third oscillator. */
interface AnalogVoices extends Voices {
  voiceWave: Uint8Array;
  incC: Float64Array;
}

/** The synth from the inside: its engines in CHORD_MODES order, and the mode that is on. */
interface Inside {
  engines: [Voices, AnalogVoices];
  mode: number;
}

/** The waves with a third oscillator (see CHORD_WAVES). */
const THREE = ['Sub', 'Mix', 'Octave', 'Fifth'].map((name) => (CHORD_WAVES as readonly string[]).indexOf(name));

/** What the scenarios of a group made the synth do, to show that they reach what they are meant to. */
interface Cover {
  scenarios: number;
  samples: number;
  processCalls: number;
  emptyProcessCalls: number;
  params: number;
  noteOns: number;
  noteOffs: number;
  resets: number;
  /** Notes struck on a silent voice. */
  fresh: number;
  /** Notes struck on the voice that still rang with them. */
  retriggers: number;
  /** Notes struck on a voice that rang with another note. */
  steals: number;
  /** Notes of a tied chord that were kept. */
  kept: number;
  /** Chords struck when every voice was held: the note lands on voice 0. */
  allHeld: number;
  mostVoices: number;
  /** Process calls that started with a voice in each stage but idle. */
  attack: number;
  sustain: number;
  release: number;
  /** Chords struck in each mode. */
  struckFm: number;
  struckVa: number;
  /** Params that changed the mode, and how many of those while something sounded. */
  modeChanges: number;
  modeChangesSounding: number;
  /** Process calls that started with voices sounding in both engines. */
  bothSounding: number;
  /** Analog voices that changed their wave while they sounded. */
  waveSwaps: number;
  /** Notes struck so high that their third oscillator has no harmonic left and stands still. */
  still: number;
}

const cover: Record<string, Cover> = {};
const groups: Record<string, string[]> = {};

function coverOf(group: string): Cover {
  cover[group] ??= {
    scenarios: 0,
    samples: 0,
    processCalls: 0,
    emptyProcessCalls: 0,
    params: 0,
    noteOns: 0,
    noteOffs: 0,
    resets: 0,
    fresh: 0,
    retriggers: 0,
    steals: 0,
    kept: 0,
    allHeld: 0,
    mostVoices: 0,
    attack: 0,
    sustain: 0,
    release: 0,
    struckFm: 0,
    struckVa: 0,
    modeChanges: 0,
    modeChangesSounding: 0,
    bothSounding: 0,
    waveSwaps: 0,
    still: 0,
  };
  return cover[group];
}

/** Run `scenario` on the TypeScript synth and write it out with what it rendered. */
function render(group: string, name: string, scenario: Scenario): Float32Array {
  // What is replayed is what the file says, not what it was built from (-0 is 0 in JSON).
  const sc = JSON.parse(JSON.stringify(scenario)) as Scenario;
  const c = coverOf(group);
  const s = new ChordSynth(sc.sampleRate);
  const inside = s as unknown as Inside;
  const engines = inside.engines;
  const analog = engines[CHORD_MODE_ANALOG];
  let total = 0;
  for (const o of sc.ops) if (o.op === 'process') total += o.n;
  // Filled with something that is not silence: process has to overwrite it.
  const out = new Float32Array(total).fill(7);
  const voices: number[] = [];
  let pos = 0;
  for (const o of sc.ops) {
    switch (o.op) {
      case 'param': {
        const mode = inside.mode;
        s.setParam(o.name as ChordSynthParam, dec(o.value));
        c.params++;
        if (inside.mode !== mode) {
          c.modeChanges++;
          if (s.activeVoices > 0) c.modeChangesSounding++;
        }
        break;
      }
      case 'noteOn': {
        // The engine of the mode that is on is the one that strikes.
        const st = engines[inside.mode];
        const stage = Array.from(st.stage);
        const held = Array.from(st.held);
        const note = Array.from(st.note);
        const hz0 = st.hz[0];
        const tied = o.legato && held.some((h) => h === 1);
        s.noteOn(o.notes.map(dec), o.count, o.accent, o.legato);
        c.noteOns++;
        if (held.every((h) => h === 1) && st.hz[0] !== hz0) c.allHeld++;
        for (let v = 0; v < CHORD_VOICES; v++) {
          if (!st.held[v]) continue;
          if (held[v] && tied) c.kept++;
          else if (stage[v] === 0) c.fresh++;
          else if (note[v] === st.note[v]) c.retriggers++;
          else c.steals++;
        }
        if (st === analog) {
          c.struckVa++;
          for (let v = 0; v < CHORD_VOICES; v++) {
            if (analog.held[v] && analog.incC[v] === 0 && THREE.includes(analog.voiceWave[v])) c.still++;
          }
        } else c.struckFm++;
        break;
      }
      case 'noteOff':
        s.noteOff();
        c.noteOffs++;
        break;
      case 'process': {
        c.processCalls++;
        if (o.n === 0) c.emptyProcessCalls++;
        if (engines.some((e) => e.stage.includes(1))) c.attack++;
        if (engines.some((e) => e.stage.includes(2))) c.sustain++;
        if (engines.some((e) => e.stage.includes(3))) c.release++;
        if (engines.every((e) => e.stage.some((x) => x !== 0))) c.bothSounding++;
        const waves = Array.from(analog.voiceWave);
        s.process(out, pos, pos + o.n);
        pos += o.n;
        for (let v = 0; v < CHORD_VOICES; v++) if (analog.voiceWave[v] !== waves[v]) c.waveSwaps++;
        break;
      }
      case 'reset':
        s.reset();
        c.resets++;
        break;
    }
    c.mostVoices = Math.max(c.mostVoices, s.activeVoices);
    for (const e of engines) {
      for (let v = 0; v < CHORD_VOICES; v++) voices.push(e.stage[v] + 4 * e.held[v] + 8 * (e.note[v] + 1));
    }
  }
  c.scenarios++;
  c.samples += total;
  for (let i = 0; i < total; i++) {
    if (!Number.isFinite(out[i]) || out[i] === 7) throw new Error(`${name}: sample ${i} is ${out[i]}`);
  }
  writeJson(name, sc);
  writeF32(name, out);
  writeF32(`${name}_voices`, voices);
  (groups[group] ??= []).push(name);
  return out;
}

function rms(x: Float32Array, from = 0, to = x.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

function peak(x: Float32Array, from = 0, to = x.length): number {
  let top = 0;
  for (let i = from; i < to; i++) top = Math.max(top, Math.abs(x[i]));
  return top;
}

// --- scenarios -------------------------------------------------------------------------------

/**
 * The synth as it is built, played the way the sequencer plays it; the last chord rings out.
 * `mode` is set first when it is not the one the synth is built with.
 */
function defaultUse(sampleRate: number, mode = CHORD_MODE_FM): Scenario {
  const s = new Script(sampleRate);
  if (mode !== CHORD_MODE_FM) s.param('mode', mode);
  s.until(0.02);
  s.on([57, 60, 64, 67]).until(0.4);
  s.off().until(0.5);
  // A and C still ring: they are struck again on their voices. Accented.
  s.on([53, 57, 60, 65], true).until(0.9);
  // The next chord without a gate off in between.
  s.on([55, 59, 62, 65]).until(1.3);
  // Tied: three notes stay, one is let go, one is struck.
  s.on([55, 59, 62, 67], false, true).until(1.7);
  s.off().until(1.75);
  s.on([60]).until(2.0);
  s.on([48, 55, 60, 64], true).until(2.5);
  s.off().until(4.2);
  return s.scenario();
}

/**
 * One position of the selector (an FM ratio, an analog wave), a switch to another under a held
 * chord, back while striking, and one in the release.
 */
function ratioSwitch(i: number, sampleRate: number, mode = CHORD_MODE_FM): Scenario {
  const n = CHORD_RATIOS.length;
  const s = new Script(sampleRate);
  if (mode !== CHORD_MODE_FM) s.param('mode', mode);
  s.param('ratio', i).param('fm', 0.8).param('decay', 0.7);
  // From low to high: key scaling at one end, the band limit at the other.
  s.on([45, 57, 64, 84]).until(0.35);
  s.param('ratio', (i + 3) % n).until(0.6);
  s.on([45, 57, 66, 96], true, true).until(0.8);
  s.param('ratio', i).until(0.81);
  s.on([50, 62, 69, 108]).until(1.1);
  s.off().param('ratio', (i + 5) % n).until(1.6);
  return s.scenario();
}

interface Dice {
  rnd: () => number;
  int: (lo: number, hi: number) => number;
  pick: <T>(xs: readonly T[]) => T;
}

function dice(seed: number): Dice {
  const rnd = scenarioRng(seed);
  return {
    rnd,
    int: (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1)),
    pick: (xs) => xs[Math.floor(rnd() * xs.length)],
  };
}

const KNOBS = ['fm', 'decay', 'attack', 'release', 'detune', 'accent'] as const;

/** A knob value: mostly in range, now and then exactly at an end, outside, or not a number at all. */
function knob(d: Dice): number {
  const r = d.rnd();
  if (r < 0.08) return 0;
  if (r < 0.16) return 1;
  if (r < 0.23) return d.pick([-0.5, -3, 1.0001, 1.7, 5, 1e9]);
  if (r < 0.26) return d.pick([NaN, Infinity, -Infinity]);
  return q(d.rnd());
}

/** A value for `ratio`: mostly one of the indexes, else in between two, off either end, or not a number. */
function ratioValue(d: Dice): number {
  const r = d.rnd();
  if (r < 0.75) return d.int(0, CHORD_RATIOS.length - 1);
  if (r < 0.85) return q(d.rnd() * 8 - 0.5);
  if (r < 0.95) return d.pick([-1, -0.4, 2.5, 3.4999, 7.5, 8, 99]);
  return d.pick([NaN, Infinity, -Infinity]);
}

/** A value for `mode`: mostly one of the two, else in between, off either end, or not a number. */
function modeValue(d: Dice): number {
  const r = d.rnd();
  if (r < 0.7) return d.int(0, CHORD_MODES.length - 1);
  if (r < 0.8) return q(d.rnd() * 2 - 0.5);
  if (r < 0.94) return d.pick([-1, -0.4, 0.4, 0.5, 1.4, 1.5, 2, 7, 1e9]);
  return d.pick([NaN, Infinity, -Infinity]);
}

const PARAMS = ['ratio', 'ratio', 'fm', 'fm', 'decay', 'attack', 'release', 'detune', 'detune', 'accent'];
const PARAMS_AND_MODE = [...PARAMS, 'mode', 'mode', 'mode', 'mode'];

function randomParam(s: Script, d: Dice, withMode = false): void {
  if (d.rnd() < 0.06) {
    s.param(d.pick(['nonsense', 'cutoff', '', 'Ratio']), knob(d));
    return;
  }
  const name = d.pick(withMode ? PARAMS_AND_MODE : PARAMS);
  s.param(name, name === 'ratio' ? ratioValue(d) : name === 'mode' ? modeValue(d) : knob(d));
}

/**
 * Random knobs, chords, ties, gate offs and resets at random times, rendered in calls of random
 * sizes. `mode` is set first when it is not the one the synth is built with. `withMode`: the mode
 * is one of the knobs, and it is set now and then right before a chord is struck, so that chords
 * of one engine ring out under those of the other.
 */
function fuzz(seed: number, sampleRate: number, k: number, mode = CHORD_MODE_FM, withMode = false): Scenario {
  const d = dice(seed);
  const { rnd, int, pick } = d;
  const s = new Script(sampleRate);
  const total = Math.round((1 + 2 * rnd()) * sampleRate);

  if (mode !== CHORD_MODE_FM) s.param('mode', mode);
  // Every position of the selector (ratio or wave) is the first one of some scenario.
  s.param('ratio', k % CHORD_RATIOS.length);
  for (const name of KNOBS) if (rnd() < 0.8) s.param(name, knob(d));
  // Half of them with times short enough for notes to get to full level and to silence.
  if (rnd() < 0.5) s.param('attack', q(rnd() * 0.4)).param('release', q(rnd() * 0.5));

  // A few roots, so that chords in a row share notes: ties, and voices taken up again.
  const roots = [int(36, 72), int(36, 72), int(36, 72)];
  const chord = (): number[] => {
    const r = rnd();
    let notes: number[];
    if (r < 0.7) {
      const type = pick(CHORD_TYPES).notes;
      const root = pick(roots);
      notes = type.slice(0, int(1, type.length)).map((n) => root + n);
    } else if (r < 0.92) {
      // Anywhere on the keyboard, now and then the same note twice.
      notes = [];
      const n = int(1, 4);
      for (let i = 0; i < n; i++) notes.push(i > 0 && rnd() < 0.15 ? notes[i - 1] : int(0, 127));
    } else {
      // More than a chord has.
      notes = [];
      for (let i = 0; i < 6; i++) notes.push(pick(roots) + int(0, 14));
    }
    if (rnd() < 0.05) notes[int(0, notes.length - 1)] = pick([-1, 128, 200, 64.5, NaN]);
    return notes;
  };
  const strike = (): void => {
    if (withMode && rnd() < 0.4) s.param('mode', modeValue(d));
    const notes = chord();
    const count = rnd() < 0.9 ? notes.length : pick([0, notes.length - 1, notes.length + 3, 99]);
    s.on(notes, rnd() < 0.3, rnd() < 0.35, count);
  };

  const resetAt = k % 3 === 0 ? Math.round((0.3 + 0.4 * rnd()) * total) : -1;
  let wasReset = false;
  while (s.pos < total) {
    if (resetAt >= 0 && !wasReset && s.pos >= resetAt) {
      // A reset while a chord sounds, and now and then the next chord right after it.
      wasReset = true;
      strike();
      s.ragged(Math.min(int(100, 3000), total - s.pos), rnd);
      s.reset();
      if (rnd() < 0.5) strike();
    } else {
      const r = rnd();
      if (r < 0.42) strike();
      else if (r < 0.57) s.off();
      else if (r < 0.93) randomParam(s, d, withMode);
      else if (r < 0.95) s.reset();
      // Else nothing happens here: only a cut in the render.
    }
    const g = rnd();
    let gap: number;
    if (g < 0.15) gap = 0;
    else if (g < 0.6) gap = int(1, Math.round(0.03 * sampleRate));
    else if (g < 0.92) gap = int(1, Math.round(0.2 * sampleRate));
    else gap = int(1, Math.round(0.6 * sampleRate));
    s.ragged(Math.min(gap, total - s.pos), rnd);
  }
  return s.scenario();
}

/**
 * Chords in quick succession with a release far longer than the gaps, from more notes than there
 * are voices: every strike has to find the voice that still rings with its note or take over the
 * quietest one.
 */
function steal(seed: number, sampleRate: number, mode = CHORD_MODE_FM): Scenario {
  const d = dice(seed);
  const { rnd, int, pick } = d;
  const s = new Script(sampleRate);
  if (mode !== CHORD_MODE_FM) s.param('mode', mode);
  s.param('release', q(0.75 + 0.25 * rnd()));
  s.param('attack', q(rnd() * 0.5));
  s.param('fm', q(rnd()));
  s.param('ratio', int(0, CHORD_RATIOS.length - 1));
  s.param('detune', q(rnd()));
  s.param('accent', q(rnd()));
  const pool: number[] = [];
  while (pool.length < 11) {
    const note = int(36, 84);
    if (!pool.includes(note)) pool.push(note);
  }
  const total = 2 * sampleRate;
  while (s.pos < total) {
    const notes: number[] = [];
    const n = int(1, 4);
    while (notes.length < n) {
      const note = pick(pool);
      if (!notes.includes(note) || rnd() < 0.1) notes.push(note);
    }
    s.on(notes, rnd() < 0.4, rnd() < 0.3);
    s.ragged(Math.min(int(1, Math.round(0.06 * sampleRate)), total - s.pos), rnd);
    if (rnd() < 0.6) {
      s.off();
      s.ragged(Math.min(int(0, Math.round(0.04 * sampleRate)), total - s.pos), rnd);
    }
    if (rnd() < 0.15) s.param(pick(['attack', 'release', 'accent', 'detune']), q(rnd()));
    if (rnd() < 0.05) s.param('ratio', int(0, CHORD_RATIOS.length - 1));
  }
  return s.scenario();
}

/**
 * Every knob with every kind of value it should not get, and chords that are not chords.
 * `withMode`: it starts in analog mode, and the mode is one of the knobs, the last (-5 is FM, 99
 * and 0.5 are analog).
 */
function junkValues(sampleRate: number, withMode = false): Scenario {
  const s = new Script(sampleRate);
  const values = [NaN, Infinity, -Infinity, -5, 99, 0.5];
  const names = ['ratio', 'fm', 'decay', 'attack', 'release', 'detune', 'accent', 'nonsense'];
  if (withMode) {
    s.param('mode', CHORD_MODE_ANALOG);
    names.push('mode');
  }
  let k = 0;
  for (const value of values) {
    for (const name of names) {
      s.param(name, value);
      s.on(k % 5 === 0 ? [60, 64, 67] : [NaN, -3, 200, 64.5], k % 2 === 0, k % 3 === 0, [4, 0, 99, 2, 1][k % 5]);
      if (k % 4 === 3) s.off();
      s.process(256);
      k++;
    }
  }
  s.off().until(s.pos / sampleRate + 0.5);
  return s.scenario();
}

/**
 * Notes between the keys. The synth knows a voice's note as a whole number, so such a note is
 * never the one a voice "still rings with" and never one a tie keeps, and two of them next to a
 * whole one fill up the voices: tied chords of them end up with all eight held and the next note
 * on voice 0.
 */
function betweenTheKeys(sampleRate: number, mode = CHORD_MODE_FM): Scenario {
  const s = new Script(sampleRate);
  if (mode !== CHORD_MODE_FM) s.param('mode', mode);
  const cluster = [64, 64.2, 64.4, 64.6];
  s.param('attack', 0.3).param('release', 0.6);
  s.on(cluster).until(0.1);
  s.on(cluster, false, true).until(0.2);
  s.on(cluster, true, true).until(0.3);
  s.on(cluster, false, true).until(0.4);
  s.on([64, 71.5], false, true).until(0.5);
  s.on([71.5, 64], false, true).until(0.6);
  s.on([64.5, 64]).until(0.7);
  s.on([64, 64.5]).until(0.8);
  s.on([64], false, true).until(0.9);
  s.off().until(1.0);
  s.on([64.5, 71.5, 0, 127]).until(1.1);
  s.off().until(1.6);
  return s.scenario();
}

/**
 * Random playing as in `fuzz`, with chords that are mostly not what a chord should be.
 * `withMode`: it starts in analog mode, and the mode is one of the knobs.
 */
function junkChords(seed: number, sampleRate: number, withMode = false): Scenario {
  const d = dice(seed);
  const { rnd, int, pick } = d;
  const s = new Script(sampleRate);
  if (withMode) s.param('mode', CHORD_MODE_ANALOG);
  const total = Math.round(1.5 * sampleRate);
  for (const name of KNOBS) if (rnd() < 0.5) s.param(name, knob(d));
  const root = int(40, 70);
  while (s.pos < total) {
    const r = rnd();
    if (r < 0.6) {
      const notes: number[] = [];
      const n = int(0, 6);
      for (let i = 0; i < n; i++) {
        const kind = rnd();
        if (kind < 0.45) notes.push(root + int(0, 7));
        else if (kind < 0.75) notes.push(root + int(0, 7) + pick([0.5, 0.25, 0.75]));
        else notes.push(pick([NaN, Infinity, -Infinity, -1, -0.5, 127, 127.5, 128, 1000, 0, 0.5]));
      }
      s.on(notes, rnd() < 0.3, rnd() < 0.6, int(0, 7));
    } else if (r < 0.7) s.off();
    else if (r < 0.95) randomParam(s, d, withMode);
    else s.reset();
    s.ragged(Math.min(int(0, Math.round(0.08 * sampleRate)), total - s.pos), rnd);
  }
  return s.scenario();
}

/**
 * From one mode to the other the way a player would: a chord held in one mode while the other is
 * chosen, the next chord in the new mode with the tail of the old one under it, a tie across the
 * two, the selector moved under a held chord, a quick return; the last chord rings out.
 */
function modeSwitch(sampleRate: number): Scenario {
  const s = new Script(sampleRate);
  s.until(0.02);
  s.on([57, 60, 64, 67]).until(0.3);
  // The chord that is held goes on in FM.
  s.param('mode', CHORD_MODE_ANALOG).until(0.4);
  // The first analog chord, accented; the FM one is let go and rings out under it.
  s.on([53, 57, 60, 65], true).until(0.8);
  s.param('mode', CHORD_MODE_FM).until(0.85);
  // Tied to a chord of the other engine: nothing is kept, every note is struck.
  s.on([53, 57, 62, 65], false, true).until(1.2);
  s.off().until(1.25);
  s.param('mode', CHORD_MODE_ANALOG);
  s.on([48, 55, 60, 64]).until(1.6);
  // The wave under a held analog chord, then the ratio and the mode at once.
  s.param('ratio', (CHORD_WAVES as readonly string[]).indexOf('PWM')).until(1.75);
  s.param('mode', CHORD_MODE_FM).param('ratio', 2);
  s.on([48, 55, 60, 64], true).until(2.1);
  // Back before the analog chord has rung out: its voices are taken up again.
  s.param('mode', CHORD_MODE_ANALOG).on([48, 55, 60, 67]).until(2.3);
  s.param('mode', CHORD_MODE_FM).on([60, 64, 67], false, true).until(2.6);
  s.off().until(4.4);
  return s.scenario();
}

/**
 * The analog engine at the ends of the keyboard, every wave: the lowest notes read the fullest
 * tables, the highest have a harmonic or two, and a third oscillator above them has none and
 * stands still. Then the filter at both ends of its range, and the detune moved under notes
 * that ring (their oscillators change tables).
 */
function analogRange(sampleRate: number): Scenario {
  const s = new Script(sampleRate);
  s.param('mode', CHORD_MODE_ANALOG).param('fm', 1).param('attack', 0).param('release', 0.2);
  let t = 0;
  for (let w = 0; w < CHORD_WAVES.length; w++) {
    s.param('ratio', w);
    s.on([0, 12, 120, 127], w % 2 === 1).until((t += 0.07));
    s.on([1, 123, 125, 126], false, w % 3 === 0).until((t += 0.07));
    s.off().until((t += 0.04));
  }
  for (const cutoff of [0, 1, 0.5]) {
    s.param('fm', cutoff).param('accent', 1);
    s.on([0, 36, 96, 127], true).until((t += 0.1));
    s.param('detune', 1).until((t += 0.05));
    s.on([0, 36, 96, 127], false, true).until((t += 0.05));
    s.param('detune', 0).param('fm', 1 - cutoff).until((t += 0.1));
    s.off().param('detune', 0.3).until((t += 0.1));
  }
  s.until(t + 0.6);
  return s.scenario();
}

// --- the references --------------------------------------------------------------------------

describe('chord synth parity references', () => {
  it('default use', () => {
    for (const [sampleRate, tag] of [[48000, '48k'], [44100, '44k'], [96000, '96k']] as const) {
      const out = render('default', `chord_default_${tag}`, defaultUse(sampleRate));
      expect(peak(out)).toBeGreaterThan(0.3);
      // It has rung out: the end is exactly silent.
      expect(peak(out, out.length - Math.round(0.2 * sampleRate))).toBe(0);
    }
    expect(cover.default.retriggers).toBeGreaterThan(0);
    expect(cover.default.kept).toBeGreaterThan(0);
  });

  it('every ratio, and from each to another while notes sound', () => {
    for (let i = 0; i < CHORD_RATIOS.length; i++) {
      const out = render('ratio', `chord_ratio_${i}`, ratioSwitch(i, i % 2 === 0 ? 48000 : 44100));
      expect(rms(out)).toBeGreaterThan(0.05);
    }
  });

  it('randomized scenarios', () => {
    const count = 24;
    let sounding = 0;
    for (let k = 0; k < count; k++) {
      const sampleRate = k === 5 || k === 14 ? 96000 : k % 2 === 0 ? 48000 : 44100;
      const out = render('fuzz', `chord_fuzz_${k}`, fuzz(0xc0de + 7919 * k, sampleRate, k));
      expect(out.length).toBeGreaterThanOrEqual(sampleRate);
      if (rms(out) > 0.02) sounding++;
    }
    expect(sounding).toBeGreaterThanOrEqual(20);
    const c = cover.fuzz;
    expect(c.resets).toBeGreaterThanOrEqual(8);
    expect(c.emptyProcessCalls).toBeGreaterThan(0);
    for (const n of [c.fresh, c.retriggers, c.steals, c.kept, c.attack, c.sustain, c.release]) {
      expect(n).toBeGreaterThan(0);
    }
  });

  it('voice stealing', () => {
    for (let k = 0; k < 6; k++) {
      const out = render('steal', `chord_steal_${k}`, steal(0x57ea1 + 104729 * k, k % 2 === 0 ? 48000 : 44100));
      expect(rms(out)).toBeGreaterThan(0.05);
    }
    const c = cover.steal;
    expect(c.mostVoices).toBe(CHORD_VOICES);
    expect(c.steals).toBeGreaterThan(100);
    expect(c.retriggers).toBeGreaterThan(100);
  });

  it('junk: values and chords the synth should never get', () => {
    render('junk', 'chord_junk_values_48k', junkValues(48000));
    render('junk', 'chord_junk_values_44k', junkValues(44100));
    render('junk', 'chord_junk_between_48k', betweenTheKeys(48000));
    expect(cover.junk.allHeld).toBeGreaterThan(0);
    render('junk', 'chord_junk_between_44k', betweenTheKeys(44100));
    for (let k = 0; k < 4; k++) {
      render('junk', `chord_junk_chords_${k}`, junkChords(0xbad + 31337 * k, k % 2 === 0 ? 48000 : 44100));
    }
  });

  it('none of the above ever left FM', () => {
    for (const group of ['default', 'ratio', 'fuzz', 'steal', 'junk']) {
      expect(cover[group].struckFm, group).toBeGreaterThan(0);
      expect(cover[group].struckVa, group).toBe(0);
      expect(cover[group].modeChanges, group).toBe(0);
    }
  });

  it('analog: default use', () => {
    for (const [sampleRate, tag] of [[48000, '48k'], [44100, '44k'], [96000, '96k']] as const) {
      const out = render('va_default', `chord_va_default_${tag}`, defaultUse(sampleRate, CHORD_MODE_ANALOG));
      expect(peak(out)).toBeGreaterThan(0.3);
      // It has rung out: the end is exactly silent.
      expect(peak(out, out.length - Math.round(0.2 * sampleRate))).toBe(0);
    }
    const c = cover.va_default;
    expect(c.struckFm).toBe(0);
    expect(c.retriggers).toBeGreaterThan(0);
    expect(c.kept).toBeGreaterThan(0);
  });

  it('analog: every wave, and from each to another while notes sound', () => {
    for (let i = 0; i < CHORD_WAVES.length; i++) {
      const scenario = ratioSwitch(i, i % 2 === 0 ? 48000 : 44100, CHORD_MODE_ANALOG);
      const swaps = cover.va_wave?.waveSwaps ?? 0;
      const out = render('va_wave', `chord_va_wave_${i}`, scenario);
      expect(rms(out)).toBeGreaterThan(0.05);
      // Voices went over to the other wave while they sounded.
      expect(cover.va_wave.waveSwaps - swaps).toBeGreaterThanOrEqual(4);
    }
    expect(cover.va_wave.struckFm).toBe(0);
  });

  it('from one mode to the other in ordinary use', () => {
    for (const [sampleRate, tag] of [[48000, '48k'], [44100, '44k'], [96000, '96k']] as const) {
      const out = render('switch', `chord_switch_${tag}`, modeSwitch(sampleRate));
      expect(peak(out)).toBeGreaterThan(0.3);
      expect(peak(out, out.length - Math.round(0.2 * sampleRate))).toBe(0);
    }
    const c = cover.switch;
    expect(c.modeChangesSounding).toBeGreaterThanOrEqual(3 * 4);
    expect(c.bothSounding).toBeGreaterThan(0);
    expect(c.struckFm).toBeGreaterThan(0);
    expect(c.struckVa).toBeGreaterThan(0);
    expect(c.retriggers).toBeGreaterThan(0);
  });

  it('randomized scenarios with the mode among the knobs', () => {
    const count = 24;
    let sounding = 0;
    for (let k = 0; k < count; k++) {
      const sampleRate = k === 3 || k === 12 || k === 21 ? 96000 : k % 2 === 0 ? 48000 : 44100;
      // Every ratio is the first of one that starts in FM, every wave of one that starts in analog.
      const mode = Math.floor(k / CHORD_RATIOS.length) % CHORD_MODES.length;
      const out = render('mode', `chord_mode_${k}`, fuzz(0x30de + 7919 * k, sampleRate, k, mode, true));
      expect(out.length).toBeGreaterThanOrEqual(sampleRate);
      if (rms(out) > 0.02) sounding++;
    }
    expect(sounding).toBeGreaterThanOrEqual(20);
    const c = cover.mode;
    expect(c.resets).toBeGreaterThanOrEqual(8);
    expect(c.emptyProcessCalls).toBeGreaterThan(0);
    expect(c.modeChangesSounding).toBeGreaterThanOrEqual(80);
    expect(c.bothSounding).toBeGreaterThan(1000);
    expect(c.struckFm).toBeGreaterThan(100);
    expect(c.struckVa).toBeGreaterThan(100);
    for (const n of [c.fresh, c.retriggers, c.steals, c.kept, c.attack, c.sustain, c.release, c.waveSwaps]) {
      expect(n).toBeGreaterThan(0);
    }
  });

  it('analog: randomized scenarios', () => {
    const count = 24;
    let sounding = 0;
    for (let k = 0; k < count; k++) {
      const sampleRate = k === 7 || k === 16 ? 96000 : k % 2 === 0 ? 48000 : 44100;
      const out = render('va_fuzz', `chord_va_fuzz_${k}`, fuzz(0xa7a106 + 7919 * k, sampleRate, k, CHORD_MODE_ANALOG));
      expect(out.length).toBeGreaterThanOrEqual(sampleRate);
      if (rms(out) > 0.02) sounding++;
    }
    expect(sounding).toBeGreaterThanOrEqual(20);
    const c = cover.va_fuzz;
    expect(c.struckFm).toBe(0);
    expect(c.resets).toBeGreaterThanOrEqual(8);
    expect(c.emptyProcessCalls).toBeGreaterThan(0);
    for (const n of [c.fresh, c.retriggers, c.steals, c.kept, c.attack, c.sustain, c.release, c.waveSwaps]) {
      expect(n).toBeGreaterThan(0);
    }
  });

  it('analog: voice stealing', () => {
    for (let k = 0; k < 6; k++) {
      const sampleRate = k % 2 === 0 ? 48000 : 44100;
      const scenario = steal(0xa57ea1 + 104729 * k, sampleRate, CHORD_MODE_ANALOG);
      const out = render('va_steal', `chord_va_steal_${k}`, scenario);
      expect(rms(out)).toBeGreaterThan(0.05);
    }
    const c = cover.va_steal;
    expect(c.struckFm).toBe(0);
    expect(c.mostVoices).toBe(CHORD_VOICES);
    expect(c.steals).toBeGreaterThan(100);
    expect(c.retriggers).toBeGreaterThan(100);
  });

  it('analog: junk, and the ends of the keyboard', () => {
    render('va_junk', 'chord_va_junk_values_48k', junkValues(48000, true));
    render('va_junk', 'chord_va_junk_values_44k', junkValues(44100, true));
    render('va_junk', 'chord_va_junk_between_48k', betweenTheKeys(48000, CHORD_MODE_ANALOG));
    expect(cover.va_junk.allHeld).toBeGreaterThan(0);
    render('va_junk', 'chord_va_junk_between_44k', betweenTheKeys(44100, CHORD_MODE_ANALOG));
    for (let k = 0; k < 4; k++) {
      const sampleRate = k % 2 === 0 ? 48000 : 44100;
      render('va_junk', `chord_va_junk_chords_${k}`, junkChords(0xa0bad + 31337 * k, sampleRate, true));
    }
    expect(cover.va_junk.struckFm).toBeGreaterThan(0);
    expect(cover.va_junk.struckVa).toBeGreaterThan(0);
    for (const [sampleRate, tag] of [[48000, '48k'], [44100, '44k'], [96000, '96k']] as const) {
      const still = cover.va_junk.still;
      const out = render('va_junk', `chord_va_range_${tag}`, analogRange(sampleRate));
      expect(rms(out)).toBeGreaterThan(0.02);
      // At 96 kHz there is room for an octave above the highest note; below that there is not.
      if (sampleRate < 96000) expect(cover.va_junk.still - still).toBeGreaterThan(0);
    }
  });

  it('the sawtooth tables', () => {
    // Every table there is, in the order of their numbers of harmonics, and which of them (or
    // silence: -1) the engine gets for a number of harmonics: every whole number up to the most
    // and a few past it, in between, and not a number.
    const distinct: Float32Array[] = [];
    for (let h = 1; h <= SAW_MAX_HARMONICS; h++) if (!distinct.includes(sawTable(h))) distinct.push(sawTable(h));
    const asked: number[] = [];
    for (let h = 0; h <= SAW_MAX_HARMONICS + 8; h++) asked.push(h);
    asked.push(0.5, 0.999999, 1.5, 16.99, 17.01, 18.5, 487.9, 511.999, 512.5, 5283, 1e9, 1e300);
    asked.push(-1, -0.5, NaN, Infinity, -Infinity);
    const all = new Float32Array(distinct.length * (SAW_SIZE + 2));
    distinct.forEach((table, t) => {
      expect(table.length).toBe(SAW_SIZE + 2);
      all.set(table, t * (SAW_SIZE + 2));
    });
    writeF32('chord_saw_tables', all);
    writeJson('chord_saw', {
      size: SAW_SIZE,
      maxHarmonics: SAW_MAX_HARMONICS,
      harmonics: distinct.map((_, t) => sawHarmonics(asked.find((h) => sawTable(h) === distinct[t])!)),
      asked: asked.map(enc),
      table: asked.map((h) => distinct.indexOf(sawTable(h))),
    });
    expect(distinct.length).toBeGreaterThan(40);
  });

  it('what Math.sin, Math.pow, Math.log2 and Math.tan give', () => {
    // What the synth gets from them, computed the way it computes it, bit for bit: the sine table,
    // the frequency of every note with its key scaling (FM) and its key tracking (analog), and
    // the analog filter's coefficient over the range of its cutoff. The Rust test prints how many
    // of its own are a unit in the last place off, which is what the few samples that are not
    // bit-identical come from.
    const bits = (x: Float64Array): string[] => Array.from(new BigUint64Array(x.buffer), (b) => b.toString(16));
    const sine = new Float64Array(2048 + 2);
    for (let i = 0; i < sine.length; i++) sine[i] = Math.sin((Math.PI * 2 * i) / 2048);
    const hz = new Float64Array(128);
    const key = new Float64Array(128);
    const track = new Float64Array(128);
    for (let note = 0; note < 128; note++) {
      hz[note] = midiToHz(note);
      key[note] = Math.pow(261.63 / hz[note], 0.3);
      track[note] = 0.5 * Math.log2(hz[note] / 261.63);
    }
    // The cutoff in steps of 1/32 octave from 16 Hz to 32 kHz, at each sample rate.
    const octaves = 11 * 32 + 1;
    const coef: Record<string, string[]> = {};
    for (const sampleRate of [44100, 48000, 96000]) {
      const g = new Float64Array(octaves);
      for (let j = 0; j < octaves; j++) {
        let f = Math.pow(2, 4 + j / 32);
        if (!(f > 20)) f = 20;
        else if (f > Math.min(20000, 0.45 * sampleRate)) f = Math.min(20000, 0.45 * sampleRate);
        const t = Math.tan((Math.PI * f) / sampleRate);
        g[j] = t / (1 + t);
      }
      coef[sampleRate] = bits(g);
    }
    const cutoff = new Float64Array(65);
    for (let j = 0; j < cutoff.length; j++) cutoff[j] = chordCutoffHzFor(j / 64);
    const math = { sine: bits(sine), hz: bits(hz), key: bits(key), track: bits(track), coef, cutoff: bits(cutoff) };
    writeJson('chord_math', math);
  });

  afterAll(() => {
    const constants = {
      ratios: CHORD_RATIOS,
      waves: CHORD_WAVES,
      modes: CHORD_MODES.map((mode) => mode.name),
      modeFm: CHORD_MODE_FM,
      modeAnalog: CHORD_MODE_ANALOG,
      maxChordNotes: MAX_CHORD_NOTES,
      voices: CHORD_VOICES,
    };
    writeJson('chord_index', { ...constants, groups, cover });
    for (const [group, c] of Object.entries(cover)) console.log(`chord ${group}: ${JSON.stringify(c)}`);
  });
});
