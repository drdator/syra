//! Small DSP building blocks private to Kit B. Everything here is
//! allocation-free after construction and deterministic.

use crate::math;

/// ln(1000): an exponential that falls by this many nepers has dropped 60 dB.
const LN1000: f64 = 6.907755278982137;

/// Envelopes and generators below this level are treated as finished (-80 dB re. the hit's start).
pub const ENV_FLOOR: f64 = 1e-4;

/// Per-sample multiplier of an exponential decay that falls 60 dB in `t60` seconds.
#[inline]
pub fn t60_mul(t60: f64, sample_rate: f64) -> f64 {
    math::exp(-LN1000 / (math::max_js(t60, 1e-4) * sample_rate))
}

/// Knob value sanitiser: clamps to 0..1 and maps NaN to 0.
#[inline]
pub fn knob(v: f64) -> f64 {
    if v > 0.0 {
        if v < 1.0 {
            v
        } else {
            1.0
        }
    } else {
        0.0
    }
}

/// Level knob taper: square law, 0 -> silence, the default 0.8 -> unity, 1 -> +3.9 dB.
/// Half travel (0.4) is -12 dB, which feels even on a fader-like knob.
#[inline]
pub fn level_taper(level: f64) -> f64 {
    let l = knob(level);
    (l * l) / 0.64
}

/// Cheap rational soft clipper (tanh-like for |x| < 3, hard limited to +/-1 beyond).
#[inline]
pub fn soft_clip(x: f64) -> f64 {
    if x > 3.0 {
        return 1.0;
    }
    if x < -3.0 {
        return -1.0;
    }
    let x2 = x * x;
    (x * (27.0 + x2)) / (27.0 + 9.0 * x2)
}

/// Topology-preserving-transform state variable filter (trapezoidal integration, so the
/// response is the same at every sample rate up to the warp). Coefficients are set with `set`,
/// which costs a `tan`; voices call it at trigger time or when a knob moves, never per sample.
/// After `tick`, `bp` and `hp` hold the band-pass and high-pass outputs; `tick` returns low-pass.
pub struct Svf {
    sample_rate: f64,
    ic1: f64,
    ic2: f64,
    a1: f64,
    a2: f64,
    a3: f64,
    k: f64,
    pub bp: f64,
    pub hp: f64,
}

impl Svf {
    pub fn new(sample_rate: f64) -> Self {
        Self { sample_rate, ic1: 0.0, ic2: 0.0, a1: 0.0, a2: 0.0, a3: 0.0, k: 1.0, bp: 0.0, hp: 0.0 }
    }

    pub fn set(&mut self, freq: f64, q: f64) {
        let f = math::min_js(math::max_js(freq, 10.0), self.sample_rate * 0.45);
        let g = math::tan((std::f64::consts::PI * f) / self.sample_rate);
        self.k = 1.0 / math::max_js(q, 0.05);
        self.a1 = 1.0 / (1.0 + g * (g + self.k));
        self.a2 = g * self.a1;
        self.a3 = g * self.a2;
    }

    pub fn clear(&mut self) {
        self.ic1 = 0.0;
        self.ic2 = 0.0;
        self.bp = 0.0;
        self.hp = 0.0;
    }

    #[inline]
    pub fn tick(&mut self, v0: f64) -> f64 {
        let v3 = v0 - self.ic2;
        let v1 = self.a1 * self.ic1 + self.a2 * v3;
        let v2 = self.ic2 + self.a2 * self.ic1 + self.a3 * v3;
        self.ic1 = 2.0 * v1 - self.ic1;
        self.ic2 = 2.0 * v2 - self.ic2;
        self.bp = v1;
        self.hp = v0 - self.k * v1 - v2;
        v2
    }
}

/// Exponentially decaying sine made by rotating a phasor: no `sin` per sample.
pub struct DampedSine {
    sample_rate: f64,
    c: f64,
    s: f64,
    cw: f64,
    sw: f64,
    r: f64,
}

impl DampedSine {
    pub fn new(sample_rate: f64) -> Self {
        Self { sample_rate, c: 0.0, s: 0.0, cw: 1.0, sw: 0.0, r: 1.0 }
    }

