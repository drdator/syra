/**
 * The Rust engine compiled to WebAssembly (rust/, built into wasm/syra_engine.wasm by
 * `npm run wasm`), behind a small typed wrapper. Used inside the AudioWorklet and, for WAV
 * export, on the main thread, so nothing here may touch APIs a worklet lacks (no TextEncoder,
 * no fetch): messages go in and reports come out as UTF-8 bytes of JSON, the protocol of
 * protocol.ts.
 */

/** The module's C API (rust/src/ffi.rs). Pointers are offsets into `memory`. */
interface SyraExports {
  memory: WebAssembly.Memory;
  syra_alloc(len: number): number;
  syra_dealloc(ptr: number, len: number): void;
  syra_new(sampleRate: number): number;
  syra_free(engine: number): void;
  syra_message(engine: number, json: number, len: number): number;
  syra_process(engine: number, left: number, right: number, frames: number): void;
  syra_events(engine: number): number;
  syra_events_ptr(engine: number): number;
  syra_render_start(engine: number, song: number, len: number, patternMode: number, bars: number, tailSeconds: number): number;
  syra_render(engine: number, left: number, right: number, frames: number): number;
}

export class WasmCore {
  private readonly x: SyraExports;
  private engine: number;
  /** Scratch memory inside the module: one block for bytes, two for audio. */
  private bytesPtr = 0;
  private bytesCap = 0;
  private leftPtr = 0;
  private rightPtr = 0;
  private audioCap = 0;
  /** Views of the audio blocks; made again when the module's memory has grown (the old buffer is detached). */
  private viewBuffer: ArrayBufferLike | null = null;
  private left = new Float32Array(0);
  private right = new Float32Array(0);

  /** Compiles synchronously: fine in a worklet or a test; on the main thread pass a compiled module. */
  constructor(wasm: BufferSource | WebAssembly.Module, sampleRate: number) {
    const module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
    this.x = new WebAssembly.Instance(module, {}).exports as unknown as SyraExports;
    this.engine = this.x.syra_new(sampleRate);
    if (!this.engine) throw new Error(`bad sample rate ${sampleRate}`);
  }

  /** Apply one protocol message (UTF-8 JSON). False if it was not valid JSON. */
  message(json: Uint8Array): boolean {
    const ptr = this.bytes(json);
    return this.x.syra_message(this.engine, ptr, json.length) === 1;
  }

  /** Render the next `left.length` frames. */
  process(left: Float32Array, right: Float32Array): void {
    const n = Math.min(left.length, right.length);
    this.audio(n);
    this.x.syra_process(this.engine, this.leftPtr, this.rightPtr, n);
    this.views();
    left.set(n === this.left.length ? this.left : this.left.subarray(0, n));
    right.set(n === this.right.length ? this.right : this.right.subarray(0, n));
  }

  /** What the engine has to report since the last call: a JSON array as UTF-8 bytes (a copy), or null. */
  events(): Uint8Array | null {
    const len = this.x.syra_events(this.engine);
    if (len === 0) return null;
    return new Uint8Array(this.x.memory.buffer, this.x.syra_events_ptr(this.engine), len).slice();
  }

  /**
   * Offline rendering on a fresh core: load the song (UTF-8 JSON) and start it. Returns the
   * number of frames the whole render has. `bars` / `tailSeconds`: NaN = the defaults.
   */
  renderStart(song: Uint8Array, patternMode: boolean, bars: number, tailSeconds: number): number {
    const ptr = this.bytes(song);
    return this.x.syra_render_start(this.engine, ptr, song.length, patternMode ? 1 : 0, bars, tailSeconds);
  }

  /** Render the next frames of the plan into `left` / `right`; returns how many (0 = done). */
  render(left: Float32Array, right: Float32Array): number {
    const n = Math.min(left.length, right.length);
    this.audio(n);
    const done = this.x.syra_render(this.engine, this.leftPtr, this.rightPtr, n);
    this.views();
    left.set(this.left.subarray(0, done));
    right.set(this.right.subarray(0, done));
    return done;
  }

  /** Free the engine. The object is dead afterwards. */
  dispose(): void {
    if (!this.engine) return;
    this.x.syra_free(this.engine);
    this.engine = 0;
  }

  /** Copy bytes into the module's memory; returns where. */
  private bytes(data: Uint8Array): number {
    if (data.length > this.bytesCap) {
      if (this.bytesPtr) this.x.syra_dealloc(this.bytesPtr, this.bytesCap);
      this.bytesCap = Math.max(1024, data.length * 2);
      this.bytesPtr = this.x.syra_alloc(this.bytesCap);
      if (!this.bytesPtr) throw new Error('out of memory');
    }
    new Uint8Array(this.x.memory.buffer, this.bytesPtr, data.length).set(data);
    return this.bytesPtr;
  }

  /** Make sure the audio blocks hold `frames` frames. */
  private audio(frames: number): void {
    if (frames <= this.audioCap) return;
    if (this.leftPtr) this.x.syra_dealloc(this.leftPtr, this.audioCap * 4);
    if (this.rightPtr) this.x.syra_dealloc(this.rightPtr, this.audioCap * 4);
    this.audioCap = Math.max(128, frames);
    this.leftPtr = this.x.syra_alloc(this.audioCap * 4);
    this.rightPtr = this.x.syra_alloc(this.audioCap * 4);
    if (!this.leftPtr || !this.rightPtr) throw new Error('out of memory');
    this.viewBuffer = null;
  }

  private views(): void {
    const buffer = this.x.memory.buffer;
    if (buffer === this.viewBuffer) return;
    this.viewBuffer = buffer;
    this.left = new Float32Array(buffer, this.leftPtr, this.audioCap);
    this.right = new Float32Array(buffer, this.rightPtr, this.audioCap);
  }
}
