//! Tempo delay on a send bus: mono in, stereo wet out (added to the master).
//! Port of `src/dsp/fx/Delay.ts`.
//!
//! Structure (per sample):
//! ```text
//!   out  = tap(d)                                   read with 4-point Hermite interpolation
//!   loop = sat(HP40(LP(tap(d - tau_lp)))) * feedback
//!   line[write] = send + loop
//!   out_l += out * level * pan_l,  out_r += out * level * pan_r
//! ```
//!
//! The loop has a one-pole low-pass (4.5 kHz) and a one-pole high-pass (40 Hz), so every repeat
//! gets a little darker and loses sub rumble; together with the soft saturator `sat` (exactly
//! linear below 0.5, then a tanh knee asymptotic to 1.0) the loop stays bounded at feedback = 1 even
//! with loud continuous input: the line can never hold more than |send| + 1.
//! The feedback tap is read `tau_lp` samples (the low-pass's DC group delay) earlier than the output
//! tap, so repeats land on the grid instead of drifting by ~1 sample per repeat (the residual is
//! the 40 Hz high-pass's phase lead: ~6 us per repeat at 1 kHz).
//! Memory: one `f32` line of the next power of two >= 10 s (2 MB at 44.1/48 kHz, 4 MB at
//! 88.2/96 kHz).
//!
//! Parameters:
//! ```text
//!   feedback  0..1 -> loop gain 0..1 (linear: 0.4 = -8 dB per repeat, 1 = endless, darkening).
//!   pan       0..1 -> equal-power (sin/cos) position of the wet signal, scaled by sqrt(2) so that
//!                     the centre gives unity on each side (hard left: L = 1.41, R = 0).
//!   level     0..1 -> wet gain 1.4 * level^2 (0 = silent, 0.5 = 0.35 (-9 dB), 0.7 = 0.69 (-3.3 dB),
//!                     1 = 1.4 (+2.9 dB)).
//!   set_time  seconds, clamped to [0.02, 10] (the line holds 10 s at every rate up to 96 kHz).
//! ```
//!
//! Time changes: CROSSFADE between the old and the new tap (40 ms, equal-power gains on a
//! smoothstep-shaped position), not a slewed read pointer. Reasons: the delay time is tempo-synced
//! and mostly jumps by large musical ratios (the steps select goes 1..16 steps, triplet x4/3); a
//! tape-style slew across such jumps would bend the pitch of every repeat by octaves for a long
//! time (or need a slew time that depends on the jump), which sounds like a broken tape rather than
//! a groovebox delay. A crossfade keeps every repeat in pitch and in time. Rapid calls (knob drags)
//! are safe: while a crossfade is running only the most recent requested time is remembered and the
//! next crossfade starts as soon as the current one ends, so a drag becomes a chain of short
//! crossfades and never more than two taps are read.

use std::f64::consts::{PI, SQRT_2};

use crate::math;
use crate::util::{clamp, clamp01, smooth_coef};

const MIN_TIME: f64 = 0.02;
const MAX_TIME: f64 = 10.0;
const XFADE_TIME: f64 = 0.04;
const LP_HZ: f64 = 4500.0;
const HP_HZ: f64 = 40.0;
const SAT_KNEE: f64 = 0.5;

/// Soft saturation: identity for |x| <= 0.5, then a tanh knee with continuous slope towards +/-1.
#[inline(always)]
fn sat(x: f64) -> f64 {
    if x > SAT_KNEE {
        return SAT_KNEE + (1.0 - SAT_KNEE) * math::tanh((x - SAT_KNEE) / (1.0 - SAT_KNEE));
    }
    if x < -SAT_KNEE {
        return -SAT_KNEE - (1.0 - SAT_KNEE) * math::tanh((-x - SAT_KNEE) / (1.0 - SAT_KNEE));
    }
    x
}

/// Feedback delay on a send bus: mono in, stereo wet out.
pub struct Delay {
    sample_rate: f64,
    line: Vec<f32>,
    mask: usize,
    w: usize,