    /// Start at amplitude `amp`, phase `phase` (radians), decaying 60 dB in `t60` seconds.
    pub fn start(&mut self, freq: f64, t60: f64, amp: f64, phase: f64) {
        let w = (2.0 * std::f64::consts::PI * math::min_js(freq, self.sample_rate * 0.45)) / self.sample_rate;
        self.cw = math::cos(w);
        self.sw = math::sin(w);
        self.r = t60_mul(t60, self.sample_rate);
        self.c = amp * math::cos(phase);
        self.s = amp * math::sin(phase);
    }

    /// A new decay time from here on; the sine goes on where it is.
    pub fn set_t60(&mut self, t60: f64) {
        self.r = t60_mul(t60, self.sample_rate);
    }

    pub fn stop(&mut self) {
        self.c = 0.0;
        self.s = 0.0;
    }

    #[inline]
    pub fn tick(&mut self) -> f64 {
        let out = self.s;
        let c = self.c * self.cw - self.s * self.sw;
        let s = self.c * self.sw + self.s * self.cw;
        // Flush to exact zero well before the denormal range.
        if s * s + c * c < 1e-20 {
            self.c = 0.0;
            self.s = 0.0;
        } else {
            self.c = c * self.r;
            self.s = s * self.r;
        }
        out
    }
}

/// One step of a PolyBLEP residual for a unit-height discontinuity at phase 0.
#[inline]
fn blep(t: f64, dt: f64, idt: f64) -> f64 {
    if t < dt {
        let x = t * idt;
        return x + x - x * x - 1.0;
    }
    if t > 1.0 - dt {
        let x = (t - 1.0) * idt;
        return x * x + x + x + 1.0;
    }
    0.0
}

/// Bank of PolyBLEP square oscillators at fixed, mutually inharmonic frequencies: the raw
/// material of the metallic voices. PolyBLEP keeps the fold-back low enough that the bank
/// sounds the same at 44.1 and 96 kHz; the grit comes from the deliberate bit reduction the
/// voices apply afterwards, not from aliasing.
pub struct SquareBank {
    sample_rate: f64,
    base_freqs: &'static [f64],
    pub n: usize,
    /// Output of each oscillator after the last `tick` (+/-1 with BLEP corrections).
    pub v: Vec<f64>,
    phase: Vec<f64>,
    dt: Vec<f64>,
    idt: Vec<f64>,
    start: Vec<f64>,
}

impl SquareBank {
    pub fn new(sample_rate: f64, base_freqs: &'static [f64]) -> Self {
        let n = base_freqs.len();
        let mut bank = Self {
            sample_rate,
            base_freqs,
            n,
            v: vec![0.0; n],
            phase: vec![0.0; n],
            dt: vec![0.0; n],
            idt: vec![0.0; n],
            // Fixed, spread start phases so the first edges do not all coincide at the onset.
            start: vec![0.0; n],
        };
        for i in 0..n {
            bank.start[i] = (i as f64 * 0.618034) % 1.0;
        }
        bank.set_ratio(1.0);
        bank
    }

    /// Scale every frequency by `ratio` (tuning).
    pub fn set_ratio(&mut self, ratio: f64) {
        for i in 0..self.n {
            let dt = math::min_js((self.base_freqs[i] * ratio) / self.sample_rate, 0.25);
            self.dt[i] = dt;
            self.idt[i] = 1.0 / dt;
        }
    }

    pub fn restart(&mut self) {
        for i in 0..self.n {
            self.phase[i] = self.start[i];
        }
    }

    /// Advance all oscillators one sample; fills `v` and returns the sum.
    #[inline]
    pub fn tick(&mut self) -> f64 {
        let mut sum = 0.0;
        let n = self.n;
        for i in 0..n {
            let dt = self.dt[i];
            let idt = self.idt[i];
            let mut p = self.phase[i] + dt;
            if p >= 1.0 {
                p -= 1.0;
            }
            self.phase[i] = p;
            let mut q = p + 0.5;
            if q >= 1.0 {
                q -= 1.0;
            }
            let y = (if p < 0.5 { 1.0 } else { -1.0 }) + blep(p, dt, idt) - blep(q, dt, idt);
            self.v[i] = y;
            sum += y;
        }
        sum
    }
}

