import type { Engine } from './types';
import { NativeEngine } from './NativeEngine';
import { nativeHost } from './native';
import { WorkletEngine } from './WorkletEngine';

export * from './types';
export { renderSongToFloat, renderSongToFloatAsync, encodeWav16, renderWav } from './wav';
export { SynthCore } from './core/SynthCore';
export { nativeHost } from './native';

/**
 * The engine for where the app runs: the native one inside the iOS app; in a browser the Rust
 * engine as WebAssembly in an AudioWorklet, or the TypeScript engine with `?engine=js` in the
 * address (and when WebAssembly cannot be loaded).
 */
export function createEngine(): Engine {
  const host = nativeHost();
  if (host) return new NativeEngine(host);
  const asked = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('engine') : null;
  return new WorkletEngine(asked === 'js' ? 'js' : 'wasm');
}
