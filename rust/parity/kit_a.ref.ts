/**
 * Parity references for Kit A (src/dsp/drums/kitA), compared by rust/tests/parity_kit_a.rs.
 * See rust/PORTING.md.
 *
 * Every scenario is a list of operations. It is run here on the TypeScript KitA and written out
 * both as the list (kit_a_<name>.json) and as the rendered samples (kit_a_<name>.f32); the Rust
 * test replays the list on its KitA. kit_a_manifest.json names all the scenarios.
 *
 * Operations:
 *   { op: 'param', voice, name, value, bits }   setVoiceParam(voice, name, value)
 *   { op: 'accent', value, bits }               setAccent(value)
 *   { op: 'trigger', voice, accent }            trigger(voice index, accent)
 *   { op: 'process', n }                        process(out, pos, pos + n), then pos += n
 *   { op: 'reset' }                             reset()
 *
 * `bits` is the value's IEEE 754 bit pattern (16 hex digits) and is what both sides use: JSON
 * cannot carry NaN or the infinities, and this way the value does not depend on how a JSON reader
 * rounds decimals. `value` is there for people (null for NaN and the infinities).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { KitA } from '../../src/dsp/drums/kitA/KitA';
import { KIT_A_VOICE_PARAMS, KIT_A_VOICES } from '../../src/model/ids';
import { scenarioRng, writeF32, writeJson } from './ref';

type Op =
  | { op: 'param'; voice: string; name: string; value: number | null; bits: string }
  | { op: 'accent'; value: number | null; bits: string }
  | { op: 'trigger'; voice: number; accent: boolean }
  | { op: 'process'; n: number }
  | { op: 'reset' };

interface Scenario {
  name: string;
  group: string;
  sr: number;
  ops: Op[];
}

const bitsView = new DataView(new ArrayBuffer(8));

function toBits(x: number): string {
  bitsView.setFloat64(0, x);
  return bitsView.getBigUint64(0).toString(16).padStart(16, '0');
}

function fromBits(bits: string): number {
  bitsView.setBigUint64(0, BigInt(`0x${bits}`));
  return bitsView.getFloat64(0);
}

/** The JSON form of a number: itself where JSON can carry it, plus its exact bits. */
function num(x: number): { value: number | null; bits: string } {
  return { value: Number.isFinite(x) ? x : null, bits: toBits(x) };
}

type Rand = () => number;

/** Size of the next `process` call when the kit is at `pos` and may run up to `end` (0 is allowed). */
type Splitter = (pos: number, end: number) => number;

/** Blocks on a fixed grid of `q` samples, cut at events: what the engine does with its render quantum. */
function quantum(q = 128): Splitter {
  return (pos, end) => Math.min(end, (Math.floor(pos / q) + 1) * q) - pos;
}

/** One call per stretch between events, however long. */
const whole: Splitter = (pos, end) => end - pos;

/** Calls of exactly `k` samples. */
function fixed(k: number): Splitter {
  return (pos, end) => Math.min(k, end - pos);
}

const ODD_SIZES = [2, 3, 7, 13, 31, 97, 127, 128, 129, 131, 255, 257, 509];

/** Random call sizes: empty calls, single samples, sizes that are multiples of nothing, sizes past the kit's 128-sample chunk. */
function randomSizes(r: Rand): Splitter {
  return (pos, end) => {
    const left = end - pos;
    const u = r();
    let n: number;
    if (u < 0.08) n = 0;
    else if (u < 0.16) n = 1;
    else if (u < 0.56) n = 1 + Math.floor(r() * 128);
    else if (u < 0.76) n = ODD_SIZES[Math.floor(r() * ODD_SIZES.length)];
    else if (u < 0.95) n = 129 + Math.floor(r() * 900);
    else n = left;
    return Math.min(n, left);
  };
}

/** Events at sample times; `build` turns them into the operation list with `process` calls in between. */
class Timeline {
  private readonly events: { at: number; seq: number; op: Op }[] = [];

  private add(at: number, op: Op): this {
    this.events.push({ at: Math.max(0, Math.round(at)), seq: this.events.length, op });
    return this;
  }

  param(at: number, voice: string, name: string, value: number): this {
    return this.add(at, { op: 'param', voice, name, ...num(value) });
  }

  accent(at: number, value: number): this {
    return this.add(at, { op: 'accent', ...num(value) });
  }

