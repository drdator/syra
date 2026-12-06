//! Tiny helpers shared by all DSP units. Behaviour is fixed: renders
//! must stay identical.

use crate::math;

/// Deterministic PRNG (xorshift32) for noise sources. DSP code never uses any other randomness,
/// so two renders of the same song are identical.
#[derive(Clone, Debug)]
pub struct Rng {
    s: u32,
}

impl Default for Rng {
    fn default() -> Self {
        Self::new(0x9e37_79b9)
    }
}

impl Rng {
    /// `seed` is taken as a 32-bit integer (JS `seed | 0`); 0 becomes 1.
    pub fn new(seed: u32) -> Self {
        Self { s: if seed == 0 { 1 } else { seed } }
    }

    /// From a JS number, with `seed | 0 || 1`.
    pub fn from_f64(seed: f64) -> Self {
        Self::new(math::to_int32(seed) as u32)
    }

    pub fn seed(&mut self, seed: u32) {
        self.s = if seed == 0 { 1 } else { seed };
    }

    /// Next raw 32-bit unsigned integer.
    #[inline(always)]
    pub fn next_u32(&mut self) -> u32 {
        let mut x = self.s;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.s = x;
        x
    }

    /// Uniform in [0, 1).
    #[inline(always)]
    pub fn next(&mut self) -> f64 {
        self.next_u32() as f64 / 4294967296.0
    }

    /// White noise sample, uniform in [-1, 1).
    #[inline(always)]
    pub fn noise(&mut self) -> f64 {
        self.next_u32() as f64 / 2147483648.0 - 1.0
    }
}

#[inline(always)]
pub fn clamp(x: f64, lo: f64, hi: f64) -> f64 {
    if x < lo {
        lo
    } else if x > hi {
        hi
    } else {
        x
    }
}

#[inline(always)]
pub fn clamp01(x: f64) -> f64 {
    if x < 0.0 {
        0.0
    } else if x > 1.0 {
        1.0
    } else {
        x
    }
}

#[inline(always)]
pub fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

/// Exponential map of a normalized value onto [min, max] (both > 0): equal ratios per equal knob
/// travel.
#[inline]
pub fn exp_map(norm: f64, min: f64, max: f64) -> f64 {
    min * math::pow(max / min, clamp01(norm))
}

#[inline]
pub fn midi_to_hz(note: f64) -> f64 {
    440.0 * math::pow(2.0, (note - 69.0) / 12.0)
}

#[inline]
pub fn db_to_gain(db: f64) -> f64 {
    math::pow(10.0, db / 20.0)
}

#[inline]
pub fn gain_to_db(gain: f64) -> f64 {
    20.0 * math::log10(if gain < 1e-12 { 1e-12 } else { gain })
}

/// One-pole smoothing coefficient for a time constant in seconds: `y += coef * (target - y)`.
#[inline]
pub fn smooth_coef(seconds: f64, sample_rate: f64) -> f64 {
    if seconds <= 0.0 {
        1.0
    } else {
        1.0 - math::exp(-1.0 / (seconds * sample_rate))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rng_gives_the_numbers_it_always_gave() {
        // Every noise source hangs on these: another sequence is another sound.
        let mut r = Rng::default();
        let got: Vec<u32> = (0..4).map(|_| r.next_u32()).collect();
        assert_eq!(got, vec![1_359_758_873, 3_761_132_862, 2_075_758_394, 25_405_621]);
        let mut z = Rng::new(0);
        let mut one = Rng::new(1);
        assert_eq!(z.next_u32(), one.next_u32());
    }

    #[test]
    fn clamp_keeps_nan_like_js() {
        // `x < lo ? lo : x > hi ? hi : x` passes NaN through.
        assert!(clamp(f64::NAN, 0.0, 1.0).is_nan());
        assert!(clamp01(f64::NAN).is_nan());
    }
}
