//! Zero-delay-feedback (TPT) model of a 4-pole diode ladder low-pass with resonance feedback.
//! Port of `src/dsp/bass/DiodeLadder.ts`.
//!
//! ---------------------------------------------------------------------------------------------
//! Linear model
//! ---------------------------------------------------------------------------------------------
//! In a transistor ladder every stage is buffered: each pole only sees the stage below it, so the
//! response is four identical one-poles in series. In a diode ladder the stages are coupled: each
//! capacitor is charged through the dynamic resistance of the diode pair below it AND discharged
//! through the pair above it. For small signals (the diode resistances all set by the same bias
//! current, i.e. the cutoff CV) the ladder is an RC ladder:
//!
//! ```text
//!   dy1/dt = wc * ((u  - y1) - (y1 - y2))
//!   dy2/dt = wc * ((y1 - y2) - (y2 - y3))
//!   dy3/dt = wc * ((y2 - y3) - (y3 - y4))
//!   dy4/dt = 2wc * (y3 - y4)               top capacitor has half the value of the others
//! ```
//!
//! Its open-loop transfer function (normalized wc = 1) is
//!
//! ```text
//!   H0(s) = y4/u = 2 / (s^4 + 8 s^3 + 20 s^2 + 16 s + 2)
//! ```
//!
//! with DC gain 1. The poles are real and widely spread (about 0.15, 1.2, 2.6 and 4.0 wc), which
//! is the "soft" slope near cutoff of the diode ladder, compared to the four coincident poles of
//! a buffered ladder. With negative feedback u = x - k*y4 the loop rings where H0 has a phase of
//! -180 degrees: Im{D(jw)} = -8w^3 + 16w = 0, so w = sqrt(2) wc, where D(j sqrt2) = -34 and
//! H0 = -1/17. The loop self-oscillates at k = 17 (a buffered ladder needs only 4).
//!
//! We parametrize the filter by that ringing frequency fr (the frequency where the resonance peak
//! sits), so wc = 2*pi*fr / sqrt(2).
//!
//! ---------------------------------------------------------------------------------------------
//! Discretization (TPT / zero-delay feedback)
//! ---------------------------------------------------------------------------------------------
//! Every integrator is a trapezoidal integrator in transposed direct form II:
//!   y = g*in + s,  s' = y + g*in = 2y - s,   g = wc*T/2 (prewarped)
//! Prewarping with g = tan(pi*fr/fs)/sqrt(2) maps the analog ringing frequency exactly onto fr
//! (the bilinear transform warps the whole response, so with one shared g the peak lands at fr
//! and the self-oscillation gain stays 17).
//!
//! Writing the four stage equations with the unknown outputs on the left gives a tridiagonal
//! system   M y = s + g*e1*u :
//!
//! ```text
//!   (1+2g) y1 -     g y2                       = s1 + g u
//!     -g  y1 + (1+2g) y2 -     g y3            = s2
//!              -g  y2 + (1+2g) y3 -     g y4   = s3
//!                       -2g y3 + (1+2g) y4     = s4
//! ```
//!
//! Eliminating from the bottom up expresses each output as an affine function of the one below:
//!   y4 = a4 + b4 y3,  y3 = a3 + b3 y2,  y2 = a2 + b2 y1,  y1 = a1 + b1 u
//! so y4 = G*u + S with G = b1 b2 b3 b4 and S collecting the a terms (the state contribution).
//!
//! Feedback path: y4 goes through a one-pole high-pass (TPT, corner FB_HP_HZ) before the
//! resonance gain. In TPT form the HP output is also affine in its input:
//!   hp = (1 - Gh) * (y4 - zh),   Gh = gh/(1+gh)
//! The HP's phase lead pushes the ringing frequency up where the ladder has less gain, so the
//! resonance is thinner at low cutoff and the deep lows are not cancelled by the feedback.
//!
//! Nonlinearity: the summing point is a differential pair, i.e. a tanh:
//!   u = tanh(x - k*hp)
//! Substituting the affine forms gives one scalar implicit equation in u:
//!   f(u) = u - tanh(v0 - c*u) = 0,   c = k*(1-Gh)*G >= 0,   v0 = x - k*(1-Gh)*(S - zh)
//! f is strictly increasing (f' = 1 + c*(1 - tanh^2) >= 1), so the root is unique; a few Newton
//! steps from the previous sample's u converge in practice (residual < 1e-7 after two). A fixed
//! number of iterations keeps the cost constant and the output deterministic.
//!
//! Because |u| <= 1 and the RC ladder is a passive averaging network, the states stay bounded by
//! roughly 1 whatever k, cutoff or input do. At k near 17 the loop sits at the edge of
//! oscillation, and the tanh both bounds the resonance and adds the growl when it is driven.
//! ---------------------------------------------------------------------------------------------

