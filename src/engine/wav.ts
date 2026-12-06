/**
 * Rendered audio as a WAV file. (The rendering itself is the engine's: wasm/render.ts.)
 * Deterministic: the same audio gives the same bytes.
 */

export interface RenderedAudio {
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
}

export function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Deterministic random numbers for the dither (xorshift32). */
class Rng {
  private s: number;

  constructor(seed: number) {
    this.s = seed | 0 || 1;
  }

  /** Uniform in [0, 1). */
  next(): number {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x;
    return (x >>> 0) / 4294967296;
  }
}

/**
 * 16-bit PCM WAV encoder with deterministic TPDF dither (+/-1 LSB from a seeded Rng), so two
 * encodes of the same audio are byte-identical. Encodes incrementally (`step`) so the async
 * path can yield between slices.
 */
class WavEncoder {
  readonly buffer: ArrayBuffer;
  private readonly view: DataView;
  private readonly frames: number;
  private done = 0;
  private readonly rng = new Rng(0x5eed1234);

  constructor(private readonly audio: RenderedAudio) {
    const frames = Math.min(audio.left.length, audio.right.length);
    this.frames = frames;
    const dataBytes = frames * 4;
    this.buffer = new ArrayBuffer(44 + dataBytes);
    const v = (this.view = new DataView(this.buffer));
    const ascii = (off: number, str: string) => {
      for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i));
    };
    ascii(0, 'RIFF');
    v.setUint32(4, 36 + dataBytes, true);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    v.setUint32(16, 16, true); // fmt chunk size
    v.setUint16(20, 1, true); // PCM
    v.setUint16(22, 2, true); // channels
    v.setUint32(24, audio.sampleRate, true);
    v.setUint32(28, audio.sampleRate * 4, true); // byte rate
    v.setUint16(32, 4, true); // block align
    v.setUint16(34, 16, true); // bits per sample
    ascii(36, 'data');
    v.setUint32(40, dataBytes, true);
  }

  get fraction(): number {
    return this.frames === 0 ? 1 : this.done / this.frames;
  }

  /** Encode up to `maxFrames` more frames. Returns true when finished. */
  step(maxFrames: number): boolean {
    const v = this.view;
    const L = this.audio.left;
    const R = this.audio.right;
    const end = Math.min(this.frames, this.done + maxFrames);
    for (let i = this.done; i < end; i++) {
      v.setInt16(44 + 4 * i, quantize(L[i], this.rng), true);
      v.setInt16(46 + 4 * i, quantize(R[i], this.rng), true);
    }
    this.done = end;
    return end >= this.frames;
  }
}

/** Encode float stereo as a 16-bit stereo WAV file (synchronously). */
export function encodeWav16(audio: RenderedAudio): ArrayBuffer {
  const enc = new WavEncoder(audio);
  enc.step(Infinity);
  return enc.buffer;
}

function quantize(x: number, rng: Rng): number {
  if (!(x === x)) x = 0;
  const dither = rng.next() - rng.next(); // triangular, +/-1 LSB
  let q = Math.round(x * 32767 + dither);
  if (q > 32767) q = 32767;
  else if (q < -32768) q = -32768;
  return q;
}

/**
 * Encode float stereo as a 16-bit WAV file without blocking the page: yields to the event loop
 * between slices. `report` is called with 0..1.
 */
export async function encodeWavBlob(audio: RenderedAudio, report?: (fraction: number) => void): Promise<Blob> {
  const enc = new WavEncoder(audio);
  while (!enc.step(1 << 16)) {
    report?.(enc.fraction);
    await yieldToEventLoop();
  }
  report?.(1);
  return new Blob([enc.buffer], { type: 'audio/wav' });
}
