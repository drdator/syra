/**
 * The engine for tests: the WebAssembly module as `npm run wasm` built it (npm test builds it
 * first), read from disk, behind the same glue the app uses.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { EngineSong as Song } from '../protocol';
import type { FromWorklet, ToWorklet } from '../protocol';
import type { RenderOptions } from '../types';
import { WasmCore } from '../wasm/api';
import { renderSongToFloat } from '../wasm/render';
import type { RenderedAudio } from '../wav';

/** The module, compiled once per test file. */
export const wasm = new WebAssembly.Module(readFileSync(fileURLToPath(new URL('../wasm/syra_engine.wasm', import.meta.url))));

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** An engine driven as the worklet drives it: protocol messages in, audio and reports out. */
export class LiveCore {
  /** Everything the engine has reported and `take` has not taken yet. */
  private reports: FromWorklet[] = [];
  private readonly core: WasmCore;

  constructor(sampleRate = 48000) {
    this.core = new WasmCore(wasm, sampleRate);
  }

  send(m: ToWorklet): void {
    if (!this.core.message(encoder.encode(JSON.stringify(m)))) throw new Error(`the engine refused ${JSON.stringify(m).slice(0, 80)}`);
    this.drain();
  }

  /** Load a song and start it, settled, as an offline render starts. */
  start(song: Song, mode: 'song' | 'pattern', bar = 0): this {
    this.send({ t: 'load', song });
    this.send({ t: 'mode', mode });
    this.send({ t: 'settle' });
    this.send({ t: 'play', bar });
    return this;
  }

  /** Render the next `left.length` frames. */
  process(left: Float32Array, right: Float32Array): void {
    this.core.process(left, right);
    this.drain();
  }

  /** The reports since the last call. */
  take(): FromWorklet[] {
    const list = this.reports;
    this.reports = [];
    return list;
  }

  dispose(): void {
    this.core.dispose();
  }

  private drain(): void {
    const bytes = this.core.events();
    if (bytes) this.reports.push(...(JSON.parse(decoder.decode(bytes)) as FromWorklet[]));
  }
}

/** An offline render, in one go. */
export function render(song: Song, options: RenderOptions): Promise<RenderedAudio> {
  return renderSongToFloat(wasm, song, options, 0);
}

export function peakOf(x: Float32Array, from = 0, to = x.length): number {
  let p = 0;
  for (let i = from; i < to; i++) {
    const a = Math.abs(x[i]);
    if (!(a <= p)) p = a; // a NaN counts
  }
  return p;
}