use std::f64::consts::{PI, SQRT_2};

use crate::math;

/// tanh by its [7/6] continued-fraction (Pade) approximant, input clamped to +-4.9 where the
/// approximant is still monotonic and below 1. Max error vs the exact tanh about 5e-5; four times
/// cheaper, and it runs four times per output sample.
#[inline(always)]
pub fn tanh_approx(mut x: f64) -> f64 {
    if x > 4.9 {
        x = 4.9;
    } else if x < -4.9 {
        x = -4.9;
    }
    let x2 = x * x;
    (x * (135135.0 + x2 * (17325.0 + x2 * (378.0 + x2)))) / (135135.0 + x2 * (62370.0 + x2 * (3150.0 + 28.0 * x2)))
}

/// Ringing frequency of the normalized ladder (rad/s per unit wc).
pub const LADDER_WR: f64 = SQRT_2;
/// Resonance feedback gain at which the (HP-less) loop self-oscillates.
pub const LADDER_K_OSC: f64 = 17.0;

pub struct DiodeLadder {
    pi_over_fs: f64,
    /// Max ringing frequency (keeps tan() away from its pole).
    max_fr: f64,

    // integrator states
    s1: f64,
    s2: f64,
    s3: f64,
    s4: f64,
    /// feedback high-pass state
    zh: f64,
    /// previous solution of the implicit equation (Newton starting point)
    u_prev: f64,

    // coefficients that depend on cutoff only
    g: f64,
    b1: f64,
    b2: f64,
    b3: f64,
    b4: f64,
    // reciprocals of the elimination pivots d1..d4
    r1: f64,
    r2: f64,
    r3: f64,
    r4: f64,
    big_g: f64,

    /// feedback HP: 1 - Gh, and 2*Gh for the state update
    hp_a: f64,
    hp_g: f64,

    /// resonance feedback gain
    pub k: f64,
}

impl DiodeLadder {
    pub fn new(sample_rate: f64, feedback_hp_hz: f64) -> Self {
        let gh = math::tan((PI * feedback_hp_hz) / sample_rate);
        let hp_g = gh / (1.0 + gh);
        let mut ladder = Self {
            pi_over_fs: PI / sample_rate,
            max_fr: 0.42 * sample_rate,
            s1: 0.0,
            s2: 0.0,
            s3: 0.0,
            s4: 0.0,
            zh: 0.0,
            u_prev: 0.0,
            g: 0.0,
            b1: 0.0,
            b2: 0.0,
            b3: 0.0,
            b4: 0.0,
            r1: 1.0,
            r2: 1.0,
            r3: 1.0,
            r4: 1.0,
            big_g: 0.0,
            hp_a: 1.0 - hp_g,
            hp_g,
            k: 0.0,
        };
        ladder.set_cutoff(1000.0);
        ladder
    }