  hit(at: number, voice: number, accent = false): this {
    return this.add(at, { op: 'trigger', voice, accent });
  }

  reset(at: number): this {
    return this.add(at, { op: 'reset' });
  }

  /** Events in time order (those at the same sample in the order they were added); events past `length` are dropped. */
  build(length: number, split: Splitter): Op[] {
    const sorted = [...this.events].sort((a, b) => a.at - b.at || a.seq - b.seq);
    const ops: Op[] = [];
    let pos = 0;
    let i = 0;
    for (;;) {
      while (i < sorted.length && sorted[i].at <= pos) ops.push(sorted[i++].op);
      if (pos >= length) break;
      const end = i < sorted.length ? Math.min(length, sorted[i].at) : length;
      while (pos < end) {
        const n = Math.max(0, Math.min(end - pos, Math.floor(split(pos, end))));
        ops.push({ op: 'process', n });
        pos += n;
      }
    }
    return ops;
  }
}

function run(sc: Scenario): Float32Array {
  let total = 0;
  for (const o of sc.ops) if (o.op === 'process') total += o.n;
  // Not zeros: `process` has to overwrite.
  const out = new Float32Array(total).fill(7);
  const kit = new KitA(sc.sr);
  let pos = 0;
  for (const o of sc.ops) {
    switch (o.op) {
      case 'param':
        kit.setVoiceParam(o.voice, o.name, fromBits(o.bits));
        break;
      case 'accent':
        kit.setAccent(fromBits(o.bits));
        break;
      case 'trigger':
        kit.trigger(o.voice, o.accent);
        break;
      case 'process':
        kit.process(out, pos, pos + o.n);
        pos += o.n;
        break;
      case 'reset':
        kit.reset();
        break;
    }
  }
  return out;
}

function peak(x: Float32Array): number {
  let m = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > m) m = a;
  }
  return m;
}

/** Index after the last non-zero sample (0 if all zero). */
function soundEnd(x: Float32Array): number {
  for (let i = x.length - 1; i >= 0; i--) if (x[i] !== 0) return i + 1;
  return 0;
}

const manifest: { name: string; group: string; sr: number; samples: number; peak: number }[] = [];

/** Render a scenario and write it and its samples. Returns the samples for the generator's own sanity checks. */
function emit(group: string, name: string, sr: number, ops: Op[]): Float32Array {
  const sc: Scenario = { name: `kit_a_${name}`, group, sr, ops };
  const out = run(sc);
  for (let i = 0; i < out.length; i++) {
    if (!Number.isFinite(out[i])) throw new Error(`${sc.name}: sample ${i} is ${out[i]}`);
  }
  writeJson(sc.name, sc);
  writeF32(sc.name, out);
  manifest.push({ name: sc.name, group, sr, samples: out.length, peak: peak(out) });
  return out;
}

const V = Object.fromEntries(KIT_A_VOICES.map((id, i) => [id, i])) as Record<(typeof KIT_A_VOICES)[number], number>;
const N_VOICES = KIT_A_VOICES.length;

function srTag(sr: number): string {
  return sr === 48000 ? '48k' : sr === 44100 ? '44k' : sr === 96000 ? '96k' : sr === 88200 ? '88k' : `${sr}`;
}

/** Set every knob of every voice (and the kit accent) to `value` at `at`. */
function allParams(t: Timeline, at: number, value: number): void {
  for (const id of KIT_A_VOICES) for (const p of KIT_A_VOICE_PARAMS[id]) t.param(at, id, p, value);
  t.accent(at, value);
}

/** A busy 16-step bar at 125 BPM (16th = 120 ms) using all 11 voices, with accents on the beats. */
function busyBar(t: Timeline, sr: number, bars: number): number {
  const step = Math.round(0.12 * sr);
  const rows: Record<(typeof KIT_A_VOICES)[number], number[]> = {
    bd: [0, 4, 8, 11, 12],
    sd: [4, 12, 15],
    lt: [2, 14],
    mt: [6, 13],
    ht: [10],
    rs: [3, 7, 11],
    cp: [4, 12],
    cb: [5, 9],
    cy: [0],
    oh: [2, 6, 10, 14],
    ch: [0, 1, 3, 4, 5, 7, 8, 9, 11, 12, 13, 15],
  };
  for (let b = 0; b < bars; b++) {
    for (const id of KIT_A_VOICES) {
      for (const s of rows[id]) t.hit((b * 16 + s) * step, V[id], s % 4 === 0);
    }
  }
  return bars * 16 * step;
}

