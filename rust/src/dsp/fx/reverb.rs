//! Send reverb: mono in, stereo wet out (added to `out_l` / `out_r`). An 8-line feedback delay
//! network (FDN) hall/plate.
//! Port of `src/dsp/fx/Reverb.ts`.
//!
//! Signal path per sample:
//! ```text
//!   send -> sanitize -> 2nd-order Butterworth high-pass 170 Hz (12 dB/oct; keeps kick and bass
//!   fundamentals out of the tail) -> one-pole low-pass 9 kHz (gentle high cut)
//!   -> pre-delay (2 .. 30 ms with size)
//!   -> 6 series Schroeder all-pass diffusers (1.4 .. 11.7 ms at size 1, g 0.7 .. 0.5, lengths
//!      scale with the tank): smear every input transient into a dense burst before it enters the
//!      tank, so claps and snares do not produce discrete echoes / flutter (with 4 shorter ones the
//!      first 80 ms of a size-1 tail were measurably sparse: kurtosis 6..7)
//!   -> injected into 8 delay lines (alternating signs)
//!   tank: each line is read with 4-point Hermite interpolation at
//!           base_i * scale(size) + 0.25 ms * lfo_i(t)
//!         (four slow quadrature LFOs, 0.07 .. 0.23 Hz, sine to even lines and cosine to odd ones,
//!         fixed start phases: breaks up the static modes that make FDNs sound metallic; peak pitch
//!         deviation 2 pi f depth = 0.62 cent), then a one-pole damping low-pass and a
//!         gain g_i, then mixed by an 8x8 Hadamard matrix (orthogonal: lossless mixing, maximal
//!         diffusion) and written back.
//!   out: L and R are two orthogonal +-1 sign combinations of the eight line outputs, so they are
//!        decorrelated but each contains equal energy; L + R keeps four lines (no comb, no hollow
//!        mono sum, ~0 dB mono loss on average).
//! ```
//!
//! Decay: for every line the loop gain is designed from its CURRENT length (Jot's method), so RT60
//! does not depend on size: g_i = 10^(-3 L_i / (fs RT)) at mid frequencies, and the damping pole
//! b_i is solved so that the RT at 8 kHz is RT * hf_ratio(damp) (the DC gain is then raised so
//! |H(1 kHz)| hits the mid target, capped at sqrt(g_mid); when the cap binds, as with very short
//! RT on long lines, the HF RT comes out longer than asked rather than the mid RT shorter).
//! Redesigned every 16 samples on a global sample counter (chunking-independent) from
//! per-sample-smoothed inputs, and approached by a per-sample linear ramp (no gain steps); skipped
//! entirely while nothing moves.
//! A soft limiter (exactly linear below 2.0) in the feedback path guarantees boundedness even for
//! absurd input; it never acts on musical levels.
//!
//! Mappings (knob 0 / 0.5 / 1):
//! ```text
//!   size  -> tank and diffuser scale 0.3 / 0.55 / 1.0 (line lengths 16..38 ms / 30..70 ms /
//!            54..128 ms), pre-delay 2 / 16 / 30 ms.
//!   decay -> RT60 at mid frequencies 0.3 * (100/3)^knob s = 0.30 / 1.73 / 10.0 s (default 0.4: 1.22 s)
//!   damp  -> RT60(8 kHz) / RT60(mid) = 0.6 * 0.2^knob = 0.60 / 0.27 / 0.12
//!   level -> wet gain 11 * knob^2 = 0 / 2.75 / 11 (default 0.7: 5.4). The constant is calibrated so
//!            the defaults with a 0.25 send of a 0.6-peak drum loop return a wet RMS 12..13 dB under
//!            the dry loop (the 170 Hz low cut removes most of a kick-heavy loop's energy, hence the
//!            large number).
//! ```
//! Smoothing: size scale and pre-delay through a 2-pole smoother (2 x 70 ms; the line lengths glide:
//! a brief pitch glide in the tail, starting and ending smoothly, no zipper), log RT and damp
//! likewise (2 x 25 ms), level likewise (2 x 10 ms).
//! Memory at 96 kHz: tank 8 x 16384 doubles (1 MB), diffusers 6 x 2048 floats (48 KB), pre-delay
//! 4096 floats (16 KB): ~1.06 MB. Half at 44.1/48 kHz.

