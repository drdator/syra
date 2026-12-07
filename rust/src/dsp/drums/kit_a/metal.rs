//! The metallic family (cy, oh, ch) shares one source, as in the classic circuit design:
//! six band-limited square oscillators at inharmonic frequencies, summed. The sum is so dense in
//! partials above a few kHz that, once band-filtered, it reads as metallic noise.
//!
//!  - MetalBank: the six oscillators, summed and low-passed at 15 kHz (2-pole). The low-pass keeps
//!               the spectrum the same at every sample rate: at 96 kHz the squares' harmonics would
//!               otherwise add inaudible 20..40 kHz energy and change the level. The kit runs the
//!               bank only while a metal voice sounds.
//!  - HatPath:   band-pass 8.8 kHz + high-pass 6.2 kHz, shared by oh and ch (each has its own VCA
//!               envelope, so ch can choke oh without touching the signal path).
//!  - CymbalPath: steep high-pass, then a mid band (3..8 kHz body) and a high band (air) for cy.
//!
//! Shared-stage determinism and continuity: all shared stages run together, whenever any metal
//! voice is active, and are reset together when a metal voice is triggered while all three are
//! idle. So their state at every audible sample is independent of how `process` was chunked, and a
//! voice that starts while another metal voice sounds opens its envelope on a filter output that is
//! already settled (filters started from rest on a running input would spike).

use super::dsp::{decay_ratio, t60_coef, tau_coef, Square, Svf, Voice, VoiceBase, ENV_OFF};
use crate::math;
use crate::util::{exp_map, lerp};

pub const METAL_HZ: [f64; 6] = [227.0, 319.0, 371.0, 467.0, 563.0, 811.0];

/// Longest block the shared stages render at once (the kit's internal chunk).
pub const CHUNK_MAX: usize = 128;

pub struct MetalBank {
    osc: [Square; 6],
    lp: Svf,
}

impl MetalBank {
    /// Fixed, different start phases so the six edges never coincide on the first sample.
    const PHASES: [f64; 6] = [0.0, 0.13, 0.29, 0.41, 0.57, 0.83];

    pub fn new(sr: f64) -> Self {
        let mut bank = Self { osc: METAL_HZ.map(|f| Square::new(f, sr)), lp: Svf::new(15000.0, 0.7, sr) };
        bank.reset();
        bank
    }

    pub fn reset(&mut self) {
        for k in 0..6 {
            self.osc[k].reset(Self::PHASES[k]);
        }
        self.lp.clear();
    }

    /// Write n samples to buf[0..n).
    pub fn render(&mut self, buf: &mut [f32], n: usize) {
        let [a, b, c, d, e, f] = &mut self.osc;
        let lp = &mut self.lp;
        for i in 0..n {
            lp.tick((a.tick() + b.tick() + c.tick() + d.tick() + e.tick() + f.tick()) * (1.0 / 6.0));
            buf[i] = lp.lp as f32;
        }
    }
}

pub struct HatPath {
    bp: Svf,
    hp: Svf,
}

impl HatPath {
    pub fn new(sr: f64) -> Self {
        Self { bp: Svf::new(8800.0, 1.0, sr), hp: Svf::new(6200.0, 0.7, sr) }
    }

    pub fn reset(&mut self) {
        self.bp.clear();
        self.hp.clear();
    }

    /// Filter src[0..n) into dst[0..n).
    pub fn render(&mut self, src: &[f32], dst: &mut [f32], n: usize) {
        let bp = &mut self.bp;
        let hp = &mut self.hp;
        for i in 0..n {
            bp.tick(src[i] as f64);
            hp.tick(bp.bp);
            dst[i] = hp.hp as f32;
        }
    }
}

const CY_GAIN: f64 = 3.7;
const CY_HP_HZ: f64 = 3400.0;
const CY_MID_HZ: f64 = 4800.0;
const CY_MID_Q: f64 = 0.9;
const CY_HIGH_HZ: f64 = 8000.0;
/// The mid band is louder than the high band for the same input; this evens them out.
const CY_MID_NORM: f64 = 0.4;
const CY_X0: f64 = 0.2;
const CY_X1: f64 = 0.85;