afterAll(() => {
  writeJson('kit_a_manifest', { voices: KIT_A_VOICES, scenarios: manifest });
});

describe('kit A: every voice alone at default settings', () => {
  // Long enough for each voice to ring out and stop (checked below).
  const seconds: Record<(typeof KIT_A_VOICES)[number], number> = {
    bd: 1.1,
    sd: 0.9,
    lt: 1.2,
    mt: 1.0,
    ht: 0.9,
    rs: 0.3,
    cp: 0.8,
    cb: 1.1,
    cy: 2.0,
    oh: 0.8,
    ch: 0.3,
  };
  // Plain and accented at 48 and 44.1 kHz; plain at 96 kHz.
  const cases: [number, boolean][] = [
    [48000, false],
    [48000, true],
    [44100, false],
    [44100, true],
    [96000, false],
  ];
  for (const [sr, accent] of cases) {
    it(`${sr} Hz${accent ? ', accented' : ''}`, () => {
      for (const id of KIT_A_VOICES) {
        // Not at sample 0, so the render starts with silence, and not on a block boundary.
        const t = new Timeline().hit(37, V[id], accent);
        const length = Math.round(seconds[id] * sr);
        const out = emit('voice', `voice_${id}${accent ? '_acc' : ''}_${srTag(sr)}`, sr, t.build(length, quantum()));
        expect(peak(out), id).toBeGreaterThan(0.3);
        // The tail rang out and the voice stopped: exact zeros at the end.
        expect(soundEnd(out), id).toBeLessThan(length - 0.02 * sr);
      }
    });
  }
});

describe('kit A: a pattern at default settings', () => {
  it.each([48000, 44100, 96000, 88200])('two busy bars at %i Hz', (sr) => {
    const t = new Timeline();
    const end = busyBar(t, sr, 2);
    const out = emit('pattern', `pattern_${srTag(sr)}`, sr, t.build(end + Math.round(1.2 * sr), quantum()));
    expect(peak(out)).toBeGreaterThan(0.5);
  });
});

