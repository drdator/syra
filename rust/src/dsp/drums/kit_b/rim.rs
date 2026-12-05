//! Kit B rim shot (`src/dsp/drums/kitB/Rim.ts`).
//!
//! Three short, high, inharmonic decaying sines (a rim "ping" around 1.7 kHz with partials below
//! and above it), started at a non-zero phase for a hard edge, plus a 1 ms band-passed noise
//! tick. The sum is driven into the soft clipper, which hardens the attack and adds the woody
//! bite. Only `level` (immediate, smoothed).

use super::dsp::{accent_gain, knob, noise_scale, soft_clip, t60_mul, DampedSine, OutStage, Svf, ENV_FLOOR};
use crate::util::Rng;

struct Partial {
    hz: f64,
    t60: f64,
    amp: f64,
}

const PARTIALS: [Partial; 3] = [
    Partial { hz: 507.0, t60: 0.05, amp: 0.55 },
    Partial { hz: 1690.0, t60: 0.045, amp: 0.8 },
    Partial { hz: 2790.0, t60: 0.03, amp: 0.45 },
];
const NORM: f64 = 0.6;
const SEED: u32 = 0x2153b006;

pub struct Rim {
    pub active: bool,
    pub out: OutStage,

    rng: Rng,
    p0: DampedSine,
    p1: DampedSine,
    p2: DampedSine,
    bp: Svf,
    n_scale: f64,
    tick_mul: f64,
    env_mul: f64,
    tick: f64,
    /// Tracks the longest partial's envelope, to know when the voice is finished.
    env: f64,
}

impl Rim {
    pub fn new(sample_rate: f64) -> Self {
        let mut bp = Svf::new(sample_rate);
        bp.set(5000.0, 0.9);
        Self {
            active: false,
            out: OutStage::new(sample_rate),
            rng: Rng::new(SEED),
            p0: DampedSine::new(sample_rate),
            p1: DampedSine::new(sample_rate),
            p2: DampedSine::new(sample_rate),
            bp,
            n_scale: noise_scale(sample_rate),
            tick_mul: t60_mul(0.006, sample_rate),
            env_mul: t60_mul(PARTIALS[0].t60, sample_rate),
            tick: 0.0,
            env: 0.0,
        }
    }

    pub fn set_param(&mut self, name: &str, value: f64) {
        if name == "level" {
            self.out.set_level(knob(value));
        }
    }

    pub fn trigger(&mut self, accent: bool, accent_amount: f64) {
        if !self.active && self.out.muted() {
            return;
        }
        self.out.begin(self.active, accent_gain(accent, accent_amount));
        self.p0.start(PARTIALS[0].hz, PARTIALS[0].t60, PARTIALS[0].amp, 0.6);
        self.p1.start(PARTIALS[1].hz, PARTIALS[1].t60, PARTIALS[1].amp, 0.6);
        self.p2.start(PARTIALS[2].hz, PARTIALS[2].t60, PARTIALS[2].amp, 0.6);
        self.bp.clear();
        self.tick = 0.8;
        self.env = 1.0;
        self.active = true;
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        for o in &mut out[from..to] {
            let mut y = self.p0.tick() + self.p1.tick() + self.p2.tick();
            if self.tick > 0.0 {
                self.bp.tick(self.rng.noise() * self.n_scale);
                y += self.bp.bp * self.tick;
                self.tick = if self.tick > ENV_FLOOR { self.tick * self.tick_mul } else { 0.0 };
            }
            self.env *= self.env_mul;
            *o = (*o as f64 + self.out.out(soft_clip(1.8 * y) * NORM)) as f32;
            if self.env < ENV_FLOOR && !self.out.busy() {
                self.stop();
                break;
            }
        }
    }

    fn stop(&mut self) {
        self.active = false;
        self.env = 0.0;
        self.tick = 0.0;
        self.p0.stop();
        self.p1.stop();
        self.p2.stop();
        self.out.stop();
    }

    pub fn reset(&mut self) {
        self.stop();
        self.out.reset();
        self.rng.seed(SEED);
        self.bp.clear();
    }
}