/// The cymbal's filters, run as a shared stage (like HatPath) whenever the metal bank runs, so their
/// input never jumps: a cymbal hit that starts while the bank is already running for the hats only
/// opens its envelopes on an already-settled signal.
///
/// The squares' fundamentals and low harmonics (227 Hz .. ~2.5 kHz) are discrete steady tones, far
/// louder than the dense upper partials; heard through a gentle filter they read as an organ chord.
/// So the bank first goes through a 4th-order Butterworth high-pass at 3.4 kHz (24 dB/octave:
/// the 300 Hz..1 kHz region ends up ~55 dB below the total), then splits into
///  - mid:  band-pass 4.8 kHz, Q 0.9 (the body, 3..8 kHz)
///  - high: high-pass 8 kHz (the air)
pub struct CymbalPath {
    pub mid: [f32; CHUNK_MAX],
    pub high: [f32; CHUNK_MAX],
    hp1: Svf,
    hp2: Svf,
    bp: Svf,
    hp: Svf,
}

impl CymbalPath {
    pub fn new(sr: f64) -> Self {
        Self {
            mid: [0.0; CHUNK_MAX],
            high: [0.0; CHUNK_MAX],
            hp1: Svf::new(CY_HP_HZ, 0.541, sr),
            hp2: Svf::new(CY_HP_HZ, 1.307, sr),
            bp: Svf::new(CY_MID_HZ, CY_MID_Q, sr),
            hp: Svf::new(CY_HIGH_HZ, 0.7, sr),
        }
    }

    pub fn reset(&mut self) {
        self.hp1.clear();
        self.hp2.clear();
        self.bp.clear();
        self.hp.clear();
    }

    /// Filter src[0..n) into mid[0..n) and high[0..n). n <= CHUNK_MAX.
    pub fn render(&mut self, src: &[f32], n: usize) {
        let hp1 = &mut self.hp1;
        let hp2 = &mut self.hp2;
        let bp = &mut self.bp;
        let hp = &mut self.hp;
        let mid = &mut self.mid;
        let high = &mut self.high;
        for i in 0..n {
            hp1.tick(src[i] as f64);
            hp2.tick(hp1.hp);
            let x = hp2.hp;
            bp.tick(x);
            hp.tick(x);
            mid[i] = bp.bp as f32;
            high[i] = hp.hp as f32;
        }
    }
}

/// cy. Envelopes on the two CymbalPath bands: the mid band rings for the full decay, the high band
/// for 55 % of it plus a short (12 ms) bright strike.
/// Knobs: tone (latched at trigger) crossfades mid -> high with equal power (high-band share 0.2 at
/// tone 0 .. 0.85 at tone 1), with a level correction so the peak stays roughly constant;
/// decay (immediate) sets the mid band T60 from 0.5 s to 3.5 s.
pub struct Cymbal {
    base: VoiceBase,
    tone: f64,
    e_a: f64,
    e_b: f64,
    e_c: f64,
    e_a_k: f64,
    e_b_k: f64,
    e_c_k: f64,
    g_a: f64,
    g_b: f64,
}

impl Cymbal {
    pub fn new(sr: f64) -> Self {
        let mut cy = Self {
            base: VoiceBase::new(sr),
            tone: 0.5,
            e_a: 0.0,
            e_b: 0.0,
            e_c: 0.0,
            e_a_k: 0.0,
            e_b_k: 0.0,
            e_c_k: tau_coef(0.012, sr),
            g_a: 0.0,
            g_b: 0.0,
        };
        cy.set_decay(0.5);
        cy
    }

    fn set_decay(&mut self, v: f64) {
        let t = exp_map(v, 0.5, 3.5);
        self.e_a_k = t60_coef(t, self.base.sr);
        self.e_b_k = t60_coef(0.55 * t, self.base.sr);
    }

    /// ADD this voice into out[from..to). `src_off` is the chunk start; the band signals come from
    /// the shared CymbalPath.
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize, path: &CymbalPath, src_off: usize) {
        let mid = &path.mid;
        let high = &path.high;
        for i in from..to {
            let j = i - src_off;
            let s = mid[j] as f64 * self.e_a * self.g_a + high[j] as f64 * (self.e_b + 0.8 * self.e_c) * self.g_b;
            self.e_a *= self.e_a_k;
            self.e_b *= self.e_b_k;
            self.e_c *= self.e_c_k;
            out[i] = (out[i] as f64 + self.base.post(s)) as f32;
            if self.e_a < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for Cymbal {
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
            self.set_decay(v);
        }
    }

    fn start(&mut self) {
        let amp = CY_GAIN * self.base.acc_gain * cy_tone_comp(self.tone);
        self.e_a = 1.0;
        self.e_b = 1.0;
        self.e_c = 1.0;
        let x = lerp(CY_X0, CY_X1, self.tone);
        self.g_a = (1.0 - x).sqrt() * CY_MID_NORM * amp;
        self.g_b = x.sqrt() * amp;
    }

    fn clear(&mut self) {
        self.e_a = 0.0;
        self.e_b = 0.0;
        self.e_c = 0.0;
    }
}

