//! Band-limited saw / square oscillator for the bass voice (polyBLEP, run at the voice's internal
//! oversampled rate). Port of `src/dsp/bass/Oscillator.ts`.
//!
//! The square is not a textbook 50% pulse. In the classic single-oscillator circuit the square is
//! produced by a one-transistor shaper driven from the saw, with AC coupling around it. We model
//! the three things that give it its character:
//!   - a duty cycle slightly off 50% (the shaper's threshold is not exactly at the ramp midpoint),
//!   - a little of the ramp leaking through (finite shaper gain), which tilts the flat tops,
//!   - a coupling high-pass that makes the tops droop; the droop is pitch dependent, so low notes
//!     get a visibly sloped square and high notes an almost flat one.
//!
//! Saw and square are cross-faded over a few ms when the wave switch changes so that switching
//! mid-note does not click.

use std::f64::consts::PI;

use crate::math;

/// polyBLEP residual for a unit-height (-2 jump scaled) discontinuity at t = 0.
#[inline(always)]
fn blep(t: f64, dt: f64) -> f64 {
    if t < dt {
        let x = t / dt;
        return x + x - x * x - 1.0;
    }
    if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        return x * x + x + x + 1.0;
    }
    0.0
}

const SQUARE_DUTY: f64 = 0.46;
const SQUARE_RAMP_LEAK: f64 = 0.12;
const SQUARE_COUPLING_HZ: f64 = 18.0;
/// Square level relative to the saw, so that switching wave keeps a similar loudness.
const SQUARE_GAIN: f64 = 0.8;

pub struct BassOscillator {
    phase: f64,
    /// square coupling high-pass state (one-pole, input-difference form)
    hp_x: f64,
    hp_y: f64,
    hp_a: f64,
    /// current saw/square mix, 0 = saw, 1 = square
    pub mix: f64,
}

impl BassOscillator {
    pub fn new(sample_rate: f64) -> Self {
        Self {
            phase: 0.0,
            hp_x: 0.0,
            hp_y: 0.0,
            hp_a: math::exp((-2.0 * PI * SQUARE_COUPLING_HZ) / sample_rate),
            mix: 0.0,
        }
    }

    /// One sample at phase increment `dt` (cycles per sample, 0 < dt < 0.5).
    #[inline]
    pub fn next(&mut self, dt: f64) -> f64 {
        let mut t = self.phase;
        let mix = self.mix;

        let mut saw = 0.0;
        if mix < 1.0 {
            saw = 2.0 * t - 1.0 - blep(t, dt);
        }

        let mut sq = 0.0;
        if mix > 0.0 {
            // pulse +1 for t < D, -1 otherwise, both edges band-limited
            let mut pulse = if t < SQUARE_DUTY { 1.0 } else { -1.0 };
            pulse += blep(t, dt);
            let mut t2 = t - SQUARE_DUTY;
            if t2 < 0.0 {
                t2 += 1.0;
            }
            pulse -= blep(t2, dt);
            pulse -= 2.0 * SQUARE_DUTY - 1.0; // zero mean
            let raw = pulse + SQUARE_RAMP_LEAK * (2.0 * t - 1.0 - blep(t, dt));
            // coupling high-pass: y = a*(y + x - x_prev)
            let y = self.hp_a * (self.hp_y + raw - self.hp_x);
            self.hp_x = raw;
            self.hp_y = y;
            sq = y * SQUARE_GAIN;
        }

        t += dt;
        if t >= 1.0 {
            t -= 1.0;
        }
        self.phase = t;
        saw + (sq - saw) * mix
    }

    pub fn reset(&mut self) {
        self.phase = 0.0;
        self.hp_x = 0.0;
        self.hp_y = 0.0;
    }
}
