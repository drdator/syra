/**
 * Scenarios for the dynamics half of the effects (Cargo feature `fx_dyn`): the half-band filters,
 * Distortion, Compressor and Limiter. Replayed by rust/tests/fx_dyn.rs. See rust/TESTING.md.
 *
 *   npx vitest run --config rust/scenarios/vitest.config.ts fx_dyn.gen
 *
 * Files written to rust/scenarios/out (all prefixed `fx_dyn_`):
 *   <group>.json              the scenario names of a group, in order
 *   <scenario>.json           { unit, sampleRate, channels, length, inputs, state, ops }
 *   in_* / fuzz_in_*          input signals (f32), shared between scenarios
 *   halfband.json, hb_*_in    the half-band filters on their own: the cases and their input (f64)
 *   helpers.json, fn_*_in     the pure helper functions on their own: the list and their arguments (f64)
 *
 * A scenario is a list of operations that the test replays on the unit: the buffer starts as the
 * input signal (cut or zero-padded to `length`), `process` / `processStereo` run the unit in
 * place over the next `n` samples, `param` sets a parameter, `reset` resets the unit. Parameter
 * values travel as the hex bits of the double (`bits`), so NaN, infinities, -0 and every last
 * digit arrive unchanged; `value` is only there for reading.
 */
import { describe, expect, test } from 'vitest';
import { Rng, scenarioRng, writeF32, writeF64, writeJson } from './write';

const P = 'fx_dyn_';
const TWO_PI = 2 * Math.PI;

type Rnd = () => number;

type Op =
  | { op: 'param'; name: string; value: number | null; bits: string }
  | { op: 'process'; n: number }
  | { op: 'processStereo'; n: number }
  | { op: 'reset' };

interface Scenario {
  unit: 'distortion' | 'compressor' | 'limiter';
  sampleRate: number;
  channels: 1 | 2;
  /** Samples per channel. */
  length: number;
  /** Name of each channel's input signal; null = silence. */
  inputs: (string | null)[];
  /** Which of the unit's internal numbers the test checks beside the output, and when. */
  state: { every: number; coefs: number; fields: string[] };
  ops: Op[];
}

// ---------------------------------------------------------------------------------------------
// writers

const bitsView = new DataView(new ArrayBuffer(8));

/** The 64 bits of a double as 16 hex digits. */
function bits(x: number): string {
  bitsView.setFloat64(0, x);
  return bitsView.getBigUint64(0).toString(16).padStart(16, '0');
}

function param(name: string, value: number): Op {
  return { op: 'param', name, value: Number.isFinite(value) ? value : null, bits: bits(value) };
}

/** Input signals by name (written once, used by any number of scenarios). */
const signals = new Map<string, Float32Array>();

function signal(name: string, data: Float32Array): string {
  if (!signals.has(name)) {
    signals.set(name, data);
    writeF32(name, data);
  }
  return name;
}

/** Check that a scenario is one the test can replay, and write it. */
function emit(name: string, sc: Scenario): void {
  for (const input of sc.inputs) if (input != null && !signals.has(input)) throw new Error(`${name}: no input signal ${input}`);
  let pos = 0;
  for (const op of sc.ops) {
    switch (op.op) {
      case 'param':
        if (sc.unit === 'limiter') throw new Error(`${name}: the limiter has no parameters`);
        break;
      case 'reset':
        break;
      case 'process':
        if (sc.unit === 'limiter') throw new Error(`${name}: the limiter has no mono process`);
        pos += op.n;
        break;
      case 'processStereo':
        if (sc.unit === 'distortion') throw new Error(`${name}: the distortion has no stereo process`);
        if (sc.channels !== 2) throw new Error(`${name}: processStereo needs two channels`);
        pos += op.n;
        break;
    }
  }
  expect(pos, `${name}: the operations must cover the whole buffer`).toBe(sc.length);
  writeJson(name, sc);
}

/**
 * The units' internal numbers (doubles), checked as well as the output: an f32 output hides
 * differences in the last places of the state behind it. `fields` name them in camelCase (the
 * test reads the unit's fields of the same names in snake_case), the first `coefs` of them the
 * coefficients (built with exp / pow / sin), the rest the running state. A snapshot is taken
 * after every `param` and `reset`, after every `every`-th operation, and after the last one.
 */
