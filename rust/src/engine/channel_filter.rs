//! The filter of a mixer channel: one knob, off in the middle, a low-pass to the left and a
//! high-pass to the right (the `<device>.filter` param). Port of
//! `src/engine/core/ChannelFilter.ts`.
//!
//! ```text
//!   knob     0 ........ 0.48 | 0.5 | 0.52 ........ 1
//!            low-pass        | off |        high-pass
//!            100 Hz .. 20 kHz       20 Hz .. 8 kHz
//! ```
//!
//! Around the centre the knob does nothing (FILTER_DEAD on each side), so the middle is easy to
//! find. There the channel is not touched at all: a song from before the knob existed renders the
//! same, sample for sample. From the edge of that zone the knob is a position, 0 to 1 on its side
//! (`filter_position_for` gives it a sign: below 0 the low-pass, above 0 the high-pass), and the
//! cutoff runs over equal ratios for equal travel (`filter_hz_for`):
//!
//! ```text
//!   low-pass : 20 kHz * 0.005^position   (0 / 0.25 / 0.5 / 0.75 / 1 = 20 k / 5.3 k / 1.4 k / 376 / 100 Hz)
//!   high-pass: 20 Hz * 400^position      (0 / 0.25 / 0.5 / 0.75 / 1 = 20 / 89 / 400 / 1.8 k / 8 k Hz)
//! ```
//!
//! Filter: a trapezoidal-integrated state-variable filter (Zavalishin's topology-preserving
//! transform), 12 dB per octave, with no resonance (Q = 0.707, the flattest passband). It stays
//! stable however fast its cutoff moves. Its two outputs come from the same state: the low-pass,
//! and the high-pass as input - k * band - low.
//!
//! No clicks: the position glides (a 15 ms one-pole, advanced per sample, so the output does not
//! depend on how the caller chunks its calls). Over the first tenth of a side (FILTER_EDGE) the
//! filtered signal is faded in over the dry one, so leaving the centre starts from the untouched
//! signal; the state is cleared whenever the filter starts on a side.

use std::f64::consts::{PI, SQRT_2};

use crate::math;
use crate::util::smooth_coef;

/// How far from the centre, on each side, the knob does nothing.
pub const FILTER_DEAD: f64 = 0.02;
/// The part of a side over which the filtered signal fades in.
pub const FILTER_EDGE: f64 = 0.1;
const LP_TOP_HZ: f64 = 20000.0;
const LP_RATIO: f64 = 100.0 / 20000.0;
const HP_BOTTOM_HZ: f64 = 20.0;
const HP_RATIO: f64 = 8000.0 / 20.0;
const SMOOTH_SECONDS: f64 = 0.015;
/// 1 / Q for Q = 1 / sqrt(2): no resonant peak.
const K: f64 = SQRT_2;

/// The knob (0..1) as a position: 0 = off, -1..0 the low-pass, 0..1 the high-pass. NaN = off.
pub fn filter_position_for(knob: f64) -> f64 {
    if knob.is_nan() {
        return 0.0;
    }
    let d = knob - 0.5;
    let a = ((if d < 0.0 { -d } else { d }) - FILTER_DEAD) / (0.5 - FILTER_DEAD);
    // Not above a rounding error either: 0.48 and 0.52, the edges of the zone, are off.
    if !(a > 1e-9) {
        return 0.0;
    }
    let p = if a > 1.0 { 1.0 } else { a };
    if d < 0.0 {
        -p
    } else {
        p
    }
}

/// The cutoff in Hz at a position (see `filter_position_for`); its sign says which filter.
pub fn filter_hz_for(position: f64) -> f64 {
    if position < 0.0 {
        LP_TOP_HZ * math::pow(LP_RATIO, -position)
    } else {
        HP_BOTTOM_HZ * math::pow(HP_RATIO, position)
    }
}

