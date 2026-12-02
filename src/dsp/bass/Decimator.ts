/**
 * 2:1 decimator: linear-phase half-band FIR (Kaiser-windowed sinc) followed by dropping every
 * other sample. Coefficients are computed in the constructor; every second tap of a half-band
 * filter is zero, so only the centre tap and the odd-offset pairs are evaluated.
 */

const HALF_TAPS = 31; // filter length 2*31+1 = 63
const KAISER_BETA = 9; // about -90 dB stopband

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 50; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < 1e-17 * sum) break;
  }
  return sum;
}

export class Decimator2 {
  /** pair coefficients for offsets 1, 3, 5, ... from the centre */
  private readonly coefs: Float64Array;
  private readonly center = 0.5;
  /** double-length ring so a contiguous window can always be read */
  private readonly buf: Float64Array;
  private readonly len: number;
  private pos = 0;

  constructor() {
    const M = HALF_TAPS;
    const pairs = (M + 1) >> 1;
    this.coefs = new Float64Array(pairs);
    const i0b = besselI0(KAISER_BETA);
    let sum = this.center;
    for (let p = 0; p < pairs; p++) {
      const n = 2 * p + 1; // offset from centre
      const sinc = Math.sin((Math.PI * n) / 2) / (Math.PI * n); // = 0.5*sinc(n/2)
      const r = n / M;
      const w = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
      this.coefs[p] = sinc * w;
      sum += 2 * sinc * w;
    }
    // normalize DC gain to exactly 1
    for (let p = 0; p < pairs; p++) this.coefs[p] /= sum;
    this.center /= sum;
    this.len = 2 * M + 1;
    this.buf = new Float64Array(2 * this.len);
  }

  private push(x: number): void {
    let p = this.pos - 1;
    if (p < 0) p += this.len;
    this.pos = p;
    this.buf[p] = x;
    this.buf[p + this.len] = x;
  }

  /** Feed two input samples (older first), get one output sample. */
  process(x0: number, x1: number): number {
    this.push(x0);
    this.push(x1);
    // newest sample is at buf[pos], oldest at buf[pos + len - 1]; centre at pos + M
    const b = this.buf;
    const c = this.pos + HALF_TAPS;
    let acc = this.center * b[c];
    const coefs = this.coefs;
    for (let p = 0, n = 1; p < coefs.length; p++, n += 2) {
      acc += coefs[p] * (b[c - n] + b[c + n]);
    }
    return acc;
  }

  reset(): void {
    this.buf.fill(0);
    this.pos = 0;
  }
}
