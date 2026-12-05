//! AnalogChord: the analog engine of the chord synth. (Port of `src/dsp/chord/AnalogChord.ts`.)
//!
//! A voice is a pair of oscillators tuned a few cents apart (Detune), for some waves with a third
//! that is not detuned (the selector: see CHORD_WAVES), into a low-pass filter of its own. The
//! filter is what shapes a note: when the note is struck it is open ENV_OCTAVES above where the
//! Cutoff knob puts it, and it closes down to the knob at the pace of Decay. So a note has a
//! bright strike and a mellow body, as in the FM engine: short, that is a stab; long and with a
//! slow Attack, a pad. With Cutoff all the way up the filter stays open. Loudness is the gate
//! envelope of ChordEngine.
//!
//! Oscillators: sawtooth tables with as many harmonics as fit below BAND_LIMIT at the oscillator's
//! pitch (`saw_tables.rs`), so nothing folds back. A pulse is a sawtooth minus itself a part of a
//! cycle later; for PWM that part drifts, each voice at its own pace.
//!
//! Filter: four one-pole low-passes in a row with feedback from the last to the first (a ladder,
//! 24 dB per octave), linear, solved without a delay in the loop (trapezoidal integration,
//! Zavalishin's TPT form), so it is stable however fast the cutoff moves. The resonance is fixed
//! and mild: a firm knee with a peak of 2 dB, no whistle. The cutoff follows the keyboard half
//! way (KEY_TRACK), so high notes are neither dull nor shrill next to low ones.
//!
//! ```text
//!   cutoff = knob * 2^(KEY_TRACK * octaves above middle C + depth * fall(t))
//! ```
//!
//! with fall going from 1 at the strike to 0, and depth = ENV_OCTAVES, more on an accent.
//!
//! What keeps it clean: the filter's coefficient is worked out every PERIOD and glides in between,
//! and the cutoff reaches it through a short slew (a strike on a ringing voice, the Cutoff knob
//! and accents never step it); a change of wave waits per voice until the oscillators have been
//! faded out, and fades them back in.

use std::f64::consts::PI;

use super::chord_engine::{
    chord_decay_seconds_for, chord_detune_cents_for, finite01, ChordEngine, ChordEngineBase, ATTACK, CHORD_VOICES,
    IDLE, LN20, RELEASE, SILENCE, SUSTAIN,
};
use super::saw_tables::{prepare_saw_tables, saw_table, SAW_SIZE};
use super::CHORD_WAVES;
use crate::math;
use crate::util::{clamp01, smooth_coef};

/// Where the filter settles: Cutoff = 0 and 1, for a note at middle C.
const CUT_LOW_HZ: f64 = 50.0;
const CUT_HIGH_HZ: f64 = 20000.0;
/// The filter itself never goes below or above these (and not above BAND_LIMIT of the sample rate).
const CUT_MIN_HZ: f64 = 20.0;
const CUT_MAX_HZ: f64 = 20000.0;
/// How far above the knob the filter is at the strike, and how much further on an accent at Accent = 1.
const ENV_OCTAVES: f64 = 3.0;
const ACCENT_OCTAVES: f64 = 1.5;
/// Share of a note's distance from middle C that its cutoff moves along.
const KEY_TRACK: f64 = 0.5;
const KEY_REF_HZ: f64 = 261.63;
/// Feedback of the ladder (it would whistle at 4). At 1 the response rises to 2.3 dB over the
/// passband at 0.6 of the cutoff and is 3.5 dB down at the cutoff itself.
const RESONANCE: f64 = 1.0;
/// How often the filter's coefficient is worked out.
const PERIOD_SECONDS: f64 = 1.0 / 3000.0;
const CUT_SLEW_SECONDS: f64 = 0.0015;
/// The fade of the oscillators around a change of wave, and how far down they are when it is made.
const WAVE_FADE_SECONDS: f64 = 0.001;
const WAVE_SWAP_LEVEL: f64 = 2e-3;
/// Harmonics are kept under this share of the sample rate.
const BAND_LIMIT: f64 = 0.45;
/// PWM: how fast the widths drift, for the middle voice; the others are up to a third off.
const DRIFT_HZ: f64 = 0.45;
const DRIFT_SPREAD: f64 = 0.35;

