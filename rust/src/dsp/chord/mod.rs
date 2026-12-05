//! The chord track's sound: the polyphonic synth with its two engines, and what it is built
//! around of the chord model (`src/model/chords.ts`): the modes of the synth with what its
//! selector chooses in each, the FM ratios and the analog waves.
//!
//! Every list is saved by index (the `chord.ratio` and `chord.mode` params), so entries are only
//! ever added at the end and never reordered.

pub mod analog_chord;
pub mod chord_engine;
pub mod chord_synth;
pub mod fm_chord;
pub mod saw_tables;

pub use chord_engine::CHORD_VOICES;
pub use chord_synth::ChordSynth;

/// The most notes a chord has (and the most the chord synth is asked to strike at once).
pub const MAX_CHORD_NOTES: usize = 4;

/// `chord.ratio` options: the frequency of the FM modulator as a multiple of the note's. Whole
/// numbers give harmonic tones (1 full, 2 hollow, higher ones glassy), 0.5 adds the octave below,
/// 3.5 is the bell.
pub const CHORD_RATIOS: [f64; 8] = [0.5, 1.0, 2.0, 3.0, 3.5, 4.0, 5.0, 7.0];

/// What `chord.ratio` chooses in analog mode: the oscillators of a voice. Every wave has a pair
/// tuned apart by Detune; three add a third oscillator that is not detuned.
///
/// ```text
///   Sub     two saws and a square an octave below
///   Saw     two saws
///   Square  two squares: hollow, the odd harmonics only
///   Pulse   two narrow pulses (a quarter wide): thin and nasal
///   PWM     two pulses whose widths drift slowly, each voice at its own pace
///   Mix     two saws and a square
///   Octave  two saws and a saw an octave above
///   Fifth   two saws and a saw a fifth above
/// ```
///
/// There are as many as there are ratios, and the plain one is in the same place (the default).
pub const CHORD_WAVES: [&str; 8] = ["Sub", "Saw", "Square", "Pulse", "PWM", "Mix", "Octave", "Fifth"];

/// `chord.mode` options, by name: how the chord synth makes its sound. The seven controls keep
/// their place and their job in every mode (a selector, how bright a note is struck, how fast it
/// mellows, Attack, Release, Detune, Accent); the first two go by the name of what they do in the
/// mode.
///
/// ```text
///   FM  two sines, one bending the other: electric pianos, bells, glass
///   VA  virtual analog: sawtooth and pulse waves through a low-pass filter that closes after
///       the strike: stabs, pads, strings
/// ```
pub const CHORD_MODES: [&str; 2] = ["FM", "VA"];

pub const CHORD_MODE_FM: usize = 0;
pub const CHORD_MODE_ANALOG: usize = 1;
