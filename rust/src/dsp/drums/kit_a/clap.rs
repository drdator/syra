//! Port of `src/dsp/drums/kitA/Clap.ts`.
//!
//! cp: hand clap. White noise through a band-pass at 1 kHz (Q 2.2), gated by four fast
//! sawtooth-shaped bursts 10 ms apart (each jumps up and decays with a 2.6 ms time constant), and
//! a separate, wider band-passed noise tail (1.1 kHz, Q 1.4) that starts with the last burst and
//! decays with a 65 ms time constant: the "room" of the clap.

use super::dsp::{noise_scale, tau_coef, Svf, Voice, VoiceBase, ENV_OFF};
use crate::math;
use crate::util::Rng;

pub const CLAP_HZ: f64 = 1000.0;
const BURSTS: u32 = 4;
const BURST_GAP_S: f64 = 0.01;
const GAIN: f64 = 1.42;
const TAIL_LEVEL: f64 = 0.55;
const SEED: u32 = 0xc1a9;

pub struct Clap {
    base: VoiceBase,
    rng: Rng,
    bp: Svf,
    tail_bp: Svf,
    gap: u32,
    n: u32,
    bursts: u32,
    eb: f64,
    et: f64,
    eb_k: f64,
    et_k: f64,
    amp: f64,
    n_scale: f64,
}

impl Clap {
    pub fn new(sr: f64) -> Self {
        Self {
            base: VoiceBase::new(sr),
            rng: Rng::new(SEED),
            bp: Svf::new(CLAP_HZ, 2.2, sr),
            tail_bp: Svf::new(1100.0, 1.4, sr),
            gap: math::round_js(BURST_GAP_S * sr) as u32,
            n: 0,
            bursts: 0,
            eb: 0.0,
            et: 0.0,
            eb_k: tau_coef(0.0026, sr),
            et_k: tau_coef(0.065, sr),
            amp: 0.0,
            n_scale: noise_scale(sr),
        }
    }

    /// ADD this voice into out[from..to).
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let bp = &mut self.bp;
        let tbp = &mut self.tail_bp;
        for i in from..to {
            if self.bursts < BURSTS && self.n == self.bursts * self.gap {
                self.eb = 1.0;
                self.bursts += 1;
                if self.bursts == BURSTS {
                    self.et = TAIL_LEVEL;
                }
            }
            self.n += 1;
            let x = self.rng.noise();
            bp.tick(x);
            tbp.tick(x);
            let s = (bp.bp * self.eb + tbp.bp * self.et) * self.amp;
            self.eb *= self.eb_k;
            self.et *= self.et_k;
            out[i] = (out[i] as f64 + self.base.post(s)) as f32;
            if self.bursts == BURSTS && self.et < ENV_OFF && self.eb < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for Clap {
    fn base(&self) -> &VoiceBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut VoiceBase {
        &mut self.base
    }

    fn set_param(&mut self, _name: &str, _v: f64) {}

    fn start(&mut self) {
        self.bp.clear();
        self.tail_bp.clear();
        self.n = 0;
        self.bursts = 0;
        self.eb = 0.0;
        self.et = 0.0;
        self.amp = GAIN * self.base.acc_gain * self.n_scale;
    }

    fn clear(&mut self) {
        self.rng.seed(SEED);
        self.bp.clear();
        self.tail_bp.clear();
        self.eb = 0.0;
        self.et = 0.0;
        self.bursts = BURSTS;
    }
}