use std::f64::consts::{FRAC_1_SQRT_2, PI};

use crate::math;
use crate::util::{clamp01, smooth_coef};

const N: usize = 8;
/// Tank line lengths at scale 1 (seconds); spread out with no simple ratios.
const BASE: [f64; N] = [0.0537, 0.0619, 0.0713, 0.0796, 0.0899, 0.1013, 0.1131, 0.1277];
const SCALE_MIN: f64 = 0.3;
const MOD_DEPTH: f64 = 0.00025; // seconds
/// Four quadrature LFOs; line 2k uses the sine, line 2k+1 the cosine of oscillator k.
const LFO_HZ: [f64; NLFO] = [0.071, 0.113, 0.167, 0.229];
const NLFO: usize = 4;
const DIFF_BASE: [f64; ND] = [0.00141, 0.00243, 0.00397, 0.00619, 0.00853, 0.01167];
const DIFF_G: [f64; ND] = [0.7, 0.7, 0.65, 0.6, 0.55, 0.5];
const ND: usize = 6;
const PRE_MIN: f64 = 0.002;
const PRE_MAX: f64 = 0.03;
const RT_MIN: f64 = 0.3;
const RT_MAX: f64 = 10.0;
const HF_REF: f64 = 8000.0;
const LP_IN_HZ: f64 = 9000.0;
const HP_IN_HZ: f64 = 170.0;
const CTRL: usize = 16;
/// Wet gain at level = 1 (see calibration test).
const WET_K: f64 = 11.0;
// input injection sign per line, and the two orthogonal output sign patterns
const IN_SIGN: [f64; N] = [1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0, -1.0];
const L_SIGN: [f64; N] = [1.0, 1.0, -1.0, -1.0, 1.0, 1.0, -1.0, -1.0];
const R_SIGN: [f64; N] = [1.0, -1.0, 1.0, -1.0, -1.0, 1.0, -1.0, 1.0];
/// sqrt(8)
const SQRT8: f64 = 2.8284271247461903;

pub fn tank_scale_for(size: f64) -> f64 {
    SCALE_MIN * math::pow(1.0 / SCALE_MIN, clamp01(size))
}
pub fn rt60_for(decay: f64) -> f64 {
    RT_MIN * math::pow(RT_MAX / RT_MIN, clamp01(decay))
}
pub fn hf_ratio_for(damp: f64) -> f64 {
    0.6 * math::pow(0.2, clamp01(damp))
}
pub fn pre_delay_for(size: f64) -> f64 {
    PRE_MIN + (PRE_MAX - PRE_MIN) * clamp01(size)
}

/// |(1 - b) / (1 - b e^-jw)| for c = cos(w).
fn one_pole_mag(b: f64, c: f64) -> f64 {
    (1.0 - b) / (1.0 - 2.0 * b * c + b * b).sqrt()
}

/// Pole b in [0, 1) such that one_pole_mag(b, c) = r (0 < r <= 1).
fn one_pole_for_ratio(r: f64, c: f64) -> f64 {
    let q = r * r;
    let omq = 1.0 - q;
    if omq < 1e-12 {
        return 0.0;
    }
    // (1 - b)^2 = q (1 - 2 b c + b^2)  ->  (1-q) b^2 - 2 (1 - q c) b + (1-q) = 0, smaller root
    let a = 1.0 - q * c;
    (a - math::max_js(0.0, a * a - omq * omq).sqrt()) / omq
}

fn next_pow2(n: f64) -> usize {
    let mut p: usize = 1;
    while (p as f64) < n {
        p <<= 1;
    }
    p
}

/// The largest of a list of numbers.
fn max_of(values: &[f64]) -> f64 {
    let mut m = f64::NEG_INFINITY;
    for &v in values {
        m = math::max_js(m, v);
    }
    m
}

/// Soft limiter for the feedback path: identity for |x| <= 2, smooth approach to +-4.
#[inline(always)]
fn loop_limit(x: f64) -> f64 {
    if x > 2.0 {
        return 2.0 + 2.0 * math::tanh((x - 2.0) / 2.0);
    }
    if x < -2.0 {
        return -2.0 - 2.0 * math::tanh((-x - 2.0) / 2.0);
    }
    x
}