    // delay times in samples
    d_cur: f64,
    d_next: f64,
    d_pending: f64,
    fade_pos: f64, // 0..1 while crossfading
    fading: bool,
    fade_inc: f64,
    fresh: bool, // nothing processed since construction / reset: time changes apply instantly

    feedback_t: f64,
    pan_t: f64,
    level_t: f64,
    fb: f64,
    g_l: f64,
    g_r: f64,
    g_lt: f64,
    g_rt: f64,
    smooth: f64,

    lp_a: f64,
    tau_lp: f64,
    lp: f64,
    hp_r: f64,
    hp_x: f64,
    hp_y: f64,
}

impl Delay {
    pub fn new(sample_rate: f64) -> Self {
        let mut size: usize = 1;
        while (size as f64) < MAX_TIME * sample_rate + 16.0 {
            size <<= 1;
        }
        let lp_a = math::exp((-2.0 * PI * LP_HZ) / sample_rate);
        let mut d = Self {
            sample_rate,
            line: vec![0.0; size],
            mask: size - 1,
            w: 0,

            d_cur: 0.375 * sample_rate,
            d_next: 0.0,
            d_pending: -1.0,
            fade_pos: 0.0,
            fading: false,
            fade_inc: 1.0 / math::max_js(1.0, math::round_js(XFADE_TIME * sample_rate)),
            fresh: true,

            feedback_t: 0.4,
            pan_t: 0.5,
            level_t: 0.7,
            fb: 0.4,
            g_l: 0.0,
            g_r: 0.0,
            g_lt: 0.0,
            g_rt: 0.0,
            smooth: smooth_coef(0.02, sample_rate),

            lp_a,
            tau_lp: lp_a / (1.0 - lp_a),
            lp: 0.0,
            hp_r: math::exp((-2.0 * PI * HP_HZ) / sample_rate),
            hp_x: 0.0,
            hp_y: 0.0,
        };
        d.update_gains();
        d.g_l = d.g_lt;
        d.g_r = d.g_rt;
        d.fb = d.feedback_t;
        d
    }

    /// feedback 0..1 (stays stable at 1), pan 0..1 (0.5 = center) for the wet signal, level = wet
    /// return gain.
    pub fn set_param(&mut self, name: &str, value: f64) {
        if value.is_nan() {
            return;
        }
        let v = clamp01(value);
        match name {
            "feedback" => self.feedback_t = v,
            "pan" => self.pan_t = v,
            "level" => self.level_t = v,
            _ => return,
        }
        self.update_gains();
    }

    fn update_gains(&mut self) {
        let g = 1.4 * self.level_t * self.level_t;
        let th = (self.pan_t * PI) / 2.0;
        self.g_lt = g * SQRT_2 * math::cos(th);
        self.g_rt = g * SQRT_2 * math::sin(th);
    }

    /// Delay time in seconds (the engine derives it from tempo and the delay.steps/triplet
    /// params). Changes do not click.
    pub fn set_time(&mut self, seconds: f64) {
        if seconds.is_nan() {
            return;
        }
        let d = clamp(seconds, MIN_TIME, MAX_TIME) * self.sample_rate;
        if self.fresh {
            self.d_cur = d;
            self.fading = false;
            self.d_pending = -1.0;
            return;
        }
        if self.fading {
            self.d_pending = if d == self.d_next { -1.0 } else { d };
            return;
        }
        if d == self.d_cur {
            return;
        }
        self.d_next = d;
        self.fade_pos = 0.0;
        self.fading = true;
    }

    /// Hermite (Catmull-Rom) read `d` samples behind the write head `w`.
    #[inline(always)]
    fn tap(&self, d: f64) -> f64 {
        let line = &self.line;
        let m = self.mask;
        let pos = self.w as f64 - d;
        let ipf = pos.floor();
        let f = pos - ipf;
        // (a position before the start of the line wraps around the ring: two's complement, then
        // the mask)
        let ip = ipf as isize as usize;
        let xm1 = line[ip.wrapping_sub(1) & m] as f64;
        let x0 = line[ip & m] as f64;
        let x1 = line[ip.wrapping_add(1) & m] as f64;
        let x2 = line[ip.wrapping_add(2) & m] as f64;
        let c1 = 0.5 * (x1 - xm1);
        let c2 = xm1 - 2.5 * x0 + 2.0 * x1 - 0.5 * x2;
        let c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
        ((c3 * f + c2) * f + c1) * f + x0
    }