const STATE: Record<Scenario['unit'], Scenario['state']> = {
  distortion: {
    every: 8,
    coefs: 7,
    fields: ['smooth', 'dcR', 'driveT', 'makeupT', 'foldT', 'foldDivT', 'shape', 'drive', 'makeup', 'shapeS', 'fold', 'foldDiv', 'dcX', 'dcY'],
  },
  compressor: { every: 8, coefs: 6, fields: ['atk', 'rel', 'psmooth', 'thrT', 'slopeT', 'makeupT', 'thr', 'slope', 'makeup', 'gr', 'lastGain'] },
  limiter: { every: 8, coefs: 1, fields: ['relCoef', 'r', 'sum', 'n', 'qHead', 'qLen', 'bpos', 'dpos'] },
};

/** A scenario for `unit` over `inputs` (one per channel). */
function scenario(unit: Scenario['unit'], sampleRate: number, length: number, inputs: (string | null)[], ops: Op[]): Scenario {
  return { unit, sampleRate, channels: inputs.length as 1 | 2, length, inputs, state: STATE[unit], ops };
}

/** Write every scenario of a group and the list of their names. */
function group(groupName: string, scenarios: [string, Scenario][]): void {
  const names: string[] = [];
  for (const [n, sc] of scenarios) {
    const name = `${P}${groupName}_${n}`;
    emit(name, sc);
    names.push(name);
  }
  writeJson(`${P}${groupName}`, names);
}

// ---------------------------------------------------------------------------------------------
// input signals

function tone(n: number, sr: number, freq: number, amp: number, phase = 0): Float32Array {
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = amp * Math.sin((TWO_PI * freq * i) / sr + phase);
  return b;
}

function noise(n: number, amp: number, seed: number): Float32Array {
  const r = new Rng(seed);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = amp * r.noise();
  return b;
}

/** Exponential sine sweep from f0 to f1 over the whole buffer. */
function sweep(n: number, sr: number, f0: number, f1: number, amp: number): Float32Array {
  const b = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    b[i] = amp * Math.sin(ph);
    ph += (TWO_PI * f0 * Math.pow(f1 / f0, i / n)) / sr;
    if (ph > TWO_PI) ph -= TWO_PI;
  }
  return b;
}

/** Drum-like bursts at 125 BPM: a kick with a falling pitch, a noise snare, hats. Peaks at `pk`. */
function drums(n: number, sr: number, pk: number, seed: number): Float32Array {
  const b = new Float32Array(n);
  const rng = new Rng(seed);
  const step = Math.round((sr * 60) / 125 / 4);
  for (let s = 0; s * step < n; s++) {
    const start = s * step;
    for (let i = 0; i < 4 * step && start + i < n; i++) {
      const t = i / sr;
      let v = 0;
      if (s % 4 === 0) v += Math.sin(TWO_PI * (50 * t + 3 * (1 - Math.exp(-t * 35)))) * Math.exp(-t * 9);
      if (s % 8 === 4) v += 0.6 * rng.noise() * Math.exp(-t * 25);
      if (s % 2 === 1) v += 0.25 * rng.noise() * Math.exp(-t * 90);
      b[start + i] += v;
    }
  }
  let p = 0;
  for (let i = 0; i < n; i++) p = Math.max(p, Math.abs(b[i]));
  for (let i = 0; i < n; i++) b[i] *= pk / p;
  return b;
}

/** A sixteenth-note bass line: a saw through a one-pole low-pass whose cutoff falls during each note. */
function bass(n: number, sr: number, amp: number): Float32Array {
  const b = new Float32Array(n);
  const step = Math.round((sr * 60) / 125 / 4);
  const notes = [33, 33, 45, 33, 36, 33, 31, 45];
  let ph = 0;
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const s = Math.floor(i / step);
    const t = (i - s * step) / sr;
    const hz = 440 * Math.pow(2, (notes[s % notes.length] - 69) / 12);
    const accent = s % 4 === 2 ? 1.5 : 1;
    ph += hz / sr;
    if (ph >= 1) ph -= 1;
    const cutoff = 200 + 4000 * accent * Math.exp(-t * 14);
    lp += (1 - Math.exp((-TWO_PI * cutoff) / sr)) * (2 * ph - 1 - lp);
    b[i] = amp * accent * lp * Math.min(1, t * 500) * Math.exp(-t * 4);
  }
  return b;
}

function add(a: Float32Array, b: Float32Array): Float32Array {
  const y = new Float32Array(a.length);
  for (let i = 0; i < y.length; i++) y[i] = a[i] + (i < b.length ? b[i] : 0);
  return y;
}

