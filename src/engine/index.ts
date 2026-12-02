import type { Engine } from './types';
import { WorkletEngine } from './WorkletEngine';

export * from './types';
export { renderSongToFloat, renderSongToFloatAsync, encodeWav16, renderWav } from './wav';
export { SynthCore } from './core/SynthCore';

export function createEngine(): Engine {
  return new WorkletEngine();
}
