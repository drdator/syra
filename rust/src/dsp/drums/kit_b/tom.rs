//! Kit B tom (`src/dsp/drums/kitB/Tom.ts`).
//!
//! One struct, three registers. A sine with a pitch envelope that starts 80 % above the resting
//! pitch and settles with a time constant of 22 ms, soft-clipped for punch, plus a little
//! band-passed noise on the stick attack.
//!
//! Knobs:
//!  - tune  (next trigger): +/-5 semitones around the register's centre pitch.
//!  - decay (immediate): -60 dB time, 0.15..1.0 s scaled per register (low toms ring longer).
//!  - level (immediate, smoothed).
//!
//! Accent: louder via the kit accent gain and slightly harder clipping.

use super::dsp::{accent_gain, knob, noise_scale, soft_clip, t60_mul, OutStage, Svf, ENV_FLOOR};
use crate::math;
use crate::util::{exp_map, Rng};

#[derive(Clone, Copy, Debug)]
pub struct TomRegister {
    /// Resting pitch at tune = 0.5.
    pub hz: f64,
    /// Multiplier on the decay range.
    pub decay_scale: f64,
    pub seed: u32,
}

pub const TOM_LOW: TomRegister = TomRegister { hz: 92.0, decay_scale: 1.2, seed: 0x70a10003 };
pub const TOM_MID: TomRegister = TomRegister { hz: 134.0, decay_scale: 1.0, seed: 0x70a20004 };
pub const TOM_HIGH: TomRegister = TomRegister { hz: 190.0, decay_scale: 0.85, seed: 0x70a30005 };

const NORM: f64 = 0.56;
const BEND: f64 = 0.8;

pub struct Tom {
    pub active: bool,
    pub out: OutStage,

    tune: f64,
    decay: f64,

    reg: TomRegister,
    sr: f64,
    rng: Rng,
    bp: Svf,
    n_scale: f64,
    bend_mul: f64,
    noise_mul: f64,

    phase: f64,
    f: f64,
    bend: f64,
    env: f64,
    env_mul: f64,
    noise_env: f64,
    drive: f64,
    drive_norm: f64,
}

impl Tom {
    pub fn new(sample_rate: f64, reg: TomRegister) -> Self {
        let mut tom = Self {
            active: false,
            out: OutStage::new(sample_rate),
            tune: 0.5,
            decay: 0.5,
            reg,
            sr: sample_rate,
            rng: Rng::new(reg.seed),
            bp: Svf::new(sample_rate),
            n_scale: noise_scale(sample_rate),
            bend_mul: math::exp(-1.0 / (0.022 * sample_rate)),
            noise_mul: t60_mul(0.04, sample_rate),
            phase: 0.0,
            f: 100.0,
            bend: 0.0,
            env: 0.0,
            env_mul: 1.0,
            noise_env: 0.0,
            drive: 1.6,
            drive_norm: 1.0,
        };
        tom.apply_decay();
        tom
    }

    pub fn set_param(&mut self, name: &str, value: f64) {
        let v = knob(value);
        match name {
            "level" => self.out.set_level(v),
            "tune" => self.tune = v,
            "decay" => {
                self.decay = v;
                self.apply_decay();
            }
            _ => {}
        }
    }

    fn apply_decay(&mut self) {
        self.env_mul = t60_mul(exp_map(self.decay, 0.15, 1.0) * self.reg.decay_scale, self.sr);
    }

    pub fn trigger(&mut self, accent: bool, accent_amount: f64) {
        if !self.active && self.out.muted() {
            return;
        }
        self.out.begin(self.active, accent_gain(accent, accent_amount));
        let acc = if accent { accent_amount } else { 0.0 };
        self.f = self.reg.hz * math::pow(2.0, ((self.tune - 0.5) * 10.0) / 12.0);
        self.bp.set(math::min_js(self.f * 18.0, 6000.0), 0.8);
        self.bp.clear();
        self.bend = BEND;
        self.phase = 0.0;
        self.env = 1.0;
        self.noise_env = 0.35;
        self.drive = 1.6 + 0.6 * acc;
        self.drive_norm = 1.0 / soft_clip(self.drive);
        self.active = true;
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let isr = 1.0 / self.sr;
        let two_pi = 2.0 * std::f64::consts::PI;
        for o in &mut out[from..to] {
            self.phase += self.f * (1.0 + self.bend) * isr;
            if self.phase >= 1.0 {
                self.phase -= 1.0;
            }
            self.bend = if self.bend > 1e-9 { self.bend * self.bend_mul } else { 0.0 };
            let mut y = soft_clip(self.drive * math::sin(two_pi * self.phase)) * self.drive_norm * self.env;
            self.env *= self.env_mul;
            if self.noise_env > 0.0 {
                self.bp.tick(self.rng.noise() * self.n_scale);
                y += self.bp.bp * self.noise_env;
                self.noise_env = if self.noise_env > ENV_FLOOR { self.noise_env * self.noise_mul } else { 0.0 };
            }
            *o = (*o as f64 + self.out.out(y * NORM)) as f32;
            if self.env < ENV_FLOOR && self.noise_env == 0.0 && !self.out.busy() {
                self.stop();
                break;
            }
        }
    }

    fn stop(&mut self) {
        self.active = false;
        self.env = 0.0;
        self.noise_env = 0.0;
        self.out.stop();
    }

    pub fn reset(&mut self) {
        self.stop();
        self.out.reset();
        self.rng.seed(self.reg.seed);
        self.bp.clear();
    }
}