    /// Read mono `send[from..to)` and ADD the wet signal to `out_l` / `out_r[from..to)`.
    pub fn process(&mut self, send: &[f32], out_l: &mut [f32], out_r: &mut [f32], from: usize, to: usize) {
        if from >= to {
            return;
        }
        self.fresh = false;
        let k = self.smooth;
        let m = self.mask;
        let lp_a = self.lp_a;
        let lp_b = 1.0 - lp_a;
        let hp_r = self.hp_r;
        let tau = self.tau_lp;
        let fb_t = self.feedback_t;
        let g_lt = self.g_lt;
        let g_rt = self.g_rt;
        let mut fb = self.fb;
        let mut g_l = self.g_l;
        let mut g_r = self.g_r;
        let mut lp = self.lp;
        let mut hp_x = self.hp_x;
        let mut hp_y = self.hp_y;
        for i in from..to {
            fb += k * (fb_t - fb);
            g_l += k * (g_lt - g_l);
            g_r += k * (g_rt - g_r);

            let out: f64;
            let fb_tap: f64;
            if self.fading {
                // equal-power gains on a smoothstep-warped position: no slope jump at either end
                let p = self.fade_pos;
                let ps = p * p * (3.0 - 2.0 * p) * (PI / 2.0);
                // (cos/sin only run during a crossfade)
                let a = math::cos(ps);
                let b = math::sin(ps);
                out = a * self.tap(self.d_cur) + b * self.tap(self.d_next);
                fb_tap = a * self.tap(self.d_cur - tau) + b * self.tap(self.d_next - tau);
                let np = p + self.fade_inc;
                if np >= 1.0 {
                    self.d_cur = self.d_next;
                    if self.d_pending >= 0.0 && self.d_pending != self.d_cur {
                        self.d_next = self.d_pending;
                        self.fade_pos = 0.0;
                    } else {
                        self.fading = false;
                        self.fade_pos = 0.0;
                    }
                    self.d_pending = -1.0;
                } else {
                    self.fade_pos = np;
                }
            } else {
                out = self.tap(self.d_cur);
                fb_tap = self.tap(self.d_cur - tau);
            }

            lp = lp_b * fb_tap + lp_a * lp;
            hp_y = lp - hp_x + hp_r * hp_y;
            hp_x = lp;
            if lp < 1e-20 && lp > -1e-20 {
                lp = 0.0;
            }
            if hp_y < 1e-20 && hp_y > -1e-20 {
                hp_y = 0.0;
            }

            let mut x = send[i] as f64;
            if x.is_nan() || x > 1e3 || x < -1e3 {
                x = 0.0;
            }
            let mut wv = x + fb * sat(hp_y);
            if wv < 1e-20 && wv > -1e-20 {
                wv = 0.0;
            }
            self.line[self.w & m] = wv as f32;
            self.w = (self.w + 1) & m;

            out_l[i] = (out_l[i] as f64 + out * g_l) as f32;
            out_r[i] = (out_r[i] as f64 + out * g_r) as f32;
        }
        self.fb = fb;
        self.g_l = g_l;
        self.g_r = g_r;
        self.lp = lp;
        self.hp_x = hp_x;
        self.hp_y = hp_y;
    }

    pub fn reset(&mut self) {
        self.line.fill(0.0);
        self.w = 0;
        self.lp = 0.0;
        self.hp_x = 0.0;
        self.hp_y = 0.0;
        if self.fading {
            self.d_cur = if self.d_pending >= 0.0 { self.d_pending } else { self.d_next };
        }
        self.fading = false;
        self.d_pending = -1.0;
        self.fade_pos = 0.0;
        self.fresh = true;
        self.fb = self.feedback_t;
        self.g_l = self.g_lt;
        self.g_r = self.g_rt;
    }
}
