//! sd: two damped sine "drum head" modes (body 180 Hz, overtone 332 Hz, both with a small pitch
//! drop at the onset) plus white noise (the snares) through a 2-pole high-pass at 1.6 kHz and a
//! tone-dependent one-pole low-pass.
//!
//! Knobs (all latched at trigger):
//!  - tune:   the pitch of both head modes, half an octave either way (body 127..255 Hz), where
//!            they have always been at the centre. The noise stays where it is.
//!  - tone:   body/overtone balance (body 0.9 -> 0.45, overtone 0.2 -> 0.7) and noise low-pass
//!            3.5 kHz -> 12 kHz, so higher tone = brighter.
//!  - snappy: noise amount 0.08 -> 0.9 and noise decay time constant 40 -> 95 ms.
//!
//! Accent: louder, and up to 15 % more noise.

use std::f64::consts::PI;

use super::dsp::{noise_scale, one_pole_coef, tau_coef, tune_ratio, Svf, Voice, VoiceBase, ENV_OFF};
use crate::math;
use crate::util::{exp_map, lerp, Rng};

pub const SNARE_BODY_HZ: f64 = 180.0;
pub const SNARE_OVER_HZ: f64 = 332.0;
const GAIN: f64 = 0.47;
const SEED: u32 = 0x51a7e;
const TWO_PI: f64 = 2.0 * PI;

pub struct Snare {
    base: VoiceBase,
    tune: f64,
    tone: f64,
    snappy: f64,
    rng: Rng,
    hp: Svf,
    n_lp: f64,
    n_lp_coef: f64,
    n_scale: f64,
    p1: f64,
    p2: f64,
    e1: f64,
    e2: f64,
    en: f64,
    pe: f64,
    e1_k: f64,
    e2_k: f64,
    en_k: f64,
    pe_k: f64,
    g1: f64,
    g2: f64,
    gn: f64,
    inc1: f64,
    inc2: f64,
}

impl Snare {
    pub fn new(sr: f64) -> Self {
        Self {
            base: VoiceBase::new(sr),
            tune: 0.5,
            tone: 0.5,
            snappy: 0.5,
            rng: Rng::new(SEED),
            hp: Svf::new(1600.0, 0.75, sr),
            n_lp: 0.0,
            n_lp_coef: 0.0,
            n_scale: noise_scale(sr),
            p1: 0.0,
            p2: 0.0,
            e1: 0.0,
            e2: 0.0,
            en: 0.0,
            pe: 0.0,
            e1_k: tau_coef(0.045, sr),
            e2_k: tau_coef(0.028, sr),
            en_k: 0.0,
            pe_k: tau_coef(0.006, sr),
            g1: 0.0,
            g2: 0.0,
            gn: 0.0,
            inc1: SNARE_BODY_HZ / sr,
            inc2: SNARE_OVER_HZ / sr,
        }
    }

    /// ADD this voice into out[from..to).
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let hp = &mut self.hp;
        for i in from..to {
            let bend = 1.0 + 0.12 * self.pe;
            self.pe *= self.pe_k;
            let mut s =
                math::sin(TWO_PI * self.p1) * self.e1 * self.g1 + math::sin(TWO_PI * self.p2) * self.e2 * self.g2;
            self.p1 += self.inc1 * bend;
            if self.p1 >= 1.0 {
                self.p1 -= 1.0;
            }
            self.p2 += self.inc2 * bend;
            if self.p2 >= 1.0 {
                self.p2 -= 1.0;
            }
            hp.tick(self.rng.noise());
            self.n_lp += self.n_lp_coef * (hp.hp - self.n_lp);
            s += self.n_lp * self.en * self.gn;
            self.e1 *= self.e1_k;
            self.e2 *= self.e2_k;
            self.en *= self.en_k;
            out[i] = (out[i] as f64 + self.base.post(s)) as f32;
            if self.e1 < ENV_OFF && self.en < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for Snare {
    fn base(&self) -> &VoiceBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut VoiceBase {
        &mut self.base
    }

    fn set_param(&mut self, name: &str, v: f64) {
        if name == "tune" {
            self.tune = v;
        } else if name == "tone" {
            self.tone = v;
        } else if name == "snappy" {
            self.snappy = v;
        }
    }

    fn start(&mut self) {
        let amp = GAIN * self.base.acc_gain;
        let ratio = tune_ratio(self.tune);
        self.inc1 = SNARE_BODY_HZ * ratio / self.base.sr;
        self.inc2 = SNARE_OVER_HZ * ratio / self.base.sr;
        self.p1 = 0.0;
        self.p2 = 0.0;
        self.hp.clear();
        self.n_lp = 0.0;
        self.e1 = 1.0;
        self.e2 = 1.0;
        self.en = 1.0;
        self.pe = 1.0;
        self.g1 = lerp(0.9, 0.45, self.tone) * amp;
        self.g2 = lerp(0.2, 0.7, self.tone) * amp;
        self.gn = lerp(0.08, 0.9, self.snappy) * (1.0 + 0.15 * self.base.acc) * amp * self.n_scale;
        self.en_k = tau_coef(lerp(0.04, 0.095, self.snappy), self.base.sr);
        self.n_lp_coef = one_pole_coef(exp_map(self.tone, 3500.0, 12000.0), self.base.sr);
    }

    fn clear(&mut self) {
        self.rng.seed(SEED);
        self.hp.clear();
        self.n_lp = 0.0;
        self.e1 = 0.0;
        self.e2 = 0.0;
        self.en = 0.0;
    }
}