/// Quantise to `steps` levels per unit (6-bit over +/-1 is steps = 32). Clamps to +/-1 first.
#[inline]
#[allow(clippy::manual_clamp)]
pub fn crush(x: f64, steps: f64) -> f64 {
    let c = if x > 1.0 {
        1.0
    } else if x < -1.0 {
        -1.0
    } else {
        x
    };
    math::round_js(c * steps) / steps
}

const LEVEL_SMOOTH: f64 = 0.005;
const DECLICK: f64 = 0.002;

/// The part every Kit B voice shares between its synthesis and the mix bus: the smoothed
/// level gain, the accent gain latched at trigger time and the retrigger de-click.
///
/// De-click: when a voice that is still sounding is retriggered, its new hit starts from a
/// clean state. The last output sample of the old hit is held and faded linearly to zero over
/// DECLICK seconds, added on top of the new hit. The output therefore stays continuous at the
/// retrigger instant (the step equals the new hit's own first sample, exactly as from silence).
pub struct OutStage {
    pub gain: f64,
    target: f64,
    coef: f64,
    pub accent_gain: f64,
    tail_val: f64,
    tail_n: i32,
    tail_len: i32,
    inv_tail_len: f64,
    last: f64,
}

impl OutStage {
    pub fn new(sample_rate: f64) -> Self {
        let tail_len = math::max_js(1.0, math::round_js(DECLICK * sample_rate));
        Self {
            gain: 0.0,
            target: 0.0,
            coef: 1.0 - math::exp(-1.0 / (LEVEL_SMOOTH * sample_rate)),
            accent_gain: 1.0,
            tail_val: 0.0,
            tail_n: 0,
            tail_len: tail_len as i32,
            inv_tail_len: 1.0 / tail_len,
            last: 0.0,
        }
    }

    pub fn set_level(&mut self, level: f64) {
        self.target = level_taper(level);
    }

    /// True when the level knob is at zero and nothing is smoothing towards it.
    #[inline]
    pub fn muted(&self) -> bool {
        self.target == 0.0
    }

    /// Begin a hit. `sounding` = the voice was active, so we de-click from its last sample; from
    /// idle the smoothed gain snaps to its target (nothing is audible to smooth).
    pub fn begin(&mut self, sounding: bool, accent_gain: f64) {
        if sounding {
            self.tail_val = self.last;
            self.tail_n = self.tail_len;
        } else {
            self.gain = self.target;
            self.tail_val = 0.0;
            self.tail_n = 0;
        }
        self.accent_gain = accent_gain;
    }

    /// Apply level/accent to one synthesized sample and add the de-click tail.
    #[inline]
    pub fn out(&mut self, y: f64) -> f64 {
        self.gain += (self.target - self.gain) * self.coef;
        let mut o = y * self.gain * self.accent_gain;
        if self.tail_n > 0 {
            o += self.tail_val * self.tail_n as f64 * self.inv_tail_len;
            self.tail_n -= 1;
        }
        self.last = o;
        o
    }

    /// True while the retrigger tail is still fading (the voice must keep running).
    #[inline]
    pub fn busy(&self) -> bool {
        self.tail_n > 0
    }

    pub fn stop(&mut self) {
        self.last = 0.0;
        self.tail_val = 0.0;
        self.tail_n = 0;
    }

    /// Back to construction state, keeping the level target.
    pub fn reset(&mut self) {
        self.stop();
        self.gain = self.target;
        self.accent_gain = 1.0;
    }
}

/// Accent gain: 1 for normal hits; up to 1.5x (about +3.5 dB) at accent amount 1.
#[inline]
pub fn accent_gain(accent: bool, amount: f64) -> f64 {
    if accent {
        1.0 + 0.5 * amount
    } else {
        1.0
    }
}

/// White noise is scaled by sqrt(sampleRate / 48000) so that its power per Hz (and therefore the
/// level after any fixed band-limiting filter) is the same at every sample rate.
#[inline]
pub fn noise_scale(sample_rate: f64) -> f64 {
    (sample_rate / 48000.0).sqrt()
}
