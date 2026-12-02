/**
 * Half-band FIR interpolator / decimator pair (factor 2), used to oversample the distortion.
 *
 * A half-band low-pass with N = 4K - 1 taps and centre tap c = 2K - 1 has every other tap equal
 * to zero (h[i] = 0 for i - c even, i != c) and h[c] = 1/2. The polyphase decomposition therefore
 * needs only 2K multiplies per input sample for one phase, while the other phase is a pure delay.
 * Taps: Kaiser-windowed sinc with cutoff at a quarter of the high rate.
 *
 * Latency (in high-rate samples) of either filter is c = 2K - 1.
 */

/** Zeroth-order modified Bessel function of the first kind (series), for the Kaiser window. */
function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 64; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

/** Returns the 2K non-centre taps (h[0], h[2], ..., h[4K-2]), normalized to sum to exactly 1/2. */
export function halfbandTaps(K: number, beta: number): Float64Array {
  const N = 4 * K - 1;
  const c = 2 * K - 1;
  const taps = new Float64Array(2 * K);
  const i0b = besselI0(beta);
  let sum = 0;
  for (let p = 0; p < 2 * K; p++) {
    const i = 2 * p;
    const t = i - c; // odd
    const sinc = Math.sin((Math.PI * t) / 2) / ((Math.PI * t) / 2);
    const r = (2 * i) / (N - 1) - 1;
    const w = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
    taps[p] = 0.5 * sinc * w;
    sum += taps[p];
  }
  for (let p = 0; p < 2 * K; p++) taps[p] *= 0.5 / sum;
  return taps;
}

/** 2x interpolator. push(x) produces two high-rate samples in out0 (earlier) and out1 (later). */
export class HalfbandUp {
  out0 = 0;
  out1 = 0;
  private readonly taps: Float64Array; // already scaled by 2 (zero-stuffing gain)
  private readonly n: number;
  private readonly hist: Float64Array; // doubled ring buffer, newest at [pos]
  private pos = 0;
  private readonly midOffset: number;

  constructor(K: number, beta: number) {
    const t = halfbandTaps(K, beta);
    this.n = 2 * K;
    this.taps = new Float64Array(this.n);
    for (let p = 0; p < this.n; p++) this.taps[p] = 2 * t[p];
    this.hist = new Float64Array(2 * this.n);
    this.midOffset = K - 1;
  }

  push(x: number): void {
    const n = this.n;
    let pos = this.pos - 1;
    if (pos < 0) pos += n;
    this.pos = pos;
    const h = this.hist;
    h[pos] = x;
    h[pos + n] = x;
    const taps = this.taps;
    let acc = 0;
    for (let p = 0; p < n; p++) acc += taps[p] * h[pos + p];
    this.out0 = acc;
    this.out1 = h[pos + this.midOffset];
  }

  reset(): void {
    this.hist.fill(0);
    this.pos = 0;
    this.out0 = 0;
    this.out1 = 0;
  }
}

/** 2x decimator. push(even, odd) consumes two consecutive high-rate samples, returns one low-rate sample. */
export class HalfbandDown {
  private readonly taps: Float64Array;
  private readonly n: number;
  private readonly even: Float64Array; // doubled ring, newest at [pos]
  private pos = 0;
  private readonly odd: Float64Array; // ring of the last K odd samples
  private oddPos = 0;
  private readonly K: number;

  constructor(K: number, beta: number) {
    this.taps = halfbandTaps(K, beta);
    this.n = 2 * K;
    this.K = K;
    this.even = new Float64Array(2 * this.n);
    this.odd = new Float64Array(K);
  }

  push(e: number, o: number): number {
    const n = this.n;
    let pos = this.pos - 1;
    if (pos < 0) pos += n;
    this.pos = pos;
    const ev = this.even;
    ev[pos] = e;
    ev[pos + n] = e;
    const taps = this.taps;
    let acc = 0;
    for (let p = 0; p < n; p++) acc += taps[p] * ev[pos + p];
    // odd[oddPos] holds the odd sample from K pairs ago (ring of length K): use it, then overwrite.
    const op = this.oddPos;
    acc += 0.5 * this.odd[op];
    this.odd[op] = o;
    this.oddPos = op + 1 === this.K ? 0 : op + 1;
    return acc;
  }

  reset(): void {
    this.even.fill(0);
    this.odd.fill(0);
    this.pos = 0;
    this.oddPos = 0;
  }
}
