//! Waveshaping distortion, 8x oversampled (port of `src/dsp/fx/Distortion.ts`).
//!
//! Signal path per input sample:
//!   x * drive -> 2x half-band up (47 taps) -> 2x up (19 taps) -> 2x up (15 taps) -> shaper at 8x
//!   -> 2x down (15) -> 2x down (19) -> 2x down (47) -> DC blocker (8 Hz) -> * makeup
//! The outer stage is steep (passband to 0.39 fs, ~80 dB stopband); the inner ones only have to
//! keep images/aliases out of the band that the outer stage keeps, so they can be short. 8x (not
//! 4x) because a 60x-driven clipper is close to a square wave: at 4x the folded-back harmonics sat
//! around -40 dB in band for a 2.5 kHz tone at full drive, at 8x they are at -52..-60 dB.
//! Cost: 70..105 ns per input sample (about 0.5 % of a core per instance at 48 kHz).
//!
//! amount: drive gain, exponential 1.5x (+3.5 dB, gentle warmth on a 0.5..0.9 signal) ... 60x
//!         (+35.6 dB, hard fuzz). knob 0 / 0.5 / 1 = 1.5x / 9.5x / 60x.
//! shape:  continuous morph between three transfer curves (all bounded by |y| <= 1):
//!           0   = soft symmetric saturation x / sqrt(1 + x^2): odd harmonics only, warm.
//!           0.5 = harder asymmetric clip x / (1 + x^4)^(1/4) that limits at +1 on positive
//!                 swings but already at -0.45 on negative ones: strong even harmonics, "diode" bite.
//!           1   = folding: sin(F * sat(x / div)) with F = 2.2 + 0.9 * amount, div = F * drive^0.4
//!                 (the folder gets a gentler drive, see `fold_div_for`): past pi/2 the curve
//!                 folds back down, so loud parts of the wave turn into a pair of spikes around a
//!                 sinking plateau: hollow, nasal, screaming at high drive.
//!         Between those points the two neighbouring curves are crossfaded, so the knob is continuous.
//! Level:  make-up gain = (RMS of a 0.6-peak sine through the static curve, DC removed) normalised
//!         back to the input RMS, minus 3 dB * amount (heavier distortion sounds louder at equal
//!         RMS). It is precomputed on an amount x shape grid (shared by all instances) and
//!         interpolated bilinearly, then capped so that a 0.9-peak sine stays below 0.88.
//! Latency: 29.25 input samples (sum of the six half-band group delays, see `DISTORTION_LATENCY`;
//!         0.66 ms at 44.1 kHz), harmless for an insert effect.
//! Smoothing: drive, make-up and shape glide with a 10 ms one-pole per input sample.

use std::f64::consts::{PI, SQRT_2};
use std::sync::OnceLock;

use super::halfband::{HalfbandDown, HalfbandUp};
use crate::math;
use crate::util::{clamp01, smooth_coef};

const KA: usize = 12; // outer stage: 47 taps, passband to ~0.39 fs, ~80 dB stopband
const KB: usize = 5; // middle stage: 19 taps, its transition band can be much wider
const KC: usize = 4; // inner stage: 15 taps, wider still
const BETA: f64 = 8.0;
const NEG_CLIP: f64 = 0.45;

/// Group delay in input samples: each half-band stage pair (up + down) delays by 2K - 1 samples of
/// its high rate: outer 23 / 2 * 2, middle 9 / 4 * 2, inner 7 / 8 * 2 = 29.25.
pub const DISTORTION_LATENCY: f64 = (2 * KA - 1) as f64 + (2 * KB - 1) as f64 / 2.0 + (2 * KC - 1) as f64 / 4.0;

pub fn drive_for(amount: f64) -> f64 {
    1.5 * math::pow(40.0, clamp01(amount))
}