/// Reverb on a send bus: mono in, stereo wet out (no dry signal).
pub struct Reverb {
    sample_rate: f64,

    // targets
    size_t: f64,
    scale_t: f64,
    ln_rt_t: f64,
    damp_t: f64,
    wet_t: f64,
    // smoothed
    scale: f64,
    ln_rt: f64,
    ln_rt1: f64,
    damp1: f64,
    damp: f64,
    wet: f64,
    wet1: f64,
    k_scale: f64,
    k_slow: f64,
    k_level: f64,

    // input filters
    hb0: f64,
    hb1: f64,
    hb2: f64,
    ha1: f64,
    ha2: f64,
    hz1: f64,
    hz2: f64,
    lp_a: f64,
    lp: f64,

    // pre-delay
    pre: Vec<f32>,
    pre_mask: usize,
    // diffusers (ND rings of d_len)
    diff: Vec<f32>,
    d_len: usize,
    d_mask: usize,
    // tank (8 rings of t_len)
    tank: Vec<f64>,
    t_len: usize,
    t_mask: usize,
    // shared write index, wrapped every sample at the largest ring size (all rings are powers of two,
    // so this is exact for each of them, and fractional read positions never depend on chunking)
    w: usize,
    w_mask: usize,
    scale1: f64, // first smoother stage
    pre1: f64,
    pre_t: f64, // pre-delay in samples: target / smoothed
    pre_: f64,
    n: usize, // global sample counter for control-rate updates

    // per-line state / coefficients
    // loop gain g and damping pole b: current value, target, per-sample ramp increment. Targets are
    // designed every CTRL samples and reached by a linear ramp over the next CTRL samples, so decay /
    // damp / size changes never step the loop gain.
    g: [f64; N],
    b: [f64; N],
    g_t: [f64; N],
    b_t: [f64; N],
    g_inc: [f64; N],
    b_inc: [f64; N],
    yd: [f64; N], // damping filter state
    f: [f64; N],  // feedback values
    // LFOs: quadrature oscillators (cos, sin) per line
    lc: [f64; NLFO],
    ls: [f64; NLFO],
    lfo_cos: [f64; NLFO],
    lfo_sin: [f64; NLFO],
    base_samples: [f64; N],
    diff_samples: [f64; ND],
    mod_samples: f64,
    cos1k: f64,
    cos_hf: f64,

    level: f64,
    decay_k: f64,

    // what the loop gains and damping poles were last designed from
    c_scale: f64,
    c_ln_rt: f64,
    c_damp: f64,
}

