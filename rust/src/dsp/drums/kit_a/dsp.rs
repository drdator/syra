//! Small DSP building blocks used only by Kit A: filters, a band-limited square oscillator,
//! envelope coefficient helpers and the shared voice base (level smoothing, de-click, accent,
//! idle detection).

use std::f64::consts::PI;

use crate::math;
use crate::util::clamp01;

/// An envelope below this (about -80 dB relative to the hit's start) ends the voice.
pub const ENV_OFF: f64 = 1e-4;

const LN_1000: f64 = 6.907755278982137;

/// Per-sample multiplier for an exponential decay with time constant `tau` seconds.
pub fn tau_coef(tau: f64, sr: f64) -> f64 {
    math::exp(-1.0 / (tau * sr))
}

/// Per-sample multiplier for an exponential decay that falls 60 dB in `t60` seconds.
pub fn t60_coef(t60: f64, sr: f64) -> f64 {
    math::exp(-LN_1000 / (t60 * sr))
}

/// A tune knob as a frequency ratio: half an octave down at 0, half an octave up at 1, and exactly
/// 1 at the centre, where the voice is at the pitch it had before it had the knob.
pub fn tune_ratio(tune: f64) -> f64 {
    math::pow(2.0, tune - 0.5)
}

/// A decay knob as a multiplier on a voice's own decay time: `span` from one end of the knob to
/// the other, and exactly 1 at `default`, where the voice decays as it did before it had the knob.
pub fn decay_ratio(decay: f64, default: f64, span: f64) -> f64 {
    math::pow(span, decay - default)
}

/// One-pole low-pass coefficient for a cutoff in Hz (y += a * (x - y)).
pub fn one_pole_coef(fc: f64, sr: f64) -> f64 {
    1.0 - math::exp((-2.0 * PI * math::min_js(fc, 0.45 * sr)) / sr)
}

/// Level knob taper: square law normalized so the default knob position (0.8) is unity gain.
/// 0 -> silence, 0.5 -> -8 dB, 0.25 -> -20 dB, 1.0 -> +3.9 dB.
pub fn level_taper(v: f64) -> f64 {
    let x = clamp01(v) / 0.8;
    x * x
}

/// Gain that keeps white-noise-based sounds at the same loudness at every sample rate
/// (white noise of fixed amplitude spreads its power over 0..sr/2, so the power that lands in a
/// fixed band shrinks as the sample rate grows). Normalized to 48 kHz.
pub fn noise_scale(sr: f64) -> f64 {
    (sr / 48000.0).sqrt()
}

/// Zero-delay-feedback state variable filter (trapezoidal integration). After `tick` the
/// low-pass, band-pass (unity gain at the center) and high-pass outputs are in lp / bp / hp.
#[derive(Clone, Debug)]
pub struct Svf {
    pub lp: f64,
    pub bp: f64,
    pub hp: f64,
    k: f64,
    a1: f64,
    a2: f64,
    a3: f64,
    s1: f64,
    s2: f64,
}

impl Svf {
    pub fn new(fc: f64, q: f64, sr: f64) -> Self {
        let mut f = Self { lp: 0.0, bp: 0.0, hp: 0.0, k: 1.0, a1: 0.0, a2: 0.0, a3: 0.0, s1: 0.0, s2: 0.0 };
        f.set(fc, q, sr);
        f
    }

    pub fn set(&mut self, fc: f64, q: f64, sr: f64) {
        let g = math::tan((PI * math::min_js(fc, 0.45 * sr)) / sr);
        let k = 1.0 / q;
        self.k = k;
        self.a1 = 1.0 / (1.0 + g * (g + k));
        self.a2 = g * self.a1;
        self.a3 = g * self.a2;
    }

    #[inline(always)]
    pub fn tick(&mut self, x: f64) {
        let v3 = x - self.s2;
        let v1 = self.a1 * self.s1 + self.a2 * v3;
        let v2 = self.s2 + self.a2 * self.s1 + self.a3 * v3;
        self.s1 = 2.0 * v1 - self.s1;
        self.s2 = 2.0 * v2 - self.s2;
        self.lp = v2;
        self.bp = self.k * v1;
        self.hp = x - self.k * v1 - v2;
    }

    pub fn clear(&mut self) {
        self.s1 = 0.0;
        self.s2 = 0.0;
        self.lp = 0.0;
        self.bp = 0.0;
        self.hp = 0.0;
    }
}

/// PolyBLEP residual for a unit step at phase 0 (t = phase in [0,1), dt = increment).
#[inline(always)]
fn blep(mut t: f64, dt: f64) -> f64 {
    if t < dt {
        t /= dt;
        return t + t - t * t - 1.0;
    }
    if t > 1.0 - dt {
        t = (t - 1.0) / dt;
        return t * t + t + t + 1.0;
    }
    0.0
}

/// Band-limited (PolyBLEP) square wave, +-1, 50 % duty. Starts at +1.
#[derive(Clone, Debug)]
pub struct Square {
    phase: f64,
    dt: f64,
}

impl Square {
    pub fn new(freq: f64, sr: f64) -> Self {
        Self { phase: 0.0, dt: freq / sr }
    }

    pub fn reset(&mut self, phase: f64) {
        self.phase = phase;
    }

    pub fn set_freq(&mut self, freq: f64, sr: f64) {
        self.dt = freq / sr;
    }