/// Fold depth (radians at full saturation) grows with amount: 2.2 .. 3.1. It stays below pi so the
/// folded plateau never crosses zero: the fundamental never cancels and the distortion keeps growing
/// monotonically with amount (at full amount the plateau sits near 0 and the edges become spikes).
pub fn fold_for(amount: f64) -> f64 {
    2.2 + 0.9 * clamp01(amount)
}

/// Input divisor of the folder: F * drive^0.4, i.e. the folder sees only drive^0.6 (1.3x .. 11.7x)
/// instead of the full 60x. Folding at full drive turns every edge into an extremely narrow spike
/// whose spectrum reaches far beyond even the 8x rate (measured: aliases at -15 dB for a 5 kHz tone);
/// with the reduced drive the spikes are wide enough to stay band-limited.
pub fn fold_div_for(amount: f64) -> f64 {
    fold_for(amount) * math::pow(drive_for(amount), 0.4)
}

/// Soft symmetric saturation: algebraic sigmoid x / sqrt(1 + x^2). Analytic on the real line with
/// its nearest complex singularity further away than tanh's, so the harmonics of a hard-driven
/// tone die off faster than with tanh (less aliasing); also much cheaper than tanh at 8x.
/// Softer knee than tanh: approaches +/-1 slowly.
#[inline]
pub fn soft_sat(x: f64) -> f64 {
    x / (1.0 + x * x).sqrt()
}

/// Harder (but still analytic) knee: x / (1 + x^4)^(1/4).
#[inline]
pub fn hard_sat(x: f64) -> f64 {
    let x2 = x * x;
    x / (1.0 + x2 * x2).sqrt().sqrt()
}

/// sin(x) for |x| < 3 pi: one wrap into [-pi, pi], mirror into [-pi/2, pi/2], odd 9th-order series (err < 4e-6).
#[inline]
fn fast_sin(mut x: f64) -> f64 {
    if x > PI {
        x -= 2.0 * PI;
    } else if x < -PI {
        x += 2.0 * PI;
    }
    if x > PI / 2.0 {
        x = PI - x;
    } else if x < -PI / 2.0 {
        x = -PI - x;
    }
    let x2 = x * x;
    x * (1.0 + x2 * (-1.0 / 6.0 + x2 * (1.0 / 120.0 + x2 * (-1.0 / 5040.0 + x2 * (1.0 / 362880.0)))))
}

/// Asymmetric clipper: hard knee at +1 on positive swings, at -0.45 on negative ones.
#[inline]
fn asym_clip(x: f64) -> f64 {
    if x >= 0.0 {
        hard_sat(x)
    } else {
        NEG_CLIP * hard_sat(x / NEG_CLIP)
    }
}

/// Wavefolder: saturates at sin(F); F > pi/2 folds the peaks back down. Small-signal slope F / div.
#[inline]
fn fold(x: f64, f: f64, div: f64) -> f64 {
    fast_sin(f * soft_sat(x / div))
}

/// The static transfer curve for a shape value s in [0, 1], fold depth F and fold divisor div.
#[inline]
pub fn shape_curve(x: f64, s: f64, f: f64, div: f64) -> f64 {
    if s <= 0.5 {
        let t = s * 2.0;
        if t == 0.0 {
            return soft_sat(x);
        }
        return (1.0 - t) * soft_sat(x) + t * asym_clip(x);
    }
    let t = (s - 0.5) * 2.0;
    if t == 1.0 {
        return fold(x, f, div);
    }
    (1.0 - t) * asym_clip(x) + t * fold(x, f, div)
}

// ---- make-up gain table (sample-rate independent, computed once, when first needed: about 25 ms) ----
const NA: usize = 33;
const NS: usize = 21;
static MAKEUP_TABLE: OnceLock<Vec<f64>> = OnceLock::new();

