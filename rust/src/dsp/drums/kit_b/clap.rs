//! Kit B clap (`src/dsp/drums/kitB/Clap.ts`).
//!
//! White noise through a band-pass centred at 1.6 kHz (Q 1.6) mixed with a little high-passed
//! "air" above 4 kHz, shaped by an envelope of four fast bursts (at 0, 7, 14.5 and 23 ms, each
//! decaying with a 2.5 ms time constant) followed by a short tail (-60 dB in 220 ms) that starts
//! with the last burst. The envelope passes through a 0.12 ms smoother so each burst starts with
//! a fast ramp instead of a hard step. Only `level` (immediate, smoothed).

use super::dsp::{accent_gain, knob, noise_scale, soft_clip, t60_mul, OutStage, Svf, ENV_FLOOR};
use crate::math;
use crate::util::Rng;

const BURST_MS: [f64; 4] = [0.0, 7.0, 14.5, 23.0];
const NORM: f64 = 0.63;
const DRIVE: f64 = 1.6;
const SEED: u32 = 0x0c1a9007;

pub struct Clap {
    pub active: bool,
    pub out: OutStage,

    rng: Rng,
    bp: Svf,
    air: Svf,
    n_scale: f64,
    burst_at: Vec<i32>,
    burst_mul: f64,
    tail_mul: f64,
    smooth: f64,

    n: i32,
    next_burst: usize,
    burst: f64,
    tail: f64,
    env: f64,
}

impl Clap {
    pub fn new(sample_rate: f64) -> Self {
        let mut bp = Svf::new(sample_rate);
        bp.set(1600.0, 1.6);
        let mut air = Svf::new(sample_rate);
        air.set(4200.0, 0.707);
        let mut burst_at = vec![0i32; BURST_MS.len()];
        for i in 0..BURST_MS.len() {
            burst_at[i] = math::to_int32(math::round_js((BURST_MS[i] / 1000.0) * sample_rate));
        }
        Self {
            active: false,
            out: OutStage::new(sample_rate),
            rng: Rng::new(SEED),
            bp,
            air,
            n_scale: noise_scale(sample_rate),
            burst_at,
            burst_mul: math::exp(-1.0 / (0.0025 * sample_rate)),
            tail_mul: t60_mul(0.22, sample_rate),
            smooth: 1.0 - math::exp(-1.0 / (0.00012 * sample_rate)),
            n: 0,
            next_burst: 0,
            burst: 0.0,
            tail: 0.0,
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
        let sounding = self.active;
        self.out.begin(sounding, accent_gain(accent, accent_amount));
        self.n = 0;
        self.next_burst = 0;
        self.burst = 0.0;
        self.tail = 0.0;
        self.env = 0.0;
        self.bp.clear();
        self.air.clear();
        self.active = true;
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let last = self.burst_at.len() - 1;
        for o in &mut out[from..to] {
            if self.next_burst <= last && self.n == self.burst_at[self.next_burst] {
                self.burst = 1.0;
                if self.next_burst == last {
                    self.tail = 0.55;
                }
                self.next_burst += 1;
            }
            self.n += 1;
            let target = self.burst + self.tail;
            self.env += (target - self.env) * self.smooth;
            self.burst = if self.burst > ENV_FLOOR { self.burst * self.burst_mul } else { 0.0 };
            self.tail = if self.tail > ENV_FLOOR { self.tail * self.tail_mul } else { 0.0 };

            let w = self.rng.noise() * self.n_scale;
            self.bp.tick(w);
            self.air.tick(w);
            let y = soft_clip((self.bp.bp * 1.4 + self.air.hp * 0.25) * self.env * DRIVE);

            *o = (*o as f64 + self.out.out(y * NORM)) as f32;
            if self.next_burst > last && self.env < ENV_FLOOR && self.tail == 0.0 && !self.out.busy() {
                self.stop();
                break;
            }
        }
    }

    fn stop(&mut self) {
        self.active = false;
        self.burst = 0.0;
        self.tail = 0.0;
        self.env = 0.0;
        self.out.stop();
    }

    pub fn reset(&mut self) {
        self.stop();
        self.out.reset();
        self.rng.seed(SEED);
        self.bp.clear();
        self.air.clear();
    }
}
