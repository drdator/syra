//! Kit B crash and ride.
//!
//! Both are built from a bank of six PolyBLEP squares, a band-pass, a 6-bit quantiser and a
//! high-pass, like the hats, but tuned and enveloped differently:
//!
//! Crash: a dense wash. Three ring-modulated square pairs (sum and difference tones everywhere)
//! plus the plain squares and plenty of noise, a wide band-pass (6.5 kHz, Q 0.6), and a two-part
//! envelope: a bright 300 ms splash on top of a long wash (-60 dB in about 2.4 s).
//!
//! Ride: more tonal and "pingy". Plain squares at a narrower, higher set, a more resonant
//! band-pass (4.6 kHz, Q 2.2), little noise, plus three bell partials (damped sines around
//! 2.5..5.6 kHz) that give the stick ping, and a long envelope (about 3 s).
//!
//! Knobs:
//!  - tune (next trigger): scales every oscillator, filter and partial frequency by 0.8..1.25
//!    (-3.9..+3.9 semitones), and shortens the wash a little as it goes up.
//!  - decay (immediate): the length of the wash (and of the ride's bell partials), from an eighth
//!    of its own time to twice it: crash -60 dB in 0.3..4.8 s, ride 0.4..6 s. Its own time at 0.75,
//!    the knob's default. The splash at the onset stays as it is.
//!  - level (immediate, smoothed).
//!
//! Accent: louder via the kit accent gain only.

use super::dsp::{
    accent_gain, crush, knob, noise_scale, soft_clip, t60_mul, DampedSine, OutStage, SquareBank, Svf, ENV_FLOOR,
};
use crate::math;
use crate::util::{exp_map, Rng};

const CRUSH_STEPS: f64 = 32.0;
/// The decay knobs' default: the wash has its own length there (the exponent below is 0).
const DECAY_DEFAULT: f64 = 0.75;
/// Longest wash over shortest.
const DECAY_SPAN: f64 = 16.0;

/// A decay knob as a multiplier on the length of the wash.
fn decay_scale(decay: f64) -> f64 {
    math::pow(DECAY_SPAN, decay - DECAY_DEFAULT)
}

const CRASH_FREQS: [f64; 6] = [227.0, 341.0, 479.0, 593.0, 827.0, 1151.0];
const CRASH_SEED: u32 = 0x0c7a5008;
const CRASH_NORM: f64 = 0.66;
const CRASH_PRE: f64 = 2.4;
const CRASH_DRIVE: f64 = 1.6;
/// The wash's -60 dB time at the centre of the tune knob and the default of the decay knob.
const CRASH_WASH_S: f64 = 2.4;

pub struct Crash {
    pub active: bool,
    pub out: OutStage,

    tune: f64,
    /// The decay knob as a multiplier on the wash's length.
    decay: f64,
    /// The wash's length for the hit that sounds, before the decay knob: the tune knob shortens it.
    wash: f64,
    sr: f64,
    bank: SquareBank,
    rng: Rng,
    n_scale: f64,
    bp: Svf,
    hp: Svf,
    fast_mul: f64,
    slow_mul: f64,
    fast: f64,
    slow: f64,
}

impl Crash {
    pub fn new(sample_rate: f64) -> Self {
        let mut hp = Svf::new(sample_rate);
        hp.set(3500.0, 0.707);
        Self {
            active: false,
            out: OutStage::new(sample_rate),
            tune: 0.5,
            decay: 1.0,
            wash: CRASH_WASH_S,
            sr: sample_rate,
            bank: SquareBank::new(sample_rate, &CRASH_FREQS),
            rng: Rng::new(CRASH_SEED),
            n_scale: noise_scale(sample_rate),
            bp: Svf::new(sample_rate),
            hp,
            fast_mul: t60_mul(0.3, sample_rate),
            slow_mul: 1.0,
            fast: 0.0,
            slow: 0.0,
        }
    }

