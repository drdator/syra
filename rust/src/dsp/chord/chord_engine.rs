//! ChordEngine: what the sound engines of the chord synth have in common. (Port of
//! `src/dsp/chord/ChordEngine.ts`.)
//!
//! An engine has eight voices. This module decides which voice plays which note and how loud each
//! is meant to be: a plain gate envelope, Attack, full level while the note is held, Release.
//! What a voice sounds like is the engine's own business (FmChord, AnalogChord): it renders the
//! voices, and with them it runs the gate envelope, a sample at a time.
//!
//! Chords: `note_on` takes all the notes of a chord at once. Notes that are struck again reuse the
//! voice that still rings with them, new ones take a silent voice or else the quietest one that
//! has been let go, so the tail of the last chord sounds on under the next. A reused voice keeps
//! going from the level it is at: nothing is cut, nothing clicks.

use super::MAX_CHORD_NOTES;
use crate::math;
use crate::util::{clamp01, exp_map, midi_to_hz, smooth_coef};

/// Notes that can sound at once: two full chords, so one can ring out under the next.
pub const CHORD_VOICES: usize = 8;

/// Peak of one note played alone; a chord of n notes gets 1 / sqrt(n) of it per note.
pub const NOTE_GAIN: f64 = 0.3;
/// An accented chord at Accent = 1 is this much louder (as a factor - 1).
const ACCENT_GAIN: f64 = 0.7;

const DECAY_MIN: f64 = 0.03;
const DECAY_MAX: f64 = 4.0;
const ATTACK_MIN: f64 = 0.002;
const ATTACK_MAX: f64 = 1.0;
const RELEASE_MIN: f64 = 0.03;
const RELEASE_MAX: f64 = 4.0;
/// The two halves of a voice are each off by up to this many cents, one up and one down.
const DETUNE_CENTS: f64 = 14.0;

/// The natural logarithm of 20.
pub const LN20: f64 = 2.995732273553991;

pub const IDLE: u8 = 0;
pub const ATTACK: u8 = 1;
pub const SUSTAIN: u8 = 2;
pub const RELEASE: u8 = 3;
/// A released voice below this level (-100 dB) is switched off.
pub const SILENCE: f64 = 1e-5;

/// Decay knob to the time a note takes to cover 95% of the way from how bright it is struck to
/// how bright it stays, in seconds.
pub fn chord_decay_seconds_for(knob: f64) -> f64 {
    exp_map(knob, DECAY_MIN, DECAY_MAX)
}

/// Attack knob to the time a note takes to reach 95% of its level, in seconds.
pub fn chord_attack_seconds_for(knob: f64) -> f64 {
    exp_map(knob, ATTACK_MIN, ATTACK_MAX)
}

/// Release knob to the time a note takes to fall to 5% once it is let go, in seconds.
pub fn chord_release_seconds_for(knob: f64) -> f64 {
    exp_map(knob, RELEASE_MIN, RELEASE_MAX)
}

/// Detune knob to how far each half of a voice is off, in cents.
pub fn chord_detune_cents_for(knob: f64) -> f64 {
    DETUNE_CENTS * clamp01(knob)
}

pub fn finite01(value: f64, fallback: f64) -> f64 {
    if value.is_finite() {
        clamp01(value)
    } else {
        fallback
    }
}

/// What every engine keeps (each engine holds one, and implements [`ChordEngine`] on top): the
/// gate envelope's knobs, and which voice plays which note at what level.
#[derive(Clone, Debug)]
pub struct ChordEngineBase {
    pub sr: f64,

    // --- gate envelope and accent ----------------------------------------------------------------
    pub attack_coef: f64,
    pub release_mul: f64,
    pub accent: f64,

    // --- voices ----------------------------------------------------------------------------------
    pub stage: [u8; CHORD_VOICES],
    pub held: [bool; CHORD_VOICES],
    pub note: [i16; CHORD_VOICES],
    pub hz: [f64; CHORD_VOICES],
    pub amp: [f64; CHORD_VOICES],
    pub level: [f64; CHORD_VOICES],
}

impl ChordEngineBase {
    pub fn new(sample_rate: f64) -> Self {
        Self {
            sr: sample_rate,
            attack_coef: 1.0,
            release_mul: 0.0,
            accent: 0.6,
            stage: [IDLE; CHORD_VOICES],
            held: [false; CHORD_VOICES],
            note: [-1; CHORD_VOICES],
            hz: [0.0; CHORD_VOICES],
            amp: [0.0; CHORD_VOICES],
            level: [0.0; CHORD_VOICES],
        }
    }

    /// The knobs every engine reads the same way: Attack, Release and Accent.
    pub fn set_envelope(&mut self, name: &str, value: f64) {
        match name {
            "attack" => {
                // Three time constants cover 95% of the way.
                self.attack_coef = smooth_coef(chord_attack_seconds_for(finite01(value, 0.0)) / 3.0, self.sr);
            }
            "release" => {
                self.release_mul = math::exp(-LN20 / (chord_release_seconds_for(finite01(value, 0.5)) * self.sr));
            }
            "accent" => {
                self.accent = finite01(value, 0.6);
            }
            _ => {}
        }
    }