describe('kit A: edge cases', () => {
  const rates = [48000, 44100];

  it('the closed hat chokes the open hat', () => {
    for (const sr of [...rates, 96000]) {
      const ms = sr / 1000;
      const t = new Timeline();
      // Choke in the middle of the ring.
      t.hit(0, V.oh).hit(50 * ms, V.ch);
      // Choke three samples in, then a new open hat while the old one fades (it starts un-choked).
      t.hit(150 * ms, V.oh, true).hit(150 * ms + 3, V.ch).hit(151 * ms + 3, V.oh);
      // Both at the same sample, in both orders.
      t.hit(300 * ms, V.ch).hit(300 * ms, V.oh);
      t.hit(450 * ms, V.oh).hit(450 * ms, V.ch, true);
      // A long open hat choked twice.
      t.param(590 * ms, 'oh', 'decay', 1).hit(600 * ms, V.oh).hit(900 * ms, V.ch, true).hit(920 * ms, V.ch);
      // The shortest open hat, choked a millisecond in; then a choke with nothing ringing.
      t.param(1190 * ms, 'oh', 'decay', 0).hit(1200 * ms, V.oh, true).hit(1201 * ms, V.ch);
      t.hit(1700 * ms, V.ch).hit(1701 * ms, V.oh);
      const out = emit('edge', `edge_choke_${srTag(sr)}`, sr, t.build(2200 * ms, randomSizes(scenarioRng(sr + 1))));
      expect(peak(out)).toBeGreaterThan(0.3);
    }
  });

  it('rapid retriggers of every voice', () => {
    for (const sr of rates) {
      const t = new Timeline();
      // Gaps in samples: shorter than, equal to and longer than the 2 ms de-click ramp.
      const gaps = [1, 5, 17, Math.round(0.001 * sr), Math.round(0.002 * sr), Math.round(0.002 * sr) + 1, 200, 1000, 2500];
      for (let v = 0; v < N_VOICES; v++) {
        let at = Math.round(v * 0.2 * sr) + 11;
        t.hit(at, v, v % 2 === 1);
        gaps.forEach((g, k) => {
          at += g;
          t.hit(at, v, (v + k) % 2 === 0);
        });
      }
      const length = Math.round((N_VOICES * 0.2 + 2) * sr);
      const split = sr === 48000 ? quantum() : randomSizes(scenarioRng(77));
      const out = emit('edge', `edge_retrigger_${srTag(sr)}`, sr, t.build(length, split));
      expect(peak(out)).toBeGreaterThan(0.5);
    }
  });

  it('reset in the middle of every voice', () => {
    for (const sr of rates) {
      const ms = sr / 1000;
      const t = new Timeline();
      // Before anything has sounded, and twice in a row.
      t.reset(0).reset(0);
      for (let v = 0; v < N_VOICES; v++) {
        const at = (20 + v * 120) * ms;
        t.hit(at, v, v % 3 === 0).reset(at + 30 * ms).hit(at + 40 * ms, v, v % 3 !== 0);
      }
      // Everything at once, reset, and everything again at the very same sample.
      const all = (20 + N_VOICES * 120) * ms;
      for (let v = 0; v < N_VOICES; v++) t.hit(all, v, true);
      t.reset(all + 20 * ms);
      for (let v = 0; v < N_VOICES; v++) t.hit(all + 20 * ms, v, false);
      // And a reset that leaves silence, with parameters kept.
      t.param(all + 400 * ms, 'bd', 'decay', 0.9).param(all + 400 * ms, 'cy', 'tone', 0.1).reset(all + 500 * ms);
      t.hit(all + 600 * ms, V.bd).hit(all + 600 * ms, V.cy);
      const length = Math.round(all + 3000 * ms);
      const out = emit('edge', `edge_reset_${srTag(sr)}`, sr, t.build(length, randomSizes(scenarioRng(sr + 3))));
      expect(peak(out)).toBeGreaterThan(0.5);
    }
  });

  it('level changes while sounding and while idle', () => {
    for (const sr of rates) {
      const ms = sr / 1000;
      const t = new Timeline();
      // A second change in the middle of the 5 ms ramp of the first; down to nothing and back.
      t.hit(0, V.bd).param(10 * ms, 'bd', 'level', 0.2).param(12 * ms, 'bd', 'level', 1);
      t.param(100 * ms, 'bd', 'level', 0).param(100 * ms + 1, 'bd', 'level', 0.8);
      // A retrigger (de-click) in the middle of a ramp.
      t.hit(200 * ms, V.cy, true).param(250 * ms, 'cy', 'level', 0.3).hit(251 * ms, V.cy);
      t.param(400 * ms, 'cy', 'level', 1);
      // Set while idle: snapped at the trigger.
      t.param(400 * ms, 'sd', 'level', 0.5).hit(410 * ms, V.sd).param(420 * ms, 'sd', 'level', 0);
      t.param(430 * ms, 'sd', 'level', 1).hit(440 * ms, V.sd, true);
      // On the trigger's own sample, and across a choke.
      t.hit(600 * ms, V.oh).param(600 * ms, 'oh', 'level', 0.1).hit(650 * ms, V.ch).param(651 * ms, 'oh', 'level', 1);
      t.param(652 * ms, 'ch', 'level', 0.4);
      // Every voice ramping at once.
      for (let v = 0; v < N_VOICES; v++) t.hit(900 * ms, v, v % 2 === 0);
      for (let v = 0; v < N_VOICES; v++) t.param(903 * ms + v, KIT_A_VOICES[v], 'level', v / (N_VOICES - 1));
      for (let v = 0; v < N_VOICES; v++) t.param(940 * ms, KIT_A_VOICES[v], 'level', 0.8);
      const out = emit('edge', `edge_level_${srTag(sr)}`, sr, t.build(3200 * ms, randomSizes(scenarioRng(sr + 4))));
      expect(peak(out)).toBeGreaterThan(0.5);
    }
  });

  it('every knob at exactly 0 and at exactly 1', () => {
    for (const sr of rates) {
      const ms = sr / 1000;
      const t = new Timeline();
      // Level 0 is silence, so the levels stay at their default for the first two rounds.
      const knobs = (at: number, value: number) => {
        for (const id of KIT_A_VOICES) {
          for (const p of KIT_A_VOICE_PARAMS[id]) if (p !== 'level') t.param(at, id, p, value);
        }
        t.accent(at, value);
      };
      knobs(0, 0);
      for (let v = 0; v < N_VOICES; v++) t.hit((10 + v * 30) * ms, v, v % 2 === 0);
      const second = 1300 * ms;
      knobs(second, 1);
      for (let v = 0; v < N_VOICES; v++) t.hit(second + (10 + v * 30) * ms, v, v % 2 === 0);
      // Everything at 1, levels included; then levels at 0 (exact silence from idle voices).
      const third = second + 5200 * ms;
      allParams(t, third, 1);
      for (let v = 0; v < N_VOICES; v++) t.hit(third + (10 + v * 30) * ms, v, v % 2 === 1);
      const fourth = third + 5200 * ms;
      allParams(t, fourth, 0);
      for (let v = 0; v < N_VOICES; v++) t.hit(fourth + (10 + v * 30) * ms, v, true);
      const out = emit('edge', `edge_extremes_${srTag(sr)}`, sr, t.build(Math.round(fourth + 600 * ms), quantum()));
      expect(peak(out)).toBeGreaterThan(0.5);
      // The round with every level at 0.
      expect(peak(out.subarray(Math.round(fourth + 10 * ms)))).toBe(0);
    }
  });

  it('single-sample calls and one call per stretch', () => {
    for (const sr of rates) {
      const one = new Timeline();
      busyBar(one, sr, 1);
      emit('edge', `edge_blocks_1_${srTag(sr)}`, sr, one.build(Math.round(0.5 * sr), fixed(1)));
      const big = new Timeline();
      const end = busyBar(big, sr, 2);
      emit('edge', `edge_blocks_whole_${srTag(sr)}`, sr, big.build(end + Math.round(1.5 * sr), whole));
    }
  });

  it('decay knobs act at once, the other knobs at the next trigger', () => {
    for (const sr of rates) {
      const ms = sr / 1000;
      const t = new Timeline();
      // Immediate: bd, cy, oh decay on a ringing hit.
      t.param(0, 'bd', 'decay', 1).hit(5 * ms, V.bd).param(55 * ms, 'bd', 'decay', 0).param(85 * ms, 'bd', 'decay', 0.7);
      t.hit(300 * ms, V.cy).param(400 * ms, 'cy', 'decay', 0).param(450 * ms, 'cy', 'decay', 1);
      t.param(500 * ms, 'cy', 'decay', 0.2);
      t.hit(700 * ms, V.oh).param(720 * ms, 'oh', 'decay', 1).param(760 * ms, 'oh', 'decay', 0);
      // Latched: changed while ringing, heard on the next hit.
      t.param(1000 * ms, 'bd', 'tone', 0).hit(1001 * ms, V.bd, true).param(1020 * ms, 'bd', 'tone', 1);
      t.hit(1060 * ms, V.bd, true);
      t.param(1200 * ms, 'sd', 'tone', 0).param(1200 * ms, 'sd', 'snappy', 1).hit(1201 * ms, V.sd);
      t.param(1210 * ms, 'sd', 'tone', 1).param(1210 * ms, 'sd', 'snappy', 0).hit(1300 * ms, V.sd, true);
      ['lt', 'mt', 'ht'].forEach((id, k) => {
        const at = (1500 + k * 150) * ms;
        t.param(at, id, 'tune', 0).hit(at + 1, V.lt + k).param(at + 10 * ms, id, 'tune', 1).hit(at + 60 * ms, V.lt + k, true);
      });
      t.param(2000 * ms, 'cy', 'tone', 0).hit(2001 * ms, V.cy).param(2050 * ms, 'cy', 'tone', 1).hit(2200 * ms, V.cy, true);
      // The kit accent is latched too.
      t.accent(2400 * ms, 1).hit(2401 * ms, V.rs, true).accent(2402 * ms, 0).hit(2460 * ms, V.rs, true);
      t.accent(2500 * ms, 0.3).hit(2501 * ms, V.cb, true).hit(2501 * ms, V.cp, true);
      const out = emit('edge', `edge_knobs_${srTag(sr)}`, sr, t.build(4000 * ms, randomSizes(scenarioRng(sr + 7))));
      expect(peak(out)).toBeGreaterThan(0.5);
    }
  });

  it('metal voices sharing the oscillator bank', () => {
    for (const sr of [...rates, 96000]) {
      const ms = sr / 1000;
      const t = new Timeline();
      // Closed hats keep the bank running; a cymbal and an open hat start on the running bank.
      for (let k = 0; k < 12; k++) t.hit(k * 40 * ms, V.ch, k % 4 === 0);
      t.hit(200 * ms, V.cy, true).hit(330 * ms, V.oh);
      // Cymbal retriggered while it rings, with hats on top.
      t.hit(700 * ms, V.cy).hit(705 * ms, V.cy, true).hit(800 * ms, V.oh, true).hit(850 * ms, V.ch);
      // All three stop; the next hit of each restarts the shared stages from rest.
      t.param(900 * ms, 'cy', 'decay', 0);
      t.hit(2000 * ms, V.oh).hit(2900 * ms, V.ch, true).hit(3100 * ms, V.cy);
      // The other voices do not touch the bank.
      t.hit(3105 * ms, V.cb).hit(3110 * ms, V.bd, true);
      const out = emit('edge', `edge_metal_${srTag(sr)}`, sr, t.build(4000 * ms, randomSizes(scenarioRng(sr + 8))));
      expect(peak(out)).toBeGreaterThan(0.3);
    }
  });

  it('what the kit ignores and what it clamps', () => {
    for (const sr of rates) {
      const ms = sr / 1000;
      const t = new Timeline();
      // Ignored: unknown voices and names, knobs of other voices, NaN, trigger indices past the kit.
      t.param(0, 'zz', 'level', 1).param(0, '', 'level', 0).param(0, 'BD', 'decay', 1).param(0, 'bd', 'nope', 1);
      t.param(0, 'bd', '', 0).param(0, 'bd', 'Level', 0).param(0, 'bd', 'snappy', 1).param(0, 'rs', 'tone', 0.3);
      t.param(0, 'ch', 'decay', 0.9).param(0, 'bd', 'decay', Number.NaN).param(0, 'sd', 'level', Number.NaN);
      t.accent(0, Number.NaN);
      t.hit(0, N_VOICES, true).hit(0, 1000, true).hit(0, 4294967295, false);
      for (let v = 0; v < N_VOICES; v++) t.hit((10 + v * 25) * ms, v, v % 2 === 0);
      // Clamped: beyond the ends, the infinities, negative zero.
      const at = 1500 * ms;
      t.param(at, 'bd', 'decay', 7).param(at, 'bd', 'tone', -3).param(at, 'bd', 'level', 1e300);
      t.param(at, 'sd', 'tone', Number.POSITIVE_INFINITY).param(at, 'sd', 'snappy', Number.NEGATIVE_INFINITY);
      t.param(at, 'lt', 'tune', -0).param(at, 'mt', 'tune', 1.0000000000000002).param(at, 'ht', 'tune', -1e-300);
      t.param(at, 'cy', 'tone', Number.POSITIVE_INFINITY).param(at, 'cy', 'decay', Number.NEGATIVE_INFINITY);
      t.param(at, 'oh', 'decay', 2.5).param(at, 'cp', 'level', Number.POSITIVE_INFINITY).param(at, 'cb', 'level', -0);
      t.param(at, 'rs', 'level', Number.NEGATIVE_INFINITY).accent(at, Number.POSITIVE_INFINITY);
      for (let v = 0; v < N_VOICES; v++) t.hit(at + (10 + v * 25) * ms, v, v % 2 === 1);
      t.accent(at + 400 * ms, -2).hit(at + 401 * ms, V.sd, true).hit(at + 401 * ms, V.ch, true);
      const out = emit('edge', `edge_ignored_${srTag(sr)}`, sr, t.build(Math.round(at + 3500 * ms), quantum()));
      expect(peak(out)).toBeGreaterThan(0.5);
    }
  });
});