pub struct ChannelFilter {
    /// Where the knob says to be, and where the glide is.
    target: f64,
    pos: f64,
    /// The position the coefficients below were made for.
    c_pos: f64,
    a1: f64,
    a2: f64,
    a3: f64,
    /// How much of the filtered signal is heard, 0..1.
    mix: f64,
    ic1: f64,
    ic2: f64,
    smooth: f64,
    pi_over_fs: f64,
    max_hz: f64,
}

impl ChannelFilter {
    pub fn new(sample_rate: f64) -> Self {
        Self {
            target: 0.0,
            pos: 0.0,
            c_pos: 0.0,
            a1: 0.0,
            a2: 0.0,
            a3: 0.0,
            mix: 0.0,
            ic1: 0.0,
            ic2: 0.0,
            smooth: smooth_coef(SMOOTH_SECONDS, sample_rate),
            pi_over_fs: PI / sample_rate,
            max_hz: math::min_js(0.45 * sample_rate, 20000.0),
        }
    }

    /// The knob, 0..1 (0.5 = off).
    pub fn set(&mut self, knob: f64) {
        self.target = filter_position_for(knob);
    }

    /// True while the channel is not touched: the knob is in the middle and the glide has arrived.
    pub fn off(&self) -> bool {
        self.pos == 0.0 && self.target == 0.0
    }

    /// Jump to where the knob is, with a cleared state (a fresh render starts settled).
    pub fn settle(&mut self) {
        self.pos = self.target;
        self.c_pos = 0.0;
        self.ic1 = 0.0;
        self.ic2 = 0.0;
    }

    /// Process mono in place.
    pub fn process(&mut self, buf: &mut [f32], from: usize, to: usize) {
        let target = self.target;
        let mut pos = self.pos;
        if pos == 0.0 && target == 0.0 {
            return;
        }
        let c = self.smooth;
        let mut c_pos = self.c_pos;
        let mut a1 = self.a1;
        let mut a2 = self.a2;
        let mut a3 = self.a3;
        let mut mix = self.mix;
        let mut ic1 = self.ic1;
        let mut ic2 = self.ic2;
        for i in from..to {
            if pos != target {
                pos += (target - pos) * c;
                if target - pos < 1e-6 && pos - target < 1e-6 {
                    pos = target;
                }
            }
            if pos != c_pos {
                // Starting on a side (from the centre or from the other side): from a cleared state.
                if !(pos * c_pos > 0.0) {
                    ic1 = 0.0;
                    ic2 = 0.0;
                }
                c_pos = pos;
                if pos != 0.0 {
                    let a = if pos < 0.0 { -pos } else { pos };
                    let mut hz = filter_hz_for(pos);
                    if hz > self.max_hz {
                        hz = self.max_hz;
                    }
                    let g = math::tan(hz * self.pi_over_fs);
                    a1 = 1.0 / (1.0 + g * (g + K));
                    a2 = g * a1;
                    a3 = g * a2;
                    let u = a / FILTER_EDGE;
                    mix = if u < 1.0 { u * u * (3.0 - 2.0 * u) } else { 1.0 };
                }
            }
            if pos == 0.0 {
                continue;
            }

            let mut x = buf[i] as f64;
            if x.is_nan() || x > 1e6 || x < -1e6 {
                x = 0.0;
            }
            let v3 = x - ic2;
            let v1 = a1 * ic1 + a2 * v3;
            let v2 = ic2 + a2 * ic1 + a3 * v3;
            ic1 = 2.0 * v1 - ic1;
            ic2 = 2.0 * v2 - ic2;
            if ic1 < 1e-20 && ic1 > -1e-20 {
                ic1 = 0.0;
            }
            if ic2 < 1e-20 && ic2 > -1e-20 {
                ic2 = 0.0;
            }
            let y = if pos < 0.0 { v2 } else { x - K * v1 - v2 };
            buf[i] = (if mix < 1.0 { x + mix * (y - x) } else { y }) as f32;
        }
        self.pos = pos;
        self.c_pos = c_pos;
        self.a1 = a1;
        self.a2 = a2;
        self.a3 = a3;
        self.mix = mix;
        self.ic1 = ic1;
        self.ic2 = ic2;
    }
}