    fn release(&mut self, v: usize) {
        self.held[v] = false;
        if self.stage[v] != IDLE {
            self.stage[v] = RELEASE;
        }
    }

    /// The voice for a new note: the one still ringing with that note, else a silent one, else the
    /// quietest that has been let go. (Held voices are never needed: a chord has at most half of them.)
    fn pick_voice(&self, note: f64) -> usize {
        let mut idle: Option<usize> = None;
        let mut quietest: Option<usize> = None;
        for v in 0..CHORD_VOICES {
            if self.held[v] {
                continue;
            }
            if self.stage[v] == IDLE {
                if idle.is_none() {
                    idle = Some(v);
                }
            } else if self.note[v] as f64 == note {
                return v;
            } else if match quietest {
                None => true,
                Some(q) => self.amp[v] < self.amp[q],
            } {
                quietest = Some(v);
            }
        }
        match (idle, quietest) {
            (Some(v), _) => v,
            (None, Some(v)) => v,
            (None, None) => 0,
        }
    }
}

/// What every engine implements; what they share (see [`ChordEngineBase`]) is in the provided
/// methods.
pub trait ChordEngine {
    fn base(&self) -> &ChordEngineBase;

    fn base_mut(&mut self) -> &mut ChordEngineBase;

    /// A normalized knob, or for `ratio` the position of the engine's selector.
    fn set_param(&mut self, name: &str, value: f64);

    /// Add (not overwrite) the sounding voices to `out[from..to)`.
    fn render(&mut self, out: &mut [f32], from: usize, to: usize);

    /// A voice has been given a note: `hz`, `level`, `stage` and `held` are set. `fresh` says it
    /// starts from silence (its `amp` is 0); otherwise it still rings and must go on without a jump.
    fn struck(&mut self, v: usize, fresh: bool, accent: bool);

    /// Every voice has been silenced: clear what the engine keeps per voice.
    fn cleared(&mut self);

    #[allow(clippy::needless_range_loop, clippy::manual_range_contains)]
    fn note_on(&mut self, notes: &[f64], count: usize, accent: bool, legato: bool) {
        let n = count.min(notes.len()).min(MAX_CHORD_NOTES);
        let b = self.base_mut();
        let mut tied = false;
        if legato {
            for v in 0..CHORD_VOICES {
                if b.held[v] {
                    tied = true;
                }
            }
        }

        // Let go of what the new chord does not hold on to.
        for v in 0..CHORD_VOICES {
            if !b.held[v] {
                continue;
            }
            let mut keep = false;
            if tied {
                for j in 0..n {
                    if notes[j] == b.note[v] as f64 {
                        keep = true;
                    }
                }
            }
            if !keep {
                b.release(v);
            }
        }

        let level = (NOTE_GAIN / (if n > 0 { n as f64 } else { 1.0 }).sqrt())
            * (if accent { 1.0 + ACCENT_GAIN * b.accent } else { 1.0 });
        for j in 0..n {
            let note = notes[j];
            if !(note >= 0.0 && note <= 127.0) {
                continue;
            }
            let b = self.base();
            let mut sounding = false;
            for v in 0..CHORD_VOICES {
                if b.held[v] && b.note[v] as f64 == note {
                    sounding = true;
                }
            }
            // A tied note keeps sounding; so does the first of two equal notes in one chord.
            if sounding {
                continue;
            }
            let v = b.pick_voice(note);
            strike(self, v, note, level, accent);
        }
    }

    fn note_off(&mut self) {
        let b = self.base_mut();
        for v in 0..CHORD_VOICES {
            if b.held[v] {
                b.release(v);
            }
        }
    }

    fn reset(&mut self) {
        let b = self.base_mut();
        b.stage.fill(IDLE);
        b.held.fill(false);
        b.note.fill(-1);
        b.amp.fill(0.0);
        self.cleared();
    }

    /// Number of voices that are making sound (for tests and meters).
    fn active_voices(&self) -> usize {
        let b = self.base();
        let mut n = 0;
        for v in 0..CHORD_VOICES {
            if b.stage[v] != IDLE {
                n += 1;
            }
        }
        n
    }
}

fn strike<E: ChordEngine + ?Sized>(engine: &mut E, v: usize, note: f64, level: f64, accent: bool) {
    let b = engine.base_mut();
    let fresh = b.stage[v] == IDLE;
    b.note[v] = note as i16;
    b.hz[v] = midi_to_hz(note);
    b.held[v] = true;
    b.stage[v] = ATTACK;
    b.level[v] = level;
    if fresh {
        b.amp[v] = 0.0;
    }
    engine.struck(v, fresh, accent);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ln20_is_the_logarithm_of_20() {
        assert_eq!(LN20, math::ln(20.0));
    }
}
