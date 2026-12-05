//! Kit A: the warm analog-style kit. Every sound is synthesized (see the voice files for each
//! voice's design).

pub mod clap;
pub mod cowbell;
pub mod dsp;
pub mod kick;
pub mod kit_a;
pub mod metal;
pub mod rim;
pub mod snare;
pub mod tom;

pub use kit_a::KitA;

/// Voice ids in trigger-index order.
pub const KIT_A_VOICES: [&str; 11] = ["bd", "sd", "lt", "mt", "ht", "rs", "cp", "cb", "cy", "oh", "ch"];
