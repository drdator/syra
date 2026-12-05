//! SYRA bass-line voice: one oscillator, a diode-ladder low-pass with resonance, a decaying
//! filter envelope, a VCA, accent and slide, modelled on the behaviour of the classic
//! single-oscillator bass-line circuit (see `diode_ladder.rs` for the filter derivation).
//! Port of `src/dsp/bass/BassVoice.ts`.
//!
//! Signal flow (audio part runs at an internal rate of 2x the host rate when the host rate is
//! below 80 kHz, so the internal rate is always 88.2 or 96 kHz and the sound is the same at every
//! host rate):
//!
//! ```text
//!   osc (saw | square) -> coupling HP -> drive -> diode ladder (ZDF, tanh, HP in feedback)
//!     -> [2:1 half-band decimator] -> level/makeup -> VCA -> output coupling HP -> soft ceiling
//! ```
//!
//! Control part (once per host sample): knob smoothing, pitch/slide, filter envelope, accent
//! "wow" circuit, amplitude envelope.
//!
//! Cutoff in octaves above CUTOFF_MIN_HZ:
//!   oct = 3 * cutoffKnob + envmodOct * fenv + wowOct * wow
//! where the knob alone spans 300 Hz .. 2.4 kHz (the frequency of the resonance peak), the filter
//! envelope sweeps up to ENVMOD_MAX_OCT octaves above that, and accented notes add the smoothed
//! accent sweep.

use std::f64::consts::PI;

use super::decimator::Decimator2;
use super::diode_ladder::{DiodeLadder, LADDER_K_OSC};
use super::oscillator::BassOscillator;
use crate::math;
use crate::util::clamp01;

// ---- tuning constants (all times in seconds) -------------------------------------------------

/// Cutoff knob range: resonance-peak frequency, exponential, 3 octaves.
const CUTOFF_MIN_HZ: f64 = 300.0;
const CUTOFF_RANGE_OCT: f64 = 3.0;
/// Never put the resonance above this (same for every sample rate).
const CUTOFF_MAX_HZ: f64 = 18000.0;
/// Filter-envelope depth at Env Mod = 1.
const ENVMOD_MAX_OCT: f64 = 5.0;
/// Accent sweep depth at Accent = 1.
const WOW_MAX_OCT: f64 = 3.0;

/// Resonance feedback gain at Reso = 1 (the loop oscillates at LADDER_K_OSC without the HP).
const K_MAX: f64 = 0.99 * LADDER_K_OSC;
/// Reso taper. Without the feedback HP, the closed-loop gain at the ringing frequency relative to
/// the (feedback-attenuated) passband is p = (1 + k) / (K_OSC - k). We make p (in dB) linear in
/// the knob, from p = 1/K_OSC at k = 0 up to its value at K_MAX, and solve for k:
///   k = (K_OSC * p - 1) / (1 + p)
const P_MIN: f64 = 1.0 / LADDER_K_OSC;
const P_MAX: f64 = (1.0 + K_MAX) / (LADDER_K_OSC - K_MAX);
/// High-pass in the resonance feedback path.
const FEEDBACK_HP_HZ: f64 = 40.0;
/// Coupling high-passes before the filter and after the VCA.
const INPUT_HP_HZ: f64 = 25.0;
const OUTPUT_HP_HZ: f64 = 12.0;
/// Oscillator level into the filter's tanh input stage.
const FILTER_DRIVE: f64 = 0.7;
/// Output scaling: level * (1 + k)^MAKEUP_EXP partly compensates the passband loss of resonance.
const OUTPUT_LEVEL: f64 = 0.76;
const MAKEUP_EXP: f64 = 0.7;

