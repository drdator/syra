//! Kit B clap.
//!
//! White noise through a band-pass centred at 1.6 kHz (Q 1.6) mixed with a little high-passed
//! "air" above 4 kHz, shaped by an envelope of four fast bursts (at 0, 7, 14.5 and 23 ms, each
//! decaying with a 2.5 ms time constant) followed by a short tail (-60 dB in 220 ms) that starts
//! with the last burst. The envelope passes through a 0.12 ms smoother so each burst starts with
//! a fast ramp instead of a hard step.
//!
//! Knobs (0..1):
//!  - level (immediate, smoothed).
//!  - tone (at the next trigger): moves the band-pass and the air together, from an octave and a
//!    half down (band-pass at 570 Hz) to an octave and a half up (4.5 kHz); where they have always
//!    been at 0.5. The band-pass's level follows its width, so a low clap is as loud as a high
//!    one; the air fades as the clap goes below the centre, or its hiss would stay on top.
//!  - decay (immediate): the tail's -60 dB time, from 39 ms to 460 ms; 220 ms at 0.7, the knob's
//!    default. The bursts stay as they are.

use super::dsp::{accent_gain, knob, noise_scale, soft_clip, t60_mul, OutStage, Svf, ENV_FLOOR};
use crate::math;
use crate::util::Rng;

const BURST_MS: [f64; 4] = [0.0, 7.0, 14.5, 23.0];
const BP_HZ: f64 = 1600.0;
const BP_Q: f64 = 1.6;
const BP_GAIN: f64 = 1.4;
const AIR_HZ: f64 = 4200.0;
const AIR_Q: f64 = 0.707;
const AIR_GAIN: f64 = 0.25;
/// Highest filter frequency over lowest, across the tone knob: three octaves.
const TONE_SPAN: f64 = 8.0;
/// Where the tone knob leaves the frequencies alone (the exponent below is 0).
const TONE_CENTRE: f64 = 0.5;
const NORM: f64 = 0.63;
const DRIVE: f64 = 1.6;
/// The tail's -60 dB time at the decay knob's default, in seconds.
const TAIL_T60_S: f64 = 0.22;
/// The decay knob's default: exactly `TAIL_T60_S` there (the exponent below is 0).
const DECAY_DEFAULT: f64 = 0.7;
/// Longest tail over shortest.
const DECAY_SPAN: f64 = 12.0;
const SEED: u32 = 0x0c1a9007;

pub struct Clap {
    pub active: bool,
    pub out: OutStage,

    rng: Rng,
    bp: Svf,
    air: Svf,
    sr: f64,
    n_scale: f64,
    burst_at: Vec<i32>,
    burst_mul: f64,
    tail_mul: f64,
    smooth: f64,
    tone: f64,
    bp_gain: f64,
    air_gain: f64,

    n: i32,
    next_burst: usize,
    burst: f64,
    tail: f64,
    env: f64,
}

impl Clap {
    pub fn new(sample_rate: f64) -> Self {
        let mut bp = Svf::new(sample_rate);
        bp.set(BP_HZ, BP_Q);
        let mut air = Svf::new(sample_rate);
        air.set(AIR_HZ, AIR_Q);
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
            sr: sample_rate,
            n_scale: noise_scale(sample_rate),
            burst_at,
            burst_mul: math::exp(-1.0 / (0.0025 * sample_rate)),
            tail_mul: t60_mul(TAIL_T60_S, sample_rate),
            smooth: 1.0 - math::exp(-1.0 / (0.00012 * sample_rate)),
            tone: TONE_CENTRE,
            bp_gain: BP_GAIN,
            air_gain: AIR_GAIN,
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
        } else if name == "tone" {
            self.tone = knob(value);
        } else if name == "decay" {
            let t60 = TAIL_T60_S * math::pow(DECAY_SPAN, knob(value) - DECAY_DEFAULT);
            self.tail_mul = t60_mul(t60, self.sr);
        }
    }

    pub fn trigger(&mut self, accent: bool, accent_amount: f64) {
        if !self.active && self.out.muted() {
            return;
        }
        let sounding = self.active;
        self.out.begin(sounding, accent_gain(accent, accent_amount));
        // How far the tone knob moves the filters: 1 at its centre.
        let shift = math::pow(TONE_SPAN, self.tone - TONE_CENTRE);
        self.bp.set(BP_HZ * shift, BP_Q);
        self.air.set(AIR_HZ * shift, AIR_Q);
        // A band-pass of a given Q lets through noise power in proportion to its frequency.
        self.bp_gain = BP_GAIN / shift.sqrt();
        // The air reaches to the top of the spectrum wherever it starts, which a low clap must
        // not: below the centre it fades as the clap goes down.
        self.air_gain = AIR_GAIN * math::min_js(shift, 1.0);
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
            let y = soft_clip((self.bp.bp * self.bp_gain + self.air.hp * self.air_gain) * self.env * DRIVE);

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