const KINDS = ['silence', 'impulse', 'noise', 'loud', 'sweep', 'drums', 'bass', 'mix'] as const;
type Kind = (typeof KINDS)[number];

/** Seconds of signal for each ordinary input. */
const KIND_SECONDS: Record<Kind, number> = {
  silence: 0.2,
  impulse: 0.2,
  noise: 0.6,
  loud: 0.6,
  sweep: 1,
  drums: 0.96,
  bass: 0.96,
  mix: 0.96,
};

/** The ordinary inputs: [left, right] signal names (null = silence) and their length. */
function ordinary(kind: Kind, sr: number): { inputs: (string | null)[]; n: number } {
  const n = Math.round(sr * KIND_SECONDS[kind]);
  const name = `${P}in_${kind}_${sr}`;
  if (kind === 'silence') return { inputs: [null, null], n };
  if (!signals.has(`${name}_l`)) {
    let l: Float32Array;
    let r: Float32Array;
    switch (kind) {
      case 'impulse':
        l = new Float32Array(n);
        r = new Float32Array(n);
        l[100] = 1;
        r[100] = 1;
        l[n >> 1] = -0.5;
        r[(n >> 1) + 7] = 0.25;
        break;
      case 'noise':
        l = noise(n, 0.5, 1);
        r = noise(n, 0.35, 2);
        break;
      case 'loud': {
        // well above full scale: +12 dB sines, then a noise burst at +18 dB
        l = tone(n, sr, 110, 4);
        r = tone(n, sr, 165, 3, 1);
        const nb = noise(n, 8, 5);
        const nr = noise(n, 2, 6);
        for (let i = Math.round((n * 2) / 3); i < n; i++) {
          l[i] = nb[i];
          r[i] = nr[i];
        }
        break;
      }
      case 'sweep': {
        const top = Math.min(20000, 0.45 * sr);
        l = sweep(n, sr, 20, top, 0.8);
        r = sweep(n, sr, top, 20, 0.6);
        break;
      }
      case 'drums':
        l = drums(n, sr, 0.9, 3);
        r = drums(n, sr, 0.8, 4);
        break;
      case 'bass':
        l = bass(n, sr, 0.6);
        r = bass(n, sr, 0.5);
        break;
      default:
        // a whole mix, as the master bus sees it: peaks above full scale on the kicks
        l = add(add(drums(n, sr, 0.9, 3), bass(n, sr, 0.6)), tone(n, sr, 880, 0.15));
        r = add(add(drums(n, sr, 0.8, 4), bass(n, sr, 0.5)), tone(n, sr, 660, 0.15, 2));
        break;
    }
    signal(`${name}_l`, l);
    signal(`${name}_r`, r);
  }
  return { inputs: [`${name}_l`, `${name}_r`], n };
}

/** How loud a stretch of a randomized input is: ordinary, above full scale, far above it. */
function fuzzAmp(rnd: Rnd): number {
  const u = rnd();
  if (u < 0.45) return 0.02 * Math.pow(50, rnd());
  if (u < 0.8) return Math.pow(8, rnd());
  if (u < 0.93) return 8 * Math.pow(12.5, rnd());
  return 100 * Math.pow(10, rnd());
}

const SPECIALS = [NaN, Infinity, -Infinity, 2e6, -2e6, 1e6, -1e6, 1.5e6, 3e38, -3e38, 1e-40, -0, 1e-7, 1e-6, 0.98, -0.98, 1];

/**
 * A randomized stereo input: stretches of silence, noise, tones, sweeps, drum-like bursts,
 * impulses, DC and square waves at random levels, with a few samples that are not ordinary
 * numbers (NaN, infinities, values beyond the units' 1e6 guard, denormals).
 */
