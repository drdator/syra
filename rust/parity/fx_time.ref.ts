/**
 * Parity references for the time-based effects (Delay, Reverb, PatternFilter), replayed by
 * rust/tests/parity_fx_time.rs. See rust/PORTING.md.
 *
 * Every scenario is data: a sample rate, an input signal (a reference file of its own, so both
 * sides process the very same samples), what the output buffers hold beforehand, and a list of
 * operations. `run` below replays the list on the TypeScript unit and the Rust test replays it on
 * the Rust one. Each scenario is written as `<name>.json` (the scenario) and `<name>.f32` (what
 * the TypeScript unit rendered: L then R for the delay and the reverb, the filtered buffer for the
 * pattern filter); `fx_time_manifest.json` lists them all.
 *
 * Numbers handed to the units (parameter values, delay times) travel as the two 32-bit halves of
 * the double (`bits`), so they arrive bit for bit, NaN and the infinities included; `value` beside
 * them is only there for people reading the JSON.
 */
import { afterAll, expect, test } from 'vitest';
import { Delay } from '../../src/dsp/fx/Delay';
import { PatternFilter } from '../../src/dsp/fx/PatternFilter';
import { Reverb } from '../../src/dsp/fx/Reverb';
import { Rng } from '../../src/dsp/util';
import { scenarioRng, writeF32, writeJson } from './ref';

const P = 'fx_time_';

// ---------------------------------------------------------------------------------------------
// Scenario format
// ---------------------------------------------------------------------------------------------

type Unit = 'delay' | 'reverb' | 'pattern_filter';
/** A double as [high 32 bits, low 32 bits]. */
type Bits = [number, number];
type Op =
  | { op: 'param'; name: string; value: number | null; bits: Bits }
  | { op: 'time'; value: number | null; bits: Bits } // Delay.setTime(seconds)
  | { op: 'trigger' } // PatternFilter.trigger()
  | { op: 'reset' }
  | { op: 'process'; n: number }; // the next n samples: process(..., pos, pos + n)

interface Scenario {
  name: string;
  unit: Unit;
  group: string;
  sr: number;
  /** Length in samples. The buffers are this long and the `process` operations add up to it. */
  total: number;
  /** Reference file with the input (send) signal, silence beyond its end; null = all silence. */
  input: string | null;
  /** Reference files with what outL / outR hold before processing (delay and reverb add to them). */
  bgL: string | null;
  bgR: string | null;
  ops: Op[];
}

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
function toBits(x: number): Bits {
  f64[0] = x;
  return [u32[1], u32[0]];
}
function fromBits(b: Bits): number {
  u32[1] = b[0];
  u32[0] = b[1];
  return f64[0];
}
function readable(x: number): number | null {
  return Number.isFinite(x) ? x : null;
}

/** Builds the operation list of a scenario of `total` samples. */
class Build {
  readonly ops: Op[] = [];
  pos = 0;

  constructor(readonly total: number) {}

  param(name: string, value: number): this {
    this.ops.push({ op: 'param', name, value: readable(value), bits: toBits(value) });
    return this;
  }

  time(seconds: number): this {
    this.ops.push({ op: 'time', value: readable(seconds), bits: toBits(seconds) });
    return this;
  }

  trigger(): this {
    this.ops.push({ op: 'trigger' });
    return this;
  }

  reset(): this {
    this.ops.push({ op: 'reset' });
    return this;
  }

  /** One process call of n samples (less if the scenario ends sooner; 0 is a call too). */
  process(n: number): this {
    const m = Math.max(0, Math.min(n, this.total - this.pos));
    this.ops.push({ op: 'process', n: m });
    this.pos += m;
    return this;
  }

  /** Process up to sample `until` in calls of `block` samples. */
  to(until: number, block = 128): this {
    const end = Math.min(until, this.total);
    while (this.pos < end) this.process(Math.min(block, end - this.pos));
    return this;
  }

  /** Process the rest and return the list. */
  end(block = 128): Op[] {
    this.to(this.total, block);
    return this.ops;
  }
}

// ---------------------------------------------------------------------------------------------
// Input signals (each written once per sample rate, as its own reference file)
// ---------------------------------------------------------------------------------------------

const TAU = 2 * Math.PI;
/** Values the units must throw away or survive: non-finite, absurd, and just around their limits. */
const JUNK = [NaN, Infinity, -Infinity, 3e38, -3e38, 1e7, -1e7, 5e3, 1000, -1000, 1000.0001, 999, 2e6, 1e6, -1e6, 1000001];
/** A bass line in 16ths at 120 bpm (MIDI notes). */
const BASS_LINE = [33, 33, 45, 33, 36, 33, 31, 43];