struct Wave {
    /// The pair: 0 = sawtooth, 1 = pulse.
    pulse: f64,
    /// The pulse: how much of the cycle it is up.
    width: f64,
    /// PWM: how far the widths of the pair drift to either side of `width`, one up while the other is down.
    drift: f64,
    /// Level of each oscillator of the pair.
    gain: f64,
    /// The third oscillator: its pitch as a multiple of the note's (0 = there is none).
    extra: f64,
    /// The third oscillator: 0 = sawtooth, 1 = square.
    extra_pulse: f64,
    extra_gain: f64,
}

/// In CHORD_WAVES order, one wave per name. The gains make every wave about as strong as two saws
/// at a half each (the sum of the squares of what sounds, a saw counting 1/3, a pulse
/// 4 * width * (1 - width)). The narrow pulse is kept 1.5 dB under that: it is all peak, and would
/// be the one to clip.
static WAVES: [Wave; CHORD_WAVES.len()] = [
    Wave { pulse: 0.0, width: 0.0, drift: 0.0, gain: 0.44, extra: 0.5, extra_pulse: 1.0, extra_gain: 0.19 }, // Sub
    Wave { pulse: 0.0, width: 0.0, drift: 0.0, gain: 0.5, extra: 0.0, extra_pulse: 0.0, extra_gain: 0.0 },   // Saw
    Wave { pulse: 1.0, width: 0.5, drift: 0.0, gain: 0.29, extra: 0.0, extra_pulse: 0.0, extra_gain: 0.0 },  // Square
    Wave { pulse: 1.0, width: 0.25, drift: 0.0, gain: 0.28, extra: 0.0, extra_pulse: 0.0, extra_gain: 0.0 }, // Pulse
    Wave { pulse: 1.0, width: 0.5, drift: 0.3, gain: 0.31, extra: 0.0, extra_pulse: 0.0, extra_gain: 0.0 },  // PWM
    Wave { pulse: 0.0, width: 0.0, drift: 0.0, gain: 0.42, extra: 1.0, extra_pulse: 1.0, extra_gain: 0.22 }, // Mix
    Wave { pulse: 0.0, width: 0.0, drift: 0.0, gain: 0.44, extra: 2.0, extra_pulse: 0.0, extra_gain: 0.34 }, // Octave
    Wave { pulse: 0.0, width: 0.0, drift: 0.0, gain: 0.44, extra: 1.5, extra_pulse: 0.0, extra_gain: 0.34 }, // Fifth
];

/// The base 2 logarithm of CUT_LOW_HZ.
const CUT_LOW_OCT: f64 = 5.643856189774724;
/// The base 2 logarithm of CUT_HIGH_HZ / CUT_LOW_HZ.
const CUT_SPAN_OCT: f64 = 8.643856189774725;

/// Cutoff knob (0..1) to where the filter settles for a note at middle C, in Hz.
pub fn chord_cutoff_hz_for(knob: f64) -> f64 {
    CUT_LOW_HZ * math::pow(CUT_HIGH_HZ / CUT_LOW_HZ, clamp01(knob))
}

/// How far above the Cutoff knob the filter is when a note is struck, in octaves.
pub fn chord_env_octaves_for(accented: bool, accent_knob: f64) -> f64 {
    ENV_OCTAVES + (if accented { ACCENT_OCTAVES * clamp01(accent_knob) } else { 0.0 })
}

pub struct AnalogChord {
    base: ChordEngineBase,

    // --- params ----------------------------------------------------------------------------------
    wave: usize,
    /// Where the filter settles for a note at middle C, in octaves above 1 Hz.
    base_oct: f64,
    /// What `fall` is multiplied by every period.
    decay_mul: f64,
    detune: f64,
    /// Samples between two looks at the cutoff.
    period: f64,
    cut_slew: f64,
    fade: f64,
    cut_max: f64,