impl Reverb {
    pub fn new(sample_rate: f64) -> Self {
        let sr = sample_rate;

        // RBJ high-pass, Q = 1/sqrt(2)
        let w0 = (2.0 * PI * HP_IN_HZ) / sr;
        let alpha = math::sin(w0) / (2.0 * FRAC_1_SQRT_2);
        let cw = math::cos(w0);
        let a0 = 1.0 + alpha;

        let pre_len = next_pow2((PRE_MAX * sr).ceil() + 4.0);
        let d_len = next_pow2((max_of(&DIFF_BASE) * sr).ceil() + 4.0);
        let d_mask = d_len - 1;
        let mod_samples = MOD_DEPTH * sr;
        let t_len = next_pow2((max_of(&BASE) * sr + mod_samples).ceil() + 8.0);
        let t_mask = t_len - 1;
        let pre_mask = pre_len - 1;

        let mut r = Self {
            sample_rate,

            size_t: 0.5,
            scale_t: 1.0,
            ln_rt_t: 0.0,
            damp_t: 0.5,
            wet_t: 0.0,
            scale: 1.0,
            ln_rt: 0.0,
            ln_rt1: 0.0,
            damp1: 0.5,
            damp: 0.5,
            wet: 0.0,
            wet1: 0.0,
            k_scale: smooth_coef(0.07, sr), // two cascaded stages, ~0.15 s overall
            k_slow: smooth_coef(0.025, sr), // two cascaded stages, ~50 ms overall
            k_level: smooth_coef(0.01, sr), // two cascaded stages, ~20 ms overall

            hb0: (1.0 + cw) / 2.0 / a0,
            hb1: -(1.0 + cw) / a0,
            hb2: (1.0 + cw) / 2.0 / a0,
            ha1: (-2.0 * cw) / a0,
            ha2: (1.0 - alpha) / a0,
            hz1: 0.0,
            hz2: 0.0,
            lp_a: math::exp((-2.0 * PI * LP_IN_HZ) / sr),
            lp: 0.0,

            pre: vec![0.0; pre_len],
            pre_mask,
            diff: vec![0.0; ND * d_len],
            d_len,
            d_mask,
            tank: vec![0.0; N * t_len],
            t_len,
            t_mask,
            w: 0,
            w_mask: t_mask.max(d_mask).max(pre_mask),
            scale1: 1.0,
            pre1: 0.0,
            pre_t: 0.0,
            pre_: 0.0,
            n: 0,

            g: [0.0; N],
            b: [0.0; N],
            g_t: [0.0; N],
            b_t: [0.0; N],
            g_inc: [0.0; N],
            b_inc: [0.0; N],
            yd: [0.0; N],
            f: [0.0; N],
            lc: [0.0; NLFO],
            ls: [0.0; NLFO],
            lfo_cos: [0.0; NLFO],
            lfo_sin: [0.0; NLFO],
            base_samples: [0.0; N],
            diff_samples: [0.0; ND],
            mod_samples,
            cos1k: math::cos((2.0 * PI * 1000.0) / sr),
            cos_hf: math::cos((2.0 * PI * math::min_js(HF_REF, 0.4 * sr)) / sr),

            level: 0.7,
            decay_k: 0.4,

            c_scale: f64::NAN,
            c_ln_rt: f64::NAN,
            c_damp: f64::NAN,
        };
        for i in 0..N {
            r.base_samples[i] = BASE[i] * sr;
        }
        for k in 0..NLFO {
            r.lfo_cos[k] = math::cos((2.0 * PI * LFO_HZ[k]) / sr);
            r.lfo_sin[k] = math::sin((2.0 * PI * LFO_HZ[k]) / sr);
        }
        for j in 0..ND {
            r.diff_samples[j] = DIFF_BASE[j] * sr;
        }

        r.set_targets(0.5, 0.4, 0.5, 0.7);
        r.jump_to_targets();
        r.reset_state();
        r
    }

    fn set_targets(&mut self, size: f64, decay: f64, damp: f64, level: f64) {
        self.size_t = size;
        self.scale_t = tank_scale_for(size);
        self.decay_k = decay;
        self.ln_rt_t = math::ln(rt60_for(decay));
        self.pre_t = pre_delay_for(size) * self.sample_rate;
        self.damp_t = damp;
        self.level = level;
        self.wet_t = WET_K * level * level;
    }

    fn jump_to_targets(&mut self) {
        self.scale = self.scale_t;
        self.scale1 = self.scale_t;
        self.pre_ = self.pre_t;
        self.pre1 = self.pre_t;
        self.ln_rt = self.ln_rt_t;
        self.ln_rt1 = self.ln_rt_t;
        self.damp = self.damp_t;
        self.damp1 = self.damp_t;
        self.wet = self.wet_t;
        self.wet1 = self.wet_t;
    }

    /// size  0..1: room size, small tight room .. large hall (scales the internal delay lengths).
    /// decay 0..1: how long the tail rings (a fraction of a second .. many seconds; stable at 1).
    /// damp  0..1: high-frequency damping of the tail, bright .. dark.
    /// level 0..1: wet return gain.
    /// All changes are click-free while sound is ringing.
    pub fn set_param(&mut self, name: &str, value: f64) {
        if value.is_nan() {
            return;
        }
        let v = clamp01(value);
        match name {
            "size" => self.set_targets(v, self.decay_k, self.damp_t, self.level),
            "decay" => self.set_targets(self.size_t, v, self.damp_t, self.level),
            "damp" => self.set_targets(self.size_t, self.decay_k, v, self.level),
            "level" => self.set_targets(self.size_t, self.decay_k, self.damp_t, v),
            _ => {}
        }
    }