const UNKNOWN_VOICES = ['zz', '', 'BD', 'kick', 'cr'];
const UNKNOWN_NAMES = ['nope', '', 'Level', 'attack', 'pitch'];
const ALL_NAMES = ['level', 'tone', 'decay', 'snappy', 'tune'];
const SPECIALS = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 1e300, -1e-300, 5e-324];

/** A knob value: often exactly 0 or 1, now and then out of range or not a number at all. */
function knob(r: Rand): number {
  const u = r();
  if (u < 0.12) return 0;
  if (u < 0.24) return 1;
  if (u < 0.3) return r() < 0.5 ? -2 * r() : 1 + 2 * r();
  if (u < 0.33) return SPECIALS[Math.floor(r() * SPECIALS.length)];
  return r();
}

function pick<T>(r: Rand, list: readonly T[]): T {
  return list[Math.floor(r() * list.length)];
}

/** One random knob change at `at`: mostly a real knob, now and then an unknown voice or name. */
function randomParam(t: Timeline, r: Rand, at: number): void {
  const u = r();
  if (u < 0.05) {
    t.param(at, pick(r, UNKNOWN_VOICES), pick(r, ALL_NAMES), knob(r));
    return;
  }
  const id = pick(r, KIT_A_VOICES);
  if (u < 0.1) t.param(at, id, pick(r, UNKNOWN_NAMES), knob(r));
  // Any of the kit's knob names, whether this voice has it or not.
  else if (u < 0.2) t.param(at, id, pick(r, ALL_NAMES), knob(r));
  else t.param(at, id, pick(r, KIT_A_VOICE_PARAMS[id]), knob(r));
}