    #[inline(always)]
    pub fn tick(&mut self) -> f64 {
        let p = self.phase;
        let dt = self.dt;
        let mut v = if p < 0.5 { 1.0 } else { -1.0 };
        v += blep(p, dt);
        let mut p2 = p + 0.5;
        if p2 >= 1.0 {
            p2 -= 1.0;
        }
        v -= blep(p2, dt);
        let n = p + dt;
        self.phase = if n >= 1.0 { n - 1.0 } else { n };
        v
    }
}

/// Shared state of every Kit A voice (each voice holds one, and implements [`Voice`] on top).
///
///  - level: tapered (see [`level_taper`]), applied immediately with a 5 ms linear ramp while the
///    voice sounds; snapped at trigger time while it is idle.
///  - accent: latched at trigger. `acc` is the kit accent amount for accented hits, 0 otherwise;
///    `acc_gain` = 1 + 0.5 * acc (so at accent amount 1 an accented hit is +3.5 dB).
///  - de-click: every trigger restarts the voice from rest (oscillator phases, envelopes and the
///    voice's own filters), so a retrigger sounds exactly like a fresh hit. Cutting the old hit
///    would jump, so the last output sample is held as an offset that ramps linearly to zero over
///    2 ms: the waveform stays continuous. (Shared metal stages cannot be reset while another metal
///    voice uses them; see `metal.rs`.)
///  - idle: voices call `stop()` once their envelopes are below [`ENV_OFF`]; render then costs
///    nothing and the voice contributes exact zeros.
///
/// All state changes happen per sample, so rendering in any chunk sizes is bit-identical.
#[derive(Clone, Debug)]
pub struct VoiceBase {
    pub active: bool,
    pub sr: f64,
    pub acc: f64,
    pub acc_gain: f64,
    lvl: f64,
    lvl_t: f64,
    lvl_step: f64,
    lvl_n: u32,
    lvl_len: u32,
    dcl: f64,
    dcl_step: f64,
    dcl_n: u32,
    dcl_len: u32,
    last: f64,
}

impl VoiceBase {
    pub fn new(sr: f64) -> Self {
        let lvl = level_taper(0.8);
        Self {
            active: false,
            sr,
            acc: 0.0,
            acc_gain: 1.0,
            lvl,
            lvl_t: lvl,
            lvl_step: 0.0,
            lvl_n: 0,
            lvl_len: math::max_js(1.0, math::round_js(0.005 * sr)) as u32,
            dcl: 0.0,
            dcl_step: 0.0,
            dcl_n: 0,
            dcl_len: math::max_js(1.0, math::round_js(0.002 * sr)) as u32,
            last: 0.0,
        }
    }

    pub fn set_level(&mut self, v: f64) {
        self.lvl_t = level_taper(v);
        if !self.active {
            self.lvl = self.lvl_t;
            self.lvl_n = 0;
        } else {
            self.lvl_n = self.lvl_len;
            self.lvl_step = (self.lvl_t - self.lvl) / self.lvl_len as f64;
        }
    }

    /// Apply level, de-click offset; returns the output sample. Call exactly once per sample.
    #[inline(always)]
    pub fn post(&mut self, s: f64) -> f64 {
        let mut y = s * self.lvl;
        if self.lvl_n > 0 {
            self.lvl_n -= 1;
            if self.lvl_n == 0 {
                self.lvl = self.lvl_t;
            } else {
                self.lvl += self.lvl_step;
            }
        }
        if self.dcl_n > 0 {
            y += self.dcl;
            self.dcl_n -= 1;
            if self.dcl_n == 0 {
                self.dcl = 0.0;
            } else {
                self.dcl -= self.dcl_step;
            }
        }
        self.last = y;
        y
    }

    /// True when the de-click ramp has finished (the voice may stop).
    #[inline(always)]
    pub fn settled(&self) -> bool {
        self.dcl_n == 0
    }

    pub fn stop(&mut self) {
        self.active = false;
        self.last = 0.0;
        self.lvl = self.lvl_t;
        self.lvl_n = 0;
    }
}

/// What every Kit A voice implements; the shared behavior (see [`VoiceBase`]) is in the provided
/// methods.
///
/// Each voice also has a `render` that ADDs it into out[from..to). It is a method of the voice
/// itself, not of this trait, because the metal voices take the shared metal signal as well.
pub trait Voice {
    fn base(&self) -> &VoiceBase;

    fn base_mut(&mut self) -> &mut VoiceBase;

    /// Non-level knobs; value already clamped to 0..1. Unknown names are ignored.
    fn set_param(&mut self, name: &str, v: f64);

    /// Reset oscillators/envelopes for a new hit and latch trigger-time parameters.
    fn start(&mut self);

    /// Clear voice-specific state (filters etc.).
    fn clear(&mut self);

    #[inline(always)]
    fn active(&self) -> bool {
        self.base().active
    }

    fn set_level(&mut self, v: f64) {
        self.base_mut().set_level(v);
    }

    fn trigger(&mut self, accented: bool, accent_amount: f64) {
        let b = self.base_mut();
        if b.active {
            b.dcl = b.last;
            b.dcl_n = b.dcl_len;
            b.dcl_step = b.last / b.dcl_len as f64;
        } else {
            b.lvl = b.lvl_t;
            b.lvl_n = 0;
            b.dcl = 0.0;
            b.dcl_n = 0;
        }
        b.acc = if accented { accent_amount } else { 0.0 };
        b.acc_gain = 1.0 + 0.5 * b.acc;
        b.active = true;
        self.start();
    }

    fn reset(&mut self) {
        let b = self.base_mut();
        b.active = false;
        b.lvl = b.lvl_t;
        b.lvl_n = 0;
        b.dcl = 0.0;
        b.dcl_n = 0;
        b.last = 0.0;
        self.clear();
    }
}
