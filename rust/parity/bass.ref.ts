/**
 * Parity references for the bass voice: scenarios rendered with the TypeScript units, for
 * rust/tests/parity_bass.rs to replay and compare. See rust/PORTING.md.
 *
 * A scenario of the voice is a list of operations, written as JSON next to what the TypeScript
 * voice renders from it. The voice is driven from the JSON form of the list, so both sides read
 * the same numbers. Numbers in the lists are rounded to six decimals: such values survive JSON
 * exactly, whatever the parser. NaN and the infinities, which JSON cannot carry, are strings.
 *
 * The oscillator, the ladder and the decimator are also rendered on their own, in double
 * precision (`writeF64`) and with their inputs written the same way, so a difference in the
 * voice can be traced to the unit it comes from. Those marked `exact` do nothing but arithmetic
 * per sample (no library function on a changing argument), so the Rust unit must reproduce them
 * bit for bit: the voice's f32 output cannot tell a reordered expression from the original.
 * `bass_index.json` lists everything written.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { BassVoice, decaySecondsFor, resoToFeedback, slideTauFor } from '../../src/dsp/bass/BassVoice';
import { Decimator2 } from '../../src/dsp/bass/Decimator';
import { DiodeLadder, tanhApprox } from '../../src/dsp/bass/DiodeLadder';
import { BassOscillator } from '../../src/dsp/bass/Oscillator';
import { BUSY, patternEvents, type NoteEvent, type Step } from '../../src/dsp/bass/testing';
import { Rng, midiToHz } from '../../src/dsp/util';
import type { BassSynthParam } from '../../src/model/ids';
import { scenarioRng, writeF32, writeJson } from './ref';

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'out');

/** Doubles as little-endian f64, read by `load_f64(name)` in parity_bass.rs. */
function writeF64(name: string, data: Float64Array | number[]): void {
  mkdirSync(OUT, { recursive: true });
  const f = data instanceof Float64Array ? data : Float64Array.from(data);
  writeFileSync(join(OUT, `${name}.f64`), Buffer.from(f.buffer, f.byteOffset, f.byteLength));
}

// ---- scenarios of the voice ---------------------------------------------------------------------

type Num = number | 'NaN' | 'Infinity' | '-Infinity';

type Op =
  | { op: 'param'; name: string; value: Num }
  | { op: 'noteOn'; note: Num; accent: boolean; slide: boolean }
  | { op: 'noteOff' }
  | { op: 'reset' }
  | { op: 'process'; n: number };

interface Scenario {
  sampleRate: number;
  ops: Op[];
}

function enc(x: number): Num {
  if (x !== x) return 'NaN';
  if (x === Infinity) return 'Infinity';
  if (x === -Infinity) return '-Infinity';
  return x;
}

function dec(x: Num): number {
  return typeof x === 'number' ? x : Number(x);
}

