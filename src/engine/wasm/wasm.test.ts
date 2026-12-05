/**
 * The WebAssembly build of the Rust engine, driven through the same glue the app uses, against
 * the TypeScript engine. (The Rust engine itself is compared in depth by the parity tests in
 * rust/tests; this checks the module as built for the web and the code around it.)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEMO_SONGS } from '../../model/demo';
import { PARAM_IDS, paramIndex } from '../../model/params';
import { SynthCore } from '../core/SynthCore';
import type { FromWorklet, ToWorklet } from '../protocol';
import { renderSongToFloat } from '../wav';
import { WasmCore } from './api';
import { renderSongToFloatWasm } from './render';

const wasm = readFileSync(fileURLToPath(new URL('./syra_engine.wasm', import.meta.url)));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function maxDiff(a: Float32Array, b: Float32Array): number {
  expect(a.length).toBe(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!(d <= max)) max = d; // a NaN counts
  }
  return max;
}

function peak(a: Float32Array): number {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]));
  return max;
}

describe('the WebAssembly engine', () => {
  it('renders a song like the TypeScript engine', async () => {
    for (const [k, demo] of DEMO_SONGS.entries()) {
      const song = demo.create();
      // Song mode cut down to a few bars; pattern mode with the defaults.
      song.arrangement.length = 4;
      const options = k % 2 === 0 ? ({ mode: 'song', tailSeconds: 1, sampleRate: 48000 } as const) : ({ mode: 'pattern', bars: 2 } as const);
      const expected = renderSongToFloat(song, options);
      const actual = await renderSongToFloatWasm(wasm, song, options, 0);
      expect(actual.sampleRate).toBe(expected.sampleRate);
      expect(peak(expected.left)).toBeGreaterThan(0.1);
      expect(maxDiff(actual.left, expected.left)).toBeLessThan(1e-6);
      expect(maxDiff(actual.right, expected.right)).toBeLessThan(1e-6);
    }
  });

  it('reports progress and yields while rendering', async () => {
    const song = DEMO_SONGS[0].create();
    const seen: number[] = [];
    const audio = await renderSongToFloatWasm(wasm, song, { mode: 'pattern', bars: 1, tailSeconds: 0, onProgress: (f) => seen.push(f) }, 1);
    expect(seen[0]).toBe(0);
    expect(seen[seen.length - 1]).toBe(1);
    expect(seen.every((f, i) => i === 0 || f >= seen[i - 1])).toBe(true);
    // One bar at 130 BPM and 44.1 kHz.
    expect(audio.left.length).toBe(Math.ceil((16 * 44100 * 60) / song.tempo / 4 - 1e-6));
  });

  it('takes the protocol messages and gives the same audio and reports as the TypeScript core', () => {
    const sampleRate = 48000;
    const song = DEMO_SONGS[1].create();
    const ts = new SynthCore(sampleRate);
    const rust = new WasmCore(wasm, sampleRate);
    const reports: FromWorklet[] = [];
    const drain = () => {
      const bytes = rust.events();
      if (bytes) reports.push(...(JSON.parse(decoder.decode(bytes)) as FromWorklet[]));
    };
    const send = (m: ToWorklet) => {
      expect(rust.message(encoder.encode(JSON.stringify(m)))).toBe(true);
      drain();
    };
    const mute = paramIndex('drumA.mute');

    ts.loadSong(song);
    ts.setMode('song');
    ts.play(1);
    send({ t: 'load', song });
    send({ t: 'mode', mode: 'song' });
    send({ t: 'play', bar: 1 });

    const blocks = 1500; // 4 seconds
    const L = [new Float32Array(128), new Float32Array(128)];
    const R = [new Float32Array(128), new Float32Array(128)];
    const positions: { playing: boolean; step: number }[] = [];
    const applied: [string, number][] = [];
    let worst = 0;
    let loudest = 0;
    for (let b = 0; b < blocks; b++) {
      if (b === 300) {
        ts.queueParam(mute, 1);
        send({ t: 'pq', i: mute, v: 1 });
        ts.setParam(paramIndex('bass1.cutoff'), 0.83);
        send({ t: 'p', i: paramIndex('bass1.cutoff'), v: 0.83 });
      }
      if (b === 1200) {
        ts.stop();
        send({ t: 'stop' });
      }
      ts.process(L[0], R[0], 128);
      rust.process(L[1], R[1]);
      drain();
      worst = Math.max(worst, maxDiff(L[1], L[0]), maxDiff(R[1], R[0]));
      loudest = Math.max(loudest, peak(L[0]));
      for (let p = ts.positions.shift(); p; p = ts.positions.shift()) positions.push({ playing: p.playing, step: p.step });
      for (let k = 0; k < ts.applied.count; k++) applied.push([PARAM_IDS[ts.applied.param[k]], ts.applied.value[k]]);
      ts.applied.count = 0;
      ts.takeMeters();
    }
    expect(loudest).toBeGreaterThan(0.1);
    expect(worst).toBeLessThan(1e-6);
    const pos = reports.filter((m) => m.t === 'pos');
    expect(pos.map((m) => ({ playing: m.playing, step: m.step }))).toEqual(positions);
    expect(pos[0]).toMatchObject({ mode: 'song', step: 16 });
    expect(pos[pos.length - 1].playing).toBe(false);
    expect(reports.filter((m) => m.t === 'pq').map((m) => [PARAM_IDS[m.i], m.v])).toEqual(applied);
    expect(applied).toEqual([['drumA.mute', 1]]);
    // About 25 meter reports a second.
    const meters = reports.filter((m) => m.t === 'meter');
    expect(meters.length).toBeGreaterThan(90);
    expect(meters.length).toBeLessThan(110);
    expect(meters[10].d.length).toBe(5);
    rust.dispose();
  });

  it('plays sections live, with a tempo track and the analog chords, like the TypeScript core', () => {
    const sampleRate = 44100;
    const song = DEMO_SONGS[0].create();
    song.arrangement.length = 4;
    song.arrangement.sections = [
      { start: 0, mode: 'loop', name: 'a' },
      { start: 2, mode: 'loop', name: 'b' },
    ];
    song.params['chord.mode'] = 1;
    song.params['bass1.cutoff'] = 0.2;
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 24, p: 'bass1.cutoff', v: 0.9 },
      { t: 32, p: 'bass1.cutoff', v: 0.4 },
    ];
    song.tempoMap = [
      { t: 0, bpm: song.tempo },
      { t: 32, bpm: song.tempo + 20 },
    ];
    const ts = new SynthCore(sampleRate);
    const rust = new WasmCore(wasm, sampleRate);
    const reports: FromWorklet[] = [];
    const drain = () => {
      const bytes = rust.events();
      if (bytes) reports.push(...(JSON.parse(decoder.decode(bytes)) as FromWorklet[]));
    };
    /** One message to both engines: to the TypeScript core as its worklet would hand it on. */
    const send = (m: ToWorklet) => {
      if (m.t === 'load') ts.loadSong(m.song);
      else if (m.t === 'mode') ts.setMode(m.mode);
      else if (m.t === 'play') ts.play(m.bar);
      else if (m.t === 'stop') ts.stop();
      else if (m.t === 'live') ts.setLive(m.on);
      else if (m.t === 'hold') ts.setHold(m.on);
      else if (m.t === 'adv') ts.setAdvance(m.on);
      else if (m.t === 'skip') ts.skipSection();
      else if (m.t === 'pl') ts.latchParam(m.i, m.v);
      else if (m.t === 'unlatch') ts.releaseLatches();
      else if (m.t === 'lt') ts.latchTempo(m.v);
      else if (m.t === 'tm') ts.setTempoMap(m.p);
      else if (m.t === 'p') ts.setParam(m.i, m.v);
      else if (m.t === 'chord') ts.auditionChord(m.note, m.type, m.accent);
      else if (m.t === 'batch') {
        // The WebAssembly engine gets it in one piece.
        for (const x of m.ms) if (x.t === 'tm') ts.setTempoMap(x.p);
          else if (x.t === 'p') ts.setParam(x.i, x.v);
          else throw new Error(`not in this test: ${x.t}`);
      } else throw new Error(`not in this test: ${m.t}`);
      expect(rust.message(encoder.encode(JSON.stringify(m)))).toBe(true);
      drain();
    };
    const cutoff = paramIndex('bass1.cutoff');
    const script: Record<number, ToWorklet[]> = {
      0: [{ t: 'load', song }, { t: 'mode', mode: 'song' }, { t: 'live', on: true }, { t: 'hold', on: true }, { t: 'play', bar: 0 }],
      200: [{ t: 'chord', note: 57, type: 2, accent: true }],
      900: [{ t: 'pl', i: cutoff, v: 0.05 }],
      1500: [{ t: 'lt', v: 96 }],
      2100: [{ t: 'adv', on: true }],
      2900: [{ t: 'unlatch' }, { t: 'p', i: paramIndex('chord.ratio'), v: 4 }],
      3300: [{ t: 'batch', ms: [{ t: 'tm', p: [{ t: 0, bpm: 150 }, { t: 48, bpm: 110 }] }, { t: 'p', i: paramIndex('chord.mode'), v: 0 }] }],
      3700: [{ t: 'chord', note: 60, type: 5, accent: false }, { t: 'hold', on: false }, { t: 'skip' }],
      4300: [{ t: 'live', on: false }],
      4700: [{ t: 'stop' }],
    };
    const L = [new Float32Array(128), new Float32Array(128)];
    const R = [new Float32Array(128), new Float32Array(128)];
    const positions: { playing: boolean; step: number; bpm: number }[] = [];
    let worst = 0;
    let loudest = 0;
    for (let b = 0; b < 5000; b++) {
      for (const m of script[b] ?? []) send(m);
      ts.process(L[0], R[0], 128);
      rust.process(L[1], R[1]);
      drain();
      worst = Math.max(worst, maxDiff(L[1], L[0]), maxDiff(R[1], R[0]));
      loudest = Math.max(loudest, peak(L[0]));
      for (let p = ts.positions.shift(); p; p = ts.positions.shift()) positions.push({ playing: p.playing, step: p.step, bpm: p.tempo });
      ts.applied.count = 0;
      ts.takeMeters();
    }
    expect(loudest).toBeGreaterThan(0.1);
    expect(worst).toBeLessThan(1e-5);
    const pos = reports.filter((m) => m.t === 'pos');
    expect(pos.map((m) => ({ playing: m.playing, step: m.step, bpm: m.bpm }))).toEqual(positions);
    const steps = positions.map((p) => p.step);
    // Held, the first section came round again; let go, playback went on into the second.
    expect(steps.filter((s) => s === 0).length).toBeGreaterThan(1);
    expect(steps).toContain(32);
    // The player's tempo was reached by a glide, and the tempo track took over again later.
    expect(positions.some((p) => p.bpm === 96)).toBe(true);
    expect(new Set(positions.map((p) => p.bpm)).size).toBeGreaterThan(20);
    expect(positions[positions.length - 1]).toMatchObject({ playing: false, bpm: song.tempo });
    rust.dispose();
  });

  it('copes with messages and blocks of any size, and with garbage', () => {
    const rust = new WasmCore(wasm, 44100);
    expect(rust.message(encoder.encode('{not json'))).toBe(false);
    expect(rust.message(encoder.encode('{"t":"nope"}'))).toBe(true);
    // A song far larger than the first scratch block, then blocks larger than a render quantum.
    const song = DEMO_SONGS[2].create();
    expect(rust.message(encoder.encode(JSON.stringify({ t: 'load', song })))).toBe(true);
    rust.message(encoder.encode(JSON.stringify({ t: 'play', bar: 0 })));
    let loudest = 0;
    for (const n of [128, 1, 4096, 300, 20000, 128]) {
      const l = new Float32Array(n);
      const r = new Float32Array(n);
      rust.process(l, r);
      loudest = Math.max(loudest, peak(l), peak(r));
      expect(l.every(Number.isFinite)).toBe(true);
    }
    expect(loudest).toBeGreaterThan(0.05);
    expect(() => new WasmCore(wasm, 0)).toThrow();
  });
});
