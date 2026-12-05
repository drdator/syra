//! ChordSynth: the polyphonic synth of the chord track. (Port of `src/dsp/chord/ChordSynth.ts`.)
//!
//! It has one sound engine per mode (CHORD_MODES): FM (FmChord: two sines, one bending the other)
//! and Analog (AnalogChord: sawtooth and pulse waves through a low-pass filter). Each engine has
//! eight voices of its own and plays chords the same way (ChordEngine): all the notes at once, and
//! the tail of the last chord sounds on under the next.
//!
//! The controls keep their job in every mode, and every engine hears all of them: the selector
//! (`ratio`: the FM ratio, the analog wave), how bright a note is struck (`fm`: the FM index, the
//! filter's cutoff), how fast it mellows (`decay`), Attack, Release, Detune and Accent.
//!
//! Mode only counts for the chords struck after it was changed. A chord that is held goes on in
//! the engine it was struck in until it is let go or the next chord comes, and its tail rings out
//! there, under the first chord of the new mode. So changing mode never cuts or clicks.

use super::analog_chord::AnalogChord;
use super::chord_engine::ChordEngine;
use super::fm_chord::FmChord;
use super::{CHORD_MODES, CHORD_MODE_FM};
use crate::math;

/// One engine per mode in CHORD_MODES.
const ENGINES: usize = CHORD_MODES.len();

/// The polyphonic synth of the chord track: all the notes of a chord are struck and let go together.
pub struct ChordSynth {
    fm: FmChord,
    analog: AnalogChord,
    mode: usize,
}

impl ChordSynth {
    pub fn new(sample_rate: f64) -> Self {
        Self { fm: FmChord::new(sample_rate), analog: AnalogChord::new(sample_rate), mode: CHORD_MODE_FM }
    }

    /// The engines, in CHORD_MODES order.
    fn engine(&self, m: usize) -> &dyn ChordEngine {
        match m {
            0 => &self.fm,
            _ => &self.analog,
        }
    }

    fn engine_mut(&mut self, m: usize) -> &mut dyn ChordEngine {
        match m {
            0 => &mut self.fm,
            _ => &mut self.analog,
        }
    }

    /// mode: index into CHORD_MODES, how the sound is made: 0 = FM, 1 = VA (virtual analog). It
    /// counts for the chords struck after it was set; what sounds already goes on as it was
    /// struck, and rings out under the next chord.
    /// ratio: a selector of eight positions. FM: index into CHORD_RATIOS, the modulator's frequency
    /// as a multiple of the note's. VA: index into CHORD_WAVES, what the oscillators play.
    /// fm: the brightness. FM: how far the modulator bends the carrier. VA: the filter's cutoff.
    /// decay: how long the brightness of a strike takes to fall away (the FM amount, or the
    /// filter's envelope). attack / release / detune / accent: normalized knobs, the same in every
    /// mode. Every knob is heard in every mode, whichever is on.
    pub fn set_param(&mut self, name: &str, value: f64) {
        if name == "mode" {
            if !value.is_finite() {
                return;
            }
            let m = math::round_js(value);
            self.mode = if m < 0.0 {
                0
            } else if m >= ENGINES as f64 {
                ENGINES - 1
            } else {
                m as usize
            };
            return;
        }
        for m in 0..ENGINES {
            self.engine_mut(m).set_param(name, value);
        }
    }

    /// Gate on for the chord `notes[0..count)`, MIDI notes, at most `MAX_CHORD_NOTES` of them.
    /// legato = false: a new chord. Whatever is held is let go and every note is struck.
    /// legato = true : tied to the chord that is held. Notes the two share keep sounding and are
    ///                 not struck again, the rest of the old chord is let go, the rest of the new
    ///                 one is struck. If nothing is held, treat it as legato = false.
    /// Notes that were let go earlier keep ringing out under the new chord.
    pub fn note_on(&mut self, notes: &[f64], count: usize, accent: bool, legato: bool) {
        // What another engine still holds was struck before the mode changed: the new chord takes over.
        for m in 0..ENGINES {
            if m != self.mode {
                self.engine_mut(m).note_off();
            }
        }
        self.engine_mut(self.mode).note_on(notes, count, accent, legato);
    }

    /// Gate off: let go of every held note.
    pub fn note_off(&mut self) {
        for m in 0..ENGINES {
            self.engine_mut(m).note_off();
        }
    }

    /// Write (overwrite, not add) mono samples into `out[from..to)`.
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize) {
        if to <= from {
            return;
        }
        out[from..to].fill(0.0);
        for m in 0..ENGINES {
            self.engine_mut(m).render(out, from, to);
        }
    }

    pub fn reset(&mut self) {
        for m in 0..ENGINES {
            self.engine_mut(m).reset();
        }
    }

    /// Number of voices that are making sound, in all engines (for tests and meters).
    pub fn active_voices(&self) -> usize {
        let mut n = 0;
        for m in 0..ENGINES {
            n += self.engine(m).active_voices();
        }
        n
    }

    /// What voice `v` of the engine of mode `m` is doing (for tests): its envelope stage (0 idle,
    /// 1 attack, 2 sustain, 3 release), whether it is held, and its note (-1 when it is silent).
    #[doc(hidden)]
    pub fn voice_state(&self, m: usize, v: usize) -> (u8, bool, i16) {
        let b = self.engine(m).base();
        (b.stage[v], b.held[v], b.note[v])
    }
}
