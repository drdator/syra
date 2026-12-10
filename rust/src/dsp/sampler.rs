//! The sampler: eight pads, each playing one short mono recording.
//!
//! A pad plays its sample from `start` to the end when it is hit, at the speed `tune` says, and
//! fades it out as `decay` says. A hit while the pad sounds starts it over: a pad is one voice.
//! The recording keeps its own sample rate and is read with linear interpolation, at whatever
//! rate the engine runs, so a low-rate recording sounds as coarse here as it is.
//!
//!  - level: tapered like a drum voice's (square law, unity at the knob's default 0.8), with a
//!    5 ms ramp while the pad sounds.
//!  - tune: an octave down at 0, an octave up at 1, the recording's own pitch at the centre.
//!  - fit (not a knob: it comes with the recording, `set_fit`): the whole recording is played in
//!    this many steps, at the length a step has when the pad is hit, so a loop lasts a pattern at
//!    any tempo. Tune does nothing to a fitted pad. 0: not fitted.
//!  - start: where in the recording a hit starts, 0 (the beginning) to 1 (95% of the way in).
//!  - decay: at 1 the recording plays to its end as it is. Below that it fades out, falling
//!    60 dB in 10 ms (at 0) to 4 s (just under 1).
//!  - accent: as in the drum machines, an accented hit is up to 3.5 dB louder (`set_accent`).
//!  - de-click: a hit on a sounding pad, the end of a recording that does not end in silence and
//!    a recording swapped while it plays would all jump; the last output sample is held as an
//!    offset that ramps to zero over 2 ms instead.
//!
//! Setting a sample allocates and frees (it is the only thing here that does); `trigger`,
//! `set_param` and `process` do not. All state moves per sample, so rendering in any chunk sizes
//! is bit-identical.

use crate::math;
use crate::util::clamp01;

/// Pads of the sampler, and the ids their params are named by (`sampler.p1.level`).
pub const PADS: usize = 8;
pub const PAD_IDS: [&str; PADS] = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
/// Knobs of a pad.
pub const PAD_PARAMS: [&str; 4] = ["level", "tune", "start", "decay"];
/// Sample rates a recording may have; anything else is brought inside.
pub const MIN_RATE: f64 = 4000.0;
pub const MAX_RATE: f64 = 96000.0;
/// The most frames of a recording that are kept (20 s at the app's 26 kHz; the app keeps 5 s).
pub const MAX_FRAMES: usize = 1 << 19;
/// The most steps a recording can be fitted to.
pub const MAX_FIT_STEPS: f64 = 64.0;

const LN_1000: f64 = 6.907755278982137;

fn level_taper(v: f64) -> f64 {
    let x = clamp01(v) / 0.8;
    x * x
}

/// A recording from its text: base64 (with or without padding) of 16-bit little-endian frames.
/// What is not base64 ends it; a recording longer than [`MAX_FRAMES`] is cut there.
pub fn decode_pcm(text: &str) -> Vec<f32> {
    let mut out = Vec::with_capacity((text.len() * 3 / 8).min(MAX_FRAMES));
    let mut acc: u32 = 0;
    let mut bits = 0;
    let mut low: Option<u8> = None;
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => break,
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            let byte = (acc >> bits) as u8;
            match low.take() {
                None => low = Some(byte),
                Some(lo) => {
                    if out.len() >= MAX_FRAMES {
                        break;
                    }
                    out.push(i16::from_le_bytes([lo, byte]) as f32 / 32768.0);
                }
            }
        }
    }
    out
}

struct Pad {
    data: Vec<f32>,
    rate: f64,
    sr: f64,
    // Knobs.
    tune: f64,
    fit: f64,
    start: f64,
    decay: f64,
    lvl: f64,
    lvl_t: f64,
    lvl_step: f64,
    lvl_n: u32,
    lvl_len: u32,
    // The hit that sounds.
    active: bool,
    pos: f64,
    inc: f64,
    gain: f64,
    env: f64,
    env_coef: f64,
    // De-click.
    dcl: f64,
    dcl_step: f64,
    dcl_n: u32,
    dcl_len: u32,
    last: f64,
}

impl Pad {
    fn new(sr: f64) -> Self {
        let lvl = level_taper(0.8);
        Self {
            data: Vec::new(),
            rate: 26040.0,
            sr,
            tune: 0.5,
            fit: 0.0,
            start: 0.0,
            decay: 1.0,
            lvl,
            lvl_t: lvl,
            lvl_step: 0.0,
            lvl_n: 0,
            lvl_len: math::max_js(1.0, math::round_js(0.005 * sr)) as u32,
            active: false,
            pos: 0.0,
            inc: 1.0,
            gain: 1.0,
            env: 1.0,
            env_coef: 1.0,
            dcl: 0.0,
            dcl_step: 0.0,
            dcl_n: 0,
            dcl_len: math::max_js(1.0, math::round_js(0.002 * sr)) as u32,
            last: 0.0,
        }
    }

