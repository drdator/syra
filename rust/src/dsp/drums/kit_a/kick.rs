//! bd: a struck, damped sine resonator around 52 Hz.
//!
//! The resonator is modeled directly as a sine oscillator (starting at phase 0, as a struck
//! resonator does) with an exponential amplitude decay. At the onset the pitch starts about 70 %
//! higher and falls back with a 7 ms time constant (the "boom" drop). A short pulse, smoothed by a
//! one-pole low-pass, adds the beater click.
//!
//! Knobs:
//!  - tune  (latched at trigger): the resonator's pitch, half an octave either way (37..74 Hz),
//!            52 Hz at the centre. The drop at the onset moves with it.
//!  - tone  (latched at trigger): click amount 0.12..0.6, click pulse length (time constant)
//!            1.2 ms..0.12 ms and click low-pass 500 Hz..9 kHz: low = soft thud, high = sharp tick.
//!  - decay (immediate): body T60 from 0.15 s to 2.4 s (exponential knob).
//!
//! Accent: louder (acc_gain) and the click is up to 60 % stronger.

use std::f64::consts::PI;

use super::dsp::{one_pole_coef, t60_coef, tau_coef, tune_ratio, Voice, VoiceBase, ENV_OFF};
use crate::math;
use crate::util::{exp_map, lerp};

pub const KICK_HZ: f64 = 52.0;
const GAIN: f64 = 0.62;
const TWO_PI: f64 = 2.0 * PI;

pub struct Kick {
    base: VoiceBase,
    tune: f64,
    tone: f64,
    phase: f64,
    env: f64,
    env_k: f64,
    pe: f64,
    pe_k: f64,
    base_inc: f64,
    click: f64,
    click_k: f64,
    click_lp: f64,
    click_a: f64,
    click_coef: f64,
    amp: f64,
}

impl Kick {
    pub fn new(sr: f64) -> Self {
        Self {
            base: VoiceBase::new(sr),
            tune: 0.5,
            tone: 0.5,
            phase: 0.0,
            env: 0.0,
            env_k: t60_coef(exp_map(0.5, 0.15, 2.4), sr),
            pe: 0.0,
            pe_k: tau_coef(0.007, sr),
            base_inc: KICK_HZ / sr,
            click: 0.0,
            click_k: 0.0,
            click_lp: 0.0,
            click_a: 0.0,
            click_coef: 0.0,
            amp: 0.0,
        }
    }

    /// ADD this voice into out[from..to).
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let inc0 = self.base_inc;
        for i in from..to {
            let env = self.env;
            let mut s = math::sin(TWO_PI * self.phase) * env;
            self.phase += inc0 * (1.0 + 0.7 * self.pe);
            if self.phase >= 1.0 {
                self.phase -= 1.0;
            }
            self.pe *= self.pe_k;
            self.click_lp += self.click_coef * (self.click * self.click_a - self.click_lp);
            self.click *= self.click_k;
            s += self.click_lp;
            self.env = env * self.env_k;
            out[i] = (out[i] as f64 + self.base.post(s * self.amp)) as f32;
            if env < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for Kick {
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
        } else if name == "decay" {
            self.env_k = t60_coef(exp_map(v, 0.15, 2.4), self.base.sr);
        }
    }

    fn start(&mut self) {
        self.phase = 0.0;
        self.base_inc = KICK_HZ * tune_ratio(self.tune) / self.base.sr;
        self.env = 1.0;
        self.pe = 1.0;
        self.click = 1.0;
        self.click_lp = 0.0;
        self.click_a = lerp(0.12, 0.6, self.tone) * (1.0 + 0.6 * self.base.acc);
        self.click_k = tau_coef(exp_map(self.tone, 0.0012, 0.00012), self.base.sr);
        self.click_coef = one_pole_coef(exp_map(self.tone, 500.0, 9000.0), self.base.sr);
        self.amp = GAIN * self.base.acc_gain;
    }

    fn clear(&mut self) {
        self.env = 0.0;
        self.pe = 0.0;
        self.click = 0.0;
        self.click_lp = 0.0;
    }
}
