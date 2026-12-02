/**
 * Band-limited saw / square oscillator for the bass voice (polyBLEP, run at the voice's internal
 * oversampled rate).
 *
 * The square is not a textbook 50% pulse. In the classic single-oscillator circuit the square is
 * produced by a one-transistor shaper driven from the saw, with AC coupling around it. We model
 * the three things that give it its character:
 *   - a duty cycle slightly off 50% (the shaper's threshold is not exactly at the ramp midpoint),
 *   - a little of the ramp leaking through (finite shaper gain), which tilts the flat tops,
 *   - a coupling high-pass that makes the tops droop; the droop is pitch dependent, so low notes
 *     get a visibly sloped square and high notes an almost flat one.
 * Saw and square are cross-faded over a few ms when the wave switch changes so that switching
 * mid-note does not click.
 */

/** polyBLEP residual for a unit-height (-2 jump scaled) discontinuity at t = 0. */
function blep(t: number, dt: number): number {
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

const SQUARE_DUTY = 0.46;
const SQUARE_RAMP_LEAK = 0.12;
const SQUARE_COUPLING_HZ = 18;
/** Square level relative to the saw, so that switching wave keeps a similar loudness. */
const SQUARE_GAIN = 0.8;

export class BassOscillator {
  private phase = 0;
  /** square coupling high-pass state (one-pole, input-difference form) */
  private hpX = 0;
  private hpY = 0;
  private readonly hpA: number;
  /** current saw/square mix, 0 = saw, 1 = square */
  mix = 0;

  constructor(sampleRate: number) {
    this.hpA = Math.exp((-2 * Math.PI * SQUARE_COUPLING_HZ) / sampleRate);
  }

  /** One sample at phase increment `dt` (cycles per sample, 0 < dt < 0.5). */
  next(dt: number): number {
    let t = this.phase;
    const mix = this.mix;

    let saw = 0;
    if (mix < 1) saw = 2 * t - 1 - blep(t, dt);

    let sq = 0;
    if (mix > 0) {
      // pulse +1 for t < D, -1 otherwise, both edges band-limited
      let pulse = t < SQUARE_DUTY ? 1 : -1;
      pulse += blep(t, dt);
      let t2 = t - SQUARE_DUTY;
      if (t2 < 0) t2 += 1;
      pulse -= blep(t2, dt);
      pulse -= 2 * SQUARE_DUTY - 1; // zero mean
      const raw = pulse + SQUARE_RAMP_LEAK * (2 * t - 1 - blep(t, dt));
      // coupling high-pass: y = a*(y + x - x_prev)
      const y = this.hpA * (this.hpY + raw - this.hpX);
      this.hpX = raw;
      this.hpY = y;
      sq = y * SQUARE_GAIN;
    }

    t += dt;
    if (t >= 1) t -= 1;
    this.phase = t;
    return saw + (sq - saw) * mix;
  }

  reset(): void {
    this.phase = 0;
    this.hpX = 0;
    this.hpY = 0;
  }
}
