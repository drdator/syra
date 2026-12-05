//! Drum Kit B: the punchier kit. One file per voice family, [`KitB`] ties them together.

pub mod clap;
pub mod cymbals;
pub mod dsp;
pub mod hats;
pub mod kick;
#[allow(clippy::module_inception)]
pub mod kit_b;
pub mod rim;
pub mod snare;
pub mod tom;

/// Kit B voice ids in trigger-index order.
pub const KIT_B_VOICES: [&str; 11] = ["bd", "sd", "lt", "mt", "ht", "rs", "cp", "cr", "rd", "oh", "ch"];

pub use kit_b::KitB;