    /// Loop gains and damping poles from the current (smoothed) scale, RT and damp.
    fn update_coefs(&mut self, immediate: bool) {
        if self.scale == self.c_scale && self.ln_rt == self.c_ln_rt && self.damp == self.c_damp {
            // nothing moved: land exactly on the targets and stop ramping
            for i in 0..N {
                self.g[i] = self.g_t[i];
                self.b[i] = self.b_t[i];
                self.g_inc[i] = 0.0;
                self.b_inc[i] = 0.0;
            }
            return;
        }
        self.c_scale = self.scale;
        self.c_ln_rt = self.ln_rt;
        self.c_damp = self.damp;
        let sr = self.sample_rate;
        let rt = math::exp(self.ln_rt);
        let rt_hf = rt * hf_ratio_for(self.damp);
        let c1 = self.cos1k;
        let ch = self.cos_hf;
        for i in 0..N {
            let l = self.base_samples[i] * self.scale;
            let g1 = math::exp((-6.907755278982137 * l) / (sr * rt)); // target gain at mid
            let gh = math::exp((-6.907755278982137 * l) / (sr * rt_hf)); // target gain at 8 kHz

            // The loop filter is g * (1 - b) / (1 - b z^-1): DC gain g, falling towards HF.
            // Two refinement passes: b from the wanted HF/DC ratio, then g so that |H(1 kHz)| = g1.
            // The DC gain is capped at sqrt(g1) (low-frequency RT at most twice the mid RT, and always
            // < 1). When the HF target would need more damping than that allows (very short RT with long
            // lines), b is reduced instead: the mid RT is honoured, the HF RT comes out longer than asked.
            let cap = g1.sqrt();
            let mut gdc = g1;
            let mut b = 0.0;
            for _it in 0..2 {
                b = one_pole_for_ratio(gh / gdc, ch);
                gdc = g1 / one_pole_mag(b, c1);
                if gdc > cap {
                    gdc = cap;
                    b = one_pole_for_ratio(g1 / cap, c1);
                    break;
                }
            }
            self.g_t[i] = gdc;
            self.b_t[i] = b;
            if immediate {
                self.g[i] = gdc;
                self.b[i] = b;
                self.g_inc[i] = 0.0;
                self.b_inc[i] = 0.0;
            } else {
                self.g_inc[i] = (gdc - self.g[i]) / CTRL as f64;
                self.b_inc[i] = (b - self.b[i]) / CTRL as f64;
            }
        }
    }

    fn reset_state(&mut self) {
        self.hz1 = 0.0;
        self.hz2 = 0.0;
        self.lp = 0.0;
        self.pre.fill(0.0);
        self.diff.fill(0.0);
        self.tank.fill(0.0);
        self.w = 0;
        self.n = 0;
        self.yd.fill(0.0);
        self.f.fill(0.0);
        self.c_scale = f64::NAN; // force a fresh design
        for k in 0..NLFO {
            // fixed, spread start phases
            let ph = (2.0 * PI * k as f64 * 3.0) / (2.0 * NLFO as f64);
            self.lc[k] = math::cos(ph);
            self.ls[k] = math::sin(ph);
        }
        self.update_coefs(true);
    }

