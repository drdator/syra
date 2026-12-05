//! Feed-forward compressor with soft knee, usable mono (one device) or stereo-linked (master bus)
//! (port of `src/dsp/fx/Compressor.ts`).
//!
//! Detector: instantaneous peak |x| (stereo: max(|l|, |r|)) -> dB -> static gain computer (soft
//! knee) -> gain-reduction smoothing in the dB domain with separate attack / release one-poles
//! ("smooth decoupled" detector: attack when more reduction is needed, release otherwise).
//! The same gain multiplies both channels in stereo mode.
//!
//! Static curve (all levels are sample-peak dBFS, so for a sine: its peak level):
//!   below T - W/2: no reduction; above T + W/2: out = T + (in - T) / R; quadratic knee between.
//!
//! Mappings:
//!   threshold 0..1 -> T = -40 * knob dB           (0 / 0.5 / 1 = 0 / -20 / -40 dBFS)
//!   ratio     0..1 -> R = 20 ^ knob               (0 / 0.5 / 1 = 1:1 / 4.5:1 / 20:1)
//!   knee W = 8 dB, attack 3 ms, release 140 ms (time constants of the dB-domain smoother).
//! Make-up gain: 90 % of the static reduction that a -6 dBFS peak would receive (devices peak at
//! 0.5..0.9). Measured over ratio/threshold 0.25..1: a drum loop peaking 0.9 changes RMS by
//! -1.4..0 dB, a 0.8 saw by -4..-1 dB, a 0.3 saw is raised by +2..+5 dB (that is the compression),
//! and output peaks stay below 1.5.
//! Overshoot guard: during the attack the smoothed reduction may lag the static curve by at most
//! 8 dB (it is clamped there), so a loud hit after silence keeps a short transient "snap" but
//! cannot come out 20 dB too loud at heavy settings (without the guard a drum hit after a quiet
//! passage peaked at 4.8). At ratio 0 the slope is exactly 0, so reduction and make-up are both
//! exactly 0 dB: bit-transparent.
//! Parameter changes glide (20 ms) to avoid zipper noise.

use std::f64::consts::LN_10;

use crate::math;
use crate::util::{clamp01, smooth_coef};

const KNEE: f64 = 8.0;
const ATTACK: f64 = 0.003;
const RELEASE: f64 = 0.14;
const MAKEUP_REF: f64 = -6.0;
const MAKEUP_FRACTION: f64 = 0.9;
const MAX_LAG: f64 = 8.0;
const LN_TO_DB: f64 = 20.0 / LN_10;
const DB_TO_LN: f64 = LN_10 / 20.0;

pub fn threshold_db_for(knob: f64) -> f64 {
    -40.0 * clamp01(knob)
}

pub fn ratio_for(knob: f64) -> f64 {
    math::pow(20.0, clamp01(knob))
}

/// Static gain reduction (dB, <= 0) for an input level x (dB). slope = 1 - 1/R.
#[inline]
pub fn static_gain_db(x: f64, thr: f64, slope: f64) -> f64 {
    let d = x - thr;
    if d <= -KNEE / 2.0 {
        return 0.0;
    }
    if d >= KNEE / 2.0 {
        return -slope * d;
    }
    let t = d + KNEE / 2.0;
    (-slope * t * t) / (2.0 * KNEE)
}

#[derive(Clone, Debug)]
pub struct Compressor {
    sample_rate: f64,
    ratio_knob: f64,
    thr_knob: f64,
    thr_t: f64,
    slope_t: f64,
    makeup_t: f64,
    thr: f64,
    slope: f64,
    makeup: f64,
    gr: f64, // smoothed gain reduction, dB (<= 0)
    atk: f64,
    rel: f64,
    psmooth: f64,
    /// Last applied linear gain (for inspection in tests / metering).
    last_gain: f64,
}

