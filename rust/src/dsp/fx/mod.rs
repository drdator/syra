//! The effects: per-device distortion, the delay and reverb sends, the compressor, the
//! pattern-controlled filter and the master limiter.

#[cfg(feature = "fx_dyn")]
pub mod compressor;
#[cfg(feature = "fx_dyn")]
pub mod distortion;
#[cfg(feature = "fx_dyn")]
pub mod halfband;
#[cfg(feature = "fx_dyn")]
pub mod limiter;

#[cfg(feature = "fx_time")]
pub mod delay;
#[cfg(feature = "fx_time")]
pub mod pattern_filter;
#[cfg(feature = "fx_time")]
pub mod reverb;

#[cfg(feature = "fx_dyn")]
pub use compressor::Compressor;
#[cfg(feature = "fx_dyn")]
pub use distortion::Distortion;
#[cfg(feature = "fx_dyn")]
pub use limiter::Limiter;

#[cfg(feature = "fx_time")]
pub use delay::Delay;
#[cfg(feature = "fx_time")]
pub use pattern_filter::PatternFilter;
#[cfg(feature = "fx_time")]
pub use reverb::Reverb;
