/**
 * Parity references for drum kit B: what the TypeScript KitB renders, for
 * rust/tests/parity_kit_b.rs to replay and compare against. See rust/PORTING.md.
 *
 * A scenario is a sample rate and a list of operations run on a fresh kit. The `process`
 * operations fill one long buffer back to back (so `from` is rarely 0). The list is written to
 * <name>.json, the render to <name>.f32, and kit_b_index.json lists the scenario names of every
 * group.
 *
 *   npx vitest run --config rust/parity/vitest.config.ts kit_b.ref
 */
import { afterAll, describe, expect, it } from 'vitest';
import { KitB } from '../../src/dsp/drums/kitB/KitB';
import { KIT_B_VOICE_PARAMS, KIT_B_VOICES } from '../../src/model/ids';
import { scenarioRng, writeF32, writeJson } from './ref';

/** JSON has no NaN or infinities: those travel as strings. */
type Value = number | 'NaN' | 'Infinity' | '-Infinity';

type Op =
  | { op: 'param'; voice: string; name: string; value: Value }
  | { op: 'accent'; value: Value }
  | { op: 'trigger'; voice: number; accent: boolean }
  | { op: 'process'; n: number }
  | { op: 'reset' };

interface Scenario {
  sampleRate: number;
  ops: Op[];
}

type Voice = (typeof KIT_B_VOICES)[number];
const PARAMS: Record<string, readonly string[]> = KIT_B_VOICE_PARAMS;

/** The output buffer starts out full of this, on both sides: `process` has to overwrite it. */
const FILL = 0.25;

function num(v: Value): number {
  return typeof v === 'number' ? v : Number(v);
}

/**
 * Knob values are rounded to six decimals so that their JSON text has few digits: the Rust side's
 * JSON parser is only exact to the last bit for short numbers.
 */