fn build_makeup_table() -> Vec<f64> {
    let mut table = vec![0.0; NA * NS];
    const P: usize = 1024;
    let reference = 0.6;
    let ref_rms = reference / SQRT_2;
    for ia in 0..NA {
        let amount = ia as f64 / (NA - 1) as f64;
        let drive = drive_for(amount);
        let f = fold_for(amount);
        let div = fold_div_for(amount);
        for is in 0..NS {
            let s = is as f64 / (NS - 1) as f64;
            let mut mean = 0.0;
            let mut mean9 = 0.0;
            for i in 0..P {
                let ph = math::sin((2.0 * PI * (i as f64 + 0.5)) / P as f64);
                mean += shape_curve(drive * reference * ph, s, f, div);
                mean9 += shape_curve(drive * 0.9 * ph, s, f, div);
            }
            mean /= P as f64;
            mean9 /= P as f64;
            let mut ss = 0.0;
            let mut peak9 = 0.0;
            for i in 0..P {
                let ph = math::sin((2.0 * PI * (i as f64 + 0.5)) / P as f64);
                let y = shape_curve(drive * reference * ph, s, f, div) - mean;
                ss += y * y;
                let y9 = (shape_curve(drive * 0.9 * ph, s, f, div) - mean9).abs();
                if y9 > peak9 {
                    peak9 = y9;
                }
            }
            let rms = (ss / P as f64).sqrt();
            let mut g = (ref_rms / math::max_js(rms, 1e-6)) * math::pow(10.0, (-3.0 * amount) / 20.0);
            let cap = 0.88 / math::max_js(peak9, 1e-6);
            if g > cap {
                g = cap;
            }
            table[ia * NS + is] = g;
        }
    }
    table
}

pub fn makeup_for(amount: f64, shape: f64) -> f64 {
    let t = MAKEUP_TABLE.get_or_init(build_makeup_table);
    let fa = clamp01(amount) * (NA - 1) as f64;
    let fs = clamp01(shape) * (NS - 1) as f64;
    let ia = math::min_js((NA - 2) as f64, fa.floor());
    let is = math::min_js((NS - 2) as f64, fs.floor());
    let ta = fa - ia;
    let ts = fs - is;
    let ia = ia as usize;
    let is = is as usize;
    let a = t[ia * NS + is] * (1.0 - ts) + t[ia * NS + is + 1] * ts;
    let b = t[(ia + 1) * NS + is] * (1.0 - ts) + t[(ia + 1) * NS + is + 1] * ts;
    a * (1.0 - ta) + b * ta
}

#[derive(Clone, Debug)]
pub struct Distortion {
    sample_rate: f64,
    amount: f64,
    shape: f64,
    // targets and smoothed values
    drive_t: f64,
    makeup_t: f64,
    fold_t: f64,
    fold: f64,
    fold_div_t: f64,
    fold_div: f64,
    drive: f64,
    makeup: f64,
    shape_s: f64,
    smooth: f64,

    up_a: HalfbandUp,
    up_b: HalfbandUp,
    down_b: HalfbandDown,
    up_c: HalfbandUp,
    down_c: HalfbandDown,
    down_a: HalfbandDown,

    // DC blocker
    dc_r: f64,
    dc_x: f64,
    dc_y: f64,
}

impl Distortion {
    pub fn new(sample_rate: f64) -> Self {
        let mut d = Self {
            sample_rate,
            amount: 0.5,
            shape: 0.5,
            drive_t: 1.0,
            makeup_t: 1.0,
            fold_t: 2.5,
            fold: 2.5,
            fold_div_t: 2.5,
            fold_div: 2.5,
            drive: 1.0,
            makeup: 1.0,
            shape_s: 0.5,
            smooth: smooth_coef(0.01, sample_rate),
            up_a: HalfbandUp::new(KA, BETA),
            up_b: HalfbandUp::new(KB, BETA),
            down_b: HalfbandDown::new(KB, BETA),
            up_c: HalfbandUp::new(KC, BETA),
            down_c: HalfbandDown::new(KC, BETA),
            down_a: HalfbandDown::new(KA, BETA),
            dc_r: math::exp((-2.0 * PI * 8.0) / sample_rate),
            dc_x: 0.0,
            dc_y: 0.0,
        };
        d.update_targets();
        d.drive = d.drive_t;
        d.makeup = d.makeup_t;
        d.fold = d.fold_t;
        d.fold_div = d.fold_div_t;
        d.shape_s = d.shape;
        d
    }

    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    /// `"amount"` (drive) and `"shape"` (character/tone of the clipping), normalized.
    pub fn set_param(&mut self, name: &str, value: f64) {
        if value.is_nan() {
            return; // NaN
        }
        match name {
            "amount" => self.amount = clamp01(value),
            "shape" => self.shape = clamp01(value),
            _ => return,
        }
        self.update_targets();
    }

