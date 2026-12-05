//! Kit B open + closed hi-hat pair (`src/dsp/drums/kitB/Hats.ts`).
//!
//! Both hats read one shared metallic source (so a choked open hat and the closed hat that
//! chokes it are the same "cymbal"), and each hat has its own colouring filter, bit crusher,
//! envelope and output stage.
//!
//! Source: six PolyBLEP squares at inharmonic frequencies (331..1187 Hz) plus white noise.
//! Per hat: band-pass (closed 9.5 kHz Q 1.1, open 8 kHz Q 0.9) -> 6-bit quantiser (the gritty
//! low-bit character of the classic sampled hats, applied to a steady signal so its noise floor
//! follows the envelope) -> 2-pole high-pass at 5 kHz to remove the quantiser's low-frequency
//! hash -> exponential envelope.
//!
//! Knobs:
//!  - decay (immediate): closed -60 dB in 30..200 ms, open 0.25..1.6 s.
//!  - level (immediate, smoothed).
//!
//! Choke: triggering the closed hat switches a ringing open hat to a 25 ms (-60 dB) fade. The
//! envelope keeps running continuously, so the choke has no step.
//! Accent: louder via the kit accent gain only.

use super::dsp::{accent_gain, crush, knob, noise_scale, soft_clip, t60_mul, OutStage, SquareBank, Svf, ENV_FLOOR};
use crate::util::{exp_map, Rng};

const FREQS: [f64; 6] = [331.0, 467.0, 563.0, 719.0, 853.0, 1187.0];
const SEED: u32 = 0x4a7e900a;
/// Gain into the quantiser, chosen so the band-passed source peaks near full scale.
const PRE: f64 = 3.2;
const CRUSH_STEPS: f64 = 32.0;
const NORM_OPEN: f64 = 0.7;
const NORM_CLOSED: f64 = 0.67;

pub struct HatChain {
    pub active: bool,
    pub out: OutStage,
    pub bp: Svf,
    pub hp: Svf,
    pub env: f64,
    pub mul: f64,
}

impl HatChain {
    fn new(sample_rate: f64, bp_hz: f64, bp_q: f64) -> Self {
        let mut bp = Svf::new(sample_rate);
        bp.set(bp_hz, bp_q);
        let mut hp = Svf::new(sample_rate);
        hp.set(5000.0, 0.707);
        Self { active: false, out: OutStage::new(sample_rate), bp, hp, env: 0.0, mul: 1.0 }
    }

    fn begin(&mut self, accent: bool, amount: f64) {
        self.out.begin(self.active, accent_gain(accent, amount));
        self.bp.clear();
        self.hp.clear();
        self.env = 1.0;
        self.active = true;
    }

    /// One sample from the shared source `src`.
    #[inline]
    fn tick(&mut self, src: f64, norm: f64) -> f64 {
        self.bp.tick(src);
        self.hp.tick(crush(self.bp.bp * PRE, CRUSH_STEPS));
        let y = self.out.out(soft_clip(self.hp.hp) * self.env * norm);
        self.env *= self.mul;
        if self.env < ENV_FLOOR && !self.out.busy() {
            self.stop();
        }
        y
    }

    fn stop(&mut self) {
        self.active = false;
        self.env = 0.0;
        self.out.stop();
    }
}

pub struct Hats {
    sr: f64,
    bank: SquareBank,
    rng: Rng,
    n_scale: f64,
    pub open: HatChain,
    pub closed: HatChain,
    open_decay: f64,
    closed_decay: f64,
    choked: bool,
    choke_mul: f64,
}

impl Hats {
    pub fn new(sample_rate: f64) -> Self {
        let mut hats = Self {
            sr: sample_rate,
            bank: SquareBank::new(sample_rate, &FREQS),
            rng: Rng::new(SEED),
            n_scale: noise_scale(sample_rate),
            open: HatChain::new(sample_rate, 8000.0, 0.9),
            closed: HatChain::new(sample_rate, 9500.0, 1.1),
            open_decay: 0.5,
            closed_decay: 0.5,
            choked: false,
            choke_mul: t60_mul(0.025, sample_rate),
        };
        hats.apply_open_decay();
        hats.apply_closed_decay();
        hats
    }

    #[inline]
    pub fn active(&self) -> bool {
        self.open.active || self.closed.active
    }

    pub fn set_param(&mut self, closed: bool, name: &str, value: f64) {
        let v = knob(value);
        if name == "level" {
            let chain = if closed { &mut self.closed } else { &mut self.open };
            chain.out.set_level(v);
        } else if name == "decay" {
            if closed {
                self.closed_decay = v;
                self.apply_closed_decay();
            } else {
                self.open_decay = v;
                self.apply_open_decay();
            }
        }
    }

    fn apply_open_decay(&mut self) {
        // A choked open hat keeps its fast fade whatever the knob does.
        if !self.choked {
            self.open.mul = t60_mul(exp_map(self.open_decay, 0.25, 1.6), self.sr);
        }
    }

    fn apply_closed_decay(&mut self) {
        self.closed.mul = t60_mul(exp_map(self.closed_decay, 0.03, 0.2), self.sr);
    }

    fn wake(&mut self) {
        if !self.active() {
            self.bank.restart();
        }
    }

    pub fn trigger_open(&mut self, accent: bool, amount: f64) {
        if !self.open.active && self.open.out.muted() {
            return;
        }
        self.wake();
        self.choked = false;
        self.apply_open_decay();
        self.open.begin(accent, amount);
    }

    pub fn trigger_closed(&mut self, accent: bool, amount: f64) {
        // The choke applies even when the closed hat itself is muted.
        if self.open.active {
            self.choked = true;
            self.open.mul = self.choke_mul;
        }
        if !self.closed.active && self.closed.out.muted() {
            return;
        }
        self.wake();
        self.closed.begin(accent, amount);
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let ns = self.n_scale;
        for o in &mut out[from..to] {
            let src = self.bank.tick() * (0.8 / 6.0) + self.rng.noise() * ns * 0.45;
            let mut y = 0.0;
            if self.open.active {
                y += self.open.tick(src, NORM_OPEN);
            }
            if self.closed.active {
                y += self.closed.tick(src, NORM_CLOSED);
            }
            *o = (*o as f64 + y) as f32;
            if !self.open.active && !self.closed.active {
                break;
            }
        }
    }

    pub fn reset(&mut self) {
        self.open.stop();
        self.closed.stop();
        self.open.out.reset();
        self.closed.out.reset();
        self.choked = false;
        self.apply_open_decay();
        self.rng.seed(SEED);
        self.bank.restart();
    }
}