/** Six decimals: exact in JSON (see the header). */
function q(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/** What the TypeScript voice renders from a scenario. */
function render(sc: Scenario): Float32Array {
  let total = 0;
  for (const o of sc.ops) if (o.op === 'process') total += o.n;
  const out = new Float32Array(total);
  const voice = new BassVoice(sc.sampleRate);
  let pos = 0;
  for (const o of sc.ops) {
    switch (o.op) {
      case 'param':
        voice.setParam(o.name as BassSynthParam, dec(o.value));
        break;
      case 'noteOn':
        voice.noteOn(dec(o.note), o.accent, o.slide);
        break;
      case 'noteOff':
        voice.noteOff();
        break;
      case 'reset':
        voice.reset();
        break;
      case 'process':
        voice.process(out, pos, pos + o.n);
        pos += o.n;
        break;
    }
  }
  return out;
}

class Builder {
  readonly ops: Op[] = [];

  constructor(readonly sampleRate: number) {}

  param(name: string, value: number): this {
    this.ops.push({ op: 'param', name, value: enc(value) });
    return this;
  }

  params(p: Record<string, number>): this {
    for (const [name, value] of Object.entries(p)) this.param(name, value);
    return this;
  }

  on(note: number, accent = false, slide = false): this {
    this.ops.push({ op: 'noteOn', note: enc(note), accent, slide });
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

  process(n: number): this {
    this.ops.push({ op: 'process', n });
    return this;
  }

  /** `n` samples in blocks of at most `chunk`. */
  run(n: number, chunk = 128): this {
    while (n > 0) {
      const b = Math.min(n, chunk);
      this.process(b);
      n -= b;
    }
    return this;
  }

  /** Seconds to samples. */
  sec(seconds: number): number {
    return Math.round(seconds * this.sampleRate);
  }

  /** `length` samples with note events at their positions: blocks end at events and after `chunk`. */
  events(length: number, events: readonly NoteEvent[], chunk = 128): this {
    const sorted = [...events].sort((a, b) => a.at - b.at);
    let ev = 0;
    let pos = 0;
    while (pos < length) {
      while (ev < sorted.length && sorted[ev].at <= pos) {
        const e = sorted[ev++];
        if (e.type === 'on') this.on(e.note ?? 48, e.accent ?? false, e.slide ?? false);
        else this.off();
      }
      let end = Math.min(length, pos + chunk);
      if (ev < sorted.length && sorted[ev].at < end) end = sorted[ev].at;
      this.process(end - pos);
      pos = end;
    }
    return this;
  }

  scenario(): Scenario {
    return { sampleRate: this.sampleRate, ops: this.ops };
  }
}

/** Everything written, by group: parity_bass.rs walks this. */
const index: Record<string, string[]> = {
  default: [],
  pattern: [],
  corners: [],
  fuzz: [],
  edge: [],
  osc: [],
  ladder: [],
  decim: [],
};

function peak(x: Float32Array): number {
  let m = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > m) m = a;
  }
  return m;
}

/** Render a scenario and write it and its reference. The scenario must make a sound. */
function emit(group: string, name: string, b: Builder): Float32Array {
  const json = JSON.stringify(b.scenario());
  const out = render(JSON.parse(json) as Scenario);
  for (let i = 0; i < out.length; i++) {
    if (!Number.isFinite(out[i])) throw new Error(`${name}: not finite at ${i}`);
  }
  expect(peak(out), name).toBeGreaterThan(0.01);
  expect(peak(out), name).toBeLessThanOrEqual(1);
  writeJson(name, b.scenario());
  writeF32(name, out);
  index[group].push(name);
  return out;
}

function busy(sampleRate: number, bars: number, bpm: number): NoteEvent[] {
  const steps: Step[] = [];
  for (let i = 0; i < bars; i++) steps.push(...BUSY);
  return patternEvents(steps, sampleRate, bpm);
}

const RATES = [48000, 44100, 96000, 88200];

