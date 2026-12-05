/**
 * AudioWorkletProcessor wrapping the Rust engine (WebAssembly). The counterpart of worklet.ts,
 * which wraps the TypeScript engine; WorkletEngine loads one or the other.
 *
 * The module's bytes arrive in `processorOptions.wasm` and are compiled here, synchronously (a
 * worklet cannot fetch, and compiling off the main thread has no size limit). Messages arrive as
 * UTF-8 JSON in an ArrayBuffer and reports leave the same way: a worklet has no TextEncoder or
 * TextDecoder, so the main thread does the text work.
 *
 * Never throws out of process() or the message handler: failures are reported back as an 'error'
 * object and the block is silenced.
 */
import { PROCESSOR_NAME_WASM, type FromWorklet } from './protocol';
import { WasmCore } from './wasm/api';

// AudioWorkletGlobalScope members (not in the DOM lib).
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

class SyraWasmProcessor extends AudioWorkletProcessor {
  private core: WasmCore | null = null;
  private scratchR = new Float32Array(128);
  private errors = 0;

  constructor(options?: { processorOptions?: { wasm?: ArrayBuffer } }) {
    super(options);
    try {
      const wasm = options?.processorOptions?.wasm;
      if (!wasm) throw new Error('no module given');
      this.core = new WasmCore(wasm, sampleRate);
    } catch (err) {
      this.reportError('start', err);
    }
    this.port.onmessage = (e: MessageEvent) => {
      const core = this.core;
      if (!core || !(e.data instanceof ArrayBuffer)) return;
      try {
        core.message(new Uint8Array(e.data));
      } catch (err) {
        this.reportError('message', err);
      }
      this.drain();
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const L = out[0];
    let R = out[1];
    if (!R) {
      if (this.scratchR.length < L.length) this.scratchR = new Float32Array(L.length);
      R = this.scratchR.length === L.length ? this.scratchR : this.scratchR.subarray(0, L.length);
    }
    const core = this.core;
    if (!core) return true; // silence
    try {
      core.process(L, R);
    } catch (err) {
      L.fill(0);
      R.fill(0);
      this.reportError('process', err);
    }
    this.drain();
    return true;
  }

  /** Post what the engine has to report: a JSON array of protocol messages, as bytes. */
  private drain(): void {
    try {
      const events = this.core?.events();
      if (events) this.port.postMessage(events.buffer, [events.buffer]);
    } catch (err) {
      this.reportError('drain', err);
    }
  }

  private reportError(where: string, err: unknown): void {
    // Rate-limit: a persistent failure in process() would otherwise post 375 messages a second.
    this.errors++;
    if (this.errors > 20 && this.errors % 1000 !== 0) return;
    try {
      const msg: FromWorklet = { t: 'error', message: `${where}: ${err instanceof Error ? err.message : String(err)}` };
      this.port.postMessage(msg);
    } catch {
      // nothing left to do
    }
  }
}

registerProcessor(PROCESSOR_NAME_WASM, SyraWasmProcessor);
