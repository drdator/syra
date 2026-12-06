/**
 * Listening for whoever cannot hear: render stretches of a song offline (a fresh SynthCore, as
 * wav.ts does, so nothing that plays is touched) and measure them. Each stretch is played from
 * its first bar as song mode plays it from there (automation chased), straight through, without
 * the loop region or live sections.
 */
import { realDsp } from '../dsp';
import { LIMITER_CEILING } from '../dsp/fx/Limiter';
import type { DspFactory } from '../dsp/types';
import { DEVICE_IDS, MAX_STEPS, type DeviceId } from '../model/ids';
import type { Song } from '../model/types';
import { SynthCore } from './core/SynthCore';

const RATE = 44100;
const CHUNK = 1024;
/**
 * The master limiter keeps the output below its ceiling whatever goes in, so the output never
 * clips; what is heard is how hard it has to work. The demo songs go up to about 3 dB over the
 * ceiling, on under 0.05% of samples; with every level turned all the way up they go 8 to 10 dB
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
  /** Each instrument's highest peak after its fader, dBFS; -Infinity when it is silent. */
  devices: Record<DeviceId, number>;
}

const db = (x: number) => (x > 0 ? Math.round(20 * Math.log10(x) * 10) / 10 : -Infinity);

/** Measure each bar range of `song`. Yields to the event loop between slices so a page stays responsive. */
export async function analyzeBars(song: Song, ranges: readonly { from: number; to: number }[], dsp: DspFactory = realDsp): Promise<Levels[]> {
  const out: Levels[] = [];
  for (const r of ranges) out.push(await analyzeRange(song, r.from, r.to, dsp));
  return out;
}

async function analyzeRange(song: Song, from: number, to: number, dsp: DspFactory): Promise<Levels> {
  let into = 0;
  let over = 0;
  const watched: DspFactory = {
    ...dsp,
    limiter: (sr) => {
      const inner = dsp.limiter(sr);
      return {
        processStereo(l, r, a, b) {
          for (let i = a; i < b; i++) {
            const x = Math.max(Math.abs(l[i]), Math.abs(r[i]));
            if (x > into) into = x;
            if (x > LIMITER_CEILING) over++;
          }
          inner.processStereo(l, r, a, b);
        },
        reset: () => inner.reset(),
      };
    },
  };
  const core = new SynthCore(RATE, watched);
  core.loadSong(song);
  core.setMode('song');
  core.song.loopEnabled = false;
  core.settle();
  core.play(from);
  const left = new Float32Array(CHUNK);
  const right = new Float32Array(CHUNK);
  const peaks = new Float64Array(DEVICE_IDS.length);
  let peak = 0;
  let sum = 0;
  let frames = 0;
  const end = to * MAX_STEPS;
  let t0 = Date.now();
  for (;;) {
    left.fill(0);
    right.fill(0);
    core.process(left, right, CHUNK);
    let done = !core.playing;
    for (let p = core.positions.shift(); p; p = core.positions.shift()) if (p.step >= end || !p.playing) done = true;
    const m = core.takeMeters();
    if (m) for (let d = 0; d < DEVICE_IDS.length; d++) if (m[d] > peaks[d]) peaks[d] = m[d];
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
  const limiterOverDb = into > LIMITER_CEILING ? db(into / LIMITER_CEILING) : 0;
  const limitedPercent = Math.round((1000 * over) / frames) / 10;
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
}