function fuzzInput(seed: number, sr: number, n: number): [Float32Array, Float32Array] {
  const rnd = scenarioRng(seed);
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  const rng = new Rng(1 + Math.floor(rnd() * 1e9));
  let pos = 0;
  while (pos < n) {
    const len = Math.min(n - pos, 1 + Math.floor(sr * (0.01 + 0.35 * rnd() * rnd())));
    const amp = fuzzAmp(rnd);
    const kind = Math.floor(rnd() * 8);
    const pan = rnd();
    const f = 30 * Math.pow(300, rnd()); // 30 Hz .. 9 kHz
    const f2 = 30 * Math.pow(300, rnd());
    const ph = rnd() * TWO_PI;
    const T = len / sr;
    const lk = Math.log(f2 / f);
    for (let j = 0; j < len; j++) {
      const t = j / sr;
      let a = 0;
      let b = 0;
      switch (kind) {
        case 0: // silence
          break;
        case 1:
          a = rng.noise();
          b = rng.noise();
          break;
        case 2:
          a = Math.sin(TWO_PI * f * t);
          b = Math.sin(TWO_PI * f * t + ph);
          break;
        case 3: {
          // sweep f -> f2
          const p = Math.abs(lk) < 1e-6 ? TWO_PI * f * t : (TWO_PI * f * T * (Math.exp((lk * t) / T) - 1)) / lk;
          a = Math.sin(p);
          b = Math.cos(p);
          break;
        }
        case 4: // drum-like burst: a kick with a falling pitch and a noise tail
          a = Math.sin(TWO_PI * (50 * t + 4 * (1 - Math.exp(-t * 40)))) * Math.exp(-t * 18) + 0.4 * rng.noise() * Math.exp(-t * 60);
          b = a + 0.2 * rng.noise() * Math.exp(-t * 90);
          break;
        case 5: // sparse impulses
          if (rng.next() < 0.002) {
            a = rng.next() < 0.5 ? -1 : 1;
            b = rng.next() < 0.5 ? a : -0.5 * a;
          }
          break;
        case 6: // DC
          a = 1;
          b = -1;
          break;
        default: // square wave left, noise right
          a = Math.floor(2 * f * t) % 2 ? 1 : -1;
          b = 0.5 * rng.noise();
          break;
      }
      if (pan < 0.15) b = a;
      else if (pan < 0.25) b = 0;
      else if (pan < 0.35) a = 0;
      l[pos + j] = amp * a;
      r[pos + j] = amp * b;
    }
    pos += len;
  }
  const count = Math.floor(rnd() * 7);
  for (let k = 0; k < count; k++) {
    const at = Math.floor(rnd() * n);
    const v = SPECIALS[Math.floor(rnd() * SPECIALS.length)];
    const run = rnd() < 0.25 ? 2 + Math.floor(rnd() * 60) : 1;
    const where = rnd();
    for (let j = at; j < Math.min(n, at + run); j++) {
      if (where < 0.6) l[j] = v;
      if (where > 0.4) r[j] = v;
    }
  }
  return [l, r];
}

// ---------------------------------------------------------------------------------------------
// operation lists

/** The engine's ordinary use: whole render quanta. */
function blocks(n: number, op: 'process' | 'processStereo', size = 128): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i < n; i += size) ops.push({ op, n: Math.min(size, n - i) });
  return ops;
}

function blockSize(rnd: Rnd): number {
  const u = rnd();
  if (u < 0.06) return 0;
  if (u < 0.12) return 1;
  if (u < 0.6) return 1 + Math.floor(rnd() * 128);
  if (u < 0.75) return 128;
  if (u < 0.9) return 1 + Math.floor(rnd() * 1000);
  return [7, 13, 31, 61, 127, 129, 257, 509][Math.floor(rnd() * 8)];
}

function paramValue(rnd: Rnd): number {
  const u = rnd();
  if (u < 0.1) return 0;
  if (u < 0.2) return 1;
  if (u < 0.25) return 0.5;
  if (u < 0.7) return rnd();
  if (u < 0.85) return rnd() * 3 - 1; // outside 0..1 now and then
  if (u < 0.89) return NaN;
  if (u < 0.92) return rnd() < 0.5 ? Infinity : -Infinity;
  if (u < 0.95) return -0;
  if (u < 0.975) return 1e-9 * rnd();
  return 1 - 1e-12 * rnd();
}

const UNKNOWN_NAMES = ['cutoff', 'level', '', 'Amount', 'ratio ', 'toString', 'makeup'];

/**
 * A randomized run over `n` samples: parameter changes at random times (sometimes several at
 * once, sometimes to an unknown name), `process` in random sub-block sizes, `resets` resets.
 * `stereo`: 0 = only process, 1 = only processStereo, anything between = that share of the calls.
 */
