//! lt / mt / ht: a damped sine resonator with a slight downward pitch sweep (starts 20 % sharp,
//! 25 ms time constant) and a short burst of low-passed noise for the stick.
//!
//! Knobs:
//!  - tune (latched at trigger): +-1/4 octave around the register's center, so the three
//!    registers never overlap: lt 80..113 Hz, mt 118..166 Hz, ht 172..244 Hz.
//!  - decay (immediate): how long the resonator rings, from a third of the register's own time
//!    to five times it (lt: -60 dB in 0.23 s to 3.6 s); the register's own time at 0.4, the knob's
//!    default. The stick noise and the pitch sweep stay as they are.

use std::f64::consts::PI;

use super::dsp::{decay_ratio, noise_scale, one_pole_coef, tau_coef, Voice, VoiceBase, ENV_OFF};
use crate::math;
use crate::util::{lerp, Rng};

#[derive(Clone, Copy, Debug)]
pub struct TomSpec {
    /// Center frequency (tune = 0.5) in Hz.
    pub hz: f64,
    /// Amplitude decay time constant in seconds.
    pub tau: f64,
    pub seed: u32,
}

/// The three registers.
#[derive(Clone, Copy, Debug)]
pub struct TomSpecs {
    pub lt: TomSpec,
    pub mt: TomSpec,
    pub ht: TomSpec,
}

pub const TOM_SPECS: TomSpecs = TomSpecs {
    lt: TomSpec { hz: 95.0, tau: 0.1, seed: 0x10a1 },
    mt: TomSpec { hz: 140.0, tau: 0.085, seed: 0x10a2 },
    ht: TomSpec { hz: 205.0, tau: 0.07, seed: 0x10a3 },
};

/// Fundamental (after the sweep) for a tune knob value.
pub fn tom_hz(spec: &TomSpec, tune: f64) -> f64 {
    spec.hz * math::pow(2.0, (tune - 0.5) * 0.5)
}

/// The decay knob's default: the register's own time constant there.
const DECAY_DEFAULT: f64 = 0.4;
/// Longest decay over shortest.
const DECAY_SPAN: f64 = 16.0;
const GAIN: f64 = 0.59;
const TWO_PI: f64 = 2.0 * PI;

pub struct Tom {
    base: VoiceBase,
    tune: f64,
    spec: TomSpec,
    rng: Rng,
    phase: f64,
    inc: f64,
    env: f64,
    env_k: f64,
    pe: f64,
    pe_k: f64,
    en: f64,
    en_k: f64,
    n_lp: f64,
    n_lp_coef: f64,
    amp: f64,
    gn: f64,
    n_scale: f64,
}

impl Tom {
    pub fn new(sr: f64, spec: TomSpec) -> Self {
        Self {
            base: VoiceBase::new(sr),
            tune: 0.5,
            spec,
            rng: Rng::new(spec.seed),
            phase: 0.0,
            inc: 0.0,
            env: 0.0,
            env_k: tau_coef(spec.tau, sr),
            pe: 0.0,
            pe_k: tau_coef(0.025, sr),
            en: 0.0,
            en_k: tau_coef(0.008, sr),
            n_lp: 0.0,
            n_lp_coef: one_pole_coef(lerp(2500.0, 4000.0, (spec.hz - 95.0) / 110.0), sr),
            amp: 0.0,
            gn: 0.0,
            n_scale: noise_scale(sr),
        }
    }

    /// ADD this voice into out[from..to).
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        for i in from..to {
            let env = self.env;
            let mut s = math::sin(TWO_PI * self.phase) * env * self.amp;
            self.phase += self.inc * (1.0 + 0.2 * self.pe);
            if self.phase >= 1.0 {
                self.phase -= 1.0;
            }
            self.pe *= self.pe_k;
            self.n_lp += self.n_lp_coef * (self.rng.noise() - self.n_lp);
            s += self.n_lp * self.en * self.gn;
            self.en *= self.en_k;
            self.env = env * self.env_k;
            out[i] = (out[i] as f64 + self.base.post(s)) as f32;
            if env < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for Tom {
    fn base(&self) -> &VoiceBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut VoiceBase {
        &mut self.base
    }

    fn set_param(&mut self, name: &str, v: f64) {
        if name == "tune" {
            self.tune = v;
        } else if name == "decay" {
            self.env_k = tau_coef(self.spec.tau * decay_ratio(v, DECAY_DEFAULT, DECAY_SPAN), self.base.sr);
        }
    }

    fn start(&mut self) {
        self.phase = 0.0;
        self.n_lp = 0.0;
        // Same stick noise on every hit, so a retrigger is exactly a fresh hit (plus the de-click).
        self.rng.seed(self.spec.seed);
        self.inc = tom_hz(&self.spec, self.tune) / self.base.sr;
        self.env = 1.0;
        self.pe = 1.0;
        self.en = 1.0;
        self.amp = GAIN * self.base.acc_gain;
        self.gn = 0.25 * self.amp * self.n_scale;
    }

    fn clear(&mut self) {
        self.env = 0.0;
        self.pe = 0.0;
        self.en = 0.0;
        self.n_lp = 0.0;
    }
}
