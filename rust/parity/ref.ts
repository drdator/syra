/**
 * Writers for the parity references: what the TypeScript engine renders, for the Rust tests in
 * rust/tests to compare against (helpers in rust/tests/common/mod.rs). See rust/PORTING.md.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'out');

/** Samples as little-endian f32, read by `load_f32(name)`. */
export function writeF32(name: string, data: Float32Array | Float64Array | number[]): void {
  mkdirSync(OUT, { recursive: true });
  const f = data instanceof Float32Array ? data : Float32Array.from(data);
  writeFileSync(join(OUT, `${name}.f32`), Buffer.from(f.buffer, f.byteOffset, f.byteLength));
}

/** A scenario (or anything else) as JSON, read by `load_json(name)`. */
export function writeJson(name: string, value: unknown): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `${name}.json`), JSON.stringify(value));
}

/** Deterministic random numbers for scenario generators (mulberry32). */
export function scenarioRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