    /// Stop what sounds, without a jump: the last output ramps to zero.
    fn cut(&mut self) {
        if self.active || self.dcl_n > 0 {
            self.dcl = self.last;
            self.dcl_n = self.dcl_len;
            self.dcl_step = self.last / self.dcl_len as f64;
        }
        self.active = false;
    }

    fn trigger(&mut self, accented: bool, accent_amount: f64, step_samples: f64) {
        self.cut();
        let frames = self.data.len();
        if frames < 2 {
            return;
        }
        if self.dcl_n == 0 {
            self.lvl = self.lvl_t;
            self.lvl_n = 0;
        }
        self.pos = (self.start * 0.95 * (frames - 1) as f64).floor();
        self.inc = if self.fit > 0.0 && step_samples > 0.0 {
            // From the first frame to the last in `fit` steps.
            (frames - 1) as f64 / (self.fit * step_samples)
        } else {
            self.rate / self.sr * math::pow(2.0, (self.tune - 0.5) * 2.0)
        };
        self.gain = if accented { 1.0 + 0.5 * accent_amount } else { 1.0 };
        self.env = 1.0;
        self.env_coef =
            if self.decay >= 1.0 { 1.0 } else { math::exp(-LN_1000 / (0.01 * math::pow(400.0, self.decay) * self.sr)) };
        self.active = true;
    }

    /// Add the pad into out[from..to).
    fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        if !self.active && self.dcl_n == 0 {
            return;
        }
        let last_frame = (self.data.len().max(1) - 1) as f64;
        for o in &mut out[from..to] {
            let mut y = 0.0;
            if self.active {
                let i = self.pos as usize;
                let f = self.pos - i as f64;
                let a = self.data[i] as f64;
                let b = self.data[i + 1] as f64;
                y = (a + (b - a) * f) * self.gain * self.env * self.lvl;
                self.env *= self.env_coef;
                self.pos += self.inc;
            }
            if self.lvl_n > 0 {
                self.lvl_n -= 1;
                if self.lvl_n == 0 {
                    self.lvl = self.lvl_t;
                } else {
                    self.lvl += self.lvl_step;
                }
            }
            if self.dcl_n > 0 {
                y += self.dcl;
                self.dcl_n -= 1;
                if self.dcl_n == 0 {
                    self.dcl = 0.0;
                } else {
                    self.dcl -= self.dcl_step;
                }
            }
            self.last = y;
            *o += y as f32;
            if self.active && (self.pos >= last_frame || self.env < 1e-4) {
                // The end of the recording, or faded out: what is left of the sound ramps down.
                self.active = false;
                if self.dcl_n == 0 {
                    self.dcl = y;
                    self.dcl_n = self.dcl_len;
                    self.dcl_step = y / self.dcl_len as f64;
                }
            }
            if !self.active && self.dcl_n == 0 {
                self.last = 0.0;
                break;
            }
        }
    }

    fn set_level(&mut self, v: f64) {
        self.lvl_t = level_taper(v);
        if !self.active {
            self.lvl = self.lvl_t;
            self.lvl_n = 0;
        } else {
            self.lvl_n = self.lvl_len;
            self.lvl_step = (self.lvl_t - self.lvl) / self.lvl_len as f64;
        }
    }
}

pub struct Sampler {
    pads: Vec<Pad>,
    accent: f64,
}

impl Sampler {
    pub fn new(sample_rate: f64) -> Self {
        Self { pads: (0..PADS).map(|_| Pad::new(sample_rate)).collect(), accent: 0.6 }
    }

    /// Give a pad its recording: `data` at `rate` frames a second. An empty one takes it away.
    /// What the pad was playing stops.
    pub fn set_sample(&mut self, pad: usize, rate: f64, mut data: Vec<f32>) {
        let Some(p) = self.pads.get_mut(pad) else { return };
        p.cut();
        data.truncate(MAX_FRAMES);
        for x in data.iter_mut() {
            if !x.is_finite() {
                *x = 0.0;
            }
        }
        p.rate = if rate.is_finite() { math::min_js(math::max_js(rate, MIN_RATE), MAX_RATE) } else { 26040.0 };
        p.data = data;
    }

