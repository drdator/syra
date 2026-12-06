//! SYRA's audio engine.
//!
//! One engine for every host: compiled to WebAssembly for the browser's AudioWorklet and to a
//! static library for the iOS app. The host talks to it through the C API in [`ffi`].
//!
//! Layout:
//!  - [`math`], [`util`]: arithmetic helpers shared by everything.
//!  - [`dsp`]: the sound: bass voices, chord synth, drum kits, effects.
//!  - [`engine`]: sequencer, song state, mixer (drives the DSP units), the message protocol.
//!  - [`host`]: the engine behind a realtime audio callback, fed from another thread.
//!  - [`ffi`]: the C API.
//!
//! It renders the same samples on every target: see README.md for the rules that keep it so, and
//! TESTING.md for how that is checked.

pub mod math;
pub mod util;

pub mod dsp;

#[cfg(feature = "core")]
pub mod engine;
#[cfg(feature = "core")]
pub mod ffi;
#[cfg(all(feature = "core", not(target_family = "wasm")))]
pub mod host;
