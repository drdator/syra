//! 2:1 decimator: linear-phase half-band FIR (Kaiser-windowed sinc) followed by dropping every
//! other sample. Coefficients are computed in the constructor; every second tap of a half-band
//! filter is zero, so only the centre tap and the odd-offset pairs are evaluated.
//! Port of `src/dsp/bass/Decimator.ts`.

use std::f64::consts::PI;

use crate::math;

const HALF_TAPS: usize = 31; // filter length 2*31+1 = 63
const KAISER_BETA: f64 = 9.0; // about -90 dB stopband

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let q = (x * x) / 4.0;
    for k in 1..50 {
        let k = k as f64;
        term *= q / (k * k);
        sum += term;
        if term < 1e-17 * sum {
            break;
        }
    }
    sum
}

pub struct Decimator2 {
    /// pair coefficients for offsets 1, 3, 5, ... from the centre
    coefs: Vec<f64>,
    center: f64,
    /// double-length ring so a contiguous window can always be read
    buf: Vec<f64>,
    len: usize,
    pos: usize,
}

impl Default for Decimator2 {
    fn default() -> Self {
        Self::new()
    }
}

impl Decimator2 {
    pub fn new() -> Self {
        let m = HALF_TAPS;
        let pairs = (m + 1) >> 1;
        let mut coefs = vec![0.0; pairs];
        let mut center = 0.5;
        let i0b = bessel_i0(KAISER_BETA);
        let mut sum = center;
        for p in 0..pairs {
            let n = (2 * p + 1) as f64; // offset from centre
            let sinc = math::sin((PI * n) / 2.0) / (PI * n); // = 0.5*sinc(n/2)
            let r = n / m as f64;
            let w = bessel_i0(KAISER_BETA * math::max_js(0.0, 1.0 - r * r).sqrt()) / i0b;
            coefs[p] = sinc * w;
            sum += 2.0 * sinc * w;
        }
        // normalize DC gain to exactly 1
        for p in 0..pairs {
            coefs[p] /= sum;
        }
        center /= sum;
        let len = 2 * m + 1;
        Self { coefs, center, buf: vec![0.0; 2 * len], len, pos: 0 }
    }

    #[inline(always)]
    fn push(&mut self, x: f64) {
        let p = if self.pos == 0 { self.len - 1 } else { self.pos - 1 };
        self.pos = p;
        self.buf[p] = x;
        self.buf[p + self.len] = x;
    }

    /// Feed two input samples (older first), get one output sample.
    #[inline]
    pub fn process(&mut self, x0: f64, x1: f64) -> f64 {
        self.push(x0);
        self.push(x1);
        // newest sample is at buf[pos], oldest at buf[pos + len - 1]; centre at pos + M
        let b = &self.buf;
        let c = self.pos + HALF_TAPS;
        let mut acc = self.center * b[c];
        let coefs = &self.coefs;
        let mut n = 1;
        for p in 0..coefs.len() {
            acc += coefs[p] * (b[c - n] + b[c + n]);
            n += 2;
        }
        acc
    }

    pub fn reset(&mut self) {
        self.buf.fill(0.0);
        self.pos = 0;
    }
}