const FUZZ = 30;

function fuzzRate(i: number): number {
  return i % 8 === 7 ? 96000 : i % 2 === 0 ? 48000 : 44100;
}

function fuzz(i: number): Float32Array {
  const r = scenarioRng(0xa11ce + i * 7919);
  const sr = fuzzRate(i);
  const seconds = 1 + 2 * r();
  const length = Math.round(seconds * sr);
  const t = new Timeline();
  const when = (): number => Math.floor(r() * length * 0.92);

  // Random settings for every knob of every voice, and the kit accent.
  for (const id of KIT_A_VOICES) for (const p of KIT_A_VOICE_PARAMS[id]) t.param(0, id, p, knob(r));
  t.accent(0, knob(r));
  // Enough voices at an audible level, whatever the draw above.
  for (let k = 0; k < 4; k++) t.param(0, pick(r, KIT_A_VOICES), 'level', 0.5 + 0.5 * r());

  // Hits on random voices at random times.
  const hits = Math.round((6 + 30 * r()) * seconds);
  for (let k = 0; k < hits; k++) t.hit(when(), Math.floor(r() * N_VOICES), r() < 0.4);

  // Rapid retriggers of one voice: gaps from one sample to a few milliseconds.
  const bursts = 2 + Math.floor(r() * 4);
  for (let b = 0; b < bursts; b++) {
    const v = Math.floor(r() * N_VOICES);
    let at = when();
    const count = 2 + Math.floor(r() * 7);
    for (let k = 0; k < count; k++) {
      t.hit(at, v, r() < 0.5);
      at += 1 + Math.floor(r() * r() * 0.008 * sr);
    }
  }

  // The closed hat choking the open hat, from the same sample to 150 ms later.
  const chokes = 2 + Math.floor(r() * 3);
  for (let c = 0; c < chokes; c++) {
    const at = when();
    t.hit(at, V.oh, r() < 0.5);
    t.hit(at + (r() < 0.15 ? 0 : 1 + Math.floor(r() * 0.15 * sr)), V.ch, r() < 0.5);
    if (r() < 0.4) t.hit(at + Math.floor(r() * 0.2 * sr), V.oh, r() < 0.5);
  }

  // Knob and accent changes while things sound.
  const changes = 5 + Math.floor(r() * 25);
  for (let k = 0; k < changes; k++) randomParam(t, r, when());
  const accents = Math.floor(r() * 4);
  for (let k = 0; k < accents; k++) t.accent(when(), knob(r));

  // Trigger indices past the kit.
  t.hit(when(), N_VOICES + Math.floor(r() * 30), r() < 0.5);

  // reset() in the middle of three scenarios out of five; sometimes with hits on the same sample.
  if (i % 5 < 3) {
    const at = Math.floor((0.3 + 0.4 * r()) * length);
    t.reset(at);
    if (i % 5 === 0) {
      for (let k = 0; k < 3; k++) t.hit(at, Math.floor(r() * N_VOICES), r() < 0.5);
      t.reset(at + 1 + Math.floor(r() * 0.05 * sr));
    }
  }

  const split = i % 3 === 0 ? quantum() : randomSizes(r);
  return emit('fuzz', `fuzz_${i}`, sr, t.build(length, split));
}

describe('kit A: randomized scenarios', () => {
  it(`${FUZZ} scenarios`, () => {
    for (let i = 0; i < FUZZ; i++) {
      const out = fuzz(i);
      expect(peak(out), `fuzz ${i}`).toBeGreaterThan(0.05);
    }
  });
});