function q(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

function apply(kit: KitB, op: Op, out: Float32Array, pos: number): number {
  switch (op.op) {
    case 'param':
      kit.setVoiceParam(op.voice, op.name, num(op.value));
      return pos;
    case 'accent':
      kit.setAccent(num(op.value));
      return pos;
    case 'trigger':
      kit.trigger(op.voice, op.accent);
      return pos;
    case 'reset':
      kit.reset();
      return pos;
    case 'process':
      kit.process(out, pos, pos + op.n);
      return pos + op.n;
  }
}

function render(s: Scenario): Float32Array {
  let total = 0;
  for (const op of s.ops) if (op.op === 'process') total += op.n;
  const out = new Float32Array(total).fill(FILL);
  const kit = new KitB(s.sampleRate);
  let pos = 0;
  for (const op of s.ops) pos = apply(kit, op, out, pos);
  return out;
}

/**
 * Writes a scenario by hand. It runs a kit alongside, so that `ringOut` knows when the sound
 * has ended.
 */
class Builder implements Scenario {
  readonly ops: Op[] = [];
  private readonly kit: KitB;
  private readonly scratch = new Float32Array(1024);

  constructor(readonly sampleRate: number) {
    this.kit = new KitB(sampleRate);
  }

  private push(op: Op): this {
    this.ops.push(op);
    if (op.op === 'process') {
      for (let left = op.n; left > 0; left -= this.scratch.length) {
        this.kit.process(this.scratch, 0, Math.min(left, this.scratch.length));
      }
    } else apply(this.kit, op, this.scratch, 0);
    return this;
  }

  param(voice: string, name: string, value: Value): this {
    return this.push({ op: 'param', voice, name, value });
  }

  accent(value: Value): this {
    return this.push({ op: 'accent', value });
  }

  hit(voice: Voice | number, accent = false): this {
    return this.push({ op: 'trigger', voice: typeof voice === 'number' ? voice : KIT_B_VOICES.indexOf(voice), accent });
  }

  reset(): this {
    return this.push({ op: 'reset' });
  }

  /** `n` samples in blocks of `block`. */
  run(n: number, block = 128): this {
    for (let left = n; left > 0; left -= block) this.push({ op: 'process', n: Math.min(left, block) });
    return this;
  }

  /** One `process` call of exactly `n` samples (0 allowed). */
  block(n: number): this {
    return this.push({ op: 'process', n });
  }

  secs(seconds: number, block = 128): this {
    return this.run(Math.round(seconds * this.sampleRate), block);
  }

  /** Blocks of 128 until a whole block of zeros has come out (every voice has stopped), then 2 more. */
  ringOut(maxSeconds = 12): this {
    const max = Math.ceil((maxSeconds * this.sampleRate) / 128);
    for (let b = 0; b < max; b++) {
      this.ops.push({ op: 'process', n: 128 });
      this.kit.process(this.scratch, 0, 128);
      let silent = true;
      for (let i = 0; i < 128; i++) if (this.scratch[i] !== 0) silent = false;
      if (silent) return this.run(256);
    }
    throw new Error(`still sounding after ${maxSeconds} s`);
  }
}

const index: Record<string, string[]> = {};
const stats: Record<string, { scenarios: number; samples: number }> = {};

function emit(group: string, name: string, s: Scenario): Float32Array {
  const full = `kit_b_${name}`;
  const scenario: Scenario = { sampleRate: s.sampleRate, ops: s.ops };
  const out = render(scenario);
  for (let i = 0; i < out.length; i++) if (!Number.isFinite(out[i])) throw new Error(`${full}: not finite at ${i}`);
  writeJson(full, scenario);
  writeF32(full, out);
  (index[group] ??= []).push(full);
  const st = (stats[group] ??= { scenarios: 0, samples: 0 });
  st.scenarios++;
  st.samples += out.length;
  return out;
}

function peak(buf: Float32Array): number {
  let p = 0;
  for (let i = 0; i < buf.length; i++) p = Math.max(p, Math.abs(buf[i]));
  return p;
}

function rate(sampleRate: number): string {
  return `${Math.round(sampleRate / 1000)}k`;
}

afterAll(() => {
  writeJson('kit_b_index', index);
  for (const [group, st] of Object.entries(stats)) {
    console.log(`kit_b ${group}: ${st.scenarios} scenarios, ${st.samples} samples`);
  }
});

/** A busy one-bar pattern on all eleven voices; steps divisible by four are accented. */
const PATTERN: readonly string[] = [
  'x...x...x...x..x', // bd
  '....x.......x.x.', // sd
  '..........x.....', // lt
  '.......x........', // mt
  '.....x.........x', // ht
  '...x......x..x..', // rs
  '....x.......x...', // cp
  'x...............', // cr
  'x.x.x.x.x.x.x.x.', // rd
  '..x...x...x...x.', // oh
  'xx.xxx.xxx.xxx.x', // ch
];

/** Plays `bars` bars of PATTERN the way the engine does: quanta of `block`, split at every step. */
function playPattern(b: Builder, bpm: number, bars: number, block = 128): void {
  const stepLen = (60 / bpm / 4) * b.sampleRate;
  let pos = 0;
  let quantum = 0;
  for (let s = 0; s < bars * 16; s++) {
    for (let v = 0; v < PATTERN.length; v++) if (PATTERN[v][s % 16] === 'x') b.hit(v, s % 4 === 0);
    const end = Math.round((s + 1) * stepLen);
    while (pos < end) {
      const n = Math.min(end - pos, block - quantum);
      b.block(n);
      pos += n;
      quantum = (quantum + n) % block;
    }
  }
}

describe('kit B: every voice alone at default settings', () => {
  it('a plain hit and an accented hit at 48 kHz, rung out', () => {
    for (const v of KIT_B_VOICES) {
      const plain = emit('single', `single_${v}_plain_48k`, new Builder(48000).hit(v, false).ringOut());
      const accent = emit('single', `single_${v}_accent_48k`, new Builder(48000).hit(v, true).ringOut());
      expect(peak(plain), v).toBeGreaterThan(0.3);
      expect(peak(accent), v).toBeGreaterThan(peak(plain));
    }
  });

  it('plain then accented at 44.1 and 96 kHz, each rung out', () => {
    for (const sr of [44100, 96000]) {
      for (const v of KIT_B_VOICES) {
        const out = emit('single_rates', `single_${v}_${rate(sr)}`, new Builder(sr).hit(v, false).ringOut().hit(v, true).ringOut());
        expect(peak(out), v).toBeGreaterThan(0.3);
      }
    }
  });
});

describe('kit B: every knob of every voice at 0 and at 1', () => {
  it('a plain hit, an accented retrigger at accent 1 while it sounds, rung out (44.1 kHz)', () => {
    for (const v of KIT_B_VOICES) {
      for (const name of PARAMS[v]) {
        for (const value of [0, 1]) {
          const b = new Builder(44100);
          if (name === 'level' && value === 0) {
            // Level 0 mutes: a hit from idle is ignored; while sounding the level fades out and a
            // retrigger still goes through.
            b.hit(v).secs(0.03).param(v, name, 0).secs(0.01).accent(1).hit(v, true).ringOut();
            b.hit(v).hit(v, true).run(300).param(v, name, 0.8).hit(v).ringOut();
          } else {
            b.param(v, name, value).hit(v).secs(0.3).accent(1).hit(v, true).ringOut();
          }
          emit('extremes', `extreme_${v}_${name}_${value}`, b);
        }
      }
    }
  });
});

describe('kit B: the whole kit playing a pattern at default settings', () => {
  it('48, 44.1, 96 and 88.2 kHz', () => {
    const cases: [number, number, number][] = [
      [48000, 130, 2],
      [44100, 137, 2],
      [96000, 124, 1],
      [88200, 150, 1],
    ];
    for (const [sr, bpm, bars] of cases) {
      const b = new Builder(sr);
      playPattern(b, bpm, bars);
      b.ringOut();
      expect(peak(emit('pattern', `pattern_${rate(sr)}`, b))).toBeGreaterThan(0.8);
    }
  });

  it('the same pattern in blocks of 1, 7, 64 and 500', () => {
    for (const block of [1, 7, 64, 500]) {
      const b = new Builder(48000);
      playPattern(b, 141, 1, block);
      b.secs(0.5, block);
      emit('pattern', `pattern_block_${block}`, b);
    }
  });
});

describe('kit B: sample rates far from the usual ones', () => {
  it('1, 8, 22.05 and 192 kHz, where the frequency limits of the filters and oscillators bite', () => {
    for (const sr of [1000, 8000, 22050, 192000]) {
      const b = new Builder(sr);
      b.param('sd', 'tone', 1).param('cr', 'tune', 1).param('rd', 'tune', 1).param('ht', 'tune', 1).accent(1);
      playPattern(b, 126, 1);
      b.ringOut();
      expect(peak(emit('odd_rates', `odd_rate_${sr}`, b))).toBeGreaterThan(0.5);
    }
  });
});

describe('kit B: rapid retriggers', () => {
  it('every voice hit again after 0, 1, 2 ... samples, around the 2 ms de-click', () => {
    const gaps: Record<number, number[]> = {
      // The de-click tail is 96 samples at 48 kHz, 88 at 44.1 kHz.
      48000: [0, 1, 2, 5, 17, 50, 95, 96, 97, 150, 400, 1500, 6000, 3, 20000],
      44100: [300, 0, 0, 3, 44, 87, 88, 89, 176, 1000, 9000, 1, 1, 1, 2500],
    };
    for (const sr of [48000, 44100]) {
      for (const v of KIT_B_VOICES) {
        const b = new Builder(sr);
        gaps[sr].forEach((gap, i) => {
          b.hit(v, i % 3 === 0);
          if (gap <= 128) b.block(gap);
          else b.run(gap);
        });
        b.hit(v, true).ringOut();
        emit('retrigger', `retrigger_${v}_${rate(sr)}`, b);
      }
    }
  });
});

describe('kit B: the closed hat chokes the open hat', () => {
  it('chokes after different delays', () => {
    for (const sr of [48000, 44100, 96000]) {
      for (const delay of [0, 1, 50, 500, 5000, 20000]) {
        const b = new Builder(sr).hit('oh').run(delay).hit('ch').ringOut();
        emit('choke', `choke_delay_${delay}_${rate(sr)}`, b);
      }
    }
  });

  it('special cases', () => {
    const sr = 48000;
    // A muted closed hat still chokes.
    emit('choke', 'choke_muted_ch', new Builder(sr).param('ch', 'level', 0).hit('oh').secs(0.1).hit('ch').ringOut());
    // The open hat's decay knob does nothing while it is choked, and counts again at the next hit.
    emit(
      'choke',
      'choke_decay_knob',
      new Builder(sr)
        .hit('oh')
        .secs(0.05)
        .hit('ch')
        .run(100)
        .param('oh', 'decay', 1)
        .secs(0.02)
        .param('oh', 'decay', 0)
        .ringOut()
        .hit('oh', true)
        .ringOut()
        .param('oh', 'decay', 1)
        .hit('oh')
        .secs(0.5)
        .param('oh', 'decay', 0.2)
        .ringOut(),
    );
    // Hit open again while the choke fades; then choke twice in a row.
    emit(
      'choke',
      'choke_reopen',
      new Builder(sr).hit('oh').secs(0.05).hit('ch').secs(0.005).hit('oh').secs(0.2).hit('ch', true).secs(0.001).hit('ch').ringOut(),
    );
    // Closed first; open and closed at the same instant, in both orders.
    emit(
      'choke',
      'choke_same_instant',
      new Builder(sr).hit('ch').block(10).hit('oh').secs(0.05).hit('ch').ringOut().hit('oh', true).hit('ch').ringOut().hit('ch').hit('oh').ringOut(),
    );
    // A muted open hat is not hit; muted while it sounds, it is still choked.
    emit(
      'choke',
      'choke_muted_oh',
      new Builder(sr)
        .param('oh', 'level', 0)
        .hit('oh')
        .hit('ch')
        .ringOut()
        .param('oh', 'level', 0.8)
        .hit('oh')
        .secs(0.02)
        .param('oh', 'level', 0)
        .secs(0.003)
        .hit('ch')
        .ringOut(),
    );
    // Reset while choked: the open hat has its own decay again.
    emit('choke', 'choke_reset', new Builder(sr).hit('oh').secs(0.03).hit('ch').secs(0.005).reset().run(256).hit('oh').ringOut());
    // Longest decays, accented; then the shortest closed hat, and the oscillators running on
    // from one hat into the other.
    emit(
      'choke',
      'choke_decays',
      new Builder(44100)
        .param('oh', 'decay', 1)
        .param('ch', 'decay', 1)
        .hit('oh', true)
        .secs(0.2)
        .hit('ch', true)
        .ringOut()
        .param('ch', 'decay', 0)
        .hit('ch')
        .ringOut()
        .hit('ch')
        .secs(0.01)
        .hit('oh')
        .secs(0.3)
        .hit('ch')
        .secs(0.004)
        .hit('ch', true)
        .ringOut(),
    );
  });
});

describe('kit B: edge cases', () => {
  it('an untriggered kit', () => {
    const b = new Builder(48000).param('bd', 'decay', 1).accent(1).run(1000).block(0).block(37);
    expect(peak(emit('edges', 'edge_untriggered', b))).toBe(0);
  });

  it('reset in the middle of a pattern: silence, then the same again', () => {
    for (const sr of [44100, 48000]) {
      const b = new Builder(sr).param('sd', 'snappy', 0.9).param('bd', 'decay', 0.8).accent(0.9);
      playPattern(b, 128, 1);
      b.hit('cr', true).run(500).reset().run(256);
      playPattern(b, 128, 1);
      b.ringOut();
      emit('edges', `edge_reset_${rate(sr)}`, b);
    }
  });

  it('level moves while sounding', () => {
    for (const sr of [48000, 96000]) {
      const b = new Builder(sr);
      for (const v of KIT_B_VOICES) {
        b.hit(v).secs(0.02).param(v, 'level', 0.3).secs(0.01, 37).param(v, 'level', 1).secs(0.02);
        b.param(v, 'level', 0).secs(0.01, 50).hit(v, true).param(v, 'level', 0.8).ringOut();
      }
      emit('edges', `edge_level_moves_${rate(sr)}`, b);
    }
  });

  it('decay moves while sounding', () => {
    for (const sr of [48000, 44100]) {
      const b = new Builder(sr);
      // Bass drum: the hold shrinks and grows with the knob, counted from the hit.
      b.hit('bd').run(100).param('bd', 'decay', 0).run(2000).param('bd', 'decay', 1).run(5000).param('bd', 'decay', 0.3).ringOut();
      b.param('bd', 'decay', 0.9).hit('bd', true).run(1000).param('bd', 'decay', 0.1).run(700).param('bd', 'decay', 0.9).ringOut();
      for (const v of ['lt', 'mt', 'ht', 'oh', 'ch'] as const) {
        b.hit(v).secs(0.02).param(v, 'decay', 1).secs(0.05).param(v, 'decay', 0).secs(0.01).param(v, 'decay', 0.7).ringOut();
      }
      emit('edges', `edge_decay_moves_${rate(sr)}`, b);
    }
  });

  it('accent amounts 0 and 1, and a change while sounding', () => {
    const b = new Builder(48000);
    for (const amount of [0, 1, 0.25]) {
      b.accent(amount);
      for (let v = 0; v < 11; v++) b.hit(v, true);
      b.secs(0.05).accent(0.5).secs(0.4);
      for (let v = 0; v < 11; v++) b.hit(v, false);
      b.secs(0.4);
    }
    b.ringOut();
    emit('edges', 'edge_accent_amounts', b);
  });

  it('unknown names, values out of range, voice indexes out of range', () => {
    const b = new Builder(44100);
    b.param('xx', 'level', 1).param('bd', 'nope', 1).param('bd', 'decay', 7).param('sd', 'decay', 0).param('rs', 'tune', 1);
    b.param('sd', 'tone', -3).param('lt', 'tune', 'NaN').param('mt', 'tune', 'Infinity').param('ht', 'decay', '-Infinity');
    b.param('cr', 'tune', 1.000001).param('rd', 'tune', -0.000001).param('oh', 'decay', 0.000001).param('cp', 'level', 5);
    b.accent(3);
    playPattern(b, 133, 1);
    b.hit(11).hit(12, true).hit(1000).accent('NaN');
    playPattern(b, 133, 1);
    b.param('bd', 'level', 'NaN').param('sd', 'level', 'Infinity').param('cr', 'level', -1).accent(-2);
    playPattern(b, 133, 1);
    b.ringOut();
    emit('edges', 'edge_unknown', b);
  });

  it('every voice muted, then unmuted', () => {
    const b = new Builder(48000);
    for (const v of KIT_B_VOICES) b.param(v, 'level', 0);
    playPattern(b, 140, 1);
    for (const v of KIT_B_VOICES) b.param(v, 'level', 0.8);
    playPattern(b, 140, 1);
    b.ringOut();
    emit('edges', 'edge_muted', b);
  });

  it('all eleven voices at the same instant', () => {
    for (const sr of [48000, 96000]) {
      const b = new Builder(sr).accent(1);
      for (let v = 0; v < 11; v++) b.hit(v, true);
      b.ringOut();
      emit('edges', `edge_all_at_once_${rate(sr)}`, b);
    }
  });
});

describe('kit B: randomized scenarios', () => {
  // 10 at 48 kHz, 9 at 44.1 kHz, 3 at 96 kHz, 2 at 88.2 kHz.
  const RATES = [
    48000, 44100, 48000, 44100, 96000, 48000, 44100, 48000, 44100, 88200, 48000, 44100, 48000, 44100, 96000, 48000, 44100, 48000,
    44100, 88200, 48000, 44100, 48000, 96000,
  ];

  function randomValue(r: () => number): Value {
    const u = r();
    if (u < 0.1) return 0;
    if (u < 0.2) return 1;
    if (u < 0.26) return [-0.5, 1.5, 7, -3, 1.000001, -0.000001][Math.floor(r() * 6)];
    if (u < 0.29) return (['NaN', 'Infinity', '-Infinity'] as const)[Math.floor(r() * 3)];
    return q(r());
  }

  function randomParam(r: () => number): Op {
    const u = r();
    // An unknown voice.
    if (u < 0.04) return { op: 'param', voice: ['xx', '', 'BD', 'cy'][Math.floor(r() * 4)], name: 'level', value: randomValue(r) };
    const voice = KIT_B_VOICES[Math.floor(r() * KIT_B_VOICES.length)];
    // An unknown name, or one that only some voices have.
    if (u < 0.12) {
      const name = ['nope', '', 'Level', 'tone', 'snappy', 'attack', 'tune', 'decay'][Math.floor(r() * 8)];
      return { op: 'param', voice, name, value: randomValue(r) };
    }
    const names = PARAMS[voice];
    return { op: 'param', voice, name: names[Math.floor(r() * names.length)], value: randomValue(r) };
  }

  function fuzz(seed: number, sampleRate: number): Scenario {
    const r = scenarioRng(seed);
    const int = (n: number): number => Math.floor(r() * n);
    const total = Math.round((1 + 2 * r()) * sampleRate);
    const ops: Op[] = [];

    // Start: a random value for nearly every knob of every voice, and the kit accent. Levels are
    // more often than not in the upper half, so that most voices are well audible.
    for (const voice of KIT_B_VOICES) {
      for (const name of PARAMS[voice]) {
        if (r() >= 0.9) continue;
        const value = name === 'level' && r() < 0.6 ? q(0.5 + 0.5 * r()) : randomValue(r);
        ops.push({ op: 'param', voice, name, value });
      }
    }
    if (r() < 0.85) ops.push({ op: 'accent', value: randomValue(r) });

    const events: { at: number; order: number; op: Op }[] = [];
    const add = (at: number, op: Op): void => {
      if (at < total) events.push({ at, order: events.length, op });
    };
    // A quarter of the hits go to the hats, for the choke.
    const voice = (): number => (r() < 0.25 ? 9 + int(2) : int(11));

    // Hits on random voices at random times.
    const hits = Math.round((4 + 36 * r() * r()) * (total / sampleRate));
    for (let i = 0; i < hits; i++) add(int(total), { op: 'trigger', voice: voice(), accent: r() < 0.35 });
    // Rolls: one voice retriggered rapidly, from the same sample to a few ms apart.
    for (let i = 2 + int(5); i > 0; i--) {
      let at = int(total);
      const v = voice();
      const maxGap = [1, 4, 40, 200, 2000][int(5)];
      for (let k = 2 + int(10); k > 0; k--) {
        add(at, { op: 'trigger', voice: v, accent: r() < 0.3 });
        at += int(maxGap + 1);
      }
    }
    // An open hat, and the closed hat that chokes it.
    for (let i = 1 + int(4); i > 0; i--) {
      const at = int(total);
      add(at, { op: 'trigger', voice: 9, accent: r() < 0.3 });
      add(at + int(Math.round(0.3 * sampleRate)), { op: 'trigger', voice: 10, accent: r() < 0.3 });
    }
    // Knobs moved while sounding, the kit accent too.
    for (let i = int(40); i > 0; i--) add(int(total), randomParam(r));
    for (let i = int(4); i > 0; i--) add(int(total), { op: 'accent', value: randomValue(r) });
    // Voice indexes out of range.
    for (let i = int(3); i > 0; i--) add(int(total), { op: 'trigger', voice: [11, 12, 255, 1000][int(4)], accent: r() < 0.5 });
    // A reset in the middle, in two scenarios out of three.
    if (seed % 3 !== 0) add(int(total), { op: 'reset' });
    events.sort((a, b) => a.at - b.at || a.order - b.order);

    const style = seed % 4;
    let pos = 0;
    let e = 0;
    while (pos < total) {
      while (e < events.length && events[e].at <= pos) ops.push(events[e++].op);
      const next = e < events.length ? events[e].at : total;
      let n: number;
      if (style === 0) n = 128 - (pos % 128); // the engine: quanta of 128, split at events
      else if (style === 1) n = 1 + int(128); // any size up to a quantum
      else if (style === 2) n = r() < 0.5 ? int(9) : 1 + int(700); // tiny (0 too) and long
      else n = [0, 1, 2, 3, 7, 13, 64, 127, 128, 129, 500][int(11)];
      n = Math.min(n, next - pos);
      ops.push({ op: 'process', n });
      pos += n;
    }
    return { sampleRate, ops };
  }

  /**
   * All eleven voices hammered: a hit before every other block of 1..40 samples, knobs moving
   * all the time.
   */
  function dense(seed: number, sampleRate: number): Scenario {
    const r = scenarioRng(seed);
    const int = (n: number): number => Math.floor(r() * n);
    const total = Math.round((1 + r()) * sampleRate);
    const ops: Op[] = [];
    let pos = 0;
    let nextMove = 0;
    while (pos < total) {
      if (pos >= nextMove) {
        ops.push(randomParam(r));
        if (r() < 0.05) ops.push({ op: 'accent', value: randomValue(r) });
        nextMove = pos + 1 + int(1024);
      }
      if (r() < 0.5) ops.push({ op: 'trigger', voice: int(11), accent: r() < 0.3 });
      const n = Math.min(1 + int(40), total - pos);
      ops.push({ op: 'process', n });
      pos += n;
    }
    return { sampleRate, ops };
  }

  it('four dense ones', () => {
    [44100, 48000, 96000, 88200].forEach((sr, i) => {
      const s = dense(0xde45e000 + i, sr);
      const out = emit('fuzz_dense', `fuzz_dense_${i}_${rate(sr)}`, s);
      const count = (op: Op['op']): number => s.ops.filter((o) => o.op === op).length;
      console.log(
        `kit_b fuzz_dense ${i}: ${sr} Hz, ${(out.length / sr).toFixed(2)} s, peak ${peak(out).toFixed(3)}, ${count('trigger')} hits, ` +
          `${count('param')} params, ${count('process')} blocks`,
      );
      expect(peak(out)).toBeGreaterThan(0.5);
    });
  });

  it(`${RATES.length} of them`, () => {
    RATES.forEach((sr, i) => {
      const s = fuzz(0xb17b0000 + i, sr);
      const out = emit('fuzz', `fuzz_${i}_${rate(sr)}`, s);
      const seconds = out.length / sr;
      expect(seconds).toBeGreaterThanOrEqual(1);
      expect(seconds).toBeLessThanOrEqual(3);
      expect(peak(out), `fuzz ${i}`).toBeGreaterThan(0.2);
      const count = (op: Op['op']): number => s.ops.filter((o) => o.op === op).length;
      console.log(
        `kit_b fuzz ${i}: ${sr} Hz, ${seconds.toFixed(2)} s, peak ${peak(out).toFixed(3)}, ${count('trigger')} hits, ` +
          `${count('param')} params, ${count('process')} blocks, ${count('reset')} resets`,
      );
    });
  });
});