const GEN = {
  /** A single full-scale sample. */
  impulse: (): Float32Array => {
    const x = new Float32Array(64);
    x[20] = 1;
    return x;
  },
  /** White noise at half scale. */
  noise: (sr: number): Float32Array => {
    const rng = new Rng(0x1001);
    const x = new Float32Array(Math.round(2.5 * sr));
    for (let i = 0; i < x.length; i++) x[i] = 0.5 * rng.noise();
    return x;
  },
  /** Well above full scale: noise and a low sine, peaks around 9. */
  loud: (sr: number): Float32Array => {
    const rng = new Rng(0x3003);
    const x = new Float32Array(Math.round(2.5 * sr));
    for (let i = 0; i < x.length; i++) x[i] = 5 * rng.noise() + 4 * Math.sin((TAU * 110 * i) / sr);
    return x;
  },
  /** Noise with junk values planted in it, and a stretch of nothing but junk. */
  garbage: (sr: number): Float32Array => {
    const rng = new Rng(0x4004);
    const x = new Float32Array(Math.round(2 * sr));
    for (let i = 0; i < x.length; i++) x[i] = 0.8 * rng.noise();
    let at = 500;
    for (let j = 0; at < x.length; j++) {
      x[at] = JUNK[j % JUNK.length];
      at += 1000 + (rng.nextU32() % 3000);
    }
    for (let i = sr; i < sr + 300; i++) x[i] = JUNK[i % JUNK.length];
    return x;
  },
  /** Sine sweep, 20 Hz to 20 kHz (or 0.45 fs), equal time per octave. */
  sweep: (sr: number): Float32Array => {
    const x = new Float32Array(Math.round(2.5 * sr));
    const top = Math.min(20000, 0.45 * sr);
    let ph = 0;
    for (let i = 0; i < x.length; i++) {
      x[i] = 0.8 * Math.sin(ph);
      ph += (TAU * 20 * Math.pow(top / 20, i / x.length)) / sr;
      if (ph > TAU) ph -= TAU;
    }
    return x;
  },
  /** Drum-like loop at 120 bpm: kick on the beats, snare on 2 and 4, hats on the off 16ths. */
  drum: (sr: number): Float32Array => {
    const rng = new Rng(0x2002);
    const x = new Float32Array(Math.round(2.5 * sr));
    const step = Math.round(0.125 * sr);
    for (let i = 0; i < x.length; i++) {
      const tk = (i % (4 * step)) / sr;
      let v = 0.8 * Math.sin(TAU * (45 * tk + (115 / 40) * (1 - Math.exp(-40 * tk)))) * Math.exp(-9 * tk);
      const is = (i % (8 * step)) - 4 * step;
      if (is >= 0) v += (0.5 * rng.noise() + 0.3 * Math.sin((TAU * 185 * is) / sr)) * Math.exp((-28 * is) / sr);
      const ih = (i % (2 * step)) - step;
      if (ih >= 0) v += 0.25 * rng.noise() * Math.exp((-90 * ih) / sr);
      x[i] = v;
    }
    return x;
  },
  /** One drum-like hit (a snare: noise and a 200 Hz body), 0.2 s. */
  burst: (sr: number): Float32Array => {
    const rng = new Rng(0x5005);
    const x = new Float32Array(Math.round(0.2 * sr));
    for (let i = 0; i < x.length; i++) {
      const t = i / sr;
      x[i] = (0.6 * rng.noise() + 0.4 * Math.sin(TAU * 200 * t)) * Math.exp(-25 * t);
    }
    return x;
  },
  /** A (naive) sawtooth bass line at 0.8. */
  saw: (sr: number): Float32Array => {
    const x = new Float32Array(Math.round(2.5 * sr));
    const step = Math.round(0.125 * sr);
    let ph = 0;
    for (let i = 0; i < x.length; i++) {
      const note = BASS_LINE[Math.floor(i / step) % BASS_LINE.length];
      x[i] = 0.8 * (2 * ph - 1);
      ph += (440 * Math.pow(2, (note - 69) / 12)) / sr;
      ph -= Math.floor(ph);
    }
    return x;
  },
  /** A sustained 440 Hz sine at half scale. */
  tone: (sr: number): Float32Array => {
    const x = new Float32Array(Math.round(2.5 * sr));
    for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin((TAU * 440 * i) / sr);
    return x;
  },
};
type Kind = keyof typeof GEN;

const signals = new Map<string, Float32Array>();

/** Name of the reference file holding signal `kind` at `sr` (generated and written on first use). */
function signal(kind: Kind, sr: number): string {
  const name = `${P}in_${kind}_${sr}`;
  if (!signals.has(name)) {
    const data = GEN[kind](sr);
    signals.set(name, data);
    writeF32(name, data);
  }
  return name;
}

