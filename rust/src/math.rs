//! Math with JavaScript's meaning, the same on every target.
//!
//! The engine was first written in TypeScript, and it still renders what that one did: its
//! arithmetic follows JS. Every number is an `f64`, and the helpers here have the rounding and
//! integer-conversion rules of their `Math.*` namesakes. (The songs, and the app around the
//! engine, are JavaScript's to this day: a value means the same on both sides.)
//!
//! Transcendental functions come from the pure-Rust `libm` crate, never from `std` (`f64::sin`
//! and friends call the platform's C library, which differs between macOS, iOS and WebAssembly).
//! With `libm` a song renders to the same samples on every target.
//!
//! `sqrt`, `abs`, `floor`, `ceil`, `trunc` are exact in IEEE 754, so the `std` methods are fine.

#[inline(always)]
pub fn sin(x: f64) -> f64 {
    libm::sin(x)
}

#[inline(always)]
pub fn cos(x: f64) -> f64 {
    libm::cos(x)
}

#[inline(always)]
pub fn tan(x: f64) -> f64 {
    libm::tan(x)
}

#[inline(always)]
pub fn atan(x: f64) -> f64 {
    libm::atan(x)
}

#[inline(always)]
pub fn atan2(y: f64, x: f64) -> f64 {
    libm::atan2(y, x)
}

#[inline(always)]
pub fn sinh(x: f64) -> f64 {
    libm::sinh(x)
}

#[inline(always)]
pub fn cosh(x: f64) -> f64 {
    libm::cosh(x)
}

#[inline(always)]
pub fn tanh(x: f64) -> f64 {
    libm::tanh(x)
}

/// `Math.exp`.
#[inline(always)]
pub fn exp(x: f64) -> f64 {
    libm::exp(x)
}

/// `Math.expm1`.
#[inline(always)]
pub fn expm1(x: f64) -> f64 {
    libm::expm1(x)
}

/// `Math.log` (natural logarithm).
#[inline(always)]
pub fn ln(x: f64) -> f64 {
    libm::log(x)
}

/// `Math.log1p`.
#[inline(always)]
pub fn ln_1p(x: f64) -> f64 {
    libm::log1p(x)
}

/// `Math.log2`.
#[inline(always)]
pub fn log2(x: f64) -> f64 {
    libm::log2(x)
}

/// `Math.log10`.
#[inline(always)]
pub fn log10(x: f64) -> f64 {
    libm::log10(x)
}

/// `Math.pow`. (Differs from JS only where JS departs from IEEE: `pow(1, NaN)` and
/// `pow(±1, ±∞)` are NaN in JS and 1 here. No engine code relies on those.)
#[inline(always)]
pub fn pow(x: f64, y: f64) -> f64 {
    libm::pow(x, y)
}

/// `Math.cbrt`.
#[inline(always)]
pub fn cbrt(x: f64) -> f64 {
    libm::cbrt(x)
}

/// `Math.hypot(x, y)`.
#[inline(always)]
pub fn hypot(x: f64, y: f64) -> f64 {
    libm::hypot(x, y)
}

/// `Math.round`: to the nearest integer, halves toward +∞ (`-2.5` gives `-2`; Rust's `round`
/// gives `-3`).
#[inline(always)]
pub fn round_js(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

/// `Math.sign`: -1, 0 or 1 (NaN for NaN; Rust's `signum` gives ±1 for ±0).
#[inline(always)]
pub fn sign_js(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        x
    }
}

/// `Math.fround`: round to single precision and back.
#[inline(always)]
pub fn fround(x: f64) -> f64 {
    x as f32 as f64
}

/// `Math.max(a, b)`: NaN if either is NaN (Rust's `f64::max` ignores a NaN).
#[inline(always)]
pub fn max_js(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// `Math.min(a, b)`: NaN if either is NaN.
#[inline(always)]
pub fn min_js(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

/// `x | 0`: ToInt32. Truncates toward zero and wraps modulo 2^32; NaN and ±∞ give 0.
#[inline(always)]
pub fn to_int32(x: f64) -> i32 {
    if !x.is_finite() {
        return 0;
    }
    let t = x.trunc();
    if t >= -2147483648.0 && t <= 2147483647.0 {
        return t as i32;
    }
    // Wrap modulo 2^32 (rem_euclid keeps it in [0, 2^32)).
    let m = t.rem_euclid(4294967296.0);
    (m as u64) as u32 as i32
}

/// `x >>> 0`: ToUint32.
#[inline(always)]
pub fn to_uint32(x: f64) -> u32 {
    to_int32(x) as u32
}

/// `Number.isFinite`.
#[inline(always)]
pub fn is_finite(x: f64) -> bool {
    x.is_finite()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_follows_js() {
        assert_eq!(round_js(2.5), 3.0);
        assert_eq!(round_js(-2.5), -2.0);
        assert_eq!(round_js(-2.6), -3.0);
        assert_eq!(round_js(0.49999999999999994), 0.0);
        assert_eq!(round_js(-0.2), -0.0);
        assert!(round_js(f64::NAN).is_nan());
    }

    #[test]
    fn int_conversions_follow_js() {
        assert_eq!(to_int32(3.9), 3);
        assert_eq!(to_int32(-3.9), -3);
        assert_eq!(to_int32(4294967296.0 + 5.0), 5);
        assert_eq!(to_int32(2147483648.0), -2147483648);
        assert_eq!(to_int32(f64::NAN), 0);
        assert_eq!(to_int32(f64::INFINITY), 0);
        assert_eq!(to_uint32(-1.0), 4294967295);
    }

    #[test]
    fn min_max_sign() {
        assert!(max_js(f64::NAN, 1.0).is_nan());
        assert!(min_js(1.0, f64::NAN).is_nan());
        assert_eq!(max_js(1.0, 2.0), 2.0);
        assert_eq!(sign_js(-3.0), -1.0);
        assert_eq!(sign_js(0.0), 0.0);
    }
}
