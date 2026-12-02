/**
 * Look-ahead brickwall peak limiter for the master bus, stereo-linked.
 *
 * L = round(1.5 ms * fs) look-ahead window; the audio is delayed by D = L - 1 samples.
 * Per sample:
 *   p      = max(|l|, |r|)
 *   need   = p > CEIL ? CEIL / p : 1                      gain this sample needs
 *   m      = min(need over the last L samples)           sliding minimum (monotonic deque, O(1))
 *   r      = m if m < r else r + (m - r) * release        instant attack, 80 ms exponential release
 *   gain   = mean(r over the last L samples)              box filter: a linear-ish fade-in over L
 *   out    = delayed input (D samples ago) * gain
 * Why this is a guarantee and not an approximation: for the sample x[t] that leaves the delay at
 * time t + D, the box window covers r[t .. t+L-1]; each of those r values is <= m at that time,
 * and each such m window contains sample t, so every term is <= need[t] and so is their mean.
 * Hence |out| <= CEIL for every input. A final clamp to +/-CEIL catches float rounding in the
 * running sum (it is recomputed exactly once per window to stop drift) and non-finite input is
 * replaced by 0.
 * Transparency: while every peak stays <= CEIL, need = m = r = 1 and the running sum is exactly
 * L, so gain is exactly 1.0 and the output is the input delayed by D samples, bit for bit. After a
 * limiting event the release snaps to exactly 1 once within 1e-6 of it.
 */
import type { LimiterDsp } from '../types';

export const LIMITER_CEILING = 0.98;
const LOOKAHEAD = 0.0015;
const RELEASE = 0.08;

export class Limiter implements LimiterDsp {
  /** Look-ahead window length in samples. */
  readonly window: number;
  /** Output latency in samples. */
  readonly latency: number;

  private readonly dl: Float32Array; // audio delay rings, length D (+1 to allow D = 0)
  private readonly dr: Float32Array;
  private dpos = 0;

  // sliding-minimum deque over `need`, indexes into a ring of capacity window
  private readonly qVal: Float64Array;
  private readonly qIdx: Float64Array;
  private qHead = 0;
  private qLen = 0;
  private n = 0; // sample counter (float64, exact up to 2^53)

  // release envelope and box filter
  private r = 1;
  private readonly relCoef: number;
  private readonly box: Float64Array;
  private bpos = 0;
  private sum: number;

  constructor(readonly sampleRate: number) {
    this.window = Math.max(1, Math.round(LOOKAHEAD * sampleRate));
    this.latency = this.window - 1;
    this.dl = new Float32Array(this.latency + 1);
    this.dr = new Float32Array(this.latency + 1);
    this.qVal = new Float64Array(this.window + 1);
    this.qIdx = new Float64Array(this.window + 1);
    this.box = new Float64Array(this.window).fill(1);
    this.sum = this.window;
    this.relCoef = 1 - Math.exp(-1 / (RELEASE * sampleRate));
  }

  processStereo(l: Float32Array, r: Float32Array, from: number, to: number): void {
    const W = this.window;
    const D = this.latency;
    const cap = W + 1;
    const qVal = this.qVal;
    const qIdx = this.qIdx;
    const box = this.box;
    const dl = this.dl;
    const dr = this.dr;
    for (let i = from; i < to; i++) {
      let a = l[i];
      let b = r[i];
      if (!(a === a) || a === Infinity || a === -Infinity) a = 0;
      if (!(b === b) || b === Infinity || b === -Infinity) b = 0;
      const pa = a < 0 ? -a : a;
      const pb = b < 0 ? -b : b;
      const p = pa > pb ? pa : pb;
      const need = p > LIMITER_CEILING ? LIMITER_CEILING / p : 1;

      // sliding minimum over the last W samples
      const n = this.n;
      while (this.qLen > 0) {
        const backPos = (this.qHead + this.qLen - 1) % cap;
        if (qVal[backPos] >= need) this.qLen--;
        else break;
      }
      const ins = (this.qHead + this.qLen) % cap;
      qVal[ins] = need;
      qIdx[ins] = n;
      this.qLen++;
      if (qIdx[this.qHead] <= n - W) {
        this.qHead = (this.qHead + 1) % cap;
        this.qLen--;
      }
      const m = qVal[this.qHead];
      this.n = n + 1;

      // instant attack, exponential release
      let rr = this.r;
      if (m < rr) rr = m;
      else {
        rr += (m - rr) * this.relCoef;
        if (m === 1 && rr > 1 - 1e-6) rr = 1;
      }
      this.r = rr;

      // box average of r over the last W samples
      const bp = this.bpos;
      this.sum += rr - box[bp];
      box[bp] = rr;
      if (bp + 1 === W) {
        this.bpos = 0;
        // recompute exactly once per window: no accumulated rounding drift
        let s = 0;
        for (let j = 0; j < W; j++) s += box[j];
        this.sum = s;
      } else {
        this.bpos = bp + 1;
      }
      const gain = this.sum === W ? 1 : this.sum / W;

      // delay the audio by D samples
      let ya: number;
      let yb: number;
      if (D === 0) {
        ya = a;
        yb = b;
      } else {
        const dp = this.dpos;
        ya = dl[dp];
        yb = dr[dp];
        dl[dp] = a;
        dr[dp] = b;
        this.dpos = dp + 1 === D ? 0 : dp + 1;
      }
      ya *= gain;
      yb *= gain;
      if (ya > LIMITER_CEILING) ya = LIMITER_CEILING;
      else if (ya < -LIMITER_CEILING) ya = -LIMITER_CEILING;
      if (yb > LIMITER_CEILING) yb = LIMITER_CEILING;
      else if (yb < -LIMITER_CEILING) yb = -LIMITER_CEILING;
      l[i] = ya;
      r[i] = yb;
    }
  }

  reset(): void {
    this.dl.fill(0);
    this.dr.fill(0);
    this.dpos = 0;
    this.qHead = 0;
    this.qLen = 0;
    this.n = 0;
    this.r = 1;
    this.box.fill(1);
    this.bpos = 0;
    this.sum = this.window;
  }
}
