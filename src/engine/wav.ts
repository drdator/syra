/**
 * Offline rendering: run a fresh SynthCore in a loop (not an OfflineAudioContext), so the file
 * is exactly what the live engine plays. Deterministic: same song + options = same bytes.
 */
import { realDsp } from '../dsp';
import type { DspFactory } from '../dsp/types';
import { Rng } from '../dsp/util';
import { MAX_SONG_BARS, MAX_STEPS } from '../model/ids';
import type { Song } from '../model/types';
import { SynthCore } from './core/SynthCore';
import { clampInt } from './core/SongState';
import { StepClock, ceilFrame } from './core/StepClock';
import type { RenderOptions } from './types';

export const DEFAULT_RENDER_RATE = 44100;
/** Frames rendered per process() call (the size does not change the result). */
export const CHUNK = 4096;

export interface RenderedAudio {
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
}

interface RenderPlan {
  core: SynthCore;
  sampleRate: number;
  /** Frame at which the music ends (pattern mode: stop() is called here). */
  musicFrames: number;
  totalFrames: number;
  patternMode: boolean;
}

function plan(song: Song, options: RenderOptions, dsp: DspFactory): RenderPlan {
  const sampleRate = clampInt(options.sampleRate, 8000, 192000, DEFAULT_RENDER_RATE);
  const patternMode = options.mode !== 'song';
  const tail = typeof options.tailSeconds === 'number' && Number.isFinite(options.tailSeconds) ? Math.min(Math.max(options.tailSeconds, 0), 60) : 2;
  const core = new SynthCore(sampleRate, dsp);
  core.loadSong(song);
  core.setMode(patternMode ? 'pattern' : 'song');
  let bars: number;
  if (patternMode) {
    bars = clampInt(options.bars, 1, MAX_SONG_BARS, 4);
  } else {
    // The whole arrangement once, loop off.
    bars = core.song.arrLength;
    core.song.loopEnabled = false;
  }
  core.settle();
  let music = 0;
  for (let s = 0; s < bars * MAX_STEPS; s++) {
    const bpm = patternMode ? core.tempo : core.song.tempoAt(s, core.tempo);
    music += StepClock.samplesPerStep(sampleRate, bpm);
  }
  const musicFrames = ceilFrame(music);
  const totalFrames = musicFrames + Math.round(tail * sampleRate);
  core.play(0);
  return { core, sampleRate, musicFrames, totalFrames, patternMode };
}

/**
 * Render `frames` more frames of the plan into left/right starting at `done`. Calls stop() at
 * the end of the music in pattern mode (song mode stops by itself at the end of the arrangement).
 */
function renderSpan(p: RenderPlan, left: Float32Array, right: Float32Array, done: number, frames: number): void {
  let pos = done;
  const end = done + frames;
  while (pos < end) {
    let n = end - pos;
    if (n > CHUNK) n = CHUNK;
    if (p.patternMode && pos < p.musicFrames && pos + n > p.musicFrames) n = p.musicFrames - pos;
    p.core.process(left.subarray(pos, pos + n), right.subarray(pos, pos + n), n);
    pos += n;
    if (p.patternMode && pos === p.musicFrames && p.core.playing) p.core.stop();
    p.core.positions.clear();
    p.core.takeMeters();
  }
}

/** Render a song to float stereo, synchronously. The pure function for tests and analysis. */
export function renderSongToFloat(song: Song, options: RenderOptions, dsp: DspFactory = realDsp): RenderedAudio {
  const p = plan(song, options, dsp);
  const left = new Float32Array(p.totalFrames);
  const right = new Float32Array(p.totalFrames);
  renderSpan(p, left, right, 0, p.totalFrames);
  options.onProgress?.(1);
  return { sampleRate: p.sampleRate, left, right };
}

/**
 * Same result as renderSongToFloat, but renders in slices of about `sliceMs` of CPU time and
 * yields to the event loop between them so the page stays responsive, reporting progress.
 */
