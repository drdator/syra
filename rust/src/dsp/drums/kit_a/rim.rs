//! Port of `src/dsp/drums/kitA/Rim.ts`.
//!
//! rs: rim shot. Two inharmonic damped sines (455 Hz and 1710 Hz, 1 : 3.76) through a 2-pole
//! high-pass at 520 Hz, then a soft clipper for a hard, woody edge. Very short (T60 ~ 50 ms).

use std::f64::consts::PI;

use super::dsp::{tau_coef, Svf, Voice, VoiceBase, ENV_OFF};
use crate::math;

pub const RIM_LOW_HZ: f64 = 455.0;
pub const RIM_HIGH_HZ: f64 = 1710.0;
const GAIN: f64 = 0.59;
const DRIVE: f64 = 1.8;
const TWO_PI: f64 = 2.0 * PI;

pub struct Rim {
    base: VoiceBase,
    hp: Svf,
    p1: f64,
    p2: f64,
    e1: f64,
    e2: f64,
    e1_k: f64,
    e2_k: f64,
    inc1: f64,
    inc2: f64,
    amp: f64,
}

impl Rim {
    pub fn new(sr: f64) -> Self {
        Self {
            base: VoiceBase::new(sr),
            hp: Svf::new(520.0, 0.8, sr),
            p1: 0.0,
            p2: 0.0,
            e1: 0.0,
            e2: 0.0,
            e1_k: tau_coef(0.0075, sr),
            e2_k: tau_coef(0.0045, sr),
            inc1: RIM_LOW_HZ / sr,
            inc2: RIM_HIGH_HZ / sr,
            amp: 0.0,
        }
    }

    /// ADD this voice into out[from..to).
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let hp = &mut self.hp;
        for i in from..to {
            let x = math::sin(TWO_PI * self.p1) * self.e1 + 0.8 * math::sin(TWO_PI * self.p2) * self.e2;
            self.p1 += self.inc1;
            if self.p1 >= 1.0 {
                self.p1 -= 1.0;
            }
            self.p2 += self.inc2;
            if self.p2 >= 1.0 {
                self.p2 -= 1.0;
            }
            self.e1 *= self.e1_k;
            self.e2 *= self.e2_k;
            hp.tick(x);
            out[i] = (out[i] as f64 + self.base.post(math::tanh(DRIVE * hp.hp) * self.amp)) as f32;
            if self.e1 < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for Rim {
    fn base(&self) -> &VoiceBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut VoiceBase {
        &mut self.base
    }

    fn set_param(&mut self, _name: &str, _v: f64) {}

    fn start(&mut self) {
        self.p1 = 0.0;
        self.p2 = 0.0;
        self.hp.clear();
        self.e1 = 1.0;
        self.e2 = 1.0;
        self.amp = (GAIN * self.base.acc_gain) / math::tanh(DRIVE);
    }

    fn clear(&mut self) {
        self.hp.clear();
        self.e1 = 0.0;
        self.e2 = 0.0;
    }
}
