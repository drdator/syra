//! Half-band FIR interpolator / decimator pair (factor 2), used to oversample the distortion
//! (port of `src/dsp/fx/halfband.ts`).
//!
//! A half-band low-pass with N = 4K - 1 taps and centre tap c = 2K - 1 has every other tap equal
//! to zero (h[i] = 0 for i - c even, i != c) and h[c] = 1/2. The polyphase decomposition therefore
//! needs only 2K multiplies per input sample for one phase, while the other phase is a pure delay.
//! Taps: Kaiser-windowed sinc with cutoff at a quarter of the high rate.
//!
//! Latency (in high-rate samples) of either filter is c = 2K - 1.

use std::f64::consts::PI;

use crate::math;

/// Zeroth-order modified Bessel function of the first kind (series), for the Kaiser window.
fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let q = (x * x) / 4.0;
    for k in 1..64 {
        let k = k as f64;
        term *= q / (k * k);
        sum += term;
        if term < sum * 1e-17 {
            break;
        }
    }
    sum
}

/// Returns the 2K non-centre taps (h[0], h[2], ..., h[4K-2]), normalized to sum to exactly 1/2.
pub fn halfband_taps(k: usize, beta: f64) -> Vec<f64> {
    let n = 4 * k - 1;
    let c = 2 * k - 1;
    let mut taps = vec![0.0; 2 * k];
    let i0b = bessel_i0(beta);
    let mut sum = 0.0;
    for p in 0..2 * k {
        let i = 2 * p;
        let t = i as f64 - c as f64; // odd
        let sinc = math::sin((PI * t) / 2.0) / ((PI * t) / 2.0);
        let r = (2 * i) as f64 / (n - 1) as f64 - 1.0;
        let w = bessel_i0(beta * math::max_js(0.0, 1.0 - r * r).sqrt()) / i0b;
        taps[p] = 0.5 * sinc * w;
        sum += taps[p];
    }
    for tap in taps.iter_mut() {
        *tap *= 0.5 / sum;
    }
    taps
}

/// 2x interpolator. `push(x)` produces two high-rate samples in `out0` (earlier) and `out1` (later).
#[derive(Clone, Debug)]
pub struct HalfbandUp {
    pub out0: f64,
    pub out1: f64,
    taps: Vec<f64>, // already scaled by 2 (zero-stuffing gain)
    n: usize,
    hist: Vec<f64>, // doubled ring buffer, newest at [pos]
    pos: usize,
    mid_offset: usize,
}

impl HalfbandUp {
    pub fn new(k: usize, beta: f64) -> Self {
        let t = halfband_taps(k, beta);
        let n = 2 * k;
        let mut taps = vec![0.0; n];
        for p in 0..n {
            taps[p] = 2.0 * t[p];
        }
        Self { out0: 0.0, out1: 0.0, taps, n, hist: vec![0.0; 2 * n], pos: 0, mid_offset: k - 1 }
    }

    #[inline]
    pub fn push(&mut self, x: f64) {
        let n = self.n;
        let pos = if self.pos == 0 { n - 1 } else { self.pos - 1 };
        self.pos = pos;
        let h = &mut self.hist;
        h[pos] = x;
        h[pos + n] = x;
        let taps = &self.taps[..n];
        let h = &h[pos..pos + n];
        let mut acc = 0.0;
        for p in 0..n {
            acc += taps[p] * h[p];
        }
        self.out0 = acc;
        self.out1 = h[self.mid_offset];
    }

    pub fn reset(&mut self) {
        self.hist.fill(0.0);
        self.pos = 0;
        self.out0 = 0.0;
        self.out1 = 0.0;
    }
}

/// 2x decimator. `push(even, odd)` consumes two consecutive high-rate samples, returns one
/// low-rate sample.
#[derive(Clone, Debug)]
pub struct HalfbandDown {
    taps: Vec<f64>,
    n: usize,
    even: Vec<f64>, // doubled ring, newest at [pos]
    pos: usize,
    odd: Vec<f64>, // ring of the last K odd samples
    odd_pos: usize,
    k: usize,
}

impl HalfbandDown {
    pub fn new(k: usize, beta: f64) -> Self {
        let n = 2 * k;
        Self { taps: halfband_taps(k, beta), n, even: vec![0.0; 2 * n], pos: 0, odd: vec![0.0; k], odd_pos: 0, k }
    }

    #[inline]
    pub fn push(&mut self, e: f64, o: f64) -> f64 {
        let n = self.n;
        let pos = if self.pos == 0 { n - 1 } else { self.pos - 1 };
        self.pos = pos;
        let ev = &mut self.even;
        ev[pos] = e;
        ev[pos + n] = e;
        let taps = &self.taps[..n];
        let ev = &ev[pos..pos + n];
        let mut acc = 0.0;
        for p in 0..n {
            acc += taps[p] * ev[p];
        }
        // odd[odd_pos] holds the odd sample from K pairs ago (ring of length K): use it, then overwrite.
        let op = self.odd_pos;
        acc += 0.5 * self.odd[op];
        self.odd[op] = o;
        self.odd_pos = if op + 1 == self.k { 0 } else { op + 1 };
        acc
    }

    pub fn reset(&mut self) {
        self.even.fill(0.0);
        self.odd.fill(0.0);
        self.pos = 0;
        self.odd_pos = 0;
    }
}
