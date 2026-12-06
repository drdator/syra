/**
 * Writers for the scenarios of the engine's tests: what the tests in rust/tests replay (helpers
 * in rust/tests/common/mod.rs). See rust/TESTING.md.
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

/** Doubles as little-endian f64, read by `load_f64(name)`. */
export function writeF64(name: string, data: Float64Array | number[]): void {
  mkdirSync(OUT, { recursive: true });
  const f = data instanceof Float64Array ? data : Float64Array.from(data);
  writeFileSync(join(OUT, `${name}.f64`), Buffer.from(f.buffer, f.byteOffset, f.byteLength));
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

/**
 * The engine's noise generator (xorshift32; `Rng` in rust/src/util.rs), for the test signals that
 * are made of it.
 */
export class Rng {
  private s: number;

  constructor(seed = 0x9e3779b9) {
    this.s = seed | 0 || 1;
  }

  seed(seed: number): void {
    this.s = seed | 0 || 1;
  }

  /** Next raw 32-bit unsigned integer. */
  nextU32(): number {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x;
    return x >>> 0;
  }

  /** Uniform in [0, 1). */
  next(): number {
    return this.nextU32() / 4294967296;
  }

  /** White noise sample, uniform in [-1, 1). */
  noise(): number {
    return this.nextU32() / 2147483648 - 1;
  }
}

/** Frequency of a MIDI note number (69 = 440 Hz). */
export function midiToHz(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}