    /// Frames of the recording a pad holds (0: none).
    pub fn frames(&self, pad: usize) -> usize {
        self.pads.get(pad).map_or(0, |p| p.data.len())
    }

    /// Play a pad's whole recording in `steps` steps from its next hit on (see the top of this
    /// file); 0, or anything that is not a whole number of steps up to [`MAX_FIT_STEPS`], plays it
    /// at the speed its Tune knob says.
    pub fn set_fit(&mut self, pad: usize, steps: f64) {
        let Some(p) = self.pads.get_mut(pad) else { return };
        p.fit = if steps == steps.trunc() && (1.0..=MAX_FIT_STEPS).contains(&steps) { steps } else { 0.0 };
    }

    /// e.g. `set_pad_param("p3", "tune", 0.7)`.
    pub fn set_pad_param(&mut self, pad: &str, name: &str, value: f64) {
        let Some(i) = PAD_IDS.iter().position(|&id| id == pad) else { return };
        if value.is_nan() {
            return;
        }
        let v = clamp01(value);
        let p = &mut self.pads[i];
        match name {
            "level" => p.set_level(v),
            "tune" => p.tune = v,
            "start" => p.start = v,
            "decay" => p.decay = v,
            _ => {}
        }
    }

    /// Accent amount 0..1: how much louder accented hits are.
    pub fn set_accent(&mut self, value: f64) {
        if value.is_nan() {
            return;
        }
        self.accent = clamp01(value);
    }

    /// Hit a pad. A pad without a recording stays silent. `step_samples`: how long a step is at
    /// the tempo of the moment, in frames (what a fitted pad is timed by).
    pub fn trigger(&mut self, pad: usize, accent: bool, step_samples: f64) {
        let amount = self.accent;
        if let Some(p) = self.pads.get_mut(pad) {
            p.trigger(accent, amount, step_samples);
        }
    }

    /// Write (overwrite) the mono sum of all pads into out[from..to).
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize) {
        out[from..to].fill(0.0);
        for p in self.pads.iter_mut() {
            p.render(out, from, to);
        }
    }

    /// Silence, with the recordings and the knobs kept.
    pub fn reset(&mut self) {
        for p in self.pads.iter_mut() {
            p.active = false;
            p.dcl = 0.0;
            p.dcl_n = 0;
            p.last = 0.0;
            p.lvl = p.lvl_t;
            p.lvl_n = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Frames from a hit of pad 0 to the end of its sound, rendering in blocks of 128.
    fn sounding(s: &mut Sampler, step_samples: f64) -> usize {
        s.trigger(0, false, step_samples);
        let mut out = [0f32; 128];
        let mut n = 0;
        loop {
            s.process(&mut out, 0, 128);
            match out.iter().rposition(|&x| x != 0.0) {
                Some(i) if i == 127 => n += 128,
                Some(i) => return n + i + 1,
                None => return n,
            }
        }
    }

    #[test]
    fn a_fitted_pad_lasts_its_steps_at_any_tempo() {
        let sr = 48000.0;
        let mut s = Sampler::new(sr);
        // One second of a level that never falls silent, so the sound ends where the recording does.
        s.set_sample(0, 26040.0, vec![0.5; 26040]);
        let declick = (0.002 * sr) as usize;
        let near = |n: usize, want: f64| (n as f64 - want).abs() <= 2.0;

        // Not fitted: the recording's own length, whatever a step is.
        let n = sounding(&mut s, 6000.0);
        assert!(near(n, sr + declick as f64), "{n} frames as it is");

        // Fitted to 16 steps: as long as 16 of them, at 120 and at 150 bpm.
        s.set_fit(0, 16.0);
        for bpm in [120.0, 150.0] {
            let step = sr * 60.0 / bpm / 4.0;
            let n = sounding(&mut s, step);
            assert!(near(n, 16.0 * step + declick as f64), "{n} frames at {bpm} bpm");
        }
        // Tune does nothing to it.
        s.set_pad_param("p1", "tune", 1.0);
        let n = sounding(&mut s, 6000.0);
        assert!(near(n, 16.0 * 6000.0 + declick as f64), "{n} frames with Tune up");

        // What is not a whole number of steps in range is not fitted.
        for bad in [0.0, 2.5, 65.0, -4.0, f64::NAN, f64::INFINITY] {
            s.set_fit(0, bad);
            let n = sounding(&mut s, 6000.0);
            assert!(near(n, sr / 2.0 + declick as f64), "{n} frames fitted to {bad}");
        }
    }
}