/// Filter envelope: linear attack, exponential decay. The Decay knob sets the time to fall to 5%:
/// 20 ms at 0, 200 ms at the centre, 2 s at 1. The classic circuit only has the upper half
/// (0.2 .. 2 s), but in a sequence a note sounds for half a step, some 60 ms, and over so short a
/// stretch those times are hard to tell apart. The lower half is where the envelope closes inside
/// the note. Accented notes take ACCENT_DECAY whatever the knob says, as in the classic circuit.
const FENV_ATTACK: f64 = 0.003;
const DECAY_MIN: f64 = 0.02;
const DECAY_MAX: f64 = 2.0;
const ACCENT_DECAY: f64 = 0.2;
/// Time to fall to 5% to time constant. (A function: the logarithm cannot be a `const`. The
/// voice keeps the value in `decay_to_tau`.)
fn decay_to_tau() -> f64 {
    1.0 / math::ln(20.0)
}
/// Decay knob (0..1) to the time the filter envelope takes to fall to 5%, in seconds.
pub fn decay_seconds_for(knob: f64) -> f64 {
    DECAY_MIN * math::pow(DECAY_MAX / DECAY_MIN, clamp01(knob))
}

/// Amplitude envelope.
const AMP_ATTACK: f64 = 0.003;
const AMP_DECAY_TAU: f64 = 2.5;
const AMP_RELEASE_TAU: f64 = 0.0025;
/// Final one-pole on the amp envelope to round its corners (no clicks at attack/release).
const AMP_SMOOTH_TAU: f64 = 0.0006;

/// Accent loudness: gain = 1 + ACCENT_MAX_GAIN * accentKnob * (ACCENT_BODY + (1-ACCENT_BODY)*fenv).
const ACCENT_MAX_GAIN: f64 = 0.9;
const ACCENT_BODY: f64 = 0.55;
/// Accent on/off smoothing (matters for slid-to notes, which do not retrigger the envelopes).
const ACCENT_SMOOTH_TAU: f64 = 0.006;
/// Accent sweep ("wow") capacitor: charge time constant goes from fast to slow with Reso.
const WOW_CHARGE_MIN: f64 = 0.002;
const WOW_CHARGE_MAX: f64 = 0.06;
const WOW_DISCHARGE_TAU: f64 = 0.3;

/// Slide: RC glide in the pitch (log-frequency) domain. The Slide knob sets the time constant:
/// 5 ms at 0, 30 ms at the centre (the fixed value of the classic circuit), 180 ms at 1. Written
/// around the centre so that the default is exactly 30 ms.
const SLIDE_TAU_MID: f64 = 0.03;
const SLIDE_TAU_SPAN: f64 = 6.0;
pub fn slide_tau_for(knob: f64) -> f64 {
    SLIDE_TAU_MID * math::pow(SLIDE_TAU_SPAN, 2.0 * clamp01(knob) - 1.0)
}
/// Knob smoothing.
const PARAM_TAU: f64 = 0.012;
const WAVE_XFADE_TAU: f64 = 0.003;

/// Amp envelope level below which a released voice goes idle (outputs exact zeros).
const IDLE_LEVEL: f64 = 1e-6;

/// Envelope stages.
const IDLE: u8 = 0;
const ATTACK: u8 = 1;
const DECAY: u8 = 2;
const RELEASE: u8 = 3;

/// Reso knob (0..1) to ladder feedback gain k (see the taper notes at P_MIN).
pub fn reso_to_feedback(reso: f64) -> f64 {
    let p = P_MIN * math::pow(P_MAX / P_MIN, clamp01(reso));
    (LADDER_K_OSC * p - 1.0) / (1.0 + p)
}

fn coef(tau: f64, rate: f64) -> f64 {
    1.0 - math::exp(-1.0 / (tau * rate))
}

/// Input coupling high-pass and drive into the ladder. (`in_x`, `in_y` and `in_hp_a` are the
/// voice's fields of those names.)
#[inline(always)]
fn input_stage(in_x: &mut f64, in_y: &mut f64, in_hp_a: f64, x: f64) -> f64 {
    let y = in_hp_a * (*in_y + x - *in_x);
    *in_x = x;
    *in_y = y;
    y * FILTER_DRIVE
}

