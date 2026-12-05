//! Pattern-controlled filter: a resonant zero-delay-feedback (TPT) state-variable filter whose
//! cutoff is pushed upward by an attack/decay envelope fired by `trigger()`.
//! Port of `src/dsp/fx/PatternFilter.ts`.
//!
//! Filter: trapezoidal-integrated SVF (Zavalishin's topology-preserving transform). Its
//! coefficients g = tan(pi fc / fs), k = 1/Q are recomputed every sample, and the structure stays
//! stable for any g > 0, k > 0 however fast they move, so audio-rate envelope sweeps are safe.
//! k never goes below 1/18, so the filter cannot self-oscillate.
//!
//! Mappings:
//! ```text
//!   freq   0..1 -> base cutoff 60 Hz * 200^knob     (0 / 0.5 / 1 = 60 Hz / 849 Hz / 12 kHz)
//!   q      0..1 -> Q = 0.6 * 30^knob                (0 / 0.5 / 1 = 0.6 / 3.3 / 18)
//!   amount 0..1 -> envelope depth 0..6 octaves      (0 / 0.5 / 1 = 0 / 3 / 6 oct; default 0.6 = 3.6)
//!   decay  0..1 -> 30 ms * 50^knob                  (0 / 0.5 / 1 = 30 ms / 212 ms / 1.5 s), the
//!                  time for the envelope to fall from its peak to 10 % (-20 dB) of it.
//!   mode   0 = low-pass, 1 = band-pass; switching crossfades the two outputs (8 ms, smoothstep).
//! ```
//! Cutoff = base * 2^(depth * env), clamped to 0.45 fs (and 20 kHz).
//! Envelope: `trigger()` starts a 2 ms linear attack from wherever the envelope currently is up to
//! 1 (so retriggers never jump), then an exponential decay.
//!
//! Level: for Q > 1 the low-pass output is scaled by Q^-0.3 (default Q = 3.3: passband -3.1 dB, peak
//! +7.2 dB; Q = 18: passband -7.5 dB, peak +17.6 dB), and the band-pass, which is the unity-peak
//! band-pass (k * bp), by Q^+0.3 (Q = 18: +7.5 dB at the peak). Below Q = 1 (no resonant peak) no
//! compensation is applied. Loudness thus changes much less with q than the raw filter's would.
//! The band-pass is still clearly quieter than the low-pass on bass material (it removes the
//! fundamental): measured on a 0.8 saw at 55 Hz, about 10..13 dB. The output then goes through a soft
//! clipper that is exactly linear up to |y| = 0.9 and saturates smoothly towards 1.4, which tames
//! resonant peaks hit by loud harmonics.
//! Knob changes glide (cutoff, depth and ln Q) with a 15 ms one-pole.

use std::f64::consts::{LN_10, PI};

use crate::math;
use crate::util::{clamp01, smooth_coef};

const F_MIN: f64 = 60.0;
const F_RATIO: f64 = 200.0;
const Q_MIN: f64 = 0.6;
const Q_RATIO: f64 = 30.0;
const MAX_OCT: f64 = 6.0;
const DECAY_MIN: f64 = 0.03;
const DECAY_RATIO: f64 = 50.0;
const ATTACK: f64 = 0.002;
const CLIP_KNEE: f64 = 0.9;
const CLIP_RANGE: f64 = 0.5; // output asymptote = knee + range = 1.4

pub fn base_hz_for(knob: f64) -> f64 {
    F_MIN * math::pow(F_RATIO, clamp01(knob))
}
pub fn q_for(knob: f64) -> f64 {
    Q_MIN * math::pow(Q_RATIO, clamp01(knob))
}
pub fn depth_oct_for(knob: f64) -> f64 {
    MAX_OCT * clamp01(knob)
}
pub fn decay_seconds_for(knob: f64) -> f64 {
    DECAY_MIN * math::pow(DECAY_RATIO, clamp01(knob))
}

