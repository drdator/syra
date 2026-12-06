/**
 * Parity references for the whole engine (rust/tests/parity_core.rs):
 *
 *  - the param registry and its routing table, as the TypeScript engine builds them;
 *  - offline renders of the demo songs (what the WAV export produces), and of one with a tempo track;
 *  - "live" sessions: lists of protocol messages and process() calls run through the real
 *    AudioWorklet processor class (src/engine/worklet.ts, with the worklet globals stood in
 *    for), with the audio it renders and every message it posts back. Some of them play the
 *    arrangement's sections live: latched knobs and tempo, hold, advance and skip, a tempo track,
 *    and several messages in one batch.
 *
 * Run: npx vitest run --config rust/parity/vitest.config.ts core.ref
 */
import { describe, it } from 'vitest';
import { CHORD_COUNT } from '../../src/model/chords';
import { DEMO_SONGS } from '../../src/model/demo';
import { KIT_VOICES, MAX_STEPS, PATTERN_COUNT, TRACK_IDS } from '../../src/model/ids';
import { PARAMS, PARAM_COUNT, paramMax } from '../../src/model/params';
import type { AnyPattern, Arrangement, AutomationEvent, Section, Song, TempoPoint } from '../../src/model/types';
import { buildParamRoutes } from '../../src/engine/core/paramRoutes';
import { renderSongToFloat } from '../../src/engine/wav';
import { scenarioRng, writeF32, writeJson } from './ref';

// ---------------------------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------------------------