pub struct BassVoice {
    sample_rate: f64,

    osc: BassOscillator,
    ladder: DiodeLadder,
    /// present when the audio path runs at twice the host rate
    decim: Option<Decimator2>,

    // ---- parameter targets (normalized) and smoothed values
    wave_t: f64,
    tune_t: f64,
    cutoff_t: f64,
    reso_t: f64,
    envmod_t: f64,
    decay_t: f64,
    accent_t: f64,
    wave_s: f64,
    tune_s: f64,
    cutoff_s: f64,
    reso_s: f64,
    envmod_s: f64,
    decay_s: f64,
    accent_s: f64,

    // derived from smoothed params, recomputed only on change
    reso_last: f64,
    k: f64,
    makeup: f64,
    wow_charge: f64,
    decay_last: f64,
    decay_mul_knob: f64,

    // ---- per-rate constants
    c_param: f64,
    c_wave: f64,
    c_slide: f64,
    c_accent: f64,
    c_amp_smooth: f64,
    amp_attack_step: f64,
    amp_decay_mul: f64,
    amp_release_mul: f64,
    fenv_attack_step: f64,
    decay_mul_accent: f64,
    wow_discharge: f64,
    in_hp_a: f64,
    out_hp_a: f64,
    inv_fsi: f64,
    decay_to_tau: f64,

    // ---- voice state
    gate: bool,
    note_accent: bool,
    pitch: f64, // current (gliding) MIDI pitch
    pitch_target: f64,
    gliding: bool,
    semis_last: f64,
    dt: f64,

    fenv: f64,
    fenv_stage: u8,
    fenv_accented: bool,
    wow: f64,
    acc_sm: f64,

    amp: f64,
    amp_stage: u8,
    amp_sm: f64,
    /// true when the voice is silent and the audio path is skipped
    idle: bool,

    // coupling HP states
    in_x: f64,
    in_y: f64,
    out_x: f64,
    out_y: f64,
}

impl BassVoice {
    pub fn new(sample_rate: f64) -> Self {
        let os = if sample_rate < 80000.0 { 2.0 } else { 1.0 };
        let fsi = sample_rate * os;
        let fs = sample_rate;
        let decay_to_tau = decay_to_tau();

        let mut voice = Self {
            sample_rate,

            osc: BassOscillator::new(fsi),
            ladder: DiodeLadder::new(fsi, FEEDBACK_HP_HZ),
            decim: if os == 2.0 { Some(Decimator2::new()) } else { None },

            wave_t: 0.0,
            tune_t: 0.5,
            cutoff_t: 0.4,
            reso_t: 0.6,
            envmod_t: 0.5,
            decay_t: 0.7,
            accent_t: 0.6,
            wave_s: 0.0,
            tune_s: 0.5,
            cutoff_s: 0.4,
            reso_s: 0.6,
            envmod_s: 0.5,
            decay_s: 0.7,
            accent_s: 0.6,

            reso_last: -1.0,
            k: 0.0,
            makeup: 1.0,
            wow_charge: 0.0,
            decay_last: -1.0,
            decay_mul_knob: 0.0,

            c_param: coef(PARAM_TAU, fs),
            c_wave: coef(WAVE_XFADE_TAU, fs),
            c_slide: coef(slide_tau_for(0.5), fs),
            c_accent: coef(ACCENT_SMOOTH_TAU, fs),
            c_amp_smooth: coef(AMP_SMOOTH_TAU, fs),
            amp_attack_step: 1.0 / (AMP_ATTACK * fs),
            amp_decay_mul: math::exp(-1.0 / (AMP_DECAY_TAU * fs)),
            amp_release_mul: math::exp(-1.0 / (AMP_RELEASE_TAU * fs)),
            fenv_attack_step: 1.0 / (FENV_ATTACK * fs),
            decay_mul_accent: math::exp(-1.0 / (ACCENT_DECAY * decay_to_tau * fs)),
            wow_discharge: coef(WOW_DISCHARGE_TAU, fs),
            in_hp_a: math::exp((-2.0 * PI * INPUT_HP_HZ) / fsi),
            out_hp_a: math::exp((-2.0 * PI * OUTPUT_HP_HZ) / fs),
            inv_fsi: 1.0 / fsi,
            decay_to_tau,

            gate: false,
            note_accent: false,
            pitch: 48.0,
            pitch_target: 48.0,
            gliding: false,
            semis_last: f64::NAN,
            dt: 0.0,

            fenv: 0.0,
            fenv_stage: IDLE,
            fenv_accented: false,
            wow: 0.0,
            acc_sm: 0.0,

            amp: 0.0,
            amp_stage: IDLE,
            amp_sm: 0.0,
            idle: true,

            in_x: 0.0,
            in_y: 0.0,
            out_x: 0.0,
            out_y: 0.0,
        };
        voice.update_reso();
        voice.update_decay();
        voice
    }

