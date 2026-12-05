//! The DSP units. Each family is behind its own feature so it can be built and tested alone.
//!
//! Rules for every unit (from `src/dsp/types.ts`):
//!  - The constructor takes the sample rate (44100, 48000, 88200, 96000 must all work).
//!  - `process` is called with arbitrary sub-block ranges `[from, to)`, from 0 samples up to a
//!    full block, because the engine splits blocks at sequencer events. `from == to` is a no-op.
//!  - No allocation inside `process`, `note_on`, `trigger` or `set_param`.
//!  - Deterministic: noise comes from [`crate::util::Rng`] only.
//!  - Never output NaN or infinity, whatever the parameter values.
//!  - `set_param` takes normalized values (knobs 0..1, switches 0|1, selects an index), clamps
//!    them, ignores unknown names, and smooths what would otherwise click.
//!  - `reset` returns to the just-constructed sound state but keeps parameter values.

#[cfg(feature = "bass")]
pub mod bass;
#[cfg(feature = "chord")]
pub mod chord;
pub mod drums;
#[cfg(any(feature = "fx_dyn", feature = "fx_time"))]
pub mod fx;
