/**
 * Loading the engine's WebAssembly module on the main thread, and offline rendering with it:
 * Engine.renderWav. A render runs in its own instance of the module (not an
 * OfflineAudioContext), so it works before start() and while playing, and the file is exactly
 * what the live engine plays. Deterministic: same song + options = same bytes.
 */
import type { EngineSong as Song } from '../protocol';
import type { RenderOptions } from '../types';
import { encodeWavBlob, now, yieldToEventLoop, type RenderedAudio } from '../wav';
import { WasmCore } from './api';
import wasmUrl from './syra_engine.wasm?url';

export const DEFAULT_RENDER_RATE = 44100;
/** Frames rendered per call into the module (the size does not change the result). */
const CHUNK = 4096;

/** The sample rate a render runs at: the one asked for, within what the engine takes. */
export function renderRate(asked: unknown): number {
  if (typeof asked !== 'number' || !Number.isFinite(asked)) return DEFAULT_RENDER_RATE;
  return Math.min(192000, Math.max(8000, Math.round(asked)));
}

export interface LoadedWasm {
  /** The module's bytes: what a worklet is given to compile for itself. */
  bytes: ArrayBuffer;
  module: WebAssembly.Module;
}

let loading: Promise<LoadedWasm> | null = null;

/** Fetch and compile the engine module, once. A failed attempt is tried again by the next call. */
export function loadWasm(): Promise<LoadedWasm> {
  if (!loading) {
    const attempt = (async () => {
      const res = await fetch(wasmUrl);
      if (!res.ok) throw new Error(`could not fetch the engine module (${res.status})`);
      const bytes = await res.arrayBuffer();
      return { bytes, module: await WebAssembly.compile(bytes) };
    })();
    loading = attempt;
    attempt.catch(() => {
      if (loading === attempt) loading = null;
    });
  }
  return loading;
}

/**
 * Render a song to float stereo, in slices of about `sliceMs` of CPU time, yielding to the event
 * loop between them so the page stays responsive (0 = in one go). Pattern mode renders `bars`
 * bars of the selected patterns (4 if not given); song mode the whole arrangement once, loop
 * off; then `tailSeconds` (2 if not given) for what rings on.
 */
export async function renderSongToFloat(
  wasm: BufferSource | WebAssembly.Module,
  song: Song,
  options: RenderOptions,
  sliceMs = 12,
): Promise<RenderedAudio> {
  const sampleRate = renderRate(options.sampleRate);
  const core = new WasmCore(wasm, sampleRate);
  try {
    const number = (v: unknown) => (typeof v === 'number' ? v : NaN); // NaN = the default
    const json = new TextEncoder().encode(JSON.stringify(song));
    const total = core.renderStart(json, options.mode !== 'song', number(options.bars), number(options.tailSeconds));
    const left = new Float32Array(total);
    const right = new Float32Array(total);
    let done = 0;
    options.onProgress?.(0);
    while (done < total) {
      const t0 = now();
      do {
        const n = Math.min(CHUNK, total - done);
        const got = core.render(left.subarray(done, done + n), right.subarray(done, done + n));
        if (got === 0) throw new Error('the render ended early');
        done += got;
      } while (done < total && (sliceMs <= 0 || now() - t0 < sliceMs));
      options.onProgress?.(done / total);
      if (done < total) await yieldToEventLoop();
    }
    return { sampleRate, left, right };
  } finally {
    core.dispose();
  }
}

/** Engine.renderWav. Progress: rendering reports 0..0.9, encoding 0.9..1. */
export async function renderWav(song: Song, options: RenderOptions, wasm?: BufferSource | WebAssembly.Module): Promise<Blob> {
  const report = options.onProgress;
  const module = wasm ?? (await loadWasm()).module;
  const audio = await renderSongToFloat(module, song, { ...options, onProgress: report ? (f: number) => report(f * 0.9) : undefined });
  return encodeWavBlob(audio, report ? (f) => report(0.9 + 0.1 * f) : undefined);
}
