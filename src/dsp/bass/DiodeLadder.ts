/**
 * Zero-delay-feedback (TPT) model of a 4-pole diode ladder low-pass with resonance feedback.
 *
 * ---------------------------------------------------------------------------------------------
 * Linear model
 * ---------------------------------------------------------------------------------------------
 * In a transistor ladder every stage is buffered: each pole only sees the stage below it, so the
 * response is four identical one-poles in series. In a diode ladder the stages are coupled: each
 * capacitor is charged through the dynamic resistance of the diode pair below it AND discharged
 * through the pair above it. For small signals (the diode resistances all set by the same bias
 * current, i.e. the cutoff CV) the ladder is an RC ladder:
 *
 *   dy1/dt = wc * ((u  - y1) - (y1 - y2))
 *   dy2/dt = wc * ((y1 - y2) - (y2 - y3))
 *   dy3/dt = wc * ((y2 - y3) - (y3 - y4))
 *   dy4/dt = 2wc * (y3 - y4)               top capacitor has half the value of the others
 *
 * Its open-loop transfer function (normalized wc = 1) is
 *
 *   H0(s) = y4/u = 2 / (s^4 + 8 s^3 + 20 s^2 + 16 s + 2)
 *
 * with DC gain 1. The poles are real and widely spread (about 0.15, 1.2, 2.6 and 4.0 wc), which
 * is the "soft" slope near cutoff of the diode ladder, compared to the four coincident poles of
 * a buffered ladder. With negative feedback u = x - k*y4 the loop rings where H0 has a phase of
 * -180 degrees: Im{D(jw)} = -8w^3 + 16w = 0, so w = sqrt(2) wc, where D(j sqrt2) = -34 and
 * H0 = -1/17. The loop self-oscillates at k = 17 (a buffered ladder needs only 4).
 *
 * We parametrize the filter by that ringing frequency fr (the frequency where the resonance peak
 * sits), so wc = 2*pi*fr / sqrt(2).
 *
 * ---------------------------------------------------------------------------------------------
 * Discretization (TPT / zero-delay feedback)
 * ---------------------------------------------------------------------------------------------
 * Every integrator is a trapezoidal integrator in transposed direct form II:
 *   y = g*in + s,  s' = y + g*in = 2y - s,   g = wc*T/2 (prewarped)
 * Prewarping with g = tan(pi*fr/fs)/sqrt(2) maps the analog ringing frequency exactly onto fr
 * (the bilinear transform warps the whole response, so with one shared g the peak lands at fr
 * and the self-oscillation gain stays 17).
 *
 * Writing the four stage equations with the unknown outputs on the left gives a tridiagonal
 * system   M y = s + g*e1*u :
 *
 *   (1+2g) y1 -     g y2                       = s1 + g u
 *     -g  y1 + (1+2g) y2 -     g y3            = s2
 *              -g  y2 + (1+2g) y3 -     g y4   = s3
 *                       -2g y3 + (1+2g) y4     = s4
 *
 * Eliminating from the bottom up expresses each output as an affine function of the one below:
 *   y4 = a4 + b4 y3,  y3 = a3 + b3 y2,  y2 = a2 + b2 y1,  y1 = a1 + b1 u
 * so y4 = G*u + S with G = b1 b2 b3 b4 and S collecting the a terms (the state contribution).
 *
 * Feedback path: y4 goes through a one-pole high-pass (TPT, corner FB_HP_HZ) before the
 * resonance gain. In TPT form the HP output is also affine in its input:
 *   hp = (1 - Gh) * (y4 - zh),   Gh = gh/(1+gh)
 * The HP's phase lead pushes the ringing frequency up where the ladder has less gain, so the
 * resonance is thinner at low cutoff and the deep lows are not cancelled by the feedback.
 *
 * Nonlinearity: the summing point is a differential pair, i.e. a tanh:
 *   u = tanh(x - k*hp)
 * Substituting the affine forms gives one scalar implicit equation in u:
 *   f(u) = u - tanh(v0 - c*u) = 0,   c = k*(1-Gh)*G >= 0,   v0 = x - k*(1-Gh)*(S - zh)
 * f is strictly increasing (f' = 1 + c*(1 - tanh^2) >= 1), so the root is unique; a few Newton
 * steps from the previous sample's u converge in practice (residual < 1e-7 after two). A fixed
 * number of iterations keeps the cost constant and the output deterministic.
 *
 * Because |u| <= 1 and the RC ladder is a passive averaging network, the states stay bounded by
 * roughly 1 whatever k, cutoff or input do. At k near 17 the loop sits at the edge of
 * oscillation, and the tanh both bounds the resonance and adds the growl when it is driven.
 * ---------------------------------------------------------------------------------------------
 */

/**
 * tanh by its [7/6] continued-fraction (Pade) approximant, input clamped to +-4.9 where the
 * approximant is still monotonic and below 1. Max error vs Math.tanh about 5e-5; four times
 * cheaper, and it runs four times per output sample.
 */
export function tanhApprox(x: number): number {
  if (x > 4.9) x = 4.9;
  else if (x < -4.9) x = -4.9;
  const x2 = x * x;
  return (x * (135135 + x2 * (17325 + x2 * (378 + x2)))) / (135135 + x2 * (62370 + x2 * (3150 + 28 * x2)));
}