/** `total` samples of a signal file: cut off, or continued with silence. */
function padded(name: string | null, total: number): Float32Array {
  const out = new Float32Array(total);
  if (name !== null) {
    const s = signals.get(name)!;
    out.set(s.subarray(0, Math.min(s.length, total)));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Replaying a scenario on the TypeScript units
// ---------------------------------------------------------------------------------------------

/**
 * Renders a scenario. `chunk` > 0 cuts every process call into pieces of at most that many
 * samples (which must not change the result).
 */
function run(sc: Scenario, chunk = 0): Float32Array {
  const input = padded(sc.input, sc.total);
  const pieces = (from: number, n: number, f: (a: number, b: number) => void): void => {
    if (chunk <= 0 || n === 0) return f(from, from + n);
    for (let a = from; a < from + n; a += chunk) f(a, Math.min(a + chunk, from + n));
  };
  let pos = 0;
  if (sc.unit === 'pattern_filter') {
    const filter = new PatternFilter(sc.sr);
    for (const o of sc.ops) {
      if (o.op === 'param') filter.setParam(o.name as never, fromBits(o.bits));
      else if (o.op === 'trigger') filter.trigger();
      else if (o.op === 'reset') filter.reset();
      else if (o.op === 'process') {
        pieces(pos, o.n, (a, b) => filter.process(input, a, b));
        pos += o.n;
      } else throw new Error(`${sc.name}: ${o.op} on a pattern filter`);
    }
    expect(pos).toBe(sc.total);
    return input;
  }
  const fx = sc.unit === 'delay' ? new Delay(sc.sr) : new Reverb(sc.sr);
  const L = padded(sc.bgL, sc.total);
  const R = padded(sc.bgR, sc.total);
  for (const o of sc.ops) {
    if (o.op === 'param') fx.setParam(o.name as never, fromBits(o.bits));
    else if (o.op === 'time' && fx instanceof Delay) fx.setTime(fromBits(o.bits));
    else if (o.op === 'reset') fx.reset();
    else if (o.op === 'process') {
      pieces(pos, o.n, (a, b) => fx.process(input, L, R, a, b));
      pos += o.n;
    } else throw new Error(`${sc.name}: ${o.op} on a ${sc.unit}`);
  }
  expect(pos).toBe(sc.total);
  const out = new Float32Array(2 * sc.total);
  out.set(L, 0);
  out.set(R, sc.total);
  return out;
}

function sameBits(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  const ua = new Uint32Array(a.buffer, a.byteOffset, a.length);
  const ub = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
  return true;
}

const manifest: { name: string; unit: Unit; group: string; sr: number; total: number }[] = [];

function label(sr: number): string {
  return `${Math.floor(sr / 1000)}k`;
}

function secs(sr: number, seconds: number): number {
  return Math.round(seconds * sr);
}

/** Renders a scenario and writes it and its reference. `bg` = signals the output buffers start with. */
function emit(
  unit: Unit,
  group: string,
  id: string,
  sr: number,
  total: number,
  input: Kind | null,
  ops: Op[],
  bg?: [Kind, Kind],
): Scenario {
  const sc: Scenario = {
    name: `${P}${unit}_${group}_${id}_${label(sr)}`,
    unit,
    group,
    sr,
    total,
    input: input === null ? null : signal(input, sr),
    bgL: bg ? signal(bg[0], sr) : null,
    bgR: bg ? signal(bg[1], sr) : null,
    ops,
  };
  const out = run(sc);
  for (let i = 0; i < out.length; i++) if (!Number.isFinite(out[i])) throw new Error(`${sc.name}: output not finite at ${i}`);
  writeJson(sc.name, sc);
  writeF32(sc.name, out);
  manifest.push({ name: sc.name, unit, group, sr, total });
  return sc;
}

afterAll(() => {
  writeJson(`${P}manifest`, { scenarios: manifest });
});

// ---------------------------------------------------------------------------------------------
// Randomized scenarios
// ---------------------------------------------------------------------------------------------

type Random = () => number;

const FUZZ = 24;
/** Sample rate of the i-th randomized scenario: mostly 48 and 44.1 kHz, every eighth at 96 kHz. */
const FUZZ_RATES = [48000, 44100, 48000, 44100, 96000, 44100, 48000, 44100];

function pick<T>(r: Random, list: readonly T[]): T {
  return list[Math.floor(r() * list.length)];
}

function int(r: Random, lo: number, hi: number): number {
  return lo + Math.floor(r() * (hi - lo + 1));
}

/** A knob value: often exactly 0 or 1, now and then outside 0..1 or not a number at all. */
function knob(r: Random): number {
  const t = r();
  if (t < 0.1) return 0;
  if (t < 0.2) return 1;
  if (t < 0.27) return r() * 2 - 0.5;
  if (t < 0.29) return r() < 0.5 ? -3 : 7;
  if (t < 0.3) return NaN;
  if (t < 0.32) return r() < 0.5 ? Infinity : -Infinity;
  return r();
}

/** A sub-block size: 0, a few samples, up to a render quantum, exactly one, or far more. */
function blockSize(r: Random): number {
  const t = r();
  if (t < 0.08) return 0;
  if (t < 0.25) return int(r, 1, 8);
  if (t < 0.75) return int(r, 1, 128);
  if (t < 0.92) return 128;
  return int(r, 129, 1500);
}

function fuzzLength(r: Random, sr: number): number {
  return secs(sr, sr === 96000 ? 1 + r() * 0.5 : 1 + r() * 2);
}

/** How eventful a randomized scenario is (scales the chance of every kind of event). */
const BUSY = [0.1, 0.4, 1, 3];

/** Input of the i-th randomized scenario: every kind in turn. */
const FUZZ_INPUTS: Kind[] = ['drum', 'noise', 'saw', 'sweep', 'loud', 'garbage', 'tone', 'burst', 'impulse'];

function fuzzDelay(i: number): void {
  const r = scenarioRng(0xde1a0000 + i);
  const sr = FUZZ_RATES[i % FUZZ_RATES.length];
  const total = fuzzLength(r, sr);
  const input = FUZZ_INPUTS[i % FUZZ_INPUTS.length];
  const bg: [Kind, Kind] | undefined = r() < 0.3 ? ['drum', 'sweep'] : undefined;
  const busy = pick(r, BUSY);
  const b = new Build(total);

  let last = 0.2;
  const nextTime = (): number => {
    const t = r();
    if (t < 0.08) return last; // the same again
    if (t < 0.12) return pick(r, [0, -1, 0.001, 0.02, 10, 15, 1e9]);
    if (t < 0.14) return NaN;
    if (t < 0.16) return r() < 0.5 ? Infinity : -Infinity;
    if (t < 0.3) return (last = Math.min(0.6, Math.max(0.02, last * pick(r, [2, 0.5, 4 / 3, 0.75, 1.5]))));
    return (last = 0.02 + r() * 0.45);
  };

  // settings made before anything is processed (a time set now applies at once)
  if (r() < 0.7) b.time((last = 0.02 + r() * 0.4));
  if (r() < 0.6) b.param('feedback', knob(r));
  if (r() < 0.6) b.param('pan', knob(r));
  if (r() < 0.6) b.param('level', r() < 0.2 ? 1 : 0.4 + 0.6 * r());

  while (b.pos < total) {
    if (r() < 0.06 * busy) b.param(pick(r, ['feedback', 'feedback', 'pan', 'level', 'level', 'time', 'mix']), knob(r));
    if (r() < 0.03 * busy) b.time(nextTime());
    if (r() < 0.004 * busy) {
      // a knob drag: many calls a few samples apart
      let t = 0.02 + r() * 0.5;
      const dt = (r() - 0.5) * 0.02;
      for (let k = int(r, 5, 45); k > 0 && b.pos < total; k--) {
        t += dt;
        b.time(t);
        b.process(int(r, 1, 64));
      }
      last = Math.min(10, Math.max(0.02, t));
    }
    if (r() < 0.0015 * busy) b.reset();
    b.process(blockSize(r));
  }
  emit('delay', 'fuzz', String(i), sr, total, input, b.ops, bg);
}

function fuzzReverb(i: number): void {
  const r = scenarioRng(0x4e7b0000 + i);
  const sr = FUZZ_RATES[i % FUZZ_RATES.length];
  const total = fuzzLength(r, sr);
  const input = FUZZ_INPUTS[(i + 3) % FUZZ_INPUTS.length];
  const bg: [Kind, Kind] | undefined = r() < 0.3 ? ['saw', 'noise'] : undefined;
  const busy = pick(r, BUSY);
  const b = new Build(total);

  if (r() < 0.6) b.param('size', knob(r));
  if (r() < 0.6) b.param('decay', knob(r));
  if (r() < 0.6) b.param('damp', knob(r));
  if (r() < 0.6) b.param('level', r() < 0.2 ? 1 : 0.4 + 0.6 * r());

  while (b.pos < total) {
    if (r() < 0.05 * busy) b.param(pick(r, ['size', 'size', 'decay', 'decay', 'damp', 'level', 'level', 'time', 'mix']), knob(r));
    if (r() < 0.0012 * busy) b.reset();
    b.process(blockSize(r));
  }
  emit('reverb', 'fuzz', String(i), sr, total, input, b.ops, bg);
}

function fuzzFilter(i: number): void {
  const r = scenarioRng(0xf1170000 + i);
  const sr = FUZZ_RATES[i % FUZZ_RATES.length];
  const total = fuzzLength(r, sr);
  const input = FUZZ_INPUTS[(i + 6) % FUZZ_INPUTS.length];
  const busy = pick(r, BUSY);
  const b = new Build(total);
  const mode = (): number => pick(r, [0, 1, 0, 1, 0.5, 0.49, 2, -1, r(), NaN]);

  if (r() < 0.6) b.param('mode', mode());
  for (const name of ['freq', 'q', 'amount', 'decay']) if (r() < 0.6) b.param(name, knob(r));

  // triggers on a grid, as a pattern fires them (blocks are cut at the grid), and some off it
  const period = secs(sr, pick(r, [0.125, 0.1, 0.25, 0.0625, 0.5]));
  const gate = r();
  let next = 0;
  while (b.pos < total) {
    if (b.pos >= next) {
      if (r() < gate) b.trigger();
      while (next <= b.pos) next += period;
    }
    if (r() < 0.06 * busy) {
      const name = pick(r, ['mode', 'freq', 'freq', 'q', 'q', 'amount', 'decay', 'cutoff', 'level']);
      b.param(name, name === 'mode' ? mode() : knob(r));
    }
    if (r() < 0.01 * busy) b.trigger();
    if (r() < 0.002 * busy) {
      // a burst of retriggers a few samples apart
      for (let k = int(r, 3, 30); k > 0 && b.pos < total; k--) {
        b.trigger();
        b.process(int(r, 1, 10));
      }
    }
    if (r() < 0.0012 * busy) b.reset();
    b.process(Math.min(blockSize(r), Math.max(0, next - b.pos)));
  }
  emit('pattern_filter', 'fuzz', String(i), sr, total, input, b.ops);
}

// ---------------------------------------------------------------------------------------------
// The same scenario in different sub-block splits
// ---------------------------------------------------------------------------------------------

/**
 * Writes one scenario several times, each with the stretches between its events processed in
 * calls of a different size (0 = one call per stretch), and checks that the TypeScript unit
 * renders the same samples every time. `events` lists [sample position, what to do there].
 */
function emitSplits(
  unit: Unit,
  sr: number,
  total: number,
  input: Kind,
  events: [number, (b: Build) => void][],
  bg?: [Kind, Kind],
): void {
  let first: Float32Array | null = null;
  for (const block of [0, 1, 16, 37, 128, 1000]) {
    const b = new Build(total);
    for (const [at, action] of events) {
      b.to(at, block === 0 ? total : block);
      action(b);
    }
    const sc = emit(unit, 'chunk', `block${block}`, sr, total, input, b.end(block === 0 ? total : block), bg);
    const out = run(sc);
    if (first === null) first = out;
    else expect(sameBits(out, first), `${sc.name}: the split changed the output`).toBe(true);
    // and cut further, without touching the operation list
    expect(sameBits(run(sc, 7), first), `${sc.name}: cutting the calls changed the output`).toBe(true);
  }
}

// ---------------------------------------------------------------------------------------------
// Delay
// ---------------------------------------------------------------------------------------------

test('delay: default settings', () => {
  const plain = (id: string, sr: number, seconds: number, input: Kind | null, bg?: [Kind, Kind]): void => {
    const total = secs(sr, seconds);
    emit('delay', 'default', id, sr, total, input, new Build(total).end(), bg);
  };
  plain('impulse', 48000, 4, 'impulse');
  plain('burst', 44100, 4, 'burst');
  plain('drum', 48000, 6, 'drum');
  plain('drum', 96000, 4, 'drum');
  plain('drum', 88200, 2.5, 'drum');
  plain('sweep', 44100, 4.5, 'sweep');
  plain('noise', 48000, 5, 'noise');
  plain('loud', 48000, 5, 'loud');
  plain('garbage', 44100, 4, 'garbage');
  plain('silence', 48000, 0.5, null);
  // the wet signal is added to what the output buffers hold
  plain('tone_on_bg', 48000, 3, 'tone', ['drum', 'noise']);
  plain('saw_on_bg', 44100, 3, 'saw', ['loud', 'sweep']);
  plain('silence_on_bg', 96000, 0.5, null, ['noise', 'tone']);
});

test('delay: time changes', () => {
  // a time set before anything is processed applies at once; fractional delays in samples
  for (const [sr, seconds] of [
    [48000, 0.1234],
    [44100, 0.02],
    [96000, 0.33333],
  ] as const) {
    const total = secs(sr, 3);
    // (a call of no samples in between changes nothing)
    const b = new Build(total).time(0.5).process(0).time(seconds);
    emit('delay', 'time', `first_${Math.round(seconds * 1e5)}`, sr, total, 'impulse', b.end());
  }

  // one change during a sustained tone, then more, then back
  {
    const sr = 48000;
    const total = secs(sr, 5);
    const b = new Build(total);
    b.to(secs(sr, 1)).time(0.4567);
    b.to(secs(sr, 1.5)).time(0.05);
    b.to(secs(sr, 2.2)).time(0.375);
    b.to(secs(sr, 2.2) + 7).time(0.375); // the same while fading: nothing queued
    b.to(secs(sr, 3)).time(0.375); // the same when settled: nothing happens
    emit('delay', 'time', 'tone_changes', sr, total, 'tone', b.end());
  }

  // a second change queued behind a running crossfade, replaced, cancelled
  {
    const sr = 44100;
    const total = secs(sr, 4);
    const b = new Build(total).param('feedback', 0.95).param('pan', 0.9);
    b.to(secs(sr, 0.6)).time(0.0711);
    b.to(secs(sr, 0.6) + 100).time(0.03); // queued behind the running crossfade
    b.to(secs(sr, 1.2)).time(0.25);
    b.process(50).time(0.5); // queued
    b.process(50).time(0.11); // replaces what was queued
    b.to(secs(sr, 2)).time(0.3);
    b.process(300).time(0.02); // queued
    b.process(300).time(0.3); // back to the one being faded to: the queue is emptied
    b.to(secs(sr, 2.6)).time(0.2);
    b.process(64).time(0.2).time(0.02).time(NaN).time(0.2); // several between two blocks
    emit('delay', 'time', 'queue', sr, total, 'drum', b.end());
  }

  // a knob drag: a call every 64 samples (faster than a crossfade), then every 3000 (slower)
  for (const sr of [48000, 96000]) {
    const total = secs(sr, 3.5);
    const b = new Build(total).param('feedback', 0.7);
    b.to(secs(sr, 0.5));
    for (let k = 0; k < 300; k++) b.time(0.1 + 0.5 * (k / 300)).process(64);
    for (let k = 0; k < 20; k++) b.time(0.6 - 0.02 * k).process(3000);
    emit('delay', 'time', 'drag', sr, total, sr === 48000 ? 'noise' : 'tone', b.end(100));
  }

  // out of range, not a number, the longest delay the line holds
  {
    const sr = 96000;
    const total = secs(sr, 3);
    const b = new Build(total).time(-1); // 20 ms
    b.to(secs(sr, 0.4)).time(100); // 10 s: fades to a tap that holds nothing yet
    b.to(secs(sr, 0.8)).time(NaN).time(0.02);
    b.to(secs(sr, 1.2)).time(Infinity);
    b.to(secs(sr, 1.6)).time(-Infinity);
    b.to(secs(sr, 2)).time(0).time(1e-9);
    emit('delay', 'time', 'limits', sr, total, 'drum', b.end());
  }
  // the 10 s delay heard: a hit comes back after 10 s. The line holds 2^19 samples at 44.1 kHz
  // (11.9 s), so the write head goes around once; the change after that reads across the seam.
  {
    const sr = 44100;
    const total = secs(sr, 12.6);
    const b = new Build(total).time(10).param('feedback', 1);
    b.to((1 << 19) + 1000, 441).time(0.3);
    emit('delay', 'time', 'longest', sr, total, 'burst', b.end(441));
  }

  // tempo-synced jumps: a 16th at 125 bpm times 1..16 steps, with and without triplet
  {
    const sr = 48000;
    const total = secs(sr, 6);
    const step = 60 / 125 / 4;
    const b = new Build(total).time(3 * step).param('feedback', 0.6);
    const times = [1, 2, 4, (3 * 2) / 3, 16, 8, (6 * 2) / 3, 3, 12, 1];
    for (let k = 0; k < times.length; k++) b.to(secs(sr, 0.5 + 0.45 * k)).time(times[k] * step);
    emit('delay', 'time', 'tempo', sr, total, 'drum', b.end());
  }
});

test('delay: parameters and feedback', () => {
  // feedback = 1: loud input for 2.5 s (the saturator works), then the tail for several seconds
  {
    const sr = 48000;
    const total = secs(sr, 9);
    const b = new Build(total).param('feedback', 1).param('level', 1).param('pan', 0.2).time(0.11);
    emit('delay', 'params', 'feedback1_loud', sr, total, 'loud', b.end());
  }
  {
    const sr = 44100;
    const total = secs(sr, 9);
    const b = new Build(total).param('feedback', 1).time(0.25);
    emit('delay', 'params', 'feedback1_drum', sr, total, 'drum', b.end(), ['tone', 'saw']);
  }
  // every knob at its ends, changed while sounding
  for (const sr of [48000, 44100]) {
    const total = secs(sr, 5);
    const b = new Build(total).param('feedback', 0).param('pan', 0).param('level', 1).time(0.2);
    b.to(secs(sr, 0.5)).param('pan', 1);
    b.to(secs(sr, 1)).param('feedback', 1);
    b.to(secs(sr, 1.5)).param('level', 0);
    b.to(secs(sr, 2)).param('level', 1).param('pan', 0.5);
    b.to(secs(sr, 2.5)).param('feedback', 0.5).param('pan', -2).param('level', 9);
    b.to(secs(sr, 3)).param('feedback', NaN).param('pan', Infinity).param('level', -Infinity);
    b.to(secs(sr, 3.2)).param('level', 0.7).param('volume', 0).param('', 1).param('time', 0.1);
    emit('delay', 'params', 'ends', sr, total, sr === 48000 ? 'drum' : 'noise', b.end(sr === 48000 ? 128 : 100));
  }
});

test('delay: reset', () => {
  // while a tail rings
  {
    const sr = 48000;
    const total = secs(sr, 4);
    const b = new Build(total).param('feedback', 0.8).time(0.15);
    b.to(secs(sr, 1.3)).reset();
    b.to(secs(sr, 2.9) + 13).reset().reset();
    emit('delay', 'reset', 'ringing', sr, total, 'drum', b.end());
  }
  // during a crossfade, with and without a queued time; a time set right after applies at once
  {
    const sr = 44100;
    const total = secs(sr, 4);
    const b = new Build(total).param('feedback', 0.7).time(0.1);
    b.to(secs(sr, 0.5)).time(0.3);
    b.process(500).reset(); // lands on the time being faded to
    b.to(secs(sr, 1.2)).time(0.05);
    b.process(200).time(0.2); // queued
    b.process(200).reset(); // lands on the queued one
    b.to(secs(sr, 2)).reset().time(0.07).param('pan', 0.1);
    b.to(secs(sr, 2.5)).param('level', 1).reset(); // gains jump to their targets
    emit('delay', 'reset', 'fading', sr, total, 'noise', b.end(), ['saw', 'drum']);
  }
  // at 96 kHz, before anything and at the very end
  {
    const sr = 96000;
    const total = secs(sr, 2);
    const b = new Build(total).reset().time(0.05);
    b.to(secs(sr, 1)).reset();
    b.end();
    b.reset();
    emit('delay', 'reset', 'edges', sr, total, 'sweep', b.ops);
  }
});

test('delay: the same in any sub-block split', () => {
  const sr = 48000;
  emitSplits(
    'delay',
    sr,
    secs(sr, 2),
    'drum',
    [
      [0, (b) => b.time(0.0711).param('feedback', 0.95).param('pan', 0.9)],
      [5000, (b) => b.time(0.21)],
      [5333, (b) => b.time(0.03)], // queued behind the running crossfade
      [30001, (b) => b.param('level', 1).param('feedback', 0.3)],
      [50000, (b) => b.time(0.4).param('pan', 0)],
      [70777, (b) => b.reset().time(0.05)],
      [80000, (b) => b.time(0.1)],
    ],
    ['noise', 'tone'],
  );
});

test(`delay: ${FUZZ} randomized scenarios`, () => {
  for (let i = 0; i < FUZZ; i++) fuzzDelay(i);
});

// ---------------------------------------------------------------------------------------------
// Reverb
// ---------------------------------------------------------------------------------------------

test('reverb: default settings', () => {
  const plain = (id: string, sr: number, seconds: number, input: Kind | null, bg?: [Kind, Kind]): void => {
    const total = secs(sr, seconds);
    emit('reverb', 'default', id, sr, total, input, new Build(total).end(), bg);
  };
  plain('impulse', 48000, 4, 'impulse');
  plain('burst', 44100, 4, 'burst');
  plain('drum', 48000, 6, 'drum');
  plain('drum', 96000, 4, 'drum');
  plain('drum', 88200, 2.5, 'drum');
  plain('sweep', 44100, 4.5, 'sweep');
  plain('noise', 48000, 5, 'noise');
  plain('loud', 48000, 5, 'loud');
  plain('garbage', 44100, 4, 'garbage');
  plain('silence', 48000, 0.5, null);
  // the wet signal is added to what the output buffers hold
  plain('drum_on_bg', 48000, 4, 'drum', ['saw', 'noise']);
  plain('tone_on_bg', 44100, 3, 'tone', ['loud', 'sweep']);
  plain('silence_on_bg', 96000, 0.5, null, ['noise', 'tone']);
});

test('reverb: long tails and the ends of every knob', () => {
  const fixed = (id: string, sr: number, seconds: number, input: Kind, p: Record<string, number>, block = 128): void => {
    const total = secs(sr, seconds);
    const b = new Build(total);
    for (const name of Object.keys(p)) b.param(name, p[name]);
    emit('reverb', 'tail', id, sr, total, input, b.end(block));
  };
  // decay = 1 is a 10 s RT60
  fixed('longest_hall', 48000, 10, 'burst', { size: 1, decay: 1, damp: 0, level: 1 });
  fixed('longest_room', 44100, 8, 'impulse', { size: 0, decay: 1, damp: 1 });
  fixed('longest_loud', 48000, 8, 'loud', { size: 0.7, decay: 1, damp: 0.3 }, 100);
  // the shortest decay on the longest lines: the cap on the DC gain binds
  fixed('shortest_hall', 48000, 3.5, 'drum', { size: 1, decay: 0, damp: 1 });
  fixed('shortest_room', 44100, 3.5, 'drum', { size: 0, decay: 0, damp: 0 });
  fixed('big', 96000, 6, 'burst', { size: 0.8, decay: 0.8, damp: 0.2 });
  fixed('sweep_dark', 44100, 6, 'sweep', { size: 0.9, decay: 0.7, damp: 1, level: 0.5 }, 64);
  fixed('silent', 48000, 1, 'drum', { level: 0 });
  fixed('junk', 96000, 3, 'garbage', { size: 1, decay: 1, damp: 0, level: 1 });
});

test('reverb: changes while ringing', () => {
  // size glides (the line lengths move: a pitch glide in the tail)
  for (const sr of [48000, 96000]) {
    const total = secs(sr, 5);
    const b = new Build(total).param('decay', 0.7);
    b.to(secs(sr, 0.5)).param('size', 1);
    b.to(secs(sr, 1.5)).param('size', 0);
    b.to(secs(sr, 1.6)).param('size', 0.7); // turned around mid-glide
    b.to(secs(sr, 2.5)).param('size', 0.5);
    b.to(secs(sr, 3.5)).param('size', 0.5); // the same: nothing moves
    emit('reverb', 'change', 'size', sr, total, sr === 48000 ? 'drum' : 'tone', b.end(sr === 48000 ? 128 : 96));
  }
  // decay, damp and level, to their ends and beyond
  {
    const sr = 44100;
    const total = secs(sr, 6);
    const b = new Build(total);
    b.to(secs(sr, 0.4)).param('decay', 1);
    b.to(secs(sr, 0.9)).param('damp', 1);
    b.to(secs(sr, 1.4)).param('damp', 0).param('level', 1);
    b.to(secs(sr, 1.9)).param('decay', 0);
    b.to(secs(sr, 2.2)).param('decay', 1).param('level', 0);
    b.to(secs(sr, 2.6)).param('level', 0.7).param('decay', 7).param('damp', -1);
    b.to(secs(sr, 3)).param('decay', NaN).param('size', Infinity).param('level', -Infinity);
    b.to(secs(sr, 3.3)).param('level', 0.6).param('mix', 0).param('', 1).param('time', 0.5);
    b.to(secs(sr, 3.7)).param('size', 0.2).param('decay', 0.3).param('damp', 0.6);
    emit('reverb', 'change', 'knobs', sr, total, 'noise', b.end(100));
  }
  // every knob flapping between its ends, at control rate and faster
  {
    const sr = 48000;
    const total = secs(sr, 3);
    const b = new Build(total);
    const names = ['size', 'decay', 'damp', 'level'];
    for (let k = 0; b.pos < total; k++) {
      b.param(names[k % 4], (k >> 2) & 1);
      b.process(k % 3 === 0 ? 16 : k % 3 === 1 ? 5 : 211);
    }
    emit('reverb', 'change', 'flapping', sr, total, 'drum', b.ops);
  }
});

test('reverb: reset', () => {
  // while the tail rings and while every knob glides
  {
    const sr = 48000;
    const total = secs(sr, 4);
    const b = new Build(total).param('decay', 0.8);
    b.to(secs(sr, 1.3)).reset();
    b.to(secs(sr, 2)).param('size', 1).param('decay', 0.2).param('damp', 1).param('level', 1);
    b.process(777).reset(); // everything jumps to its target
    b.to(secs(sr, 3) + 5).reset().reset();
    emit('reverb', 'reset', 'ringing', sr, total, 'drum', b.end());
  }
  // twice the same from a reset (the LFOs and the control counter start over)
  {
    const sr = 44100;
    const total = secs(sr, 3);
    const b = new Build(total).param('size', 0.8).param('decay', 0.9);
    b.to(11111, 37).reset();
    b.to(11111 + 60000, 37).reset();
    emit('reverb', 'reset', 'restart', sr, total, 'noise', b.end(37), ['tone', 'drum']);
  }
  // at 96 kHz, before anything and at the very end
  {
    const sr = 96000;
    const total = secs(sr, 2);
    const b = new Build(total).reset().param('size', 0.1);
    b.to(secs(sr, 1)).reset();
    b.end();
    b.reset();
    emit('reverb', 'reset', 'edges', sr, total, 'sweep', b.ops);
  }
});

test('reverb: the same in any sub-block split', () => {
  // the loop gains are redesigned every 16 samples on a counter of all samples processed, so
  // where the calls are cut must not matter
  for (const sr of [48000, 44100]) {
    emitSplits(
      'reverb',
      sr,
      secs(sr, 2),
      sr === 48000 ? 'drum' : 'noise',
      [
        [0, (b) => b.param('decay', 0.9)],
        [3001, (b) => b.param('size', 1)],
        [3009, (b) => b.param('damp', 0.9)],
        [20000, (b) => b.param('size', 0.1).param('level', 1)],
        [20016, (b) => b.param('decay', 0.2)],
        [41234, (b) => b.param('decay', 1).param('damp', 0)],
        [60007, (b) => b.reset().param('size', 0.6)],
        [70000, (b) => b.param('level', 0.4)],
      ],
      sr === 48000 ? undefined : ['saw', 'tone'],
    );
  }
});

test(`reverb: ${FUZZ} randomized scenarios`, () => {
  for (let i = 0; i < FUZZ; i++) fuzzReverb(i);
});

// ---------------------------------------------------------------------------------------------
// Pattern filter
// ---------------------------------------------------------------------------------------------

/** Triggers from a 16-step pattern at 120 bpm ('x' = fire) until `until` seconds, then none. */
function pattern(b: Build, sr: number, steps: string, until: number, block = 128): Build {
  const step = secs(sr, 0.125);
  for (let k = 0; k * step < secs(sr, until); k++) {
    b.to(k * step, block);
    if (steps[k % steps.length] === 'x') b.trigger();
  }
  return b;
}

test('pattern filter: default settings', () => {
  const played = (id: string, sr: number, seconds: number, input: Kind | null, p: Record<string, number> = {}): void => {
    const total = secs(sr, seconds);
    const b = new Build(total);
    for (const name of Object.keys(p)) b.param(name, p[name]);
    emit('pattern_filter', 'default', id, sr, total, input, pattern(b, sr, 'x..x..x.x...x.x.', seconds - 1).end());
  };
  played('saw', 48000, 3.5, 'saw');
  played('saw', 44100, 3.5, 'saw');
  played('saw', 96000, 3, 'saw');
  played('saw', 88200, 2.5, 'saw');
  played('drum', 44100, 3.5, 'drum');
  played('noise', 48000, 3.5, 'noise');
  played('loud', 48000, 3.5, 'loud');
  played('garbage', 44100, 3, 'garbage');
  played('burst', 48000, 2, 'burst');
  played('silence', 48000, 1.5, null);
  // band-pass
  played('bp_saw', 48000, 3.5, 'saw', { mode: 1 });
  played('bp_drum', 44100, 3.5, 'drum', { mode: 1 });
  played('bp_sweep', 96000, 3, 'sweep', { mode: 1 });
  // never triggered: a static filter
  for (const [id, sr, input] of [
    ['static_sweep', 44100, 'sweep'],
    ['static_impulse', 48000, 'impulse'],
    ['static_noise', 96000, 'noise'],
  ] as const) {
    const total = secs(sr, id === 'static_impulse' ? 1 : 3);
    emit('pattern_filter', 'default', id, sr, total, input, new Build(total).end());
  }
});

test('pattern filter: the ends of every knob', () => {
  const fixed = (id: string, sr: number, seconds: number, input: Kind, p: Record<string, number>, steps: string): void => {
    const total = secs(sr, seconds);
    const b = new Build(total);
    for (const name of Object.keys(p)) b.param(name, p[name]);
    emit('pattern_filter', 'ends', id, sr, total, input, pattern(b, sr, steps, seconds - 1.5, 64).end(64));
  };
  // the longest decay rung out (1.5 s to -20 dB), the highest resonance
  fixed('all_up_lp', 48000, 6, 'loud', { mode: 0, freq: 1, q: 1, amount: 1, decay: 1 }, 'x.......');
  fixed('all_up_bp', 44100, 6, 'saw', { mode: 1, freq: 1, q: 1, amount: 1, decay: 1 }, 'x.......');
  fixed('all_down_lp', 48000, 3, 'saw', { mode: 0, freq: 0, q: 0, amount: 0, decay: 0 }, 'x');
  fixed('all_down_bp', 96000, 3, 'drum', { mode: 1, freq: 0, q: 0, amount: 0, decay: 0 }, 'x');
  fixed('low_resonant_sweep', 48000, 5, 'sweep', { freq: 0, q: 1, amount: 1, decay: 0.7 }, 'x...');
  fixed('high_open', 44100, 4, 'noise', { freq: 1, q: 0, amount: 1, decay: 1 }, 'x.');
  fixed('ring_lp', 48000, 3, 'impulse', { freq: 0, q: 1, amount: 0 }, '.');
  fixed('ring_bp', 44100, 3, 'impulse', { mode: 1, freq: 0.2, q: 1, amount: 1, decay: 1 }, 'x...............');
  fixed('junk_bp', 96000, 4, 'garbage', { mode: 1, freq: 0.3, q: 1, amount: 0.8, decay: 0.2 }, 'x.x.');
});

test('pattern filter: changes while sounding', () => {
  // mode switches: settled, faster than the 8 ms crossfade, back and forth
  for (const sr of [48000, 44100]) {
    const total = secs(sr, 3);
    const b = new Build(total);
    b.to(secs(sr, 0.3)).param('mode', 1).trigger();
    b.to(secs(sr, 0.6)).param('mode', 0);
    b.to(secs(sr, 0.9)).param('mode', 0.5).trigger(); // 0.5 and up is band-pass
    b.process(100).param('mode', 0.49); // turned around mid-crossfade
    b.process(100).param('mode', 7);
    b.process(100).param('mode', -7);
    b.to(secs(sr, 1.5)).param('mode', Infinity).trigger();
    b.to(secs(sr, 1.8)).param('mode', NaN); // ignored
    b.to(secs(sr, 2.1)).param('mode', -Infinity);
    for (let k = 0; k < 40; k++) b.process(31).param('mode', k & 1);
    emit('pattern_filter', 'change', 'mode', sr, total, sr === 48000 ? 'saw' : 'noise', b.end());
  }
  // every knob moved while the envelope runs
  {
    const sr = 48000;
    const total = secs(sr, 5);
    const b = pattern(new Build(total), sr, 'x.x.', 0.2);
    b.to(secs(sr, 0.5)).param('freq', 1);
    b.to(secs(sr, 0.9)).param('freq', 0).trigger();
    b.to(secs(sr, 1.3)).param('q', 1);
    b.to(secs(sr, 1.7)).param('q', 0).trigger();
    b.to(secs(sr, 2.1)).param('amount', 1).param('decay', 1).trigger();
    b.to(secs(sr, 2.5)).param('amount', 0);
    b.to(secs(sr, 2.9)).param('decay', 0).param('amount', 0.5).trigger();
    b.to(secs(sr, 3.2)).param('freq', -3).param('q', 12).param('amount', NaN).param('decay', Infinity).trigger();
    b.to(secs(sr, 3.6)).param('freq', 0.5).param('cutoff', 1).param('', 0).param('level', 1).trigger();
    emit('pattern_filter', 'change', 'knobs', sr, total, 'saw', b.end(100));
  }
  // retriggers a few samples apart (the attack takes 2 ms), then one sample apart
  for (const sr of [44100, 96000]) {
    const total = secs(sr, 2);
    const b = new Build(total).param('q', 0.8).param('amount', 1);
    for (let k = 0; k < 400; k++) b.trigger().process(1 + (k % 10));
    for (let k = 0; k < 300; k++) b.trigger().process(1);
    b.to(secs(sr, 1)).trigger().trigger();
    emit('pattern_filter', 'change', 'retrigger', sr, total, 'drum', b.end());
  }
  // every knob flapping at audio rate: one sample per call
  {
    const sr = 48000;
    const total = secs(sr, 0.75);
    const b = new Build(total);
    const r = scenarioRng(0xf1a9);
    for (let i = 0; i < secs(sr, 0.25); i++) {
      if (r() < 0.3) b.trigger();
      b.param('freq', i & 1).param('q', (i >> 1) & 1).param('mode', (i >> 2) & 1);
      b.param('amount', r()).param('decay', r() * 3 - 1);
      b.process(1);
    }
    emit('pattern_filter', 'change', 'flapping', sr, total, 'loud', b.end());
  }
});

test('pattern filter: reset', () => {
  {
    const sr = 48000;
    const total = secs(sr, 3);
    const b = new Build(total).param('freq', 0.3).param('q', 0.9).param('amount', 0.7);
    b.trigger().to(5000).trigger().to(8000).reset();
    b.trigger().to(secs(sr, 1)).param('mode', 1).param('freq', 0.9).param('q', 0.1).process(50).reset(); // mid-glide
    b.to(secs(sr, 1.5)).trigger().process(20).reset(); // mid-attack
    b.to(secs(sr, 2)).reset().reset().trigger();
    emit('pattern_filter', 'reset', 'ringing', sr, total, 'noise', b.end());
  }
  {
    const sr = 44100;
    const total = secs(sr, 3);
    const b = pattern(new Build(total).param('q', 1).param('decay', 0.8), sr, 'x...', 1);
    b.to(secs(sr, 1.4), 37).reset();
    b.to(secs(sr, 2), 37).trigger().process(3000).reset();
    emit('pattern_filter', 'reset', 'restart', sr, total, 'saw', b.end(37));
  }
  {
    const sr = 96000;
    const total = secs(sr, 2);
    const b = new Build(total).reset().trigger();
    b.to(secs(sr, 1)).reset().trigger();
    b.end();
    b.reset();
    emit('pattern_filter', 'reset', 'edges', sr, total, 'sweep', b.ops);
  }
});

test('pattern filter: the same in any sub-block split', () => {
  const sr = 48000;
  emitSplits('pattern_filter', sr, secs(sr, 2), 'saw', [
    [0, (b) => b.param('q', 0.8).trigger()],
    [6000, (b) => b.trigger()],
    [6050, (b) => b.trigger().param('freq', 0.2)], // mid-attack
    [12000, (b) => b.param('mode', 1)],
    [12100, (b) => b.param('mode', 0)], // mid-crossfade
    [24001, (b) => b.param('amount', 1).param('decay', 0.9).trigger()],
    [48000, (b) => b.param('q', 0.1).param('freq', 0.7)],
    [60007, (b) => b.reset().trigger()],
    [72000, (b) => b.param('mode', 1).trigger()],
  ]);
});

test(`pattern filter: ${FUZZ} randomized scenarios`, () => {
  for (let i = 0; i < FUZZ; i++) fuzzFilter(i);
});