describe('bass voice', () => {
  it('default settings', () => {
    for (const fs of RATES) {
      // two bars of a busy line, then the tail
      const b = new Builder(fs);
      const bars = Math.round((60 / 130 / 4) * fs) * 32;
      b.events(bars + b.sec(0.6), busy(fs, 2, 130));
      emit('default', `bass_default_${fs}`, b);
    }
    // single notes, each left to ring out: plain, accented, slid to, held long
    for (const fs of [48000, 44100]) {
      const b = new Builder(fs);
      b.on(36).run(b.sec(0.25)).off().run(b.sec(0.5));
      b.on(43, true).run(b.sec(0.25)).off().run(b.sec(0.5));
      b.on(31).run(b.sec(0.2)).on(43, false, true).run(b.sec(0.3)).off().run(b.sec(0.5));
      b.on(24, true).run(b.sec(2.5)).off().run(b.sec(0.5));
      emit('default', `bass_default_notes_${fs}`, b);
    }
  });

  it('a busy pattern with other settings', () => {
    const sets: Record<string, number>[] = [
      { wave: 1 },
      { wave: 1, reso: 0.9, cutoff: 0.3, envmod: 0.8 },
      { reso: 1, cutoff: 0, envmod: 1, accent: 1, decay: 1 },
      { reso: 0, cutoff: 1, envmod: 0, accent: 0 },
      { tune: 0, decay: 0, slide: 0 },
      { tune: 1, wave: 1, slide: 1, decay: 0.3 },
      { cutoff: 0.7, reso: 0.85, decay: 0.2 },
      { cutoff: 0.15, reso: 0.95, envmod: 0.65, accent: 0.9, decay: 0.45, slide: 0.8 },
    ];
    sets.forEach((set, i) => {
      const fs = RATES[i % RATES.length];
      const b = new Builder(fs).params(set);
      // every other one starts from settled knobs (reset skips the smoothing from the defaults)
      if (i % 2 === 1) b.reset();
      const bars = Math.round((60 / 130 / 4) * fs) * 32;
      b.events(bars + b.sec(0.5), busy(fs, 2, 130), i % 3 === 0 ? 128 : 64 + i);
      emit('pattern', `bass_pattern_${i}`, b);
    });
  });

  it('every corner of the knob space', () => {
    const corners = [0, 1];
    let i = 0;
    for (const cutoff of corners)
      for (const reso of corners)
        for (const envmod of corners)
          for (const accent of corners)
            for (const wave of corners)
              for (const tune of corners) {
                const fs = i % 2 === 0 ? 48000 : 44100;
                const b = new Builder(fs).params({ cutoff, reso, envmod, accent, wave, tune, decay: 1 });
                const bar = Math.round((60 / 170 / 4) * fs) * 16;
                b.events(bar + b.sec(0.15), busy(fs, 1, 170));
                emit('corners', `bass_corner_${i}`, b);
                i++;
              }
  });

  it('randomized scenarios', () => {
    const rates = [48000, 44100, 48000, 44100, 96000, 48000, 44100, 88200];
    for (let seed = 1; seed <= 32; seed++) {
      emit('fuzz', `bass_fuzz_${seed}`, fuzz(seed, rates[(seed - 1) % rates.length]));
    }
    expect(index.fuzz.length).toBeGreaterThanOrEqual(20);
  });

  it('edge cases', () => {
    {
      // values that must be clamped or ignored
      const b = new Builder(48000);
      b.param('cutoff', -5).param('reso', 99).param('envmod', NaN).param('tune', Infinity).param('nonsense', 1);
      b.on(NaN).on(200, true).run(4800);
      b.on(Infinity).on(-Infinity, true, true).param('tune', -Infinity).param('wave', Infinity).run(4800);
      b.param('slide', NaN).param('slide', -3).on(40, false, true).param('', 0.5).param('wave', NaN).run(4800);
      b.param('decay', -Infinity).param('accent', 1e9).param('slide', Infinity).on(52, true, true).run(4800);
      b.off().run(4800);
      emit('edge', 'bass_edge_bad_values', b);
    }
    {
      // empty blocks, single samples, sizes that divide nothing
      const b = new Builder(48000);
      b.process(0).on(36).process(0).process(0).process(0).run(1000, 1).process(0).run(5000, 7);
      b.off().process(0).run(3001, 129).process(0).on(41, true).run(2999, 1000).off().run(5000, 333).process(0);
      emit('edge', 'bass_edge_blocks', b);
    }
    {
      // reset: while sounding, twice in a row, with a note right after, while idle
      const b = new Builder(48000).params({ cutoff: 0.7, reso: 0.85, decay: 0.2 });
      b.events(20000, busy(48000, 1, 130));
      b.reset().events(30000, busy(48000, 1, 130));
      b.reset().reset().on(50, true).run(3000).reset().on(38, false, true).run(3000).off().run(24000);
      b.reset().run(1000).param('reso', 0.1).param('wave', 1).reset().on(45).run(6000).off().run(6000);
      emit('edge', 'bass_edge_reset', b);
    }
    {
      // slides: to a note when nothing sounds, onto an accent, after a note-off, at both ends of the knob
      const b = new Builder(44100);
      b.on(40, false, true).run(2000).on(52, true, true).run(6000).off().run(100);
      b.on(45, false, true).run(5000).param('slide', 0).on(33, false, true).run(3000);
      b.param('slide', 1).on(57, true, true).run(20000).on(57, false, true).run(2000).off().run(5000);
      b.on(60).run(1000).on(24, false, true).param('slide', 0.5).run(1000).param('slide', 0.25).run(9000);
      b.off().run(4000);
      emit('edge', 'bass_edge_slides', b);
    }
    {
      // notes struck again before the last one is over: accents pile up in the sweep
      const b = new Builder(48000).params({ reso: 0.8, accent: 1 });
      for (let i = 0; i < 40; i++) b.on(36 + (i % 5), i % 3 !== 0).run(300 + 37 * (i % 4));
      b.off().on(48).off().run(2000).on(36, true).run(50).on(37, true).run(50).on(38, true).run(50).off().run(12000);
      emit('edge', 'bass_edge_retrigger', b);
    }
    {
      // a long note: the filter envelope runs out, the amp decays; then the release into silence
      const b = new Builder(44100);
      b.on(30, true).run(b.sec(3)).off().run(b.sec(0.4));
      emit('edge', 'bass_edge_hold', b);
    }
    {
      // full resonance with the cutoff swept across its range, square wave, accents
      const b = new Builder(48000).params({ reso: 1, envmod: 1, accent: 1, wave: 1, decay: 0.8 });
      const total = b.sec(3);
      for (let pos = 0; pos < total; pos += 32) {
        if (pos % 12000 === 0) b.on(29 + 7 * ((pos / 12000) % 3), pos % 24000 === 0);
        const phase = (pos / total) * 6;
        b.param('cutoff', q(Math.abs((phase % 2) - 1)));
        b.process(32);
      }
      b.off().run(b.sec(0.3));
      emit('edge', 'bass_edge_screech', b);
    }
    {
      // pitches beyond the keyboard, between the keys, and the tune knob moved under a note
      const b = new Builder(44100);
      for (const note of [200, 127, 0, -40, 1e6, -1e6, 59.5, 24.25, 96]) {
        b.on(note, note > 100).run(3000).off().run(1500);
      }
      b.on(36);
      for (let i = 0; i <= 100; i++) b.param('tune', q(i / 100)).run(150);
      for (let i = 0; i <= 10; i++) b.param('tune', q(1 - i / 10)).run(1500);
      b.off().run(3000);
      emit('edge', 'bass_edge_pitch', b);
    }
    {
      // going idle and waking: silence, knobs moved in the silence, note-offs with nothing to end
      const b = new Builder(48000);
      b.off().run(500).on(36).run(2000).off().run(48000).off().off();
      b.params({ cutoff: 0.9, reso: 0.2, wave: 1, decay: 0.1 }).run(5000);
      b.on(48, true).off().run(4000).on(36).on(38).off().on(40, true, true).run(5000).off().run(10000);
      emit('edge', 'bass_edge_idle', b);
    }
    {
      // the wave switch thrown back and forth under a note
      const b = new Builder(48000).on(33);
      [1, 0, 0.5, 0.49, 2, -1, 1, 0.999, 0.4999, 1, 0].forEach((wave, i) => b.param('wave', wave).run(300 + 250 * i));
      b.off().run(3000);
      emit('edge', 'bass_edge_wave', b);
    }
    {
      // a knob moved before every single sample, at a rate with no oversampling
      const b = new Builder(96000).on(41, true);
      for (let i = 0; i < 6000; i++) b.param('cutoff', q(i / 6000)).param('reso', q(1 - i / 6000)).process(1);
      for (let i = 0; i < 6000; i++) b.param('envmod', q(i / 3000)).param('accent', q(1.5 - i / 4000)).process(1);
      b.off().run(9600);
      emit('edge', 'bass_edge_every_sample', b);
    }
    {
      // the decay knob moved while envelopes decay
      const b = new Builder(88200).param('envmod', 0.9);
      [0, 0.25, 0.5, 0.75, 1, 0.1].forEach((decay, i) => {
        b.on(36 + 2 * i, i === 3).run(b.sec(0.05)).param('decay', decay).run(b.sec(0.25)).off().run(b.sec(0.05));
      });
      b.run(b.sec(0.3));
      emit('edge', 'bass_edge_decay', b);
    }
  });
});