    /// Set the ringing frequency (Hz). Cheap enough to call every sample.
    #[inline]
    pub fn set_cutoff(&mut self, mut fr: f64) {
        if !(fr > 5.0) {
            fr = 5.0; // also catches NaN
        } else if fr > self.max_fr {
            fr = self.max_fr;
        }
        let g = math::tan(fr * self.pi_over_fs) / LADDER_WR;
        self.g = g;
        let p = 1.0 + 2.0 * g;
        // bottom-up elimination (see header)
        let d4 = p;
        let b4 = (2.0 * g) / d4;
        let d3 = p - g * b4;
        let b3 = g / d3;
        let d2 = p - g * b3;
        let b2 = g / d2;
        let d1 = p - g * b2;
        let b1 = g / d1;
        self.r1 = 1.0 / d1;
        self.r2 = 1.0 / d2;
        self.r3 = 1.0 / d3;
        self.r4 = 1.0 / d4;
        self.b1 = b1;
        self.b2 = b2;
        self.b3 = b3;
        self.b4 = b4;
        self.big_g = b1 * b2 * b3 * b4;
    }

    /// One sample. Returns the 4th-stage output y4.
    #[inline]
    pub fn process(&mut self, x: f64) -> f64 {
        let g = self.g;
        // state-only parts of the affine solution (u = 0)
        let a4 = self.s4 * self.r4;
        let a3 = (self.s3 + g * a4) * self.r3;
        let a2 = (self.s2 + g * a3) * self.r2;
        let a1 = (self.s1 + g * a2) * self.r1;
        let b2 = self.b2;
        let b3 = self.b3;
        let b4 = self.b4;
        let s = a4 + b4 * (a3 + b3 * (a2 + b2 * a1));

        let k_a = self.k * self.hp_a;
        let c = k_a * self.big_g;
        let v0 = x - k_a * (s - self.zh);

        // Newton on f(u) = u - tanh(v0 - c u), from the previous sample's solution. Two steps leave
        // a residual below 1e-7 even during fast envelope sweeps at maximum resonance.
        let mut u = self.u_prev;
        for _ in 0..2 {
            let t = tanh_approx(v0 - c * u);
            let f = u - t;
            let df = 1.0 + c * (1.0 - t * t);
            u -= f / df;
        }
        // u is in (-1, 1) at the root; clamp protects against a non-converged step on wild input
        if u > 1.0 {
            u = 1.0;
        } else if u < -1.0 {
            u = -1.0;
        } else if u.is_nan() {
            u = 0.0;
        }
        self.u_prev = u;

        // resolve the stage outputs top-down and update the integrator states
        let y1 = a1 + self.b1 * u;
        let y2 = a2 + b2 * y1;
        let y3 = a3 + b3 * y2;
        let y4 = a4 + b4 * y3;
        self.s1 = 2.0 * y1 - self.s1;
        self.s2 = 2.0 * y2 - self.s2;
        self.s3 = 2.0 * y3 - self.s3;
        self.s4 = 2.0 * y4 - self.s4;
        // feedback HP state (TPT one-pole: lp = zh + Gh*(y4 - zh), zh' = 2*lp - zh)
        let lp = self.zh + self.hp_g * (y4 - self.zh);
        self.zh = 2.0 * lp - self.zh;
        y4
    }

    pub fn reset(&mut self) {
        self.s1 = 0.0;
        self.s2 = 0.0;
        self.s3 = 0.0;
        self.s4 = 0.0;
        self.zh = 0.0;
        self.u_prev = 0.0;
    }

    /// Flush tiny state values (called rarely; doubles rarely hit denormals but be safe).
    pub fn flush(&mut self) {
        let e = 1e-20;
        if self.s1.abs() < e {
            self.s1 = 0.0;
        }
        if self.s2.abs() < e {
            self.s2 = 0.0;
        }
        if self.s3.abs() < e {
            self.s3 = 0.0;
        }
        if self.s4.abs() < e {
            self.s4 = 0.0;
        }
        if self.zh.abs() < e {
            self.zh = 0.0;
        }
        if self.u_prev.abs() < e {
            self.u_prev = 0.0;
        }
    }
}