impl Compressor {
    pub fn new(sample_rate: f64) -> Self {
        let mut c = Self {
            sample_rate,
            ratio_knob: 0.5,
            thr_knob: 0.5,
            thr_t: 0.0,
            slope_t: 0.0,
            makeup_t: 0.0,
            thr: 0.0,
            slope: 0.0,
            makeup: 0.0,
            gr: 0.0,
            atk: smooth_coef(ATTACK, sample_rate),
            rel: smooth_coef(RELEASE, sample_rate),
            psmooth: smooth_coef(0.02, sample_rate),
            last_gain: 1.0,
        };
        c.update_targets();
        c.thr = c.thr_t;
        c.slope = c.slope_t;
        c.makeup = c.makeup_t;
        c
    }

    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    /// Last applied linear gain (for inspection in tests / metering).
    pub fn last_gain(&self) -> f64 {
        self.last_gain
    }

    /// `"ratio"` and `"threshold"`, normalized. Make-up gain is automatic.
    pub fn set_param(&mut self, name: &str, value: f64) {
        if value.is_nan() {
            return;
        }
        match name {
            "ratio" => self.ratio_knob = clamp01(value),
            "threshold" => self.thr_knob = clamp01(value),
            _ => return,
        }
        self.update_targets();
    }

    fn update_targets(&mut self) {
        self.thr_t = threshold_db_for(self.thr_knob);
        self.slope_t = 1.0 - 1.0 / ratio_for(self.ratio_knob);
        self.makeup_t = -MAKEUP_FRACTION * static_gain_db(MAKEUP_REF, self.thr_t, self.slope_t);
    }

    /// One detector step for input peak level `p` (linear, >= 0); returns the linear gain.
    #[inline]
    fn step(&mut self, p: f64) -> f64 {
        let ps = self.psmooth;
        // parameter glides; snap per sample (not per block) so chunking never changes the result
        self.thr += ps * (self.thr_t - self.thr);
        self.slope += ps * (self.slope_t - self.slope);
        self.makeup += ps * (self.makeup_t - self.makeup);
        if (self.slope - self.slope_t).abs() < 1e-7 {
            self.slope = self.slope_t;
        }
        if (self.makeup - self.makeup_t).abs() < 1e-7 {
            self.makeup = self.makeup_t;
        }
        if (self.thr - self.thr_t).abs() < 1e-7 {
            self.thr = self.thr_t;
        }

        let xdb = if p > 1e-6 { math::ln(p) * LN_TO_DB } else { -120.0 };
        let target = static_gain_db(xdb, self.thr, self.slope);
        let mut gr = self.gr;
        gr += (if target < gr { self.atk } else { self.rel }) * (target - gr);
        // overshoot guard: the smoothed reduction may lag the static curve by at most MAX_LAG dB, so
        // a hit far above threshold still gets its attack "snap" but never a 20+ dB make-up spike
        if gr > target + MAX_LAG {
            gr = target + MAX_LAG;
        }
        if gr > -1e-9 {
            gr = if target < 0.0 { gr } else { 0.0 };
        }
        self.gr = gr;
        let db = gr + self.makeup;
        let g = if db == 0.0 { 1.0 } else { math::exp(db * DB_TO_LN) };
        self.last_gain = g;
        g
    }

    /// Process mono in place.
    pub fn process(&mut self, buf: &mut [f32], from: usize, to: usize) {
        for i in from..to {
            let mut x = buf[i] as f64;
            if x.is_nan() || x > 1e6 || x < -1e6 {
                x = 0.0;
            }
            buf[i] = (x * self.step(if x < 0.0 { -x } else { x })) as f32;
        }
    }

    /// Process stereo in place with linked gain reduction.
    pub fn process_stereo(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize) {
        for i in from..to {
            let mut a = l[i] as f64;
            let mut b = r[i] as f64;
            if a.is_nan() || a > 1e6 || a < -1e6 {
                a = 0.0;
            }
            if b.is_nan() || b > 1e6 || b < -1e6 {
                b = 0.0;
            }
            let pa = if a < 0.0 { -a } else { a };
            let pb = if b < 0.0 { -b } else { b };
            let g = self.step(if pa > pb { pa } else { pb });
            l[i] = (a * g) as f32;
            r[i] = (b * g) as f32;
        }
    }

    pub fn reset(&mut self) {
        self.gr = 0.0;
        self.thr = self.thr_t;
        self.slope = self.slope_t;
        self.makeup = self.makeup_t;
        self.last_gain = 1.0;
    }
}