    // --- voices ----------------------------------------------------------------------------------
    /// Phases in cycles, in [0, 1): the pair and the third oscillator.
    phase_a: [f64; CHORD_VOICES],
    phase_b: [f64; CHORD_VOICES],
    phase_c: [f64; CHORD_VOICES],
    inc_a: [f64; CHORD_VOICES],
    inc_b: [f64; CHORD_VOICES],
    inc_c: [f64; CHORD_VOICES],
    tab_a: [&'static [f32]; CHORD_VOICES],
    tab_b: [&'static [f32]; CHORD_VOICES],
    tab_c: [&'static [f32]; CHORD_VOICES],
    /// The wave a voice is playing; follows `wave` when its oscillators have been faded out.
    voice_wave: [u8; CHORD_VOICES],
    /// Level of the oscillators: 1, but down and up again around a change of wave.
    osc: [f64; CHORD_VOICES],
    /// PWM: where a voice is in the drift of its widths, in cycles, and how fast it goes.
    drift: [f64; CHORD_VOICES],
    drift_inc: [f64; CHORD_VOICES],
    /// The filter: the state of its four stages, its coefficient and what that grows by per sample.
    s1: [f64; CHORD_VOICES],
    s2: [f64; CHORD_VOICES],
    s3: [f64; CHORD_VOICES],
    s4: [f64; CHORD_VOICES],
    coef: [f64; CHORD_VOICES],
    coef_step: [f64; CHORD_VOICES],
    /// Samples until the cutoff is looked at again.
    wait: [i32; CHORD_VOICES],
    /// The cutoff in use, in octaves above 1 Hz, slewed.
    cut: [f64; CHORD_VOICES],
    /// What a voice adds to the knob: for its place on the keyboard, and at the strike (octaves).
    key: [f64; CHORD_VOICES],
    depth: [f64; CHORD_VOICES],
    /// The falling part of the filter envelope, 1 at the strike towards 0.
    fall: [f64; CHORD_VOICES],
}

impl AnalogChord {
    pub fn new(sample_rate: f64) -> Self {
        let period = math::max_js(1.0, math::round_js(PERIOD_SECONDS * sample_rate));
        prepare_saw_tables();
        let silent = saw_table(0.0);
        let mut engine = Self {
            base: ChordEngineBase::new(sample_rate),
            wave: 1,
            base_oct: CUT_LOW_OCT,
            decay_mul: 0.0,
            detune: 1.0,
            period,
            cut_slew: smooth_coef(CUT_SLEW_SECONDS, sample_rate / period),
            fade: smooth_coef(WAVE_FADE_SECONDS, sample_rate),
            cut_max: math::min_js(CUT_MAX_HZ, BAND_LIMIT * sample_rate),
            phase_a: [0.0; CHORD_VOICES],
            phase_b: [0.0; CHORD_VOICES],
            phase_c: [0.0; CHORD_VOICES],
            inc_a: [0.0; CHORD_VOICES],
            inc_b: [0.0; CHORD_VOICES],
            inc_c: [0.0; CHORD_VOICES],
            tab_a: [silent; CHORD_VOICES],
            tab_b: [silent; CHORD_VOICES],
            tab_c: [silent; CHORD_VOICES],
            voice_wave: [1; CHORD_VOICES],
            osc: [0.0; CHORD_VOICES],
            drift: [0.0; CHORD_VOICES],
            drift_inc: [0.0; CHORD_VOICES],
            s1: [0.0; CHORD_VOICES],
            s2: [0.0; CHORD_VOICES],
            s3: [0.0; CHORD_VOICES],
            s4: [0.0; CHORD_VOICES],
            coef: [0.0; CHORD_VOICES],
            coef_step: [0.0; CHORD_VOICES],
            wait: [0; CHORD_VOICES],
            cut: [0.0; CHORD_VOICES],
            key: [0.0; CHORD_VOICES],
            depth: [0.0; CHORD_VOICES],
            fall: [0.0; CHORD_VOICES],
        };
        for v in 0..CHORD_VOICES {
            engine.drift_inc[v] = (DRIFT_HZ
                * (1.0 + DRIFT_SPREAD * ((2.0 * v as f64) / (CHORD_VOICES as f64 - 1.0) - 1.0)))
                / sample_rate;
        }
        engine.cleared();
        engine.set_param("fm", 0.35);
        engine.set_param("decay", 0.45);
        engine.set_param("attack", 0.1);
        engine.set_param("release", 0.45);
        engine.set_param("detune", 0.3);
        engine
    }
}

impl ChordEngine for AnalogChord {
    fn base(&self) -> &ChordEngineBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut ChordEngineBase {
        &mut self.base
    }

    fn set_param(&mut self, name: &str, value: f64) {
        match name {
            "ratio" => {
                if !value.is_finite() {
                    return;
                }
                let i = math::round_js(value);
                self.wave = if i < 0.0 {
                    0
                } else if i >= WAVES.len() as f64 {
                    WAVES.len() - 1
                } else {
                    i as usize
                };
            }
            "fm" => {
                self.base_oct = CUT_LOW_OCT + CUT_SPAN_OCT * finite01(value, 0.0);
            }
            "decay" => {
                self.decay_mul =
                    math::exp((-LN20 * self.period) / (chord_decay_seconds_for(finite01(value, 0.5)) * self.base.sr));
            }
            "detune" => {
                self.detune = math::pow(2.0, chord_detune_cents_for(finite01(value, 0.0)) / 1200.0);
                for v in 0..CHORD_VOICES {
                    if self.base.stage[v] != IDLE {
                        self.tune(v);
                    }
                }
            }
            _ => self.base.set_envelope(name, value),
        }
    }

    #[allow(clippy::needless_range_loop)]
    fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let n = SAW_SIZE as f64;
        let period = self.period;
        let want = self.wave;
        let base = self.base_oct;
        let decay = self.decay_mul;
        let cut_slew = self.cut_slew;
        let fade = self.fade;
        let attack = self.base.attack_coef;
        let rel = self.base.release_mul;
        // The feedback takes 1 / (1 + RESONANCE) off the passband: put it back.
        let drive = 1.0 + RESONANCE;
        for v in 0..CHORD_VOICES {
            let mut stage = self.base.stage[v];
            if stage == IDLE {
                continue;
            }
            let mut amp = self.base.amp[v];
            let level = self.base.level[v];
            let mut pa = self.phase_a[v];
            let mut pb = self.phase_b[v];
            let mut pc = self.phase_c[v];
            let mut osc = self.osc[v];
            let mut lfo = self.drift[v];
            let lfo_inc = self.drift_inc[v];
            let mut s1 = self.s1[v];
            let mut s2 = self.s2[v];
            let mut s3 = self.s3[v];
            let mut s4 = self.s4[v];
            let mut g = self.coef[v];
            let mut dg = self.coef_step[v];
            let mut wait = self.wait[v];
            let mut cut = self.cut[v];
            let mut fall = self.fall[v];
            let open = base + self.key[v];
            let depth = self.depth[v];

            // What the voice's wave decides; read again when the wave is swapped.
            let mut playing = self.voice_wave[v] as usize;
            let mut w = &WAVES[playing];
            let mut pulse = w.pulse;
            let mut wa = w.width;
            let mut wb = w.width;
            let mut gain = w.gain;
            let mut extra_gain = w.extra_gain;
            let mut ta = self.tab_a[v];
            let mut tb = self.tab_b[v];
            let mut tc = self.tab_c[v];
            let mut da = self.inc_a[v];
            let mut db = self.inc_b[v];
            let mut dc = self.inc_c[v];

            for i in from..to {
                if stage == ATTACK {
                    amp += (level - amp) * attack;
                    let gap = level - amp;
                    if gap < 1e-3 * level && gap > -1e-3 * level {
                        amp = level;
                        stage = SUSTAIN;
                    }
                } else if stage == RELEASE {
                    amp *= rel;
                    if amp < SILENCE {
                        amp = 0.0;
                        stage = IDLE;
                        break;
                    }
                }

                if wait == 0 {
                    wait = period as i32;
                    if playing != want && osc < WAVE_SWAP_LEVEL {
                        // The oscillators are out: swap the wave, and from here they come back in.
                        playing = want;
                        self.voice_wave[v] = playing as u8;
                        self.tune(v);
                        w = &WAVES[playing];
                        pulse = w.pulse;
                        wa = w.width;
                        wb = w.width;
                        gain = w.gain;
                        extra_gain = w.extra_gain;
                        ta = self.tab_a[v];
                        tb = self.tab_b[v];
                        tc = self.tab_c[v];
                        da = self.inc_a[v];
                        db = self.inc_b[v];
                        dc = self.inc_c[v];
                    }
                    cut += (open + depth * fall - cut) * cut_slew;
                    dg = (self.coef_for(cut) - g) / period;
                    fall *= decay;
                    if fall < 1e-9 {
                        fall = 0.0;
                    }
                }
                wait -= 1;
                g += dg;
                osc += ((if playing == want { 1.0 } else { 0.0 }) - osc) * fade;

                // The pair: a sawtooth each, less the same sawtooth later in the cycle for a pulse.
                let mut x = pa * n;
                let mut k = x as usize;
                let mut a = ta[k] as f64 + (x - k as f64) * (ta[k + 1] as f64 - ta[k] as f64);
                x = pb * n;
                k = x as usize;
                let mut b = tb[k] as f64 + (x - k as f64) * (tb[k + 1] as f64 - tb[k] as f64);
                if pulse != 0.0 {
                    if w.drift != 0.0 {
                        lfo += lfo_inc;
                        if lfo >= 1.0 {
                            lfo -= 1.0;
                        }
                        let tri = (if lfo < 0.5 { lfo } else { 1.0 - lfo }) * 4.0 - 1.0;
                        wa = w.width + w.drift * tri;
                        wb = w.width - w.drift * tri;
                    }
                    x = pa + wa;
                    if x >= 1.0 {
                        x -= 1.0;
                    }
                    x *= n;
                    k = x as usize;
                    a -= ta[k] as f64 + (x - k as f64) * (ta[k + 1] as f64 - ta[k] as f64);
                    x = pb + wb;
                    if x >= 1.0 {
                        x -= 1.0;
                    }
                    x *= n;
                    k = x as usize;
                    b -= tb[k] as f64 + (x - k as f64) * (tb[k + 1] as f64 - tb[k] as f64);
                }
                let mut s = gain * (a + b);
                if extra_gain != 0.0 {
                    x = pc * n;
                    k = x as usize;
                    let mut c = tc[k] as f64 + (x - k as f64) * (tc[k + 1] as f64 - tc[k] as f64);
                    if w.extra_pulse != 0.0 {
                        x = pc + 0.5;
                        if x >= 1.0 {
                            x -= 1.0;
                        }
                        x *= n;
                        k = x as usize;
                        c -= tc[k] as f64 + (x - k as f64) * (tc[k + 1] as f64 - tc[k] as f64);
                    }
                    s += extra_gain * c;
                    pc += dc;
                    if pc >= 1.0 {
                        pc -= 1.0;
                    }
                }
                pa += da;
                if pa >= 1.0 {
                    pa -= 1.0;
                }
                pb += db;
                if pb >= 1.0 {
                    pb -= 1.0;
                }

                // The ladder. Each stage is y = g x + (1 - g) s; with the feedback, the input of
                // the first is u = (x - RESONANCE * big_s) / (1 + RESONANCE * g^4), big_s being
                // what the four states put on the output.
                let g2 = g * g;
                let big_s = (1.0 - g) * (g2 * g * s1 + g2 * s2 + g * s3 + s4);
                let mut y = (s * osc * drive - RESONANCE * big_s) / (1.0 + RESONANCE * g2 * g2);
                let mut t = (y - s1) * g;
                y = t + s1;
                s1 = y + t;
                t = (y - s2) * g;
                y = t + s2;
                s2 = y + t;
                t = (y - s3) * g;
                y = t + s3;
                s3 = y + t;
                t = (y - s4) * g;
                y = t + s4;
                s4 = y + t;

                out[i] = (out[i] as f64 + amp * y) as f32;
            }
            self.base.stage[v] = stage;
            self.base.amp[v] = amp;
            self.phase_a[v] = pa;
            self.phase_b[v] = pb;
            self.phase_c[v] = pc;
            self.osc[v] = osc;
            self.drift[v] = lfo;
            self.s1[v] = s1;
            self.s2[v] = s2;
            self.s3[v] = s3;
            self.s4[v] = s4;
            self.coef[v] = g;
            self.coef_step[v] = dg;
            self.wait[v] = wait;
            self.cut[v] = cut;
            self.fall[v] = fall;
            if stage == IDLE {
                self.base.note[v] = -1;
            }
        }
    }

    fn struck(&mut self, v: usize, fresh: bool, accent: bool) {
        self.fall[v] = 1.0;
        self.key[v] = KEY_TRACK * math::log2(self.base.hz[v] / KEY_REF_HZ);
        self.depth[v] = chord_env_octaves_for(accent, self.base.accent);
        // Look at the cutoff with the next sample: the strike does not wait for the period to end.
        self.wait[v] = 0;
        if fresh {
            // From silence: on the current wave, the filter empty and already open. The pair starts in
            // step (a note is fullest at its strike), every voice at a different place in the cycle
            // (the edges of the notes of a chord do not pile up).
            let start = (v as f64 * 0.6180339887) % 1.0;
            self.phase_a[v] = start;
            self.phase_b[v] = start;
            self.phase_c[v] = start;
            self.voice_wave[v] = self.wave as u8;
            self.osc[v] = 1.0;
            self.s1[v] = 0.0;
            self.s2[v] = 0.0;
            self.s3[v] = 0.0;
            self.s4[v] = 0.0;
            self.cut[v] = self.base_oct + self.key[v] + self.depth[v];
            self.coef[v] = self.coef_for(self.cut[v]);
            self.coef_step[v] = 0.0;
        }
        self.tune(v);
    }

    fn cleared(&mut self) {
        self.fall.fill(0.0);
        self.osc.fill(0.0);
        self.s1.fill(0.0);
        self.s2.fill(0.0);
        self.s3.fill(0.0);
        self.s4.fill(0.0);
        self.coef.fill(0.0);
        self.coef_step.fill(0.0);
        self.wait.fill(0);
        self.phase_a.fill(0.0);
        self.phase_b.fill(0.0);
        self.phase_c.fill(0.0);
        for v in 0..CHORD_VOICES {
            self.drift[v] = v as f64 / CHORD_VOICES as f64;
        }
    }
}

impl AnalogChord {
    /// The filter's coefficient G = g / (1 + g), g = tan(pi * cutoff / sample rate), for a cutoff in octaves above 1 Hz.
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    fn coef_for(&self, octaves: f64) -> f64 {
        let mut hz = math::pow(2.0, octaves);
        if !(hz > CUT_MIN_HZ) {
            hz = CUT_MIN_HZ;
        } else if hz > self.cut_max {
            hz = self.cut_max;
        }
        let g = math::tan((PI * hz) / self.base.sr);
        g / (1.0 + g)
    }

    /// Phase increments and tables of a voice's oscillators, from its note, the detune and its wave.
    fn tune(&mut self, v: usize) {
        let cycles = self.base.hz[v] / self.base.sr;
        pitch(&mut self.inc_a, &mut self.tab_a, v, cycles * self.detune);
        pitch(&mut self.inc_b, &mut self.tab_b, v, cycles / self.detune);
        pitch(&mut self.inc_c, &mut self.tab_c, v, cycles * WAVES[self.voice_wave[v] as usize].extra);
    }
}

/// An oscillator at `cycles` per sample: its increment and the table whose harmonics all fit.
fn pitch(inc: &mut [f64; CHORD_VOICES], tab: &mut [&'static [f32]; CHORD_VOICES], v: usize, cycles: f64) {
    let harmonics = if cycles > 0.0 { (BAND_LIMIT / cycles).floor() } else { 0.0 };
    // One that does not fit at all is silent, and stands still: its phase stays in range.
    inc[v] = if harmonics >= 1.0 { cycles } else { 0.0 };
    tab[v] = saw_table(harmonics);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_octaves_are_the_logarithms_of_the_cutoffs() {
        assert_eq!(CUT_LOW_OCT, math::log2(CUT_LOW_HZ));
        assert_eq!(CUT_SPAN_OCT, math::log2(CUT_HIGH_HZ / CUT_LOW_HZ));
    }
}
