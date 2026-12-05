/**
 * The engine in the browser: owns the AudioContext and an AudioWorkletNode, and passes the
 * protocol messages of MessageEngine to the worklet. The worklet runs the Rust engine compiled to
 * WebAssembly (wasmWorklet.ts), or, when asked to or when that cannot be loaded, the TypeScript
 * engine it was ported from (worklet.ts). The two take the same messages and render the same
 * samples.
 */
import type { Song } from '../model/types';
import { MessageEngine, plainSong } from './MessageEngine';
import { PROCESSOR_NAME, PROCESSOR_NAME_WASM, type FromWorklet, type ToWorklet } from './protocol';
import type { RenderOptions } from './types';
import { renderWav } from './wav';
import { loadWasm, renderWavWasm } from './wasm/render';
import wasmWorkletUrl from './wasmWorklet.ts?worker&url';
import workletUrl from './worklet.ts?worker&url';

/** Which engine runs in the worklet: the Rust one (WebAssembly) or the TypeScript one. */
export type EngineKind = 'wasm' | 'js';

export class WorkletEngine extends MessageEngine {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private starting: Promise<void> | null = null;
  private isRunning = false;
  private disposed = false;
  /** The engine in use; 'wasm' falls back to 'js' if the module cannot be loaded. */
  private kind: EngineKind;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor(kind: EngineKind = 'wasm') {
    super();
    this.kind = kind;
    // Fetch the module ahead of the first click, so that start() does not wait for the network.
    if (kind === 'wasm') void loadWasm().catch(() => undefined);
  }

  get running(): boolean {
    return this.isRunning;
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('engine disposed'));
    if (this.isRunning && this.ctx) {
      // Resume if the browser suspended us (e.g. a gesture-less resume earlier), or we rested.
      if (this.ctx.state === 'suspended') {
        this.awake();
        return this.ctx.resume();
      }
      return Promise.resolve();
    }
    if (!this.starting) {
      this.starting = this.boot().catch((err) => {
        this.starting = null;
        this.teardown();
        throw err;
      });
    }
    return this.starting;
  }

  private async boot(): Promise<void> {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    // Resume first, while we are still inside the user gesture's task.
    const resumed = ctx.state === 'suspended' ? ctx.resume() : Promise.resolve();
    let wasm: ArrayBuffer | null = null;
    if (this.kind === 'wasm') {
      try {
        wasm = (await loadWasm()).bytes;
      } catch (err) {
        console.warn('[engine] the WebAssembly engine could not be loaded; using the JavaScript engine', err);
        this.kind = 'js';
      }
    }
    await ctx.audioWorklet.addModule(wasm ? wasmWorkletUrl : workletUrl);
    if (this.disposed || this.ctx !== ctx) throw new Error('engine disposed during start');
    const node = new AudioWorkletNode(ctx, wasm ? PROCESSOR_NAME_WASM : PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: wasm ? { wasm } : undefined,
    });
    node.port.onmessage = (e: MessageEvent<FromWorklet | ArrayBuffer>) => this.onMessage(e.data);
    node.onprocessorerror = () => console.error('[engine] audio worklet processor error');
    node.connect(ctx.destination);
    this.node = node;
    await resumed;
    if (ctx.state === 'suspended') await ctx.resume();
    this.isRunning = true;
  }

  /** The TypeScript worklet posts report objects; the WebAssembly one a JSON array of them, as bytes. */
  private onMessage(data: FromWorklet | ArrayBuffer): void {
    if (!(data instanceof ArrayBuffer)) {
      this.receive(data);
      return;
    }
    let list: unknown;
    try {
      list = JSON.parse(this.decoder.decode(data));
    } catch (err) {
      console.error('[engine] unreadable report from the worklet', err);
      return;
    }
    if (Array.isArray(list)) for (const m of list) this.receive(m as FromWorklet);
  }

  protected send(msg: ToWorklet): void {
    const port = this.node?.port;
    if (!port) return;
    if (this.kind === 'wasm') {
      const bytes = this.encoder.encode(JSON.stringify(msg));
      port.postMessage(bytes.buffer, [bytes.buffer]);
    } else {
      port.postMessage(msg);
    }
  }

  protected suspend(): Promise<void> | null {
    const ctx = this.ctx;
    return ctx && ctx.state === 'running' ? ctx.suspend() : null;
  }

  protected resume(): void {
    const ctx = this.ctx;
    if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => {});
  }

  renderWav(song: Song, options: RenderOptions): Promise<Blob> {
    // Copy first: the render yields to the event loop and must not see later edits.
    const copy = plainSong(song);
    return this.kind === 'wasm' ? renderWavWasm(copy, options) : renderWav(copy, options);
  }

  dispose(): void {
    this.disposed = true;
    super.dispose();
    this.teardown();
  }

  private teardown(): void {
    this.isRunning = false;
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.disconnect();
      this.node = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