function fuzzOps(rnd: Rnd, n: number, sr: number, names: string[], stereo: number, resets: number): Op[] {
  const ops: Op[] = [];
  if (names.length && rnd() < 0.7) {
    for (const name of names) if (rnd() < 0.8) ops.push(param(name, paramValue(rnd)));
    if (rnd() < 0.5) ops.push({ op: 'reset' }); // jump to the targets
  }
  const resetAt: number[] = [];
  for (let k = 0; k < resets; k++) resetAt.push(Math.floor(n * (0.1 + 0.8 * rnd())));
  resetAt.sort((a, b) => a - b);
  const meanGap = sr * (0.005 + 0.3 * rnd() * rnd());
  let nextEvent = Math.floor(rnd() * meanGap);
  let pos = 0;
  while (pos < n) {
    if (names.length && pos >= nextEvent) {
      const k = 1 + Math.floor(rnd() * rnd() * 3);
      for (let j = 0; j < k; j++) {
        const name = rnd() < 0.1 ? UNKNOWN_NAMES[Math.floor(rnd() * UNKNOWN_NAMES.length)] : names[Math.floor(rnd() * names.length)];
        ops.push(param(name, paramValue(rnd)));
      }
      nextEvent = pos + 1 + Math.floor(-Math.log(1 - rnd()) * meanGap);
    }
    while (resetAt.length && pos >= resetAt[0]) {
      ops.push({ op: 'reset' });
      resetAt.shift();
    }
    const size = Math.min(blockSize(rnd), n - pos);
    ops.push({ op: rnd() < stereo ? 'processStereo' : 'process', n: size });
    pos += size;
  }
  ops.push({ op: stereo >= 1 ? 'processStereo' : 'process', n: 0 });
  return ops;
}

const FUZZ_COUNT = 22;

function fuzzRate(i: number): number {
  if (i === 5 || i === 16) return 96000;
  if (i === 11) return 88200;
  return i % 2 === 0 ? 48000 : 44100;
}

/** The randomized input number `i` (shared by the units): 1 to 2 seconds at its sample rate. */
function fuzzSignal(i: number): { sr: number; n: number; inputs: string[] } {
  const sr = fuzzRate(i);
  const n = Math.round(sr * (sr > 50000 ? 1 : 1 + scenarioRng(900 + i)()));
  const name = `${P}fuzz_in_${i}`;
  if (!signals.has(`${name}_l`)) {
    const [l, r] = fuzzInput(7000 + i, sr, n);
    signal(`${name}_l`, l);
    signal(`${name}_r`, r);
  }
  return { sr, n, inputs: [`${name}_l`, `${name}_r`] };
}

/** A copy of an input signal with every sample that is not a finite number replaced by 0. */
function finite(ref: string): string {
  const src = signals.get(ref)!;
  return signal(`${ref}_finite`, src.map((v) => (Number.isFinite(v) ? v : 0)));
}

/** `count` randomized scenarios for a unit; `seed` separates the units' operation lists. */
function fuzzScenarios(unit: Scenario['unit'], channels: 1 | 2, names: string[], stereo: number, seed: number, count = FUZZ_COUNT): [string, Scenario][] {
  const list: [string, Scenario][] = [];
  for (let i = 0; i < count; i++) {
    const { sr, n, inputs } = fuzzSignal(i);
    const rnd = scenarioRng(seed + i);
    const resets = i % 3 === 0 ? 0 : 1 + (i % 2);
    const ins = inputs.slice(0, channels);
    // mono calls leave stretches of the right channel untouched: it must be finite, as every checked buffer
    if (channels === 2 && stereo < 1) ins[1] = finite(ins[1]);
    list.push([String(i), scenario(unit, sr, n, ins, fuzzOps(rnd, n, sr, names, stereo, resets))]);
  }
  return list;
}

/** The default settings on the ordinary inputs, in whole blocks, with a tail of silence. */
function defaultScenarios(unit: Scenario['unit'], channels: 1 | 2, tail: (kind: Kind, sr: number) => number): [string, Scenario][] {
  const list: [string, Scenario][] = [];
  const op = channels === 2 ? 'processStereo' : 'process';
  const add1 = (kind: Kind, sr: number) => {
    const { inputs, n } = ordinary(kind, sr);
    const length = n + Math.round(sr * tail(kind, sr));
    list.push([`${kind}_${sr}`, scenario(unit, sr, length, inputs.slice(0, channels), blocks(length, op))]);
  };
  for (const sr of [48000, 44100]) for (const kind of KINDS) add1(kind, sr);
  add1('drums', 96000);
  add1('sweep', 96000);
  return list;
}

