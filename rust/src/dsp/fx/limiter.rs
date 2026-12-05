//! Look-ahead brickwall peak limiter for the master bus, stereo-linked
//! (port of `src/dsp/fx/Limiter.ts`).
//!
//! L = round(1.5 ms * fs) look-ahead window; the audio is delayed by D = L - 1 samples.
//! Per sample:
//!   p      = max(|l|, |r|)
//!   need   = p > CEIL ? CEIL / p : 1                      gain this sample needs
//!   m      = min(need over the last L samples)           sliding minimum (monotonic deque, O(1))
//!   r      = m if m < r else r + (m - r) * release        instant attack, 80 ms exponential release
//!   gain   = mean(r over the last L samples)              box filter: a linear-ish fade-in over L
//!   out    = delayed input (D samples ago) * gain
//! Why this is a guarantee and not an approximation: for the sample x[t] that leaves the delay at
//! time t + D, the box window covers r[t .. t+L-1]; each of those r values is <= m at that time,
//! and each such m window contains sample t, so every term is <= need[t] and so is their mean.
//! Hence |out| <= CEIL for every input. A final clamp to +/-CEIL catches float rounding in the
//! running sum (it is recomputed exactly once per window to stop drift) and non-finite input is
//! replaced by 0.
//! Transparency: while every peak stays <= CEIL, need = m = r = 1 and the running sum is exactly
//! L, so gain is exactly 1.0 and the output is the input delayed by D samples, bit for bit. After a
//! limiting event the release snaps to exactly 1 once within 1e-6 of it.

use crate::math;

pub const LIMITER_CEILING: f64 = 0.98;
const LOOKAHEAD: f64 = 0.0015;
const RELEASE: f64 = 0.08;

#[derive(Clone, Debug)]
pub struct Limiter {
    sample_rate: f64,
    /// Look-ahead window length in samples.
    window: usize,
    /// Output latency in samples.
    latency: usize,

    dl: Vec<f32>, // audio delay rings, length D (+1 to allow D = 0)
    dr: Vec<f32>,
    dpos: usize,

    // sliding-minimum deque over `need`, indexes into a ring of capacity window
    q_val: Vec<f64>,
    q_idx: Vec<f64>,
    q_head: usize,
    q_len: usize,
    n: f64, // sample counter (float64, exact up to 2^53)

    // release envelope and box filter
    r: f64,
    rel_coef: f64,
    box_r: Vec<f64>,
    bpos: usize,
    sum: f64,
}

impl Limiter {
    pub fn new(sample_rate: f64) -> Self {
        let window = math::max_js(1.0, math::round_js(LOOKAHEAD * sample_rate)) as usize;
        let latency = window - 1;
        Self {
            sample_rate,
            window,
            latency,
            dl: vec![0.0; latency + 1],
            dr: vec![0.0; latency + 1],
            dpos: 0,
            q_val: vec![0.0; window + 1],
            q_idx: vec![0.0; window + 1],
            q_head: 0,
            q_len: 0,
            n: 0.0,
            r: 1.0,
            rel_coef: 1.0 - math::exp(-1.0 / (RELEASE * sample_rate)),
            box_r: vec![1.0; window],
            bpos: 0,
            sum: window as f64,
        }
    }

    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    /// Look-ahead window length in samples.
    pub fn window(&self) -> usize {
        self.window
    }

    /// Output latency in samples.
    pub fn latency(&self) -> usize {
        self.latency
    }

    /// Process stereo in place.
    pub fn process_stereo(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize) {
        let w = self.window;
        let wf = w as f64;
        let d = self.latency;
        let cap = w + 1;
        let q_val = &mut self.q_val;
        let q_idx = &mut self.q_idx;
        let box_r = &mut self.box_r;
        let dl = &mut self.dl;
        let dr = &mut self.dr;
        for i in from..to {
            let mut a = l[i] as f64;
            let mut b = r[i] as f64;
            if a.is_nan() || a == f64::INFINITY || a == f64::NEG_INFINITY {
                a = 0.0;
            }
            if b.is_nan() || b == f64::INFINITY || b == f64::NEG_INFINITY {
                b = 0.0;
            }
            let pa = if a < 0.0 { -a } else { a };
            let pb = if b < 0.0 { -b } else { b };
            let p = if pa > pb { pa } else { pb };
            let need = if p > LIMITER_CEILING { LIMITER_CEILING / p } else { 1.0 };

            // sliding minimum over the last W samples
            let n = self.n;
            while self.q_len > 0 {
                let back_pos = (self.q_head + self.q_len - 1) % cap;
                if q_val[back_pos] >= need {
                    self.q_len -= 1;
                } else {
                    break;
                }
            }
            let ins = (self.q_head + self.q_len) % cap;
            q_val[ins] = need;
            q_idx[ins] = n;
            self.q_len += 1;
            if q_idx[self.q_head] <= n - wf {
                self.q_head = (self.q_head + 1) % cap;
                self.q_len -= 1;
            }
            let m = q_val[self.q_head];
            self.n = n + 1.0;

            // instant attack, exponential release
            let mut rr = self.r;
            if m < rr {
                rr = m;
            } else {
                rr += (m - rr) * self.rel_coef;
                if m == 1.0 && rr > 1.0 - 1e-6 {
                    rr = 1.0;
                }
            }
            self.r = rr;

            // box average of r over the last W samples
            let bp = self.bpos;
            self.sum += rr - box_r[bp];
            box_r[bp] = rr;
            if bp + 1 == w {
                self.bpos = 0;
                // recompute exactly once per window: no accumulated rounding drift
                let mut s = 0.0;
                for j in 0..w {
                    s += box_r[j];
                }
                self.sum = s;
            } else {
                self.bpos = bp + 1;
            }
            let gain = if self.sum == wf { 1.0 } else { self.sum / wf };

            // delay the audio by D samples
            let mut ya: f64;
            let mut yb: f64;
            if d == 0 {
                ya = a;
                yb = b;
            } else {
                let dp = self.dpos;
                ya = dl[dp] as f64;
                yb = dr[dp] as f64;
                dl[dp] = a as f32;
                dr[dp] = b as f32;
                self.dpos = if dp + 1 == d { 0 } else { dp + 1 };
            }
            ya *= gain;
            yb *= gain;
            if ya > LIMITER_CEILING {
                ya = LIMITER_CEILING;
            } else if ya < -LIMITER_CEILING {
                ya = -LIMITER_CEILING;
            }
            if yb > LIMITER_CEILING {
                yb = LIMITER_CEILING;
            } else if yb < -LIMITER_CEILING {
                yb = -LIMITER_CEILING;
            }
            l[i] = ya as f32;
            r[i] = yb as f32;
        }
    }

    pub fn reset(&mut self) {
        self.dl.fill(0.0);
        self.dr.fill(0.0);
        self.dpos = 0;
        self.q_head = 0;
        self.q_len = 0;
        self.n = 0.0;
        self.r = 1.0;
        self.box_r.fill(1.0);
        self.bpos = 0;
        self.sum = self.window as f64;
    }
}