#[inline(always)]
fn soft_clip(x: f64) -> f64 {
    if x > CLIP_KNEE {
        return CLIP_KNEE + CLIP_RANGE * math::tanh((x - CLIP_KNEE) / CLIP_RANGE);
    }
    if x < -CLIP_KNEE {
        return -CLIP_KNEE - CLIP_RANGE * math::tanh((-x - CLIP_KNEE) / CLIP_RANGE);
    }
    x
}

/// Pattern-controlled filter: a resonant filter whose cutoff is swept by an envelope that the
/// sequencer fires from the PCF pattern.
pub struct PatternFilter {
    sample_rate: f64,
    mode_t: f64,
    freq_knob: f64,
    q_knob: f64,
    amount_knob: f64,
    decay_knob: f64,

    // smoothed values (targets in *_t)
    base_oct_t: f64, // log2(Hz)
    depth_t: f64,
    lq_t: f64, // ln(Q)
    base_oct: f64,
    depth: f64,
    lq: f64,
    // per-sample coefficient caches (recomputed only when their inputs change)
    c_oct: f64,
    c_g: f64,
    c_lq: f64,
    c_kd: f64,
    c_lp_gain: f64,
    c_bp_gain: f64,
    mix: f64, // linear crossfade position 0 (LP) .. 1 (BP); smoothstep-shaped when applied
    smooth: f64,
    mode_inc: f64,

    // envelope
    env: f64,
    attacking: bool,
    attack_inc: f64,
    decay_mul: f64,

    // SVF state
    ic1: f64,
    ic2: f64,
    pi_over_fs: f64,
    max_oct: f64,

    /// Cutoff used for the most recent sample (Hz), for tests and metering.
    last_cutoff: f64,
}

impl PatternFilter {
    pub fn new(sample_rate: f64) -> Self {
        let mut f = Self {
            sample_rate,
            mode_t: 0.0,
            freq_knob: 0.5,
            q_knob: 0.5,
            amount_knob: 0.6,
            decay_knob: 0.4,

            base_oct_t: 0.0,
            depth_t: 0.0,
            lq_t: 0.0,
            base_oct: 0.0,
            depth: 0.0,
            lq: 0.0,
            c_oct: f64::NAN,
            c_g: 0.0,
            c_lq: f64::NAN,
            c_kd: 1.0,
            c_lp_gain: 1.0,
            c_bp_gain: 1.0,
            mix: 0.0,
            smooth: smooth_coef(0.015, sample_rate),
            mode_inc: 1.0 / (0.008 * sample_rate), // 8 ms crossfade

            env: 0.0,
            attacking: false,
            attack_inc: 1.0 / math::max_js(1.0, ATTACK * sample_rate),
            decay_mul: 0.99,

            ic1: 0.0,
            ic2: 0.0,
            pi_over_fs: PI / sample_rate,
            max_oct: math::log2(math::min_js(0.45 * sample_rate, 20000.0)),

            last_cutoff: 0.0,
        };
        f.update_targets();
        f.base_oct = f.base_oct_t;
        f.depth = f.depth_t;
        f.lq = f.lq_t;
        f.mix = f.mode_t;
        f.last_cutoff = math::pow(2.0, f.base_oct);
        f
    }

    /// mode: 0 = low-pass, 1 = band-pass. freq = base cutoff, q = resonance, amount = envelope
    /// depth, decay = envelope decay.
    pub fn set_param(&mut self, name: &str, value: f64) {
        if value.is_nan() {
            return;
        }
        match name {
            "mode" => self.mode_t = if value >= 0.5 { 1.0 } else { 0.0 },
            "freq" => self.freq_knob = clamp01(value),
            "q" => self.q_knob = clamp01(value),
            "amount" => self.amount_knob = clamp01(value),
            "decay" => self.decay_knob = clamp01(value),
            _ => return,
        }
        self.update_targets();
    }