    /// Read mono `send[from..to)` and ADD the stereo wet signal to `out_l` / `out_r[from..to)`.
    pub fn process(&mut self, send: &[f32], out_l: &mut [f32], out_r: &mut [f32], from: usize, to: usize) {
        let t_len = self.t_len;
        let t_mask = self.t_mask;
        let d_len = self.d_len;
        let d_mask = self.d_mask;
        let pre_mask = self.pre_mask;
        let mod_s = self.mod_samples;
        let k_scale = self.k_scale;
        let w_span = self.w_mask + 1;
        let k_slow = self.k_slow;
        let k_level = self.k_level;
        let lp_a = self.lp_a;

        // smoother states in locals (written back before every coefficient update and at the end)
        let scale_t = self.scale_t;
        let ln_rt_t = self.ln_rt_t;
        let damp_t = self.damp_t;
        let wet_t = self.wet_t;
        let pre_t = self.pre_t;
        let mut scale1 = self.scale1;
        let mut scale = self.scale;
        let mut ln_rt1 = self.ln_rt1;
        let mut ln_rt = self.ln_rt;
        let mut damp1 = self.damp1;
        let mut damp = self.damp;
        let mut wet1 = self.wet1;
        let mut wet = self.wet;
        let mut pre1 = self.pre1;
        let mut pre_s = self.pre_;
        let mut hz1 = self.hz1;
        let mut hz2 = self.hz2;
        let mut lp_s = self.lp;
        let mut w = self.w;
        let mut n = self.n;
        let w_mask = self.w_mask;
        let hb0 = self.hb0;
        let hb1 = self.hb1;
        let hb2 = self.hb2;
        let ha1 = self.ha1;
        let ha2 = self.ha2;

        for s in from..to {
            // ---- parameter smoothing ----
            // size glides through a 2-pole (critically damped) smoother: the read positions start and
            // stop moving with zero velocity, so the pitch glide has no kink (which would click)
            scale1 += k_scale * (scale_t - scale1);
            scale += k_scale * (scale1 - scale);
            ln_rt1 += k_slow * (ln_rt_t - ln_rt1);
            ln_rt += k_slow * (ln_rt1 - ln_rt);
            damp1 += k_slow * (damp_t - damp1);
            damp += k_slow * (damp1 - damp);
            wet1 += k_level * (wet_t - wet1);
            wet += k_level * (wet1 - wet);
            pre1 += k_scale * (pre_t - pre1);
            pre_s += k_scale * (pre1 - pre_s);
            if (n & (CTRL - 1)) == 0 {
                self.scale = scale;
                self.ln_rt = ln_rt;
                self.damp = damp;
                self.update_coefs(false);
            }
            n = (n + 1) & 0xffff;

            // ---- input conditioning ----
            let mut x = send[s] as f64;
            if x.is_nan() || x > 1e3 || x < -1e3 {
                x = 0.0;
            }
            // TDF-II biquad high-pass
            let hp = hb0 * x + hz1;
            hz1 = hb1 * x - ha1 * hp + hz2;
            hz2 = hb2 * x - ha2 * hp;
            let mut lp = (1.0 - lp_a) * hp + lp_a * lp_s;
            if lp < 1e-20 && lp > -1e-20 {
                lp = 0.0;
            }
            lp_s = lp;
            if hz1 < 1e-20 && hz1 > -1e-20 {
                hz1 = 0.0;
            }
            if hz2 < 1e-20 && hz2 > -1e-20 {
                hz2 = 0.0;
            }

            // ---- pre-delay (linear interpolation; length follows the smoothed scale) ----
            self.pre[w & pre_mask] = lp as f32;
            // read positions are offset by one full ring span (a multiple of every ring size) so they
            // are always positive and the truncation to an index is a floor
            let wp = (w + w_span) as f64;
            let mut pos = wp - pre_s;
            let mut ip = pos as usize;
            let mut fr = pos - ip as f64;
            let mut u = self.pre[ip & pre_mask] as f64 * (1.0 - fr) + self.pre[(ip + 1) & pre_mask] as f64 * fr;

            // ---- input diffusion: 6 Schroeder all-passes ----
            let d_scale = scale;
            for j in 0..ND {
                let off = j * d_len;
                pos = wp - self.diff_samples[j] * d_scale;
                ip = pos as usize;
                fr = pos - ip as f64;
                let d = self.diff[off + (ip & d_mask)] as f64 * (1.0 - fr)
                    + self.diff[off + ((ip + 1) & d_mask)] as f64 * fr;
                let gj = DIFF_G[j];
                let mut v = u + gj * d;
                if v < 1e-20 && v > -1e-20 {
                    v = 0.0;
                }
                self.diff[off + (w & d_mask)] = v as f32;
                u = d - gj * v;
            }

            // ---- LFOs: rotate each quadrature pair, first-order amplitude renormalisation ----
            for k in 0..NLFO {
                let c = self.lc[k];
                let sn = self.ls[k];
                let mut nc = c * self.lfo_cos[k] - sn * self.lfo_sin[k];
                let mut ns = sn * self.lfo_cos[k] + c * self.lfo_sin[k];
                let a = 1.5 - 0.5 * (nc * nc + ns * ns);
                nc *= a;
                ns *= a;
                self.lc[k] = nc;
                self.ls[k] = ns;
            }

            // ---- tank: read (modulated, Hermite), damp, gain ----
            let mut out_ls = 0.0;
            let mut out_rs = 0.0;
            for i in 0..N {
                let md = if i & 1 != 0 { self.lc[i >> 1] } else { self.ls[i >> 1] };
                let dl = self.base_samples[i] * scale + mod_s * md;
                let off = i * t_len;
                pos = wp - dl;
                ip = pos as usize;
                fr = pos - ip as f64;
                let xm1 = self.tank[off + (ip.wrapping_sub(1) & t_mask)];
                let x0 = self.tank[off + (ip & t_mask)];
                let x1 = self.tank[off + ((ip + 1) & t_mask)];
                let x2 = self.tank[off + ((ip + 2) & t_mask)];
                let c1 = 0.5 * (x1 - xm1);
                let c2 = xm1 - 2.5 * x0 + 2.0 * x1 - 0.5 * x2;
                let c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
                let r = ((c3 * fr + c2) * fr + c1) * fr + x0;
                out_ls += L_SIGN[i] * r;
                out_rs += R_SIGN[i] * r;
                self.b[i] += self.b_inc[i];
                let bi = self.b[i];
                self.g[i] += self.g_inc[i];
                let gi = self.g[i];
                let mut y = (1.0 - bi) * r + bi * self.yd[i];
                if y < 1e-20 && y > -1e-20 {
                    y = 0.0;
                }
                self.yd[i] = y;
                self.f[i] = loop_limit(gi * y);
            }

            // ---- 8x8 Hadamard (fast Walsh-Hadamard), normalised ----
            let f = &mut self.f;
            let a0 = f[0] + f[1];
            let a1 = f[0] - f[1];
            let a2 = f[2] + f[3];
            let a3 = f[2] - f[3];
            let a4 = f[4] + f[5];
            let a5 = f[4] - f[5];
            let a6 = f[6] + f[7];
            let a7 = f[6] - f[7];
            let b0 = a0 + a2;
            let b2 = a0 - a2;
            let b1 = a1 + a3;
            let b3 = a1 - a3;
            let b4 = a4 + a6;
            let b6 = a4 - a6;
            let b5 = a5 + a7;
            let b7 = a5 - a7;
            let inj = u / SQRT8;
            let hs = 1.0 / SQRT8;
            f[0] = (b0 + b4) * hs;
            f[4] = (b0 - b4) * hs;
            f[1] = (b1 + b5) * hs;
            f[5] = (b1 - b5) * hs;
            f[2] = (b2 + b6) * hs;
            f[6] = (b2 - b6) * hs;
            f[3] = (b3 + b7) * hs;
            f[7] = (b3 - b7) * hs;
            let wi = w & t_mask;
            for i in 0..N {
                let mut v = self.f[i] + IN_SIGN[i] * inj;
                if v < 1e-20 && v > -1e-20 {
                    v = 0.0;
                }
                self.tank[i * t_len + wi] = v;
            }
            w = (w + 1) & w_mask;
            let wg = wet / SQRT8;
            out_l[s] = (out_l[s] as f64 + out_ls * wg) as f32;
            out_r[s] = (out_r[s] as f64 + out_rs * wg) as f32;
        }
        self.scale1 = scale1;
        self.scale = scale;
        self.ln_rt1 = ln_rt1;
        self.ln_rt = ln_rt;
        self.damp1 = damp1;
        self.damp = damp;
        self.wet1 = wet1;
        self.wet = wet;
        self.pre1 = pre1;
        self.pre_ = pre_s;
        self.hz1 = hz1;
        self.hz2 = hz2;
        self.lp = lp_s;
        self.w = w;
        self.n = n;
    }

    pub fn reset(&mut self) {
        self.jump_to_targets();
        self.reset_state();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqrt8_is_the_square_root_of_8() {
        assert_eq!(SQRT8, 8.0_f64.sqrt());
    }
}
