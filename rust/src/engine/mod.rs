//! The engine core: sequencer, song state, mixer and effect routing (port of
//! `src/engine/core`), the message protocol hosts drive it with, and offline rendering.

pub mod automation;
pub mod chords;
pub mod channel_filter;
pub mod ducker;
pub mod events;
pub mod ids;
pub mod insert_slot;
pub mod message;
pub mod params;
pub mod position_queue;
pub mod render;
pub mod routes;
pub mod song_state;
pub mod step_clock;
pub mod synth_core;

pub use synth_core::SynthCore;
