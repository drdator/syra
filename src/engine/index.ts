import type { Engine } from './types';
import { NativeEngine } from './NativeEngine';
import { nativeHost } from './native';
import { WorkletEngine } from './WorkletEngine';

export * from './types';
export { nativeHost } from './native';

/**
 * The engine for where the app runs. There is one engine, written in Rust (rust/): inside the
 * iOS app it runs natively, and in a browser as WebAssembly in an AudioWorklet.
 */
export function createEngine(): Engine {
  const host = nativeHost();
  return host ? new NativeEngine(host) : new WorkletEngine();
}