/// Level correction over the tone knob. The high band is spikier than the mid band, so the peak
/// of an uncorrected hit grows about linearly with tone (measured: 0.331 + 0.395 * tone, i.e.
/// 7 dB from tone 0 to 1) while its RMS grows only ~3 dB. Correcting 85 % of the peak change (in dB)
/// keeps the peak within ~1.5 dB of the default and the RMS within ~3.5 dB.
fn cy_tone_comp(tone: f64) -> f64 {
    math::pow((0.331 + 0.395 * 0.5) / (0.331 + 0.395 * tone), 0.85)
}

const OH_GAIN: f64 = 3.37;
const CH_GAIN: f64 = 5.55;
/// The closed hat's T60 at its decay knob's default, in seconds.
const CH_T60_S: f64 = 0.06;
/// The closed hat's decay knob's default: exactly `CH_T60_S` there.
const CH_DECAY_DEFAULT: f64 = 0.4;
/// The closed hat's longest decay over its shortest.
const CH_DECAY_SPAN: f64 = 10.0;

/// oh. decay (immediate) sets T60 from 0.15 s to 1.1 s. `choke()` (called when ch is triggered)
/// switches the envelope to a 4 ms time constant: a fast fade with no discontinuity.
pub struct OpenHat {
    base: VoiceBase,
    env: f64,
    env_k: f64,
    choke_k: f64,
    choked: bool,
    amp: f64,
}

impl OpenHat {
    pub fn new(sr: f64) -> Self {
        let mut oh = Self {
            base: VoiceBase::new(sr),
            env: 0.0,
            env_k: 0.0,
            choke_k: tau_coef(0.004, sr),
            choked: false,
            amp: 0.0,
        };
        oh.set_decay(0.5);
        oh
    }

    fn set_decay(&mut self, v: f64) {
        self.env_k = t60_coef(exp_map(v, 0.15, 1.1), self.base.sr);
    }

    pub fn choke(&mut self) {
        if self.base.active {
            self.choked = true;
        }
    }

    /// ADD this voice into out[from..to). `src` is the shared hat signal, `src_off` the chunk start.
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize, src: &[f32], src_off: usize) {
        let k = if self.choked { self.choke_k } else { self.env_k };
        for i in from..to {
            out[i] = (out[i] as f64 + self.base.post(src[i - src_off] as f64 * self.env * self.amp)) as f32;
            self.env *= k;
            if self.env < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for OpenHat {
    fn base(&self) -> &VoiceBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut VoiceBase {
        &mut self.base
    }

    fn set_param(&mut self, name: &str, v: f64) {
        if name == "decay" {
            self.set_decay(v);
        }
    }

    fn start(&mut self) {
        self.env = 1.0;
        self.choked = false;
        self.amp = OH_GAIN * self.base.acc_gain;
    }

    fn clear(&mut self) {
        self.env = 0.0;
        self.choked = false;
    }
}

/// ch: the hat path with a short envelope. decay (immediate) sets its T60 from 24 ms to 240 ms;
/// 60 ms at 0.4, the knob's default.
pub struct ClosedHat {
    base: VoiceBase,
    env: f64,
    env_k: f64,
    amp: f64,
}

impl ClosedHat {
    pub fn new(sr: f64) -> Self {
        Self { base: VoiceBase::new(sr), env: 0.0, env_k: t60_coef(CH_T60_S, sr), amp: 0.0 }
    }

    /// ADD this voice into out[from..to). `src` is the shared hat signal, `src_off` the chunk start.
    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize, src: &[f32], src_off: usize) {
        for i in from..to {
            out[i] = (out[i] as f64 + self.base.post(src[i - src_off] as f64 * self.env * self.amp)) as f32;
            self.env *= self.env_k;
            if self.env < ENV_OFF && self.base.settled() {
                self.base.stop();
                return;
            }
        }
    }
}

impl Voice for ClosedHat {
    fn base(&self) -> &VoiceBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut VoiceBase {
        &mut self.base
    }

    fn set_param(&mut self, name: &str, v: f64) {
        if name == "decay" {
            self.env_k = t60_coef(CH_T60_S * decay_ratio(v, CH_DECAY_DEFAULT, CH_DECAY_SPAN), self.base.sr);
        }
    }

    fn start(&mut self) {
        self.env = 1.0;
        self.amp = CH_GAIN * self.base.acc_gain;
    }

    fn clear(&mut self) {
        self.env = 0.0;
    }
}
