//! Kit B snare (`src/dsp/drums/kitB/Snare.ts`).
//!
//! A two-oscillator body plus band-limited noise for the snares.
//!
//! Body: two sines a ratio of 1.48 apart (a low "head" mode and a higher "shell" mode, which is
//! what makes it read as a snare rather than a tom), each bent down quickly from +50 % pitch
//! at the onset (6 ms time constant), lightly soft-clipped together for crack.
//! Snares: white noise -> 2-pole high-pass (700 Hz) -> 2-pole low-pass (tone), own envelope.
//!
//! Knobs (all at next trigger except level):
//!  - tune:   body pitch, 150..250 Hz for the low mode (192 Hz at the centre).
//!  - tone:   noise low-pass 3.5..11 kHz and noise decay (-60 dB) 140..420 ms.
//!  - snappy: noise level, 0 = body only.
//!  - level:  immediate, smoothed.
//!
//! Accent: louder via the kit accent gain, noise filter up to 10 % brighter.

use super::dsp::{accent_gain, knob, noise_scale, soft_clip, t60_mul, OutStage, Svf, ENV_FLOOR};
use crate::math;
use crate::util::{exp_map, Rng};

const NORM: f64 = 0.37;
const NOISE_DRIVE: f64 = 2.0;

pub struct Snare {
    pub active: bool,
    pub out: OutStage,

    tune: f64,
    tone: f64,
    snappy: f64,

    sr: f64,
    rng: Rng,
    hp: Svf,
    lp: Svf,
    n_scale: f64,

    ph_a: f64,
    ph_b: f64,
    f_a: f64,
    bend: f64,
    bend_mul: f64,
    env_a: f64,
    env_b: f64,
    mul_a: f64,
    mul_b: f64,
    env_n: f64,
    mul_n: f64,
    noise_amt: f64,
}

impl Snare {
    pub fn new(sample_rate: f64) -> Self {
        let mut hp = Svf::new(sample_rate);
        hp.set(700.0, 0.707);
        Self {
            active: false,
            out: OutStage::new(sample_rate),
            tune: 0.5,
            tone: 0.5,
            snappy: 0.5,
            sr: sample_rate,
            rng: Rng::new(0x5a4e0b02),
            hp,
            lp: Svf::new(sample_rate),
            n_scale: noise_scale(sample_rate),
            ph_a: 0.0,
            ph_b: 0.0,
            f_a: 190.0,
            bend: 0.0,
            bend_mul: math::exp(-1.0 / (0.006 * sample_rate)),
            env_a: 0.0,
            env_b: 0.0,
            mul_a: t60_mul(0.2, sample_rate),
            mul_b: t60_mul(0.11, sample_rate),
            env_n: 0.0,
            mul_n: 1.0,
            noise_amt: 0.0,
        }
    }

    pub fn set_param(&mut self, name: &str, value: f64) {
        let v = knob(value);
        match name {
            "level" => self.out.set_level(v),
            "tune" => self.tune = v,
            "tone" => self.tone = v,
            "snappy" => self.snappy = v,
            _ => {}
        }
    }

    pub fn trigger(&mut self, accent: bool, accent_amount: f64) {
        if !self.active && self.out.muted() {
            return;
        }
        self.out.begin(self.active, accent_gain(accent, accent_amount));
        let acc = if accent { accent_amount } else { 0.0 };
        self.f_a = exp_map(self.tune, 150.0, 250.0);
        self.bend = 0.5;
        self.ph_a = 0.0;
        self.ph_b = 0.0;
        self.env_a = 1.0;
        self.env_b = 1.0;
        self.lp.set(exp_map(self.tone, 3500.0, 11000.0) * (1.0 + 0.1 * acc), 0.707);
        self.mul_n = t60_mul(exp_map(self.tone, 0.14, 0.42), self.sr);
        self.env_n = 1.0;
        self.noise_amt = 1.5 * self.snappy;
        self.hp.clear();
        self.lp.clear();
        self.active = true;
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let isr = 1.0 / self.sr;
        let two_pi = 2.0 * std::f64::consts::PI;
        for o in &mut out[from..to] {
            let k = 1.0 + self.bend;
            self.bend = if self.bend > 1e-9 { self.bend * self.bend_mul } else { 0.0 };
            self.ph_a += self.f_a * k * isr;
            if self.ph_a >= 1.0 {
                self.ph_a -= 1.0;
            }
            self.ph_b += self.f_a * 1.48 * k * isr;
            if self.ph_b >= 1.0 {
                self.ph_b -= 1.0;
            }
            let body = soft_clip(
                1.4 * (0.75 * self.env_a * math::sin(two_pi * self.ph_a)
                    + 0.5 * self.env_b * math::sin(two_pi * self.ph_b)),
            );
            self.env_a = if self.env_a > ENV_FLOOR { self.env_a * self.mul_a } else { 0.0 };
            self.env_b = if self.env_b > ENV_FLOOR { self.env_b * self.mul_b } else { 0.0 };

            let mut noise = 0.0;
            if self.env_n > 0.0 {
                self.hp.tick(self.rng.noise() * self.n_scale);
                noise = soft_clip(self.lp.tick(self.hp.hp) * NOISE_DRIVE) * self.env_n * self.noise_amt;
                self.env_n = if self.env_n > ENV_FLOOR { self.env_n * self.mul_n } else { 0.0 };
            }

            *o = (*o as f64 + self.out.out((body + noise) * NORM)) as f32;
            if self.env_a == 0.0 && self.env_n == 0.0 && !self.out.busy() {
                self.stop();
                break;
            }
        }
    }

    fn stop(&mut self) {
        self.active = false;
        self.env_a = 0.0;
        self.env_b = 0.0;
        self.env_n = 0.0;
        self.out.stop();
    }

    pub fn reset(&mut self) {
        self.stop();
        self.out.reset();
        self.rng.seed(0x5a4e0b02);
        self.hp.clear();
        self.lp.clear();
    }
}
