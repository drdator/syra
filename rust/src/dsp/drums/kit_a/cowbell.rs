//! Port of `src/dsp/drums/kitA/Cowbell.ts`.
//!
//! cb: two band-limited square oscillators (540 Hz and 800 Hz) summed through a band-pass
//! (1 kHz, Q 0.9), with a two-stage decay: a sharp strike (8 ms time constant) on top of a
//! longer ring (110 ms time constant).

use super::dsp::{tau_coef, Square, Svf, Voice, VoiceBase, ENV_OFF};

pub const COWBELL_LOW_HZ: f64 = 540.0;
pub const COWBELL_HIGH_HZ: f64 = 800.0;
const GAIN: f64 = 0.65;
const STRIKE: f64 = 0.6;

pub struct Cowbell {
    base: VoiceBase,
    o1: Square,
    o2: Square,
    bp: Svf,
    e1: f64,
    e2: f64,
    e1_k: f64,
    e2_k: f64,
    amp: f64,
}

impl Cowbell {
    pub fn new(sr: f64) -> Self {
        Self {
            base: VoiceBase::new(sr),
            o1: Square::new(COWBELL_LOW_HZ, sr),
            o2: Square::new(COWBELL_HIGH_HZ, sr),
            bp: Svf::new(1000.0, 0.9, sr),
            e1: 0.0,
            e2: 0.0,
            e1_k: tau_coef(0.008, sr),
            e2_k: tau_coef(0.11, sr),
            amp: 0.0,
        }
    }

    /// ADD this voice into out[from..to).
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let bp = &mut self.bp;
        for i in from..to {
            bp.tick(0.5 * (self.o1.tick() + self.o2.tick()));
            let s = bp.bp * (self.e1 + self.e2) * self.amp;
            self.e1 *= self.e1_k;
            self.e2 *= self.e2_k;
            out[i] = (out[i] as f64 + self.base.post(s)) as f32;
            if self.e2 < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for Cowbell {
    fn base(&self) -> &VoiceBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut VoiceBase {
        &mut self.base
    }

    fn set_param(&mut self, _name: &str, _v: f64) {}

    fn start(&mut self) {
        self.bp.clear();
        self.o1.reset(0.0);
        self.o2.reset(0.0);
        self.e1 = STRIKE;
        self.e2 = 1.0 - STRIKE;
        self.amp = GAIN * self.base.acc_gain;
    }

    fn clear(&mut self) {
        self.bp.clear();
        self.e1 = 0.0;
        self.e2 = 0.0;
    }
}