    pub fn set_param(&mut self, name: &str, value: f64) {
        let v = knob(value);
        if name == "level" {
            self.out.set_level(v);
        } else if name == "tune" {
            self.tune = v;
        } else if name == "decay" {
            self.decay = decay_scale(v);
            self.slow_mul = t60_mul(self.wash * self.decay, self.sr);
        }
    }

    pub fn trigger(&mut self, accent: bool, accent_amount: f64) {
        if !self.active && self.out.muted() {
            return;
        }
        self.out.begin(self.active, accent_gain(accent, accent_amount));
        let r = exp_map(self.tune, 0.8, 1.25);
        self.bank.set_ratio(r);
        self.bank.restart();
        self.bp.set(6500.0 * r, 0.6);
        self.bp.clear();
        self.hp.clear();
        self.wash = CRASH_WASH_S / r.sqrt();
        self.slow_mul = t60_mul(self.wash * self.decay, self.sr);
        self.fast = 0.6;
        self.slow = 0.4;
        self.active = true;
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let ns = self.n_scale;
        for o in &mut out[from..to] {
            let sum = self.bank.tick();
            let v = &self.bank.v;
            let ring = v[0] * v[3] + v[1] * v[4] + v[2] * v[5];
            let src = ring * 0.2 + sum * 0.07 + self.rng.noise() * ns * 0.55;
            self.bp.tick(src);
            self.hp.tick(crush(self.bp.bp * CRASH_PRE, CRUSH_STEPS));
            let env = self.fast + self.slow;
            self.fast = if self.fast > ENV_FLOOR { self.fast * self.fast_mul } else { 0.0 };
            self.slow *= self.slow_mul;
            *o = (*o as f64 + self.out.out(soft_clip(self.hp.hp * CRASH_DRIVE) * env * CRASH_NORM)) as f32;
            if self.slow < ENV_FLOOR && !self.out.busy() {
                self.stop();
                break;
            }
        }
    }

    fn stop(&mut self) {
        self.active = false;
        self.fast = 0.0;
        self.slow = 0.0;
        self.out.stop();
    }

    pub fn reset(&mut self) {
        self.stop();
        self.out.reset();
        self.rng.seed(CRASH_SEED);
        self.bp.clear();
        self.hp.clear();
    }
}

struct Partial {
    hz: f64,
    t60: f64,
    amp: f64,
}

const RIDE_FREQS: [f64; 6] = [389.0, 512.0, 653.0, 761.0, 947.0, 1231.0];
const RIDE_PINGS: [Partial; 3] = [
    Partial { hz: 2530.0, t60: 1.1, amp: 0.12 },
    Partial { hz: 3790.0, t60: 0.8, amp: 0.1 },
    Partial { hz: 5610.0, t60: 0.5, amp: 0.07 },
];
const RIDE_SEED: u32 = 0x41de0009;
const RIDE_NORM: f64 = 0.68;
const RIDE_PRE: f64 = 2.0;
const RIDE_DRIVE: f64 = 1.2;
/// The wash's -60 dB time at the centre of the tune knob and the default of the decay knob.
const RIDE_WASH_S: f64 = 3.0;

pub struct Ride {
    pub active: bool,
    pub out: OutStage,

    tune: f64,
    /// The decay knob as a multiplier on the wash's length.
    decay: f64,
    /// The wash's length for the hit that sounds, before the decay knob: the tune knob shortens it.
    wash: f64,
    sr: f64,
    bank: SquareBank,
    rng: Rng,
    n_scale: f64,
    bp: Svf,
    hp: Svf,
    ping0: DampedSine,
    ping1: DampedSine,
    ping2: DampedSine,
    fast_mul: f64,
    slow_mul: f64,
    fast: f64,
    slow: f64,
}