    // ---------------------------------------------------------------------------------------------
    // The voice's contract with the engine core

    /// wave: 0 = saw, 1 = square. tune: 0.5 = concert pitch (A4 = 440 Hz), 0 = -12 semitones,
    /// 1 = +12 semitones. cutoff / reso / envmod / decay / accent / slide: normalized knobs.
    pub fn set_param(&mut self, name: &str, value: f64) {
        if value.is_nan() {
            return;
        }
        match name {
            "wave" => self.wave_t = if value >= 0.5 { 1.0 } else { 0.0 },
            "tune" => self.tune_t = clamp01(value),
            "cutoff" => self.cutoff_t = clamp01(value),
            "reso" => self.reso_t = clamp01(value),
            "envmod" => self.envmod_t = clamp01(value),
            "decay" => self.decay_t = clamp01(value),
            "accent" => self.accent_t = clamp01(value),
            "slide" => {
                // No smoothing needed: the glide's state is the pitch itself, which stays continuous
                // when its rate changes.
                self.c_slide = coef(slide_tau_for(value), self.sample_rate);
            }
            _ => {}
        }
    }

    /// Gate on at MIDI note `note`.
    /// slide = false: a new note. Pitch jumps, envelopes retrigger.
    /// slide = true : legato from the note that is currently sounding. Pitch glides to `note`,
    ///                envelopes do NOT retrigger. If nothing is sounding, treat it as slide = false.
    pub fn note_on(&mut self, note: f64, accent: bool, slide: bool) {
        if note.is_nan() || !note.is_finite() {
            return;
        }
        self.note_accent = accent;
        self.pitch_target = note;
        if slide && self.gate {
            // legato: glide, keep envelopes running
            self.gliding = true;
            return;
        }
        self.gate = true;
        self.gliding = false;
        self.pitch = note;
        if self.idle {
            self.wake();
        }
        // retrigger both envelopes from their current level (no jump, no click)
        self.fenv_stage = ATTACK;
        self.fenv_accented = accent;
        self.amp_stage = ATTACK;
    }

    /// Gate off.
    pub fn note_off(&mut self) {
        self.gate = false;
        if self.amp_stage != IDLE {
            self.amp_stage = RELEASE;
        }
    }

    pub fn reset(&mut self) {
        self.gate = false;
        self.note_accent = false;
        self.gliding = false;
        self.pitch = 48.0;
        self.pitch_target = 48.0;
        self.semis_last = f64::NAN;
        self.fenv = 0.0;
        self.fenv_stage = IDLE;
        self.fenv_accented = false;
        self.wow = 0.0;
        self.acc_sm = 0.0;
        self.amp = 0.0;
        self.amp_sm = 0.0;
        self.amp_stage = IDLE;
        self.go_idle();
        // parameters keep their values, but skip any pending smoothing
        self.wave_s = self.wave_t;
        self.tune_s = self.tune_t;
        self.cutoff_s = self.cutoff_t;
        self.reso_s = self.reso_t;
        self.envmod_s = self.envmod_t;
        self.decay_s = self.decay_t;
        self.accent_s = self.accent_t;
        self.update_reso();
        self.update_decay();
    }

