/**
 * The engine in the browser: owns the AudioContext and an AudioWorkletNode, and passes the
 * protocol messages of MessageEngine to the worklet (worklet.ts), which runs the engine: Rust,
 * compiled to WebAssembly.
 */
import type { Song } from '../model/types';
import { MessageEngine, plainSong } from './MessageEngine';
import { PROCESSOR_NAME, type FromWorklet, type ToWorklet } from './protocol';
import type { RenderOptions } from './types';
import { loadWasm, renderWav } from './wasm/render';
import workletUrl from './worklet.ts?worker&url';

export class WorkletEngine extends MessageEngine {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private starting: Promise<void> | null = null;
  private isRunning = false;
  private disposed = false;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor() {
    super();
    // Fetch the module ahead of the first click, so that start() does not wait for the network.
    // (If it fails here, start() tries again and says so.)
    void loadWasm().catch(() => undefined);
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
    const [wasm] = await Promise.all([loadWasm(), ctx.audioWorklet.addModule(workletUrl)]);
    if (this.disposed || this.ctx !== ctx) throw new Error('engine disposed during start');
    const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      // The worklet compiles the module for itself, from its bytes.
      processorOptions: { wasm: wasm.bytes },
    });
    node.port.onmessage = (e: MessageEvent<FromWorklet | ArrayBuffer>) => this.onMessage(e.data);
    node.onprocessorerror = () => console.error('[engine] audio worklet processor error');
    node.connect(ctx.destination);
    this.node = node;
    await resumed;
    if (ctx.state === 'suspended') await ctx.resume();
    this.isRunning = true;
  }

  /** The worklet posts its reports as a JSON array of them, in bytes; its own failures as an object. */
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
    const bytes = this.encoder.encode(JSON.stringify(msg));
    port.postMessage(bytes.buffer, [bytes.buffer]);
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
    return renderWav(plainSong(song), options);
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