export async function renderSongToFloatAsync(
  song: Song,
  options: RenderOptions,
  dsp: DspFactory = realDsp,
  sliceMs = 12,
): Promise<RenderedAudio> {
  const p = plan(song, options, dsp);
  const left = new Float32Array(p.totalFrames);
  const right = new Float32Array(p.totalFrames);
  let done = 0;
  options.onProgress?.(0);
  while (done < p.totalFrames) {
    const t0 = now();
    while (done < p.totalFrames && now() - t0 < sliceMs) {
      const n = Math.min(CHUNK, p.totalFrames - done);
      renderSpan(p, left, right, done, n);
      done += n;
    }
    options.onProgress?.(done / p.totalFrames);
    if (done < p.totalFrames) await yieldToEventLoop();
  }
  return { sampleRate: p.sampleRate, left, right };
}

export function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 16-bit PCM WAV encoder with deterministic TPDF dither (+/-1 LSB from a seeded Rng), so two
 * encodes of the same audio are byte-identical. Encodes incrementally (`step`) so the async
 * path can yield between slices.
 */
class WavEncoder {
  readonly buffer: ArrayBuffer;
  private readonly view: DataView;
  private readonly frames: number;
  private done = 0;
  private readonly rng = new Rng(0x5eed1234);

  constructor(private readonly audio: RenderedAudio) {
    const frames = Math.min(audio.left.length, audio.right.length);
    this.frames = frames;
    const dataBytes = frames * 4;
    this.buffer = new ArrayBuffer(44 + dataBytes);
    const v = (this.view = new DataView(this.buffer));
    const ascii = (off: number, str: string) => {
      for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i));
    };
    ascii(0, 'RIFF');
    v.setUint32(4, 36 + dataBytes, true);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    v.setUint32(16, 16, true); // fmt chunk size
    v.setUint16(20, 1, true); // PCM
    v.setUint16(22, 2, true); // channels
    v.setUint32(24, audio.sampleRate, true);
    v.setUint32(28, audio.sampleRate * 4, true); // byte rate
    v.setUint16(32, 4, true); // block align
    v.setUint16(34, 16, true); // bits per sample
    ascii(36, 'data');
    v.setUint32(40, dataBytes, true);
  }

  get fraction(): number {
    return this.frames === 0 ? 1 : this.done / this.frames;
  }

  /** Encode up to `maxFrames` more frames. Returns true when finished. */
  step(maxFrames: number): boolean {
    const v = this.view;
    const L = this.audio.left;
    const R = this.audio.right;
    const end = Math.min(this.frames, this.done + maxFrames);
    for (let i = this.done; i < end; i++) {
      v.setInt16(44 + 4 * i, quantize(L[i], this.rng), true);
      v.setInt16(46 + 4 * i, quantize(R[i], this.rng), true);
    }
    this.done = end;
    return end >= this.frames;
  }
}

/** Encode float stereo as a 16-bit stereo WAV file (synchronously). */
export function encodeWav16(audio: RenderedAudio): ArrayBuffer {
  const enc = new WavEncoder(audio);
  enc.step(Infinity);
  return enc.buffer;
}

function quantize(x: number, rng: Rng): number {
  if (!(x === x)) x = 0;
  const dither = rng.next() - rng.next(); // triangular, +/-1 LSB
  let q = Math.round(x * 32767 + dither);
  if (q > 32767) q = 32767;
  else if (q < -32768) q = -32768;
  return q;
}

/**
 * Encode float stereo as a 16-bit WAV file without blocking the page: yields to the event loop
 * between slices. `report` is called with 0..1.
 */
export async function encodeWavBlob(audio: RenderedAudio, report?: (fraction: number) => void): Promise<Blob> {
  const enc = new WavEncoder(audio);
  while (!enc.step(1 << 16)) {
    report?.(enc.fraction);
    await yieldToEventLoop();
  }
  report?.(1);
  return new Blob([enc.buffer], { type: 'audio/wav' });
}

/**
 * Engine.renderWav with the TypeScript engine: async, yielding, deterministic. Progress:
 * rendering reports 0..0.9, encoding 0.9..1.
 */
export async function renderWav(song: Song, options: RenderOptions, dsp: DspFactory = realDsp): Promise<Blob> {
  const report = options.onProgress;
  const audio = await renderSongToFloatAsync(
    song,
    { ...options, onProgress: report ? (f: number) => report(f * 0.9) : undefined },
    dsp,
  );
  return encodeWavBlob(audio, report ? (f) => report(0.9 + 0.1 * f) : undefined);
}