const NAMES = ['wave', 'tune', 'cutoff', 'reso', 'envmod', 'decay', 'accent', 'slide'] as const;
const UNKNOWN = ['nonsense', '', 'Cutoff', 'level', 'ratio', 'cutoff '] as const;

/** A random scenario of 1 to 3 seconds: notes, knob changes and sweeps, resets, random block sizes. */
function fuzz(seed: number, sampleRate: number): Builder {
  const rnd = scenarioRng(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)];

  const paramName = (): string => (rnd() < 0.06 ? pick(UNKNOWN) : pick(NAMES));
  const paramValue = (): number => {
    const r = rnd();
    if (r < 0.12) return 0;
    if (r < 0.24) return 1;
    if (r < 0.28) return 0.5;
    if (r < 0.34) return q(-2 * rnd());
    if (r < 0.4) return q(1 + 3 * rnd());
    if (r < 0.42) return NaN;
    if (r < 0.44) return rnd() < 0.5 ? Infinity : -Infinity;
    return q(rnd());
  };
  const note = (): number => {
    const r = rnd();
    if (r < 0.8) return int(24, 60);
    if (r < 0.88) return int(0, 127);
    if (r < 0.93) return q(24 + 36 * rnd());
    if (r < 0.96) return pick([200, -40, 1e6, -1e6, 135.5]);
    if (r < 0.98) return NaN;
    return rnd() < 0.5 ? Infinity : -Infinity;
  };
  const blockSize = (): number => {
    const r = rnd();
    if (r < 0.06) return 0;
    if (r < 0.12) return 1;
    if (r < 0.4) return 128;
    if (r < 0.5) return pick([2, 3, 7, 13, 31, 37, 61, 64, 97, 127]);
    if (r < 0.95) return int(1, 128);
    return int(129, 1500);
  };

  const b = new Builder(sampleRate);
  const total = Math.round((1 + 2 * rnd()) * sampleRate);
  const events: { at: number; apply: () => void }[] = [];

  // knobs set before the first sample: they glide in from the defaults, unless a reset settles them
  if (rnd() < 0.75) for (let n = int(1, 8); n > 0; n--) b.param(paramName(), paramValue());
  if (rnd() < 0.3) b.reset();

  // notes
  const stepLen = Math.round(sampleRate * (0.04 + 0.16 * rnd()));
  if (rnd() < 0.6) {
    // a sequence under the engine's gate rules: a note that slides has no note-off before the next
    let prevSlide = false;
    for (let t = int(0, stepLen); t < total; t += stepLen) {
      if (rnd() < 0.15) {
        prevSlide = false;
        continue;
      }
      const n = note();
      const accent = rnd() < 0.35;
      const slide = prevSlide;
      events.push({ at: t, apply: () => b.on(n, accent, slide) });
      prevSlide = rnd() < 0.3;
      if (!prevSlide) events.push({ at: t + (stepLen >> 1), apply: () => b.off() });
    }
  } else {
    // anything at any time
    for (let t = int(0, stepLen); t < total; t += int(1, 2 * stepLen)) {
      if (rnd() < 0.7) {
        const n = note();
        const accent = rnd() < 0.4;
        const slide = rnd() < 0.4;
        events.push({ at: t, apply: () => b.on(n, accent, slide) });
      } else {
        events.push({ at: t, apply: () => b.off() });
      }
    }
  }

  // knobs changed while it sounds
  const paramGap = Math.round(sampleRate * (0.004 + 0.12 * rnd()));
  for (let t = int(0, paramGap); t < total; t += int(1, 2 * paramGap)) {
    const name = paramName();
    const value = paramValue();
    events.push({ at: t, apply: () => b.param(name, value) });
  }

  // knobs swept (as automation does it), a little beyond both ends of the range
  for (let sweeps = int(0, 3); sweeps > 0; sweeps--) {
    const name = pick(NAMES);
    const from = 1.2 * rnd() - 0.1;
    const to = 1.2 * rnd() - 0.1;
    const start = int(0, total - 1);
    const len = Math.round(sampleRate * (0.03 + 0.4 * rnd()));
    const every = int(8, 200);
    for (let t = 0; t < len && start + t < total; t += every) {
      const value = q(from + ((to - from) * t) / len);
      events.push({ at: start + t, apply: () => b.param(name, value) });
    }
  }

  // resets, some with a note right behind them
  for (let resets = (seed % 3 === 0 ? 1 : 0) + (rnd() < 0.4 ? 1 : 0); resets > 0; resets--) {
    const at = int(Math.round(total * 0.15), Math.round(total * 0.9));
    const again = rnd() < 0.5;
    const n = int(24, 60);
    const accent = rnd() < 0.5;
    const slide = rnd() < 0.5;
    events.push({
      at,
      apply: () => {
        b.reset();
        if (again) b.on(n, accent, slide);
      },
    });
  }

  events.sort((x, y) => x.at - y.at);
  let ev = 0;
  let pos = 0;
  while (pos < total) {
    while (ev < events.length && events[ev].at <= pos) events[ev++].apply();
    let n = Math.min(blockSize(), total - pos);
    if (ev < events.length && events[ev].at < pos + n) n = events[ev].at - pos;
    b.process(n);
    pos += n;
  }
  return b;
}