describe('core references: registry', () => {
  it('writes the param table and its routes', () => {
    writeJson(
      'core_params',
      PARAMS.map((p) => ({ id: p.id, kind: p.kind, def: p.def, max: paramMax(p) })),
    );
    const r = buildParamRoutes();
    writeJson('core_routes', {
      kind: Array.from(r.kind),
      dev: Array.from(r.dev),
      name: r.name,
      voice: r.voice,
      track: Array.from(r.track),
      delaySteps: r.delaySteps,
      delayTriplet: r.delayTriplet,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Offline renders
// ---------------------------------------------------------------------------------------------

interface RenderRef {
  name: string;
  song: string;
  patternMode: boolean;
  /** null = not given (the default). */
  bars: number | null;
  tail: number | null;
  sampleRate: number;
  frames: number;
}

describe('core references: offline renders', () => {
  it('renders the demo songs', () => {
    const index: RenderRef[] = [];
    const render = (name: string, songName: string, song: Song, patternMode: boolean, bars: number | null, tail: number | null, sampleRate: number) => {
      const audio = renderSongToFloat(song, {
        mode: patternMode ? 'pattern' : 'song',
        bars: bars ?? undefined,
        tailSeconds: tail ?? undefined,
        sampleRate,
      });
      writeF32(`${name}_l`, audio.left);
      writeF32(`${name}_r`, audio.right);
      index.push({ name, song: songName, patternMode, bars, tail, sampleRate, frames: audio.left.length });
    };
    DEMO_SONGS.forEach((demo, k) => {
      const id = demo.id.replace(/-/g, '_');
      const songName = `core_song_${id}`;
      const song = demo.create();
      writeJson(songName, song);
      // The whole song, as the WAV export renders it.
      render(`core_render_song_${id}`, songName, song, false, null, null, k % 2 === 0 ? 44100 : 48000);
      // Pattern mode: the selected patterns, a few bars.
      render(`core_render_pattern_${id}`, songName, song, true, k === 0 ? null : 2 + k, k === 1 ? 0 : 1.5, k % 2 === 0 ? 48000 : 44100);
    });
    // One at 96 kHz, and one with the loop on (a render plays the arrangement once all the same).
    const hi = DEMO_SONGS[1].create();
    hi.arrangement.length = 6;
    hi.arrangement.loop = { enabled: true, start: 1, end: 3 };
    writeJson('core_song_hi', hi);
    render('core_render_song_hi', 'core_song_hi', hi, false, null, 1, 96000);
    // One with a tempo track: ramps, a jump, a point between two steps, and sections (which a render plays through).
    const tm = DEMO_SONGS[0].create();
    tm.arrangement.length = 5;
    tm.arrangement.sections = [
      { start: 0, mode: 'loop', name: 'a' },
      { start: 2, mode: 'once', name: 'b' },
    ];
    tm.tempoMap = [
      { t: 0, bpm: tm.tempo },
      { t: 16, bpm: tm.tempo },
      { t: 32, bpm: 171.3 },
      { t: 32, bpm: 90 },
      { t: 50.5, bpm: 140 },
      { t: 70, bpm: 61.25 },
    ];
    writeJson('core_song_tempo', tm);
    render('core_render_song_tempo', 'core_song_tempo', tm, false, null, 1, 44100);
    render('core_render_pattern_tempo', 'core_song_tempo', tm, true, 3, 0.5, 48000);
    // One with the channel filters: a low-pass and a high-pass that stay, one that sits inside the
    // dead zone, and two swept by automation (a ramp through the middle, and jumps from end to end).
    const fl = DEMO_SONGS[2].create();
    fl.arrangement.length = Math.min(fl.arrangement.length, 6);
    fl.params['bass1.filter'] = 0.22;
    fl.params['drumA.filter'] = 0.71;
    fl.params['bass2.filter'] = 0.515;
    fl.automation = [
      ...fl.automation.filter((e) => !e.p.endsWith('.filter')),
      { t: 0, p: 'chord.filter', v: 0 },
      { t: 40, p: 'chord.filter', v: 1 },
      { t: 64.5, p: 'chord.filter', v: 0.5 },
      { t: 0, p: 'drumB.filter', v: 0.5 },
      { t: 16, p: 'drumB.filter', v: 0.5 },
      { t: 16, p: 'drumB.filter', v: 1 },
      { t: 24, p: 'drumB.filter', v: 1 },
      { t: 24, p: 'drumB.filter', v: 0 },
      { t: 48, p: 'drumB.filter', v: 0.3 },
      { t: 48, p: 'drumB.filter', v: 0.5 },
    ].sort((a, b) => a.t - b.t);
    writeJson('core_song_filter', fl);
    render('core_render_song_filter', 'core_song_filter', fl, false, null, 1, 44100);
    render('core_render_pattern_filter', 'core_song_filter', fl, true, 2, 0.5, 48000);
    writeJson('core_renders', index);
  });
});

// ---------------------------------------------------------------------------------------------
// Live sessions through the worklet processor
// ---------------------------------------------------------------------------------------------

type Op = { op: 'm'; m: unknown } | { op: 'p'; n: number };

interface Processor {
  port: { onmessage: ((e: { data: unknown }) => void) | null };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

let processorClass: (new () => Processor) | null = null;
let posted: unknown[] = [];

/** The processor class of src/engine/worklet.ts, loaded with the worklet's globals stood in for. */
async function loadProcessor(): Promise<new () => Processor> {
  if (processorClass) return processorClass;
  const g = globalThis as Record<string, unknown>;
  g.AudioWorkletProcessor = class {
    port = { onmessage: null, postMessage: (m: unknown) => posted.push(JSON.parse(JSON.stringify(m))) };
  };
  g.registerProcessor = (_name: string, ctor: new () => Processor) => {
    processorClass = ctor;
  };
  g.sampleRate = 48000;
  await import('../../src/engine/worklet');
  if (!processorClass) throw new Error('the worklet did not register a processor');
  return processorClass;
}

async function runSession(name: string, sampleRate: number, ops: Op[]): Promise<void> {
  const Proc = await loadProcessor();
  (globalThis as Record<string, unknown>).sampleRate = sampleRate;
  posted = [];
  const proc = new Proc();
  let frames = 0;
  for (const o of ops) if (o.op === 'p') frames += o.n;
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  let pos = 0;
  for (const o of ops) {
    if (o.op === 'm') {
      // As JSON, the way the Rust engine is given it.
      proc.port.onmessage!({ data: JSON.parse(JSON.stringify(o.m)) });
    } else {
      proc.process([], [[L.subarray(pos, pos + o.n), R.subarray(pos, pos + o.n)]]);
      pos += o.n;
    }
  }
  const errors = posted.filter((m) => (m as { t: string }).t === 'error');
  if (errors.length > 0) throw new Error(`${name}: the worklet reported ${JSON.stringify(errors[0])}`);
  writeJson(name, { sampleRate, frames, ops, events: posted });
  writeF32(`${name}_l`, L);
  writeF32(`${name}_r`, R);
}

type Rnd = () => number;
const int = (rnd: Rnd, n: number) => Math.floor(rnd() * n);
const pick = <T>(rnd: Rnd, list: readonly T[]): T => list[int(rnd, list.length)];
/** Values that survive JSON as themselves, with the ends of the range now and then. */
const knob = (rnd: Rnd) => pick(rnd, [0, 1, rnd(), rnd(), rnd(), rnd(), -0.3, 1.7, 0.5]);

function randomPattern(rnd: Rnd, track: number): AnyPattern {
  const length = rnd() < 0.5 ? MAX_STEPS : 1 + int(rnd, MAX_STEPS);
  const id = TRACK_IDS[track];
  if (id === 'bass1' || id === 'bass2') {
    return {
      length,
      steps: Array.from({ length: MAX_STEPS }, () => ({
        note: int(rnd, 13),
        oct: pick(rnd, [-1, 0, 0, 1] as const),
        gate: rnd() < 0.6,
        accent: rnd() < 0.3,
        slide: rnd() < 0.3,
      })),
    };
  }
  if (id === 'drumA' || id === 'drumB') {
    return {
      length,
      rows: KIT_VOICES[id].map(() => Array.from({ length: MAX_STEPS }, () => (rnd() < 0.2 ? pick(rnd, [1, 2] as const) : 0))),
    };
  }
  if (id === 'chord') {
    return {
      length,
      steps: Array.from({ length: MAX_STEPS }, () => ({
        note: int(rnd, 13),
        oct: pick(rnd, [-1, 0, 0, 1] as const),
        chord: int(rnd, CHORD_COUNT),
        gate: rnd() < 0.4,
        accent: rnd() < 0.3,
        tie: rnd() < 0.3,
      })),
    };
  }
  return { length, steps: Array.from({ length: MAX_STEPS }, () => rnd() < 0.3) };
}

/** Sections over `length` bars: none, a few, or one at every bar; now and then nothing before the first. */
function randomSections(rnd: Rnd, length: number): Section[] {
  const sections: Section[] = [];
  const density = pick(rnd, [0, 0.2, 0.4, 0.4, 0.7, 1]);
  for (let bar = 0; bar < length; bar++) {
    if ((bar === 0 && rnd() < 0.5) || rnd() < density) sections.push({ start: bar, mode: rnd() < 0.65 ? 'loop' : 'once', name: `s${bar}` });
  }
  return sections;
}

function randomArrangement(rnd: Rnd, sections = false): Arrangement {
  const length = 1 + int(rnd, 6);
  const tracks = {} as Arrangement['tracks'];
  for (const t of TRACK_IDS) tracks[t] = Array.from({ length }, () => (rnd() < 0.15 ? -1 : int(rnd, 4)));
  const start = int(rnd, length);
  const loop = { enabled: rnd() < 0.6, start, end: start + 1 + int(rnd, length - start) };
  return { length, tracks, loop, sections: sections ? randomSections(rnd, length) : [] };
}

/** A tempo track over `steps` steps: ramps, jumps (two points at one time), points between steps. */
function randomTempoMap(rnd: Rnd, steps: number, base: number): TempoPoint[] {
  if (rnd() < 0.15) return [];
  const bpm = () => pick(rnd, [40, 250, 40 + Math.round(rnd() * 2100) / 10, 60 + Math.round(rnd() * 120), 30, 300]);
  const points: TempoPoint[] = [{ t: 0, bpm: rnd() < 0.7 ? base : bpm() }];
  let t = 0;
  for (let k = int(rnd, 7); k > 0 && t < steps; k--) {
    t += rnd() < 0.2 ? 0 : rnd() < 0.6 ? 1 + int(rnd, 24) : Math.round(rnd() * 24 * 1000) / 1000;
    points.push({ t, bpm: bpm() });
  }
  return points;
}

function randomAutomation(rnd: Rnd, steps: number): AutomationEvent[] {
  const events: AutomationEvent[] = [];
  const count = 1 + int(rnd, 5);
  for (let k = 0; k < count; k++) {
    const spec = PARAMS[int(rnd, PARAM_COUNT)];
    const points = 2 + int(rnd, 5);
    events.push({ t: 0, p: spec.id, v: spec.kind === 'knob' ? rnd() : int(rnd, paramMax(spec) + 1) });
    for (let j = 1; j < points; j++) {
      // Whole steps, fractions of a step, and now and then two points at the same time (a jump).
      const t = rnd() < 0.5 ? int(rnd, steps) : Math.round(rnd() * steps * 1000) / 1000;
      events.push({ t, p: spec.id, v: spec.kind === 'knob' ? rnd() : int(rnd, paramMax(spec) + 1) });
      if (rnd() < 0.2) events.push({ t, p: spec.id, v: spec.kind === 'knob' ? rnd() : 0 });
    }
  }
  // Sorted by time, as the store sends it; now and then not, which the engine must cope with.
  return rnd() < 0.85 ? events.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map((x) => x.e) : events;
}

/** Messages no well-behaved caller sends: the engine must shrug them off the same way. */
function garbage(rnd: Rnd): unknown {
  return pick(rnd, [
    { t: 'zzz' },
    {},
    7,
    'play',
    [1, 2],
    { t: 'p', i: 3.5, v: 1 },
    { t: 'p', i: -1, v: 1 },
    { t: 'p', i: PARAM_COUNT, v: 1 },
    { t: 'p', i: 1, v: 'x' },
    { t: 'p', i: 'bass1.cutoff', v: 0.9 },
    { t: 'p', i: 'no.such.param', v: 0.9 },
    { t: 'pq', i: 'drumA.mute', v: 1 },
    { t: 'tempo', v: null },
    { t: 'tempo', v: 10 },
    { t: 'tempo', v: 400 },
    { t: 'shuffle', v: 3 },
    { t: 'shuffle', v: -1 },
    { t: 'pat', track: 9, index: 0, pattern: randomPattern(rnd, 0) },
    { t: 'pat', track: 'bass2', index: 1, pattern: randomPattern(rnd, 1) },
    { t: 'pat', track: 0, index: 1.5, pattern: randomPattern(rnd, 0) },
    { t: 'pat', track: 0, index: 0, pattern: null },
    { t: 'pat', track: 2, index: 0, pattern: { length: 99, rows: [[1, 2, 3, 'x', null, -1], 'row', null] } },
    { t: 'pat', track: 5, index: 0, pattern: { length: 0, steps: [{ note: 40, oct: 5, chord: 99, gate: true }, null, 3] } },
    { t: 'pat', track: 1, index: 0, pattern: { steps: [{ note: 'c', gate: 1, accent: true, slide: true }, { gate: true, note: 3.6 }] } },
    { t: 'pat', track: 4, index: 0, pattern: { length: 3.4, steps: [true, 1, 'yes', false, true] } },
    { t: 'sel', track: 1, index: 'x' },
    { t: 'sel', track: 7, index: 1 },
    { t: 'sel', track: 0, index: 99 },
    { t: 'mode', mode: 'sideways' },
    { t: 'arr', arrangement: null },
    { t: 'arr', arrangement: { length: 3, tracks: { bass1: [0, 99, -7], drumA: 'x' }, loop: { enabled: true, start: 9, end: 0 } } },
    { t: 'auto', events: 'none' },
    { t: 'pl', i: 'x', v: 1 },
    { t: 'pl', i: 2, v: 'x' },
    { t: 'pl', i: 'bass1.cutoff', v: 0.2 },
    { t: 'pl', i: PARAM_COUNT, v: 0 },
    { t: 'pl', i: 4, v: 7 },
    { t: 'live' },
    { t: 'live', on: 1 },
    { t: 'hold', on: 'yes' },
    { t: 'adv' },
    { t: 'tm', p: 'x' },
    { t: 'tm' },
    { t: 'tm', p: [{ t: 5, bpm: 100 }, { t: 1, bpm: 90 }, { t: 'x', bpm: 100 }, null, 7, { t: 8, bpm: 900 }, { t: 9, bpm: 1 }, { t: 9 }, { t: 9.5, bpm: 133.3 }] },
    { t: 'lt', v: 'x' },
    { t: 'lt' },
    { t: 'lt', v: 1000 },
    { t: 'lt', v: 3 },
    { t: 'batch', ms: 'x' },
    { t: 'batch', ms: [] },
    { t: 'batch', ms: [{ t: 'tempo', v: 100 }, 7, null, 'x', { t: 'batch', ms: [{ t: 'shuffle', v: 0.2 }, { t: 'zzz' }] }, { t: 'p', i: 3, v: 0.9 }] },
    { t: 'arr', arrangement: { length: 4, tracks: {}, loop: {}, sections: [{ start: 2, mode: 'once' }, { start: 1 }, null, 5, 'x', { start: 2.4, mode: 'loop' }, { start: 99, mode: 'weird' }, { start: 3 }] } },
    { t: 'arr', arrangement: { length: 4, tracks: { bass1: [0, 1, 0, 1] }, sections: 'x' } },
    { t: 'auto', events: [{ t: -1, p: 'bass1.cutoff', v: 1 }, { t: 2, p: 'nope', v: 1 }, { t: 1, p: 'bass1.cutoff', v: 5 }, null, { t: 0, p: 'bass1.cutoff' }] },
    { t: 'play' },
    { t: 'play', bar: 2.6 },
    { t: 'play', bar: 'x' },
    { t: 'play', bar: -4 },
    { t: 'play', bar: 9999 },
    { t: 'drum', device: 'drumB', voice: 0, accent: true },
    { t: 'drum', device: 2, voice: 0, accent: true },
    { t: 'drum', device: 0, voice: 11, accent: true },
    { t: 'drum', device: 0, voice: 1.5, accent: true },
    { t: 'drum', device: 0, voice: 0, accent: 1 },
    { t: 'bass', device: 'bass2', note: 40, accent: false },
    { t: 'bass', device: 0, note: 60.4, accent: true },
    { t: 'bass', device: 0, note: 'c', accent: true },
    { t: 'bass', device: 0, note: 500, accent: true },
    { t: 'chord', note: 60, type: 99, accent: false },
    { t: 'chord', note: 'x', type: 0, accent: false },
    { t: 'chord', note: 200, type: 3.4, accent: true },
    { t: 'load', song: { tempo: 'fast', patterns: { bass1: 'x', drumA: [null, 5] }, params: { 'bass1.cutoff': 'high', 'master.level': 0.6 } } },
  ]);
}

/** One random session, `seconds` long. */
function session(seed: number, sampleRate: number, seconds: number, opts: { garbage?: boolean; blocks?: 'web' | 'mixed'; live?: boolean } = {}): Op[] {
  const rnd = scenarioRng(seed);
  const ops: Op[] = [];
  const total = Math.round(seconds * sampleRate);
  let frames = 0;
  const msg = (m: unknown) => ops.push({ op: 'm', m });
  const run = (n: number) => {
    ops.push({ op: 'p', n });
    frames += n;
  };
  // A few blocks before anything is loaded, as the app does while it starts.
  for (let k = int(rnd, 4); k > 0; k--) run(128);
  const song = DEMO_SONGS[seed % DEMO_SONGS.length].create();
  if (rnd() < 0.5) song.arrangement.loop = { enabled: true, start: 1, end: 3 };
  if (opts.live) {
    // A short song cut into sections, so playback comes to their ends often.
    song.arrangement.length = 2 + int(rnd, 7);
    song.arrangement.sections = randomSections(rnd, song.arrangement.length);
    if (rnd() < 0.6) song.tempoMap = randomTempoMap(rnd, song.arrangement.length * MAX_STEPS, song.tempo);
    if (rnd() < 0.7) song.automation = randomAutomation(rnd, song.arrangement.length * MAX_STEPS);
  }
  msg({ t: 'load', song });
  msg({ t: 'mode', mode: rnd() < (opts.live ? 0.9 : 0.5) ? 'song' : 'pattern' });
  if (opts.live) {
    if (rnd() < 0.85) msg({ t: 'live', on: true });
    if (rnd() < 0.5) msg({ t: 'hold', on: true });
  }
  msg({ t: 'play', bar: int(rnd, 4) });
  const songSteps = song.arrangement.length * MAX_STEPS;
  /** One message of live playing. */
  const liveMsg = (): unknown => {
    const r = rnd();
    // A knob that has automation is the one worth taking by hand; any other now and then.
    const auto = song.automation.length > 0 && rnd() < 0.7 ? PARAMS.findIndex((p) => p.id === pick(rnd, song.automation).p) : int(rnd, PARAM_COUNT);
    if (r < 0.22) return { t: 'pl', i: auto, v: rnd() < 0.2 ? int(rnd, 8) : knob(rnd) };
    if (r < 0.3) return { t: 'unlatch' };
    if (r < 0.38) return { t: 'live', on: rnd() < 0.75 };
    if (r < 0.46) return { t: 'hold', on: rnd() < 0.6 };
    if (r < 0.56) return { t: 'adv', on: rnd() < 0.85 };
    if (r < 0.64) return { t: 'skip' };
    if (r < 0.72) return { t: 'tm', p: randomTempoMap(rnd, songSteps, song.tempo) };
    if (r < 0.8) return { t: 'lt', v: 40 + Math.round(rnd() * 2100) / 10 };
    if (r < 0.88) return { t: 'arr', arrangement: randomArrangement(rnd, true) };
    if (r < 0.93) return { t: 'auto', events: randomAutomation(rnd, rnd() < 0.5 ? 32 : songSteps) };
    // New sections the way the app appends them: everything in one piece.
    const track = int(rnd, TRACK_IDS.length);
    return {
      t: 'batch',
      ms: [
        { t: 'tempo', v: 60 + int(rnd, 120) },
        { t: 'tm', p: randomTempoMap(rnd, songSteps, song.tempo) },
        { t: 'p', i: int(rnd, PARAM_COUNT), v: knob(rnd) },
        { t: 'pat', track, index: int(rnd, 4), pattern: randomPattern(rnd, track) },
        { t: 'arr', arrangement: randomArrangement(rnd, true) },
        { t: 'auto', events: randomAutomation(rnd, songSteps) },
      ],
    };
  };
  while (frames < total) {
    if (opts.live && rnd() < 0.3) {
      msg(liveMsg());
      continue;
    }
    const r = rnd();
    if (r < 0.5) {
      // Mostly render quanta, as in a browser; otherwise any size at all.
      const n = opts.blocks === 'web' || rnd() < 0.7 ? 128 : pick(rnd, [0, 1, 2, 7, 64, 127, 129, 256, 500, 1024, 3000, 1 + int(rnd, 5000)]);
      for (let k = 1 + int(rnd, opts.blocks === 'web' ? 60 : 30); k > 0; k--) run(n);
    } else if (r < 0.62) msg({ t: 'p', i: int(rnd, PARAM_COUNT), v: rnd() < 0.2 ? int(rnd, 8) : knob(rnd) });
    else if (r < 0.68) msg({ t: 'pq', i: int(rnd, PARAM_COUNT), v: rnd() < 0.2 ? int(rnd, 8) : knob(rnd) });
    else if (r < 0.71) msg({ t: 'tempo', v: 40 + Math.round(rnd() * 2100) / 10 });
    else if (r < 0.73) msg({ t: 'shuffle', v: rnd() < 0.3 ? 0 : rnd() });
    else if (r < 0.78) {
      const track = int(rnd, TRACK_IDS.length);
      msg({ t: 'pat', track, index: rnd() < 0.7 ? int(rnd, 4) : int(rnd, PATTERN_COUNT), pattern: randomPattern(rnd, track) });
    } else if (r < 0.82) msg({ t: 'sel', track: int(rnd, TRACK_IDS.length), index: rnd() < 0.7 ? int(rnd, 4) : int(rnd, PATTERN_COUNT) });
    else if (r < 0.835) msg({ t: 'mode', mode: rnd() < 0.5 ? 'song' : 'pattern' });
    else if (r < 0.85) msg({ t: 'arr', arrangement: randomArrangement(rnd) });
    else if (r < 0.87) msg({ t: 'auto', events: randomAutomation(rnd, rnd() < 0.5 ? 32 : songSteps) });
    else if (r < 0.9) msg({ t: 'play', bar: int(rnd, 6) });
    else if (r < 0.915) msg({ t: 'stop' });
    else if (r < 0.95) msg({ t: 'drum', device: int(rnd, 2), voice: int(rnd, 11), accent: rnd() < 0.4 });
    else if (r < 0.97) msg({ t: 'bass', device: int(rnd, 2), note: 24 + int(rnd, 40), accent: rnd() < 0.4 });
    else if (r < 0.985) msg({ t: 'chord', note: 36 + int(rnd, 40), type: int(rnd, CHORD_COUNT), accent: rnd() < 0.4 });
    else if (opts.garbage) msg(garbage(rnd));
    else msg({ t: 'load', song: DEMO_SONGS[int(rnd, DEMO_SONGS.length)].create() });
  }
  return ops;
}

describe('core references: live sessions', () => {
  it('plays a demo song the way the app does', async () => {
    // Load, song mode, play from the top, in render quanta; stop, then pattern mode with edits.
    const song = DEMO_SONGS[0].create();
    const ops: Op[] = [];
    const run = (blocks: number) => {
      for (let k = 0; k < blocks; k++) ops.push({ op: 'p', n: 128 });
    };
    run(10);
    ops.push({ op: 'm', m: { t: 'load', song } }, { op: 'm', m: { t: 'mode', mode: 'song' } }, { op: 'm', m: { t: 'play', bar: 0 } });
    run(3000); // 8 seconds
    ops.push({ op: 'm', m: { t: 'stop' } });
    run(400);
    ops.push({ op: 'm', m: { t: 'mode', mode: 'pattern' } }, { op: 'm', m: { t: 'play', bar: 0 } });
    run(1500);
    ops.push({ op: 'm', m: { t: 'pq', i: PARAMS.findIndex((p) => p.id === 'drumA.mute'), v: 1 } });
    ops.push({ op: 'm', m: { t: 'sel', track: 0, index: 1 } });
    run(1500);
    ops.push({ op: 'm', m: { t: 'stop' } });
    run(800);
    await runSession('core_live_app', 48000, ops);
  });

  it('plays a set of sections live', async () => {
    const song = DEMO_SONGS[0].create();
    const cutoff = PARAMS.findIndex((p) => p.id === 'bass1.cutoff');
    const reso = PARAMS.findIndex((p) => p.id === 'bass1.reso');
    const wave = PARAMS.findIndex((p) => p.id === 'bass1.wave');
    song.arrangement.length = 6;
    song.arrangement.loop = { enabled: true, start: 1, end: 2 }; // ignored while live
    song.arrangement.sections = [
      { start: 1, mode: 'loop', name: 'groove' },
      { start: 2, mode: 'once', name: 'fill' },
      { start: 3, mode: 'loop', name: 'peak' },
      { start: 5, mode: 'loop', name: 'out' },
    ];
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 16, p: 'bass1.cutoff', v: 0.9 },
      { t: 30.5, p: 'bass1.cutoff', v: 0.3 },
      { t: 32, p: 'bass1.wave', v: 1 },
      { t: 48, p: 'bass1.cutoff', v: 0.75 },
      { t: 48, p: 'bass1.reso', v: 0.1 },
      { t: 70, p: 'bass1.reso', v: 0.95 },
      { t: 80, p: 'bass1.wave', v: 0 },
      { t: 80, p: 'bass1.cutoff', v: 0.4 },
    ];
    song.tempoMap = [
      { t: 0, bpm: song.tempo },
      { t: 48, bpm: song.tempo },
      { t: 64, bpm: song.tempo + 22.5 },
      { t: 80, bpm: song.tempo - 30 },
    ];
    const ops: Op[] = [];
    const m = (x: unknown) => ops.push({ op: 'm', m: x });
    const run = (blocks: number) => {
      for (let k = 0; k < blocks; k++) ops.push({ op: 'p', n: 128 });
    };
    // About 0.12 s a step at this tempo: 700 blocks is roughly a bar.
    run(5);
    m({ t: 'load', song });
    m({ t: 'mode', mode: 'song' });
    m({ t: 'live', on: true });
    m({ t: 'hold', on: true });
    m({ t: 'play', bar: 0 });
    run(1500); // the bar before the first section, then "groove", which is held
    m({ t: 'pl', i: cutoff, v: 0.05 }); // a knob taken by hand stays there while the section repeats
    run(900);
    m({ t: 'lt', v: 150 }); // the player's tempo: a glide, then held
    run(900);
    m({ t: 'adv', on: true }); // on into "fill" (once) and "peak": knobs and tempo glide onto them
    run(1800);
    m({ t: 'pl', i: reso, v: 0.5 });
    m({ t: 'pl', i: wave, v: 1 });
    run(700);
    m({ t: 'unlatch' });
    run(500);
    m({ t: 'skip' }); // to "out" at the next bar line; nothing after it, so it repeats
    run(1400);
    m({ t: 'hold', on: false });
    // Two sections appended in one piece while the last one plays.
    const longer = JSON.parse(JSON.stringify(song.arrangement)) as Arrangement;
    longer.length = 8;
    longer.sections.push({ start: 6, mode: 'once', name: 'more' }, { start: 7, mode: 'loop', name: 'end' });
    m({
      t: 'batch',
      ms: [
        { t: 'tm', p: [...song.tempoMap, { t: 96, bpm: 118 }, { t: 112, bpm: 96.5 }] },
        { t: 'arr', arrangement: longer },
        { t: 'auto', events: [...song.automation, { t: 96, p: 'bass1.cutoff', v: 1 }, { t: 120, p: 'bass1.cutoff', v: 0 }] },
      ],
    });
    run(2200);
    m({ t: 'live', on: false }); // mid-glide: the knobs arrive at once, and the song runs out
    run(1600);
    m({ t: 'stop' });
    run(600);
    await runSession('core_live_set', 48000, ops);
  });

  it('plays random sessions', async () => {
    const index: string[] = ['core_live_app', 'core_live_set'];
    const plan: [number, number, number, { garbage?: boolean; blocks?: 'web' | 'mixed' }][] = [
      [1, 48000, 10, { blocks: 'web' }],
      [2, 44100, 10, { blocks: 'web' }],
      [3, 48000, 12, {}],
      [4, 44100, 12, {}],
      [5, 48000, 12, { garbage: true }],
      [6, 44100, 12, { garbage: true }],
      [7, 96000, 6, { garbage: true }],
      [8, 48000, 15, {}],
      [9, 48000, 15, { garbage: true }],
      [10, 44100, 15, { garbage: true }],
      [11, 22050, 10, { garbage: true }],
      [12, 48000, 20, { garbage: true }],
      [13, 48000, 15, { live: true, blocks: 'web' }],
      [14, 44100, 15, { live: true }],
      [15, 48000, 15, { live: true, garbage: true }],
      [16, 44100, 15, { live: true, garbage: true }],
      [17, 96000, 8, { live: true, garbage: true }],
      [18, 48000, 20, { live: true }],
      [19, 48000, 20, { live: true, garbage: true }],
      [20, 44100, 20, { live: true, garbage: true }],
    ];
    for (const [seed, sampleRate, seconds, opts] of plan) {
      const name = `core_live_${seed}`;
      await runSession(name, sampleRate, session(seed * 7919, sampleRate, seconds, opts));
      index.push(name);
    }
    writeJson('core_live', index);
  });
});