impl Ride {
    pub fn new(sample_rate: f64) -> Self {
        let mut hp = Svf::new(sample_rate);
        hp.set(2500.0, 0.707);
        Self {
            active: false,
            out: OutStage::new(sample_rate),
            tune: 0.5,
            decay: 1.0,
            wash: RIDE_WASH_S,
            sr: sample_rate,
            bank: SquareBank::new(sample_rate, &RIDE_FREQS),
            rng: Rng::new(RIDE_SEED),
            n_scale: noise_scale(sample_rate),
            bp: Svf::new(sample_rate),
            hp,
            ping0: DampedSine::new(sample_rate),
            ping1: DampedSine::new(sample_rate),
            ping2: DampedSine::new(sample_rate),
            fast_mul: t60_mul(0.15, sample_rate),
            slow_mul: 1.0,
            fast: 0.0,
            slow: 0.0,
        }
    }

    pub fn set_param(&mut self, name: &str, value: f64) {
        let v = knob(value);
        if name == "level" {
            self.out.set_level(v);
        } else if name == "tune" {
            self.tune = v;
        } else if name == "decay" {
            self.decay = decay_scale(v);
            self.slow_mul = t60_mul(self.wash * self.decay, self.sr);
            // The bell partials ring on their own: they follow, or they would outlast a short wash.
            self.ping0.set_t60(RIDE_PINGS[0].t60 * self.decay);
            self.ping1.set_t60(RIDE_PINGS[1].t60 * self.decay);
            self.ping2.set_t60(RIDE_PINGS[2].t60 * self.decay);
        }
    }

    pub fn trigger(&mut self, accent: bool, accent_amount: f64) {
        if !self.active && self.out.muted() {
            return;
        }
        self.out.begin(self.active, accent_gain(accent, accent_amount));
        let r = exp_map(self.tune, 0.8, 1.25);
        self.bank.set_ratio(r);
        self.bank.restart();
        self.bp.set(4600.0 * r, 2.2);
        self.bp.clear();
        self.hp.clear();
        self.ping0.start(RIDE_PINGS[0].hz * r, RIDE_PINGS[0].t60 * self.decay, RIDE_PINGS[0].amp, 0.0);
        self.ping1.start(RIDE_PINGS[1].hz * r, RIDE_PINGS[1].t60 * self.decay, RIDE_PINGS[1].amp, 0.0);
        self.ping2.start(RIDE_PINGS[2].hz * r, RIDE_PINGS[2].t60 * self.decay, RIDE_PINGS[2].amp, 0.0);
        self.wash = RIDE_WASH_S / r.sqrt();
        self.slow_mul = t60_mul(self.wash * self.decay, self.sr);
        self.fast = 0.45;
        self.slow = 0.55;
        self.active = true;
    }

    pub fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let ns = self.n_scale;
        for o in &mut out[from..to] {
            let src = self.bank.tick() * (1.0 / 6.0) + self.rng.noise() * ns * 0.12;
            self.bp.tick(src);
            self.hp.tick(crush(self.bp.bp * RIDE_PRE, CRUSH_STEPS));
            let env = self.fast + self.slow;
            self.fast = if self.fast > ENV_FLOOR { self.fast * self.fast_mul } else { 0.0 };
            self.slow *= self.slow_mul;
            let ping = self.ping0.tick() + self.ping1.tick() + self.ping2.tick();
            *o = (*o as f64 + self.out.out((soft_clip(self.hp.hp * RIDE_DRIVE) * env + ping) * RIDE_NORM)) as f32;
            if self.slow < ENV_FLOOR && !self.out.busy() {
                self.stop();
                break;
            }
        }
    }

    fn stop(&mut self) {
        self.active = false;
        self.fast = 0.0;
        self.slow = 0.0;
        self.ping0.stop();
        self.ping1.stop();
        self.ping2.stop();
        self.out.stop();
    }

    pub fn reset(&mut self) {
        self.stop();
        self.out.reset();
        self.rng.seed(RIDE_SEED);
        self.bp.clear();
        self.hp.clear();
    }
}
