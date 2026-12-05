//! The bass-line voice: one oscillator into a diode-ladder low-pass, with accent and slide.

pub mod bass_voice;
pub mod decimator;
pub mod diode_ladder;
pub mod oscillator;

pub use bass_voice::BassVoice;
