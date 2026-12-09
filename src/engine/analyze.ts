/**
 * Listening for whoever cannot hear: play stretches of a song offline (in an engine of their own,
 * as a WAV export does, so nothing that plays is touched) and measure them. Each stretch is
 * played from its first bar as song mode plays it from there (automation chased), straight
 * through, without the loop region or live sections.
 */
import { DEVICE_IDS, MAX_STEPS, type DeviceId } from '../model/ids';
import type { Song } from '../model/types';
import { plainSong } from './MessageEngine';
import type { EngineSong, FromWorklet, ToWorklet } from './protocol';
import { WasmCore } from './wasm/api';
import { loadWasm } from './wasm/render';

const RATE = 44100;
const CHUNK = 1024;
/**
 * The master limiter keeps the output below its ceiling whatever goes in, so the output never
 * clips; what is heard is how hard it has to work. The demo songs go up to about 3 dB over the
 * ceiling, on under 0.05% of samples; with every level turned all the way up they go 8 to 11 dB
 * over, on 1 to 2%. Beyond either of these a mix counts as overloaded.
 */
const OVERLOAD_DB = 6;
const OVERLOAD_PERCENT = 0.5;

export interface Levels {
  /** First bar, and the bar after the last. */
  from: number;
  to: number;
  seconds: number;
  /** Master output: highest peak, and the average level (RMS) over the stretch, dBFS. */
  peakDb: number;
  rmsDb: number;
  /** Into the master limiter: how far its highest peak goes over the ceiling (dB, 0 if never), and on what share of samples (%). */
  limiterOverDb: number;
  limitedPercent: number;
  /** The limiter has to squash it hard (see OVERLOAD_DB): turn it down. */
  overloaded: boolean;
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
  // A copy, as the engine gets it (with the audio of its samples), with the loop region off.
  const straight = plainSong(JSON.parse(JSON.stringify(song)) as Song);
  straight.arrangement.loop.enabled = false;
  const out: Levels[] = [];
  for (const r of ranges) out.push(await analyzeRange(module, straight, r.from, r.to));
  return out;
}

async function analyzeRange(wasm: BufferSource | WebAssembly.Module, song: EngineSong, from: number, to: number): Promise<Levels> {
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
    const reported = (): FromWorklet[] => {
      const bytes = core.events();
      return bytes ? (JSON.parse(decoder.decode(bytes)) as FromWorklet[]) : [];
    };
    for (;;) {
      core.process(left, right);
      let done = false;
      for (const m of reported()) {
        if (m.t === 'pos') {
          if (m.step >= end || !m.playing) done = true;
        } else if (m.t === 'meter') {
          for (let d = 0; d < DEVICE_IDS.length; d++) if (m.d[d] > peaks[d]) peaks[d] = m.d[d];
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
    // What went into the master limiter over the stretch: the engine counts, and tells when asked.
    send({ t: 'lim' });
    const load = reported().find((m) => m.t === 'lim');
    if (!load) throw new Error('the engine did not report its limiter');
    const limiterOverDb = load.peak > load.ceil ? db(load.peak / load.ceil) : 0;
    const limitedPercent = Math.round((1000 * load.over) / frames) / 10;
    return {
      from,
      to,
      seconds: Math.round((frames / RATE) * 10) / 10,
      peakDb: db(peak),
      rmsDb: db(Math.sqrt(sum / (2 * frames))),
      limiterOverDb,
      limitedPercent,
      overloaded: limiterOverDb > OVERLOAD_DB || limitedPercent > OVERLOAD_PERCENT,
      devices,
    };
  } finally {
    core.dispose();
  }
}