    /// Write (overwrite, not add) mono samples into out[from..to).
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize) {
        let c_p = self.c_param;

        for i in from..to {
            // ---- knob smoothing
            self.wave_s += (self.wave_t - self.wave_s) * self.c_wave;
            self.tune_s += (self.tune_t - self.tune_s) * c_p;
            self.cutoff_s += (self.cutoff_t - self.cutoff_s) * c_p;
            self.reso_s += (self.reso_t - self.reso_s) * c_p;
            self.envmod_s += (self.envmod_t - self.envmod_s) * c_p;
            self.decay_s += (self.decay_t - self.decay_s) * c_p;
            self.accent_s += (self.accent_t - self.accent_s) * c_p;
            // snap when close so the derived-value updates below stop
            if (self.reso_t - self.reso_s).abs() < 1e-7 {
                self.reso_s = self.reso_t;
            }
            if (self.decay_t - self.decay_s).abs() < 1e-7 {
                self.decay_s = self.decay_t;
            }
            if self.reso_s != self.reso_last {
                self.update_reso();
            }
            if self.decay_s != self.decay_last {
                self.update_decay();
            }

            // ---- filter envelope (free-running; not gated)
            let mut fenv = self.fenv;
            if self.fenv_stage == ATTACK {
                fenv += self.fenv_attack_step;
                if fenv >= 1.0 {
                    fenv = 1.0;
                    self.fenv_stage = DECAY;
                }
            } else if self.fenv_stage == DECAY {
                fenv *= if self.fenv_accented { self.decay_mul_accent } else { self.decay_mul_knob };
                if fenv < 1e-9 {
                    fenv = 0.0;
                    self.fenv_stage = IDLE;
                }
            }
            self.fenv = fenv;

            // ---- accent sweep capacitor: charges from the envelope of accented notes, through a
            // resistance that grows with Reso; discharges slowly, so successive accents pile up.
            let wow_in = if self.note_accent { fenv } else { 0.0 };
            let mut wow = self.wow;
            wow += (wow_in - wow) * (if wow_in > wow { self.wow_charge } else { self.wow_discharge });
            if wow < 1e-9 {
                wow = 0.0;
            }
            self.wow = wow;

            self.acc_sm += ((if self.note_accent { 1.0 } else { 0.0 }) - self.acc_sm) * self.c_accent;
            if self.acc_sm < 1e-9 {
                self.acc_sm = 0.0;
            }

            // ---- amplitude envelope
            let mut amp = self.amp;
            match self.amp_stage {
                ATTACK => {
                    amp += self.amp_attack_step;
                    if amp >= 1.0 {
                        amp = 1.0;
                        self.amp_stage = DECAY;
                    }
                }
                DECAY => amp *= self.amp_decay_mul,
                RELEASE => amp *= self.amp_release_mul,
                _ => {}
            }
            self.amp = amp;
            self.amp_sm += (amp - self.amp_sm) * self.c_amp_smooth;

            if self.idle {
                out[i] = 0.0;
                continue;
            }
            if !self.gate && self.amp_sm < IDLE_LEVEL && amp < IDLE_LEVEL {
                self.amp = 0.0;
                self.amp_sm = 0.0;
                self.amp_stage = IDLE;
                self.go_idle();
                out[i] = 0.0;
                continue;
            }

            // ---- pitch
            if self.gliding {
                self.pitch += (self.pitch_target - self.pitch) * self.c_slide;
            }
            let semis = self.pitch + (self.tune_s - 0.5) * 24.0;
            if semis != self.semis_last {
                self.semis_last = semis;
                let mut f = 440.0 * math::pow(2.0, (semis - 69.0) / 12.0);
                if f > 5000.0 {
                    f = 5000.0;
                }
                self.dt = f * self.inv_fsi;
            }

            // ---- cutoff
            let oct = CUTOFF_RANGE_OCT * self.cutoff_s
                + ENVMOD_MAX_OCT * self.envmod_s * fenv
                + WOW_MAX_OCT * self.accent_s * wow;
            let mut fr = CUTOFF_MIN_HZ * math::pow(2.0, oct);
            if fr > CUTOFF_MAX_HZ {
                fr = CUTOFF_MAX_HZ;
            }
            self.ladder.set_cutoff(fr);
            self.ladder.k = self.k;

            // ---- audio path at the internal rate
            self.osc.mix = self.wave_s;
            let dt = self.dt;
            let y = if let Some(decim) = self.decim.as_mut() {
                let y0 =
                    self.ladder.process(input_stage(&mut self.in_x, &mut self.in_y, self.in_hp_a, self.osc.next(dt)));
                let y1 =
                    self.ladder.process(input_stage(&mut self.in_x, &mut self.in_y, self.in_hp_a, self.osc.next(dt)));
                decim.process(y0, y1)
            } else {
                self.ladder.process(input_stage(&mut self.in_x, &mut self.in_y, self.in_hp_a, self.osc.next(dt)))
            };

            // ---- VCA with accent
            let acc_gain =
                1.0 + ACCENT_MAX_GAIN * self.accent_s * self.acc_sm * (ACCENT_BODY + (1.0 - ACCENT_BODY) * fenv);
            let mut v = y * self.makeup * self.amp_sm * acc_gain;

            // output coupling HP
            let hy = self.out_hp_a * (self.out_y + v - self.out_x);
            self.out_x = v;
            self.out_y = hy;
            v = hy;

            // soft ceiling: transparent below 0.8, never beyond +/-1
            if v > 0.8 {
                v = 0.8 + 0.2 * math::tanh((v - 0.8) * 5.0);
            } else if v < -0.8 {
                v = -0.8 - 0.2 * math::tanh((-v - 0.8) * 5.0);
            }
            out[i] = v as f32;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Introspection for tests and meters (read-only, not part of the contract)

    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }
    pub fn filter_envelope(&self) -> f64 {
        self.fenv
    }
    pub fn amp_envelope(&self) -> f64 {
        self.amp_sm
    }
    /// Current (gliding) pitch in MIDI semitones including tune.
    pub fn current_pitch(&self) -> f64 {
        self.pitch + (self.tune_s - 0.5) * 24.0
    }
    pub fn accent_sweep(&self) -> f64 {
        self.wow
    }
    pub fn is_idle(&self) -> bool {
        self.idle
    }

    // ---------------------------------------------------------------------------------------------

    fn update_reso(&mut self) {
        let r = self.reso_s;
        self.reso_last = r;
        let k = reso_to_feedback(r);
        self.k = k;
        self.makeup = OUTPUT_LEVEL * math::pow(1.0 + k, MAKEUP_EXP);
        let tau = WOW_CHARGE_MIN + (WOW_CHARGE_MAX - WOW_CHARGE_MIN) * r;
        self.wow_charge = coef(tau, self.sample_rate);
    }

    fn update_decay(&mut self) {
        let d = self.decay_s;
        self.decay_last = d;
        self.decay_mul_knob = math::exp(-1.0 / (decay_seconds_for(d) * self.decay_to_tau * self.sample_rate));
    }

    fn wake(&mut self) {
        self.idle = false;
    }

    /// Silence the audio path: clear filter, oscillator and coupling states.
    fn go_idle(&mut self) {
        self.idle = true;
        self.ladder.reset();
        self.osc.reset();
        if let Some(decim) = self.decim.as_mut() {
            decim.reset();
        }
        self.in_x = 0.0;
        self.in_y = 0.0;
        self.out_x = 0.0;
        self.out_y = 0.0;
        self.semis_last = f64::NAN;
    }
}