    fn update_targets(&mut self) {
        self.base_oct_t = math::log2(base_hz_for(self.freq_knob));
        self.depth_t = depth_oct_for(self.amount_knob);
        self.lq_t = math::ln(q_for(self.q_knob));
        // fall to 10 % in T seconds: per-sample multiplier exp(-ln(10) / (T fs))
        self.decay_mul = math::exp(-LN_10 / (decay_seconds_for(self.decay_knob) * self.sample_rate));
    }

    /// Retrigger the envelope.
    pub fn trigger(&mut self) {
        self.attacking = true;
    }

    /// Process mono in place.
    pub fn process(&mut self, buf: &mut [f32], from: usize, to: usize) {
        let k = self.smooth;
        let km = self.mode_inc;
        let mut ic1 = self.ic1;
        let mut ic2 = self.ic2;
        let mut env = self.env;
        let mut base_oct = self.base_oct;
        let mut depth = self.depth;
        let mut lq = self.lq;
        let mut mix = self.mix;
        let base_oct_t = self.base_oct_t;
        let depth_t = self.depth_t;
        let lq_t = self.lq_t;
        let mode_t = self.mode_t;
        let max_oct = self.max_oct;
        let mut cutoff = self.last_cutoff;
        for i in from..to {
            base_oct += k * (base_oct_t - base_oct);
            depth += k * (depth_t - depth);
            lq += k * (lq_t - lq);
            if mix < mode_t {
                mix = if mix + km > mode_t { mode_t } else { mix + km };
            } else if mix > mode_t {
                mix = if mix - km < mode_t { mode_t } else { mix - km };
            }

            if self.attacking {
                env += self.attack_inc;
                if env >= 1.0 {
                    env = 1.0;
                    self.attacking = false;
                }
            } else {
                env *= self.decay_mul;
                if env < 1e-6 {
                    env = 0.0;
                }
            }

            let mut oct = base_oct + depth * env;
            if oct > max_oct {
                oct = max_oct;
            }
            if oct != self.c_oct {
                self.c_oct = oct;
                cutoff = math::pow(2.0, oct);
                self.c_g = math::tan(cutoff * self.pi_over_fs);
            }
            if lq != self.c_lq {
                self.c_lq = lq;
                self.c_kd = math::exp(-lq);
                let lqc = if lq > 0.0 { lq } else { 0.0 }; // compensate only above Q = 1 (below it there is no peak)
                self.c_lp_gain = math::exp(-0.3 * lqc);
                self.c_bp_gain = self.c_kd * math::exp(0.3 * lqc);
            }
            let g = self.c_g;
            let kd = self.c_kd;
            let a1 = 1.0 / (1.0 + g * (g + kd));
            let a2 = g * a1;
            let a3 = g * a2;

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

            // level compensation: Q^-0.3 on the low-pass, Q^+0.3 on the unity-peak band-pass
            let lp_out = v2 * self.c_lp_gain;
            let bp_out = v1 * self.c_bp_gain;
            let w = mix * mix * (3.0 - 2.0 * mix); // smoothstep: no slope jump at either end
            buf[i] = soft_clip(lp_out + w * (bp_out - lp_out)) as f32;
        }
        self.ic1 = ic1;
        self.ic2 = ic2;
        self.env = env;
        self.base_oct = base_oct;
        self.depth = depth;
        self.lq = lq;
        self.mix = mix;
        self.last_cutoff = cutoff;
    }

    /// Current envelope value 0..1 (tests / metering).
    pub fn envelope(&self) -> f64 {
        self.env
    }

    /// Cutoff used for the most recent sample (Hz), for tests and metering.
    pub fn last_cutoff(&self) -> f64 {
        self.last_cutoff
    }

    pub fn reset(&mut self) {
        self.ic1 = 0.0;
        self.ic2 = 0.0;
        self.env = 0.0;
        self.attacking = false;
        self.base_oct = self.base_oct_t;
        self.depth = self.depth_t;
        self.lq = self.lq_t;
        self.mix = self.mode_t;
        self.last_cutoff = math::pow(2.0, self.base_oct);
    }
}
