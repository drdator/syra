//! cp: hand clap. White noise through a band-pass at 1 kHz (Q 2.2), gated by four fast
//! sawtooth-shaped bursts 10 ms apart (each jumps up and decays with a 2.6 ms time constant), and
//! a separate, wider band-passed noise tail (1.1 kHz, Q 1.4) that starts with the last burst and
//! decays with a 65 ms time constant: the "room" of the clap.
//!
//! Knobs (0..1):
//!  - tone (latched at trigger): moves both band-passes together, from an octave and a half down
//!    (350 Hz) to an octave and a half up (2.8 kHz); where they have always been at 0.5. The level
//!    follows the band's width, so a low clap is as loud as a high one.
//!  - decay (immediate): the tail's time constant, from 7 ms to 170 ms (-60 dB in 50 ms to
//!    1.2 s); 65 ms at 0.7, the knob's default. The bursts stay as they are.

use super::dsp::{decay_ratio, noise_scale, tau_coef, Svf, Voice, VoiceBase, ENV_OFF};
use crate::math;
use crate::util::Rng;

pub const CLAP_HZ: f64 = 1000.0;
const CLAP_Q: f64 = 2.2;
const TAIL_HZ: f64 = 1100.0;
const TAIL_Q: f64 = 1.4;
/// Highest band-pass frequency over lowest, across the tone knob: three octaves.
const TONE_SPAN: f64 = 8.0;
/// Where the tone knob leaves the frequencies alone (the exponent below is 0).
const TONE_CENTRE: f64 = 0.5;
const BURSTS: u32 = 4;
const BURST_GAP_S: f64 = 0.01;
const GAIN: f64 = 1.42;
const TAIL_LEVEL: f64 = 0.55;
/// The tail's time constant at the decay knob's default, in seconds.
const TAIL_TAU_S: f64 = 0.065;
/// The decay knob's default: exactly `TAIL_TAU_S` there (the exponent below is 0).
const DECAY_DEFAULT: f64 = 0.7;
/// Longest tail over shortest.
const DECAY_SPAN: f64 = 24.0;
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
    tone: f64,
}

impl Clap {
    pub fn new(sr: f64) -> Self {
        Self {
            base: VoiceBase::new(sr),
            rng: Rng::new(SEED),
            bp: Svf::new(CLAP_HZ, CLAP_Q, sr),
            tail_bp: Svf::new(TAIL_HZ, TAIL_Q, sr),
            gap: math::round_js(BURST_GAP_S * sr) as u32,
            n: 0,
            bursts: 0,
            eb: 0.0,
            et: 0.0,
            eb_k: tau_coef(0.0026, sr),
            et_k: tau_coef(TAIL_TAU_S, sr),
            amp: 0.0,
            n_scale: noise_scale(sr),
            tone: TONE_CENTRE,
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

    fn set_param(&mut self, name: &str, v: f64) {
        if name == "tone" {
            self.tone = v;
        } else if name == "decay" {
            let tau = TAIL_TAU_S * decay_ratio(v, DECAY_DEFAULT, DECAY_SPAN);
            self.et_k = tau_coef(tau, self.base.sr);
        }
    }

    fn start(&mut self) {
        // How far the tone knob moves the band-passes: 1 at its centre.
        let shift = math::pow(TONE_SPAN, self.tone - TONE_CENTRE);
        self.bp.set(CLAP_HZ * shift, CLAP_Q, self.base.sr);
        self.tail_bp.set(TAIL_HZ * shift, TAIL_Q, self.base.sr);
        self.bp.clear();
        self.tail_bp.clear();
        self.n = 0;
        self.bursts = 0;
        self.eb = 0.0;
        self.et = 0.0;
        // A band-pass of a given Q lets through noise power in proportion to its frequency.
        self.amp = GAIN * self.base.acc_gain * self.n_scale / shift.sqrt();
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
