//! Kit B bass drum (`src/dsp/drums/kitB/Kick.ts`).
//!
//! A sine whose pitch falls from several times the fundamental down to about 50 Hz in two
//! exponential stages (a 2.5 ms snap plus a longer sweep), soft-clipped for a slightly squared
//! body, with a band-passed noise click at the onset.
//!
//! Knobs:
//!  - tune   (next trigger): sweep depth 3.5x..9x and sweep time 12..40 ms, plus +/-1.5 semitones
//!    of the final pitch (45.9..54.5 Hz, 50 Hz at the centre).
//!  - attack (next trigger): click level, 0 = no click.
//!  - decay  (immediate): total decay (to -60 dB) 120 ms .. 1 s, as a short hold plus an
//!    exponential, so even the shortest setting keeps the first cycles at full level.
//!  - level  (immediate, smoothed).
//!
//! Accent: louder via the kit accent gain, plus more click and slightly harder clipping.

use super::dsp::{accent_gain, knob, noise_scale, soft_clip, t60_mul, OutStage, Svf, ENV_FLOOR};
use crate::math;
use crate::util::{exp_map, lerp, Rng};

const BASE_HZ: f64 = 50.0;
/// Weight of the fast snap stage within the sweep.
const SNAP_WEIGHT: f64 = 0.45;
/// The snap stage has a 2.5 ms time constant (expressed as a -60 dB time, 6.9 time constants).
const SNAP_T60: f64 = 0.0025 * 6.9;
/// Output scale that puts a default hit at about 0.57 peak.
const NORM: f64 = 0.5;

pub struct Kick {
    pub active: bool,
    pub out: OutStage,

    tune: f64,
    attack: f64,
    decay: f64,

    sr: f64,
    rng: Rng,
    click_bp: Svf,
    n_scale: f64,

    phase: f64,
    f0: f64,
    sweep_amt: f64,
    snap: f64,
    snap_mul: f64,
    sweep: f64,
    sweep_mul: f64,
    env: f64,
    env_mul: f64,
    hold_left: i32,
    hold_total: i32,
    elapsed: i32,
    click: f64,
    click_mul: f64,
    drive: f64,
    drive_norm: f64,
}

impl Kick {
    pub fn new(sample_rate: f64) -> Self {
        let mut click_bp = Svf::new(sample_rate);
        click_bp.set(3200.0, 0.6);
        let mut kick = Self {
            active: false,
            out: OutStage::new(sample_rate),
            tune: 0.5,
            attack: 0.5,
            decay: 0.5,
            sr: sample_rate,
            rng: Rng::new(0x6b1c4b01),
            click_bp,
            n_scale: noise_scale(sample_rate),
            phase: 0.0,
            f0: BASE_HZ,
            sweep_amt: 0.0,
            snap: 0.0,
            snap_mul: t60_mul(SNAP_T60, sample_rate),
            sweep: 0.0,
            sweep_mul: 1.0,
            env: 0.0,
            env_mul: 1.0,
            hold_left: 0,
            hold_total: 0,
            elapsed: 0,
            click: 0.0,
            click_mul: t60_mul(0.012, sample_rate),
            drive: 2.0,
            drive_norm: 1.0,
        };
        kick.apply_decay();
        kick
    }

    pub fn set_param(&mut self, name: &str, value: f64) {
        let v = knob(value);
        match name {
            "level" => self.out.set_level(v),
            "tune" => self.tune = v,
            "attack" => self.attack = v,
            "decay" => {
                self.decay = v;
                self.apply_decay();
            }
            _ => {}
        }
    }

    fn apply_decay(&mut self) {
        let total = exp_map(self.decay, 0.12, 1.0);
        let hold = math::min_js(0.3 * total, 0.06);
        self.hold_total = math::round_js(hold * self.sr) as i32;
        self.hold_left = (self.hold_total - self.elapsed).max(0);
        self.env_mul = t60_mul(total - hold, self.sr);
    }

    pub fn trigger(&mut self, accent: bool, accent_amount: f64) {
        if !self.active && self.out.muted() {
            return;
        }
        self.out.begin(self.active, accent_gain(accent, accent_amount));
        let t = self.tune;
        self.f0 = BASE_HZ * math::pow(2.0, ((t - 0.5) * 3.0) / 12.0);
        self.sweep_amt = exp_map(t, 3.5, 9.0) - 1.0;
        // Sweep time constant 12..40 ms.
        self.sweep_mul = t60_mul(lerp(0.012, 0.04, t) * 6.9, self.sr);
        self.snap = SNAP_WEIGHT;
        self.sweep = 1.0 - SNAP_WEIGHT;
        self.phase = 0.0;
        self.env = 1.0;
        self.elapsed = 0;
        self.hold_left = self.hold_total;
        let acc = if accent { accent_amount } else { 0.0 };
        let a = self.attack;
        self.click = 0.9 * a * a.sqrt() * (1.0 + 0.2 * acc);
        self.drive = 2.0 + 0.8 * acc;
        self.drive_norm = 1.0 / soft_clip(self.drive);
        self.click_bp.clear();
        self.active = true;
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let isr = 1.0 / self.sr;
        let two_pi = 2.0 * std::f64::consts::PI;
        for o in &mut out[from..to] {
            let f = self.f0 * (1.0 + self.sweep_amt * (self.snap + self.sweep));
            // Flushed to zero once inaudible so they never reach the denormal range.
            self.snap = if self.snap > 1e-9 { self.snap * self.snap_mul } else { 0.0 };
            self.sweep = if self.sweep > 1e-9 { self.sweep * self.sweep_mul } else { 0.0 };
            self.phase += f * isr;
            if self.phase >= 1.0 {
                self.phase -= 1.0;
            }
            let body = soft_clip(self.drive * math::sin(two_pi * self.phase)) * self.drive_norm;

            let mut y = body * self.env;
            if self.hold_left > 0 {
                self.hold_left -= 1;
            } else {
                self.env *= self.env_mul;
            }
            self.elapsed += 1;

            if self.click > ENV_FLOOR {
                y += self.click_bp_tick() * self.click;
                self.click *= self.click_mul;
            } else {
                self.click = 0.0;
            }

            *o = (*o as f64 + self.out.out(y * NORM)) as f32;
            if self.env < ENV_FLOOR && self.click == 0.0 && !self.out.busy() {
                self.stop();
                break;
            }
        }
    }

    #[inline]
    fn click_bp_tick(&mut self) -> f64 {
        self.click_bp.tick(self.rng.noise() * self.n_scale);
        self.click_bp.bp * 2.2
    }

    fn stop(&mut self) {
        self.active = false;
        self.env = 0.0;
        self.click = 0.0;
        self.out.stop();
    }

    pub fn reset(&mut self) {
        self.stop();
        self.out.reset();
        self.rng.seed(0x6b1c4b01);
        self.click_bp.clear();
    }
}
