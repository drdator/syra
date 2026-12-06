/**
 * Listening for whoever cannot hear: play stretches of a song offline (in an engine of their own,
 * as a WAV export does, so nothing that plays is touched) and measure them. Each stretch is
 * played from its first bar as song mode plays it from there (automation chased), straight
 * through, without the loop region or live sections.
 */
import { DEVICE_IDS, MAX_STEPS, type DeviceId } from '../model/ids';
import type { Song } from '../model/types';
import type { FromWorklet, ToWorklet } from './protocol';
import { WasmCore } from './wasm/api';
import { loadWasm } from './wasm/render';

const RATE = 44100;
const CHUNK = 1024;
/** Peaks at or above this (after the limiter) count as clipping. */
const CLIP = 0.999;

export interface Levels {
  /** First bar, and the bar after the last. */
  from: number;
  to: number;
  seconds: number;
  /** Master output: highest peak, and the average level (RMS) over the stretch, dBFS. */
  peakDb: number;
  rmsDb: number;
  clipped: boolean;
  /**
   * Each instrument's highest peak after its fader, dBFS; -Infinity when it is silent. (From the
   * engine's meter reports, 25 a second.)
   */
  devices: Record<DeviceId, number>;
}

const db = (x: number) => (x > 0 ? Math.round(20 * Math.log10(x) * 10) / 10 : -Infinity);

/**
 * Measure each bar range of `song`. Yields to the event loop between slices so a page stays
 * responsive. `wasm`: the engine's module, when the caller has it already (tests).
 */
export async function analyzeBars(song: Song, ranges: readonly { from: number; to: number }[], wasm?: BufferSource | WebAssembly.Module): Promise<Levels[]> {
  const module = wasm ?? (await loadWasm()).module;
  // A copy, as the engine gets it, with the loop region off.
  const straight = JSON.parse(JSON.stringify(song)) as Song;
  straight.arrangement.loop.enabled = false;
  const out: Levels[] = [];
  for (const r of ranges) out.push(await analyzeRange(module, straight, r.from, r.to));
  return out;
}

async function analyzeRange(wasm: BufferSource | WebAssembly.Module, song: Song, from: number, to: number): Promise<Levels> {
  const core = new WasmCore(wasm, RATE);
  try {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const send = (m: ToWorklet) => core.message(encoder.encode(JSON.stringify(m)));
    send({ t: 'load', song });
    send({ t: 'mode', mode: 'song' });
    send({ t: 'settle' });
    send({ t: 'play', bar: from });
    core.events(); // what starting had to report
    const left = new Float32Array(CHUNK);
    const right = new Float32Array(CHUNK);
    const peaks = new Float64Array(DEVICE_IDS.length);
    let peak = 0;
    let sum = 0;
    let frames = 0;
    const end = to * MAX_STEPS;
    let t0 = Date.now();
    for (;;) {
      core.process(left, right);
      let done = false;
      const reports = core.events();
      if (reports) {
        for (const m of JSON.parse(decoder.decode(reports)) as FromWorklet[]) {
          if (m.t === 'pos') {
            if (m.step >= end || !m.playing) done = true;
          } else if (m.t === 'meter') {
            for (let d = 0; d < DEVICE_IDS.length; d++) if (m.d[d] > peaks[d]) peaks[d] = m.d[d];
          }
        }
      }
      for (let i = 0; i < CHUNK; i++) {
        const l = left[i];
        const r = right[i];
        sum += l * l + r * r;
        const a = Math.max(Math.abs(l), Math.abs(r));
        if (a > peak) peak = a;
      }
      frames += CHUNK;
      if (done) break;
      if (Date.now() - t0 > 12) {
        await new Promise((r) => setTimeout(r, 0));
        t0 = Date.now();
      }
    }
    const devices = {} as Record<DeviceId, number>;
    DEVICE_IDS.forEach((d, i) => (devices[d] = db(peaks[i])));
    return {
      from,
      to,
      seconds: Math.round((frames / RATE) * 10) / 10,
      peakDb: db(peak),
      rmsDb: db(Math.sqrt(sum / (2 * frames))),
      clipped: peak >= CLIP,
      devices,
    };
  } finally {
    core.dispose();
  }
}