// ---- the parts on their own, in double precision ---------------------------------------------------

describe('bass voice parts', () => {
  it('oscillator', () => {
    const run = (
      name: string,
      fsi: number,
      n: number,
      dtAt: (i: number) => number,
      mixAt: (i: number) => number,
      resets: number[] = [],
    ): void => {
      const osc = new BassOscillator(fsi);
      const dt = new Float64Array(n);
      const mix = new Float64Array(n);
      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        if (resets.includes(i)) osc.reset();
        dt[i] = dtAt(i);
        mix[i] = mixAt(i);
        osc.mix = mix[i];
        y[i] = osc.next(dt[i]);
      }
      writeF64(`${name}_dt`, dt);
      writeF64(`${name}_mix`, mix);
      writeF64(name, y);
      writeJson(name, { sampleRate: fsi, resets, exact: true });
      index.osc.push(name);
    };
    const notes = [24, 36, 48, 60, 72, 96, 31.5];
    const stepped = (fsi: number) => (i: number) => midiToHz(notes[Math.floor(i / 4000) % notes.length]) / fsi;

    run('bass_osc_saw', 96000, 28000, stepped(96000), () => 0);
    run('bass_osc_square', 88200, 28000, stepped(88200), () => 1);
    // the cross-fade of the wave switch: a one-pole from 0 to exactly 1, then back to exactly 0
    let fade = 0;
    run('bass_osc_xfade', 88200, 13000, () => midiToHz(36) / 88200, (i) => {
      const target = i >= 500 && i < 6500 ? 1 : 0;
      fade += (target - fade) * 0.0075;
      if (Math.abs(target - fade) < 1e-9) fade = target;
      return fade;
    });
    // a glide over the whole range and back, half saw half square, with resets
    run(
      'bass_osc_glide',
      96000,
      30000,
      (i) => (20 * Math.pow(250, 1 - Math.abs(i / 15000 - 1))) / 96000,
      () => 0.5,
      [5000, 5001, 12345],
    );
    // increments at and beyond the ends of what the voice asks for; the resets before 0.25 and 0.5
    // start those from phase 0, so that the phase lands on exactly 1
    const odd = [0, 0.49, 0.3, 1e-9, 5000 / 88200, 0.25, 0.5, 1e-3];
    const mixes = [0, 1, 0.3, 1, 0, 0.999, 1e-6];
    run(
      'bass_osc_extremes',
      88200,
      16000,
      (i) => odd[Math.floor(i / 500) % odd.length],
      (i) => mixes[Math.floor(i / 700) % mixes.length],
      [2500, 3000, 8000, 10500, 11000],
    );
  });

  it('diode ladder', () => {
    const run = (
      name: string,
      fsi: number,
      n: number,
      xAt: (i: number) => number,
      frAt: (i: number) => number,
      kAt: (i: number) => number,
      exact: boolean,
      resets: number[] = [],
      flushEvery = 0,
    ): Float64Array => {
      const ladder = new DiodeLadder(fsi, 40);
      const x = new Float64Array(n);
      const fr = new Float64Array(n);
      const k = new Float64Array(n);
      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        if (resets.includes(i)) ladder.reset();
        if (flushEvery > 0 && i % flushEvery === 0) ladder.flush();
        x[i] = xAt(i);
        fr[i] = frAt(i);
        k[i] = kAt(i);
        ladder.setCutoff(fr[i]);
        ladder.k = k[i];
        y[i] = ladder.process(x[i]);
        if (!Number.isFinite(y[i])) throw new Error(`${name}: not finite at ${i}`);
      }
      writeF64(`${name}_x`, x);
      writeF64(`${name}_fr`, fr);
      writeF64(`${name}_k`, k);
      writeF64(name, y);
      writeJson(name, { sampleRate: fsi, feedbackHpHz: 40, resets, flushEvery, exact });
      index.ladder.push(name);
      return y;
    };
    const source = (fsi: number, note: number, mix: number): (() => number) => {
      const osc = new BassOscillator(fsi);
      osc.mix = mix;
      const dt = midiToHz(note) / fsi;
      return () => 0.7 * osc.next(dt);
    };
    const kMax = 0.99 * 17;

    {
      // a saw at a few cutoffs and each amount of resonance
      const saw = source(96000, 36, 0);
      const frs = [300, 1000, 2400, 9000, 18000];
      const ks = [0, 4, 10, kMax];
      const frAt = (i: number): number => frs[Math.floor(i / 4000)];
      const kAt = (i: number): number => ks[Math.floor(i / 1000) % ks.length];
      run('bass_ladder_saw', 96000, 20000, saw, frAt, kAt, true);
    }
    {
      // full resonance, the cutoff swept from below its floor to above its ceiling
      const square = source(88200, 29, 1);
      run('bass_ladder_sweep', 88200, 40000, square, (i) => 2 * Math.pow(25000, i / 40000), () => kMax, false);
    }
    {
      // more feedback than the voice ever asks for: the loop oscillates by itself, held by the tanh
      const y = run(
        'bass_ladder_selfosc',
        96000,
        30000,
        (i) => (i === 10 ? 1 : 0),
        (i) => (i < 15000 ? 1000 : 4000),
        (i) => (i < 20000 ? 17.5 : 25),
        true,
      );
      expect(Math.max(...y.subarray(29000))).toBeGreaterThan(0.01);
    }
    {
      // loud noise, cutoff and resonance jumping, and input the clamps exist for
      const rng = new Rng(77);
      const wild = new Map<number, number>([
        [1000, 1e6],
        [2000, -1e6],
        [3000, NaN],
        [4000, Infinity],
        [5000, -Infinity],
        [5001, 1e300],
      ]);
      const wildFr = new Map<number, number>([
        [6000, NaN],
        [6001, -100],
        [6002, Infinity],
        [6003, 5],
        [6004, 0],
      ]);
      let fr = 1000;
      let k = 8;
      run(
        'bass_ladder_noise',
        88200,
        20000,
        (i) => wild.get(i) ?? 5 * rng.noise(),
        (i) => {
          if (i % 64 === 0) fr = 20 * Math.pow(1000, rng.next());
          return wildFr.get(i) ?? fr;
        },
        (i) => {
          if (i % 100 === 0) k = 17 * rng.next();
          return k;
        },
        false,
        [9000, 15000],
      );
    }
    {
      // a burst, then silence long enough for the states to fall below the flush threshold: from
      // there on the output is exactly zero, until the next burst
      const saw = source(88200, 40, 0);
      const burst = (i: number): boolean => i < 2000 || i >= 80000;
      const x = (i: number): number => (burst(i) ? saw() : 0);
      const y = run('bass_ladder_flush', 88200, 90000, x, () => 2400, () => 0.5, true, [85000], 4096);
      const firstZero = y.indexOf(0, 2000);
      expect(firstZero).toBeGreaterThan(10000);
      expect(firstZero).toBeLessThan(70000);
      expect(y[firstZero - 1]).not.toBe(0);
    }
  });

  it('decimator', () => {
    const run = (name: string, x: Float64Array, resets: number[] = []): void => {
      const decim = new Decimator2();
      const y = new Float64Array(x.length >> 1);
      for (let i = 0; i < y.length; i++) {
        if (resets.includes(i)) decim.reset();
        y[i] = decim.process(x[2 * i], x[2 * i + 1]);
      }
      writeF64(`${name}_x`, x);
      writeF64(name, y);
      writeJson(name, { resets, exact: true });
      index.decim.push(name);
    };
    // the two impulse responses between them are the filter's taps
    const even = new Float64Array(400);
    even[0] = 1;
    run('bass_decim_impulse_even', even);
    const odd = new Float64Array(400);
    odd[1] = 1;
    run('bass_decim_impulse_odd', odd);
    run('bass_decim_dc', new Float64Array(400).fill(1));
    const rng = new Rng(4321);
    const noise = new Float64Array(20000);
    for (let i = 0; i < noise.length; i++) noise[i] = rng.noise();
    run('bass_decim_noise', noise, [2500, 2501, 7777]);
  });

  it('knob curves and the tanh approximation', () => {
    const rnd = scenarioRng(99);
    const knobs: number[] = [-1e9, -1, -0.001, 1.001, 2, 1e9];
    for (let i = 0; i <= 128; i++) knobs.push(i / 128);
    for (let i = 0; i < 400; i++) knobs.push(1.2 * rnd() - 0.1);
    writeF64('bass_curve_knob', knobs);
    writeF64('bass_curve_decay', knobs.map(decaySecondsFor));
    writeF64('bass_curve_slide', knobs.map(slideTauFor));
    writeF64('bass_curve_reso', knobs.map(resoToFeedback));

    const xs: number[] = [0, -0, 4.9, -4.9, 4.9000001, -4.9000001, 1e300, -1e300, Infinity, -Infinity];
    for (let i = -384; i <= 384; i++) xs.push(i / 64);
    for (let i = 0; i < 400; i++) xs.push(12 * rnd() - 6);
    writeF64('bass_curve_tanh_x', xs);
    writeF64('bass_curve_tanh', xs.map(tanhApprox));
  });

  it('the math calls the voice makes, as JavaScript evaluates them', () => {
    // Not a check of the port: these tell which library functions differ in the last place
    // between JavaScript and the Rust side, to explain samples that are not bit-identical.
    const rnd = scenarioRng(7);
    const n = 20000;
    const semis = new Float64Array(n);
    const oct = new Float64Array(n);
    const over = new Float64Array(n);
    const angle = new Float64Array(n);
    const arg = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      semis[i] = 12 + 72 * rnd();
      oct[i] = 6 * rnd();
      over[i] = 0.8 + 1.5 * rnd();
      angle[i] = 0.42 * Math.PI * rnd();
      arg[i] = -1 / (20 + 250000 * rnd() ** 3);
    }
    writeF64('bass_math_semis', semis);
    writeF64('bass_math_pitch', semis.map((s) => 440 * Math.pow(2, (s - 69) / 12)));
    writeF64('bass_math_oct', oct);
    writeF64('bass_math_cutoff', oct.map((o) => 300 * Math.pow(2, o)));
    writeF64('bass_math_over', over);
    writeF64('bass_math_ceiling', over.map((v) => 0.8 + 0.2 * Math.tanh((v - 0.8) * 5)));
    writeF64('bass_math_angle', angle);
    writeF64('bass_math_tan', angle.map((a) => Math.tan(a)));
    writeF64('bass_math_arg', arg);
    writeF64('bass_math_exp', arg.map((a) => Math.exp(a)));
    writeF64('bass_math_const', [1 / Math.log(20), Math.sin((Math.PI * 31) / 2), Math.pow(6, 0), Math.pow(100, 0.7)]);
  });
});

afterAll(() => {
  writeJson('bass_index', index);
});