    fn update_targets(&mut self) {
        self.drive_t = drive_for(self.amount);
        self.makeup_t = makeup_for(self.amount, self.shape);
        self.fold_t = fold_for(self.amount);
        self.fold_div_t = fold_div_for(self.amount);
    }

    /// Process mono in place.
    pub fn process(&mut self, buf: &mut [f32], from: usize, to: usize) {
        let k = self.smooth;
        let r = self.dc_r;
        let mut drive = self.drive;
        let mut makeup = self.makeup;
        let mut s = self.shape_s;
        let mut dc_x = self.dc_x;
        let mut dc_y = self.dc_y;
        let drive_t = self.drive_t;
        let makeup_t = self.makeup_t;
        let shape_t = self.shape;
        for i in from..to {
            drive += k * (drive_t - drive);
            makeup += k * (makeup_t - makeup);
            s += k * (shape_t - s);
            self.fold += k * (self.fold_t - self.fold);
            self.fold_div += k * (self.fold_div_t - self.fold_div);
            let mut x = buf[i] as f64;
            if x.is_nan() || x > 1e6 || x < -1e6 {
                x = 0.0;
            }
            self.up_a.push(x * drive);
            let a0 = self.up_a.out0;
            let a1 = self.up_a.out1;
            self.up_b.push(a0);
            let b00 = self.up_b.out0;
            let b01 = self.up_b.out1;
            self.up_b.push(a1);
            let b10 = self.up_b.out0;
            let b11 = self.up_b.out1;
            let e0 = self.inner(b00, s);
            let o0 = self.inner(b01, s);
            let c0 = self.down_b.push(e0, o0);
            let e1 = self.inner(b10, s);
            let o1 = self.inner(b11, s);
            let c1 = self.down_b.push(e1, o1);
            let y = self.down_a.push(c0, c1);
            // DC blocker: y - y[n-1] + R * out[n-1]
            dc_y = y - dc_x + r * dc_y;
            dc_x = y;
            if dc_y < 1e-20 && dc_y > -1e-20 {
                dc_y = 0.0;
            }
            buf[i] = (dc_y * makeup) as f32;
        }
        self.drive = drive;
        self.makeup = makeup;
        self.shape_s = s;
        self.dc_x = dc_x;
        self.dc_y = dc_y;
    }

    /// One 4x-rate sample through the 8x stage: up, shape both phases, down.
    #[inline]
    fn inner(&mut self, x: f64, s: f64) -> f64 {
        self.up_c.push(x);
        let f = self.fold;
        let div = self.fold_div;
        let e = shape_curve(self.up_c.out0, s, f, div);
        let o = shape_curve(self.up_c.out1, s, f, div);
        self.down_c.push(e, o)
    }

    pub fn reset(&mut self) {
        self.up_c.reset();
        self.down_c.reset();
        self.up_a.reset();
        self.up_b.reset();
        self.down_a.reset();
        self.down_b.reset();
        self.dc_x = 0.0;
        self.dc_y = 0.0;
        self.drive = self.drive_t;
        self.makeup = self.makeup_t;
        self.fold = self.fold_t;
        self.fold_div = self.fold_div_t;
        self.shape_s = self.shape;
    }
}