/** Ringing frequency of the normalized ladder (rad/s per unit wc). */
export const LADDER_WR = Math.SQRT2;
/** Resonance feedback gain at which the (HP-less) loop self-oscillates. */
export const LADDER_K_OSC = 17;

export class DiodeLadder {
  private readonly fs: number;
  private readonly piOverFs: number;
  /** Max ringing frequency (keeps tan() away from its pole). */
  private readonly maxFr: number;

  // integrator states
  private s1 = 0;
  private s2 = 0;
  private s3 = 0;
  private s4 = 0;
  /** feedback high-pass state */
  private zh = 0;
  /** previous solution of the implicit equation (Newton starting point) */
  private uPrev = 0;

  // coefficients that depend on cutoff only
  private g = 0;
  private b1 = 0;
  private b2 = 0;
  private b3 = 0;
  private b4 = 0;
  // reciprocals of the elimination pivots d1..d4
  private r1 = 1;
  private r2 = 1;
  private r3 = 1;
  private r4 = 1;
  private bigG = 0;

  /** feedback HP: 1 - Gh, and 2*Gh for the state update */
  private readonly hpA: number;
  private readonly hpG: number;

  /** resonance feedback gain */
  k = 0;

  constructor(sampleRate: number, feedbackHpHz: number) {
    this.fs = sampleRate;
    this.piOverFs = Math.PI / sampleRate;
    this.maxFr = 0.42 * sampleRate;
    const gh = Math.tan((Math.PI * feedbackHpHz) / sampleRate);
    this.hpG = gh / (1 + gh);
    this.hpA = 1 - this.hpG;
    this.setCutoff(1000);
  }

  /** Set the ringing frequency (Hz). Cheap enough to call every sample. */
  setCutoff(fr: number): void {
    if (!(fr > 5)) fr = 5; // also catches NaN
    else if (fr > this.maxFr) fr = this.maxFr;
    const g = Math.tan(fr * this.piOverFs) / LADDER_WR;
    this.g = g;
    const p = 1 + 2 * g;
    // bottom-up elimination (see header)
    const d4 = p;
    const b4 = (2 * g) / d4;
    const d3 = p - g * b4;
    const b3 = g / d3;
    const d2 = p - g * b3;
    const b2 = g / d2;
    const d1 = p - g * b2;
    const b1 = g / d1;
    this.r1 = 1 / d1;
    this.r2 = 1 / d2;
    this.r3 = 1 / d3;
    this.r4 = 1 / d4;
    this.b1 = b1;
    this.b2 = b2;
    this.b3 = b3;
    this.b4 = b4;
    this.bigG = b1 * b2 * b3 * b4;
  }

  /** One sample. Returns the 4th-stage output y4. */
  process(x: number): number {
    const g = this.g;
    // state-only parts of the affine solution (u = 0)
    const a4 = this.s4 * this.r4;
    const a3 = (this.s3 + g * a4) * this.r3;
    const a2 = (this.s2 + g * a3) * this.r2;
    const a1 = (this.s1 + g * a2) * this.r1;
    const b2 = this.b2;
    const b3 = this.b3;
    const b4 = this.b4;
    const S = a4 + b4 * (a3 + b3 * (a2 + b2 * a1));

    const kA = this.k * this.hpA;
    const c = kA * this.bigG;
    const v0 = x - kA * (S - this.zh);

    // Newton on f(u) = u - tanh(v0 - c u), from the previous sample's solution. Two steps leave
    // a residual below 1e-7 even during fast envelope sweeps at maximum resonance.
    let u = this.uPrev;
    for (let i = 0; i < 2; i++) {
      const t = tanhApprox(v0 - c * u);
      const f = u - t;
      const df = 1 + c * (1 - t * t);
      u -= f / df;
    }
    // u is in (-1, 1) at the root; clamp protects against a non-converged step on wild input
    if (u > 1) u = 1;
    else if (u < -1) u = -1;
    else if (u !== u) u = 0;
    this.uPrev = u;

    // resolve the stage outputs top-down and update the integrator states
    const y1 = a1 + this.b1 * u;
    const y2 = a2 + b2 * y1;
    const y3 = a3 + b3 * y2;
    const y4 = a4 + b4 * y3;
    this.s1 = 2 * y1 - this.s1;
    this.s2 = 2 * y2 - this.s2;
    this.s3 = 2 * y3 - this.s3;
    this.s4 = 2 * y4 - this.s4;
    // feedback HP state (TPT one-pole: lp = zh + Gh*(y4 - zh), zh' = 2*lp - zh)
    const lp = this.zh + this.hpG * (y4 - this.zh);
    this.zh = 2 * lp - this.zh;
    return y4;
  }

  reset(): void {
    this.s1 = this.s2 = this.s3 = this.s4 = 0;
    this.zh = 0;
    this.uPrev = 0;
  }

  /** Flush tiny state values (called rarely; JS doubles rarely hit denormals but be safe). */
  flush(): void {
    const e = 1e-20;
    if (Math.abs(this.s1) < e) this.s1 = 0;
    if (Math.abs(this.s2) < e) this.s2 = 0;
    if (Math.abs(this.s3) < e) this.s3 = 0;
    if (Math.abs(this.s4) < e) this.s4 = 0;
    if (Math.abs(this.zh) < e) this.zh = 0;
    if (Math.abs(this.uPrev) < e) this.uPrev = 0;
  }
}