// ---------------------------------------------------------------------------------------------

describe('fx_dyn scenarios', () => {
  test('half-band filters on their own', () => {
    const cases: { name: string; k: number; beta: number; resetAt: number }[] = [];
    for (const [k, beta] of [
      [12, 8],
      [5, 8],
      [4, 8],
      [1, 8],
      [2, 0],
      [7, 5.5],
      [16, 12],
    ]) {
      const name = `${P}hb_${k}_${String(beta).replace('.', '_')}`;
      // input: noise, a few impulses, a loud stretch, silence at the end (the filters ring out)
      const n = 3000;
      const resetAt = 1711;
      const rng = new Rng(100 + k);
      const x = new Float64Array(n);
      for (let i = 0; i < n; i++) x[i] = i < 2600 ? rng.noise() * (i > 900 && i < 1000 ? 6e7 : 1) : 0;
      x[0] = 1;
      x[2700] = -1;
      // the test pushes it through an interpolator, a decimator and the two in a row, with a reset at `resetAt`
      writeF64(`${name}_in`, x);
      cases.push({ name, k, beta, resetAt });
    }
    writeJson(`${P}halfband`, cases);
  });

  test('helper functions on their own', () => {
    const rnd = scenarioRng(4242);
    const knobs = [-1, -0, 0, 1e-9, 0.25, 0.5, 0.75, 1, 1.5, Infinity, -Infinity, NaN];
    for (let i = 0; i < 500; i++) knobs.push(rnd());
    for (let i = 0; i < 50; i++) knobs.push(rnd() * 3 - 1);
    const xs = [0, -0, 1e-300, 1, -1, 0.45, -0.45, 1e3, -1e6, 6e7, 1e154, -1e154, Infinity, -Infinity, NaN];
    for (let i = 0; i < 1000; i++) xs.push((rnd() < 0.5 ? -1 : 1) * 1e-3 * Math.pow(1e6, rnd()));
    const list: { fn: string; arity: number; name: string }[] = [];
    /** The arguments of a function, `arity` of them per call. */
    const args = (fn: string, arity: number, values: number[]) => {
      expect(values.length % arity, `${fn}: whole calls`).toBe(0);
      const name = `${P}fn_${fn}`;
      writeF64(`${name}_in`, values);
      list.push({ fn, arity, name });
    };
    args('driveFor', 1, knobs);
    args('foldFor', 1, knobs);
    args('foldDivFor', 1, knobs);
    args('thresholdDbFor', 1, knobs);
    args('ratioFor', 1, knobs);
    args('softSat', 1, xs);
    args('hardSat', 1, xs);

    // Arguments for the curve as the distortion calls it: the fold depth and the fold divisor that
    // go with an amount in 0..1 (the formulas of the engine's fold_for and fold_div_for, copied:
    // here they only make arguments).
    const foldFor = (amount: number) => 2.2 + 0.9 * amount;
    const foldDivFor = (amount: number) => foldFor(amount) * Math.pow(1.5 * Math.pow(40, amount), 0.4);
    const curve: number[] = [];
    const shapes = [0, 0.25, 0.5, 0.5000001, 0.75, 1];
    for (let i = 0; i < 4000; i++) {
      const a = i % 7 === 0 ? [0, 0.5, 1][i % 3] : rnd();
      const s = i % 3 === 0 ? shapes[Math.floor(rnd() * shapes.length)] : rnd();
      const x = (rnd() < 0.5 ? -1 : 1) * 1e-3 * Math.pow(1e6, rnd()) * (i % 11 === 0 ? 1e5 : 1);
      curve.push(x, s, foldFor(a), foldDivFor(a));
    }
    // fold depths beyond what the unit uses (pi .. 3 pi), where the folder's sine wraps around
    for (let i = 0; i < 1000; i++) {
      const x = (rnd() < 0.5 ? -1 : 1) * 1e-2 * Math.pow(1e5, rnd());
      curve.push(x, i % 2 ? 1 : 0.5 + 0.5 * rnd(), Math.PI * (1 + 1.99 * rnd()), 0.5 + 3 * rnd());
    }
    args('shapeCurve', 4, curve);

    // the whole make-up table (its grid points), then between and beyond them
    const mk: number[] = [];
    for (let ia = 0; ia < 33; ia++) for (let is = 0; is < 21; is++) mk.push(ia / 32, is / 20);
    for (let i = 0; i < 600; i++) mk.push(i % 10 === 0 ? rnd() * 3 - 1 : rnd(), i % 13 === 0 ? rnd() * 3 - 1 : rnd());
    args('makeupFor', 2, mk);

    const sg: number[] = [];
    for (const thr of [-0, -20, -40, -13.7]) for (const slope of [0, 0.5, 0.95, 1 - 1 / 20]) for (const d of [-4, 4, -4.000001, 3.999999, 0, 60, -100]) sg.push(thr + d, thr, slope);
    for (let i = 0; i < 2000; i++) sg.push(-130 + 200 * rnd(), -40 * rnd(), 0.95 * rnd());
    args('staticGainDb', 3, sg);
    writeJson(`${P}helpers`, list);
  });

  test('distortion', () => {
    // the tail lets the DC blocker ring out to exact zero after the loud input (about 0.9 s)
    group('dist_default', defaultScenarios('distortion', 1, (kind) => (kind === 'loud' ? 1.25 : 0.25)));

    // the corners of amount x shape, jumped to (reset): the three pure curves and their blends
    const corners: [string, Scenario][] = [];
    for (const amount of [0, 0.5, 1]) {
      for (const shape of [0, 0.5, 1]) {
        const sr = shape === 0.5 ? 44100 : 48000;
        const { inputs, n } = ordinary('mix', sr);
        const length = Math.round(n / 2);
        const ops: Op[] = [param('amount', amount), param('shape', shape), { op: 'reset' }, ...blocks(length, 'process')];
        corners.push([`a${amount * 2}_s${shape * 2}`, scenario('distortion', sr, length, [inputs[0]], ops)]);
      }
    }
    group('dist_corner', corners);

    group('dist_fuzz', fuzzScenarios('distortion', 1, ['amount', 'shape'], 0, 1000));
  });

  test('compressor', () => {
    // after the loud input the release runs all the way back to exactly 0 dB (about 3.5 s)
    const tail = (kind: Kind, sr: number) => (kind === 'loud' ? (sr === 44100 ? 4.5 : 0.5) : 0.25);
    group('comp_default_mono', defaultScenarios('compressor', 1, tail));
    group('comp_default_stereo', defaultScenarios('compressor', 2, tail));

    // the corners of ratio x threshold, jumped to (reset); ratio 0 is bit-transparent
    const corners: [string, Scenario][] = [];
    for (const ratio of [0, 0.5, 1]) {
      for (const threshold of [0, 0.5, 1]) {
        for (const channels of [1, 2] as const) {
          const sr = channels === 2 ? 44100 : 48000;
          const { inputs, n } = ordinary('mix', sr);
          const length = Math.round(n / 2);
          const ops: Op[] = [param('ratio', ratio), param('threshold', threshold), { op: 'reset' }, ...blocks(length, channels === 2 ? 'processStereo' : 'process')];
          corners.push([`r${ratio * 2}_t${threshold * 2}_${channels}`, scenario('compressor', sr, length, inputs.slice(0, channels), ops)]);
        }
      }
    }
    group('comp_corner', corners);

    group('comp_fuzz_mono', fuzzScenarios('compressor', 1, ['ratio', 'threshold'], 0, 2000));
    group('comp_fuzz_stereo', fuzzScenarios('compressor', 2, ['ratio', 'threshold'], 1, 3000));
    // one instance used both ways (mono on the left channel, then stereo, ...)
    group('comp_fuzz_mixed', fuzzScenarios('compressor', 2, ['ratio', 'threshold'], 0.5, 4000, 4));
  });

  test('limiter', () => {
    // the tail lets the release come back to exactly unity (about 1.1 s)
    group('lim_default', defaultScenarios('limiter', 2, (kind) => (kind === 'loud' ? 1.5 : 0.25)));
    group('lim_fuzz', fuzzScenarios('limiter', 2, [], 1, 5000));

    // other window lengths: 1 sample (no delay at all), 2, 12, 33, 132, 288
    const rates: [string, Scenario][] = [];
    [600, 1000, 8000, 22050, 88200, 192000].forEach((sr, i) => {
      const { n, inputs } = fuzzSignal(i);
      const length = Math.min(n, 30000);
      rates.push([String(sr), scenario('limiter', sr, length, inputs, fuzzOps(scenarioRng(6000 + i), length, 48000, [], 1, 1))]);
    });
    group('lim_rates', rates);
  });
});
