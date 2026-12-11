//! The sampler: eight pads, each playing one short mono recording.
//!
//! A pad plays the part of its sample between its In and Out marks when it is hit, at the speed
//! `tune` says, and fades it out as `decay` says. A hit while the pad sounds starts it over: a pad is one voice.
//! The recording keeps its own sample rate and is read with linear interpolation, at whatever
//! rate the engine runs, so a low-rate recording sounds as coarse here as it is.
//!
//!  - level: tapered like a drum voice's (square law, unity at the knob's default 0.8), with a
//!    5 ms ramp while the pad sounds.
//!  - tune: an octave down at 0, an octave up at 1, the recording's own pitch at the centre.
//!  - fit (not a knob: it comes with the recording, `set_fit`): the part between the marks is
//!    played in this many steps, at the length a step has when the pad is hit, so a loop lasts a
//!    pattern at any tempo. Tune does nothing to a fitted pad. 0: not fitted.
//!  - the In and Out marks, reverse and the fades (not knobs either: `set_play`): the frames
//!    played are those from In up to Out, backwards when reversed. The fades are in frames of the
//!    recording, in the order it plays: the sound rises from silence over the first ones and falls
//!    to it over the last ones, in straight lines.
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
pub const PAD_PARAMS: [&str; 3] = ["level", "tune", "decay"];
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
    // How the recording is played (`set_play`): the marks (frames; 0 for Out is the end), the
    // direction and the fades (frames), as given; they are brought inside the recording at a hit.
    mark_in: f64,
    mark_out: f64,
    reverse: bool,
    fade_in: f64,
    fade_out: f64,
    decay: f64,
    lvl: f64,
    lvl_t: f64,
    lvl_step: f64,
    lvl_n: u32,
    lvl_len: u32,
    // The hit that sounds.
    active: bool,
    /// Where it is in the part played, from where that starts playing; in frames.
    pos: f64,
    inc: f64,
    /// The part played: its first frame in the recording, its length, its direction, its fades.
    from: usize,
    len: usize,
    back: bool,
    fi: f64,
    fo: f64,
    gain: f64,
    env: f64,
    env_coef: f64,
    /// Fading out after a stop (`hush`): frames left, of `hush_len`; 0 when not fading.
    hush_n: u32,
    hush_len: u32,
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
            mark_in: 0.0,
            mark_out: 0.0,
            reverse: false,
            fade_in: 0.0,
            fade_out: 0.0,
            decay: 1.0,
            lvl,
            lvl_t: lvl,
            lvl_step: 0.0,
            lvl_n: 0,
            lvl_len: math::max_js(1.0, math::round_js(0.005 * sr)) as u32,
            active: false,
            pos: 0.0,
            inc: 1.0,
            from: 0,
            len: 0,
            back: false,
            fi: 0.0,
            fo: 0.0,
            gain: 1.0,
            env: 1.0,
            env_coef: 1.0,
            hush_n: 0,
            hush_len: 1,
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
        self.hush_n = 0;
    }

    /// Fade what sounds to silence over `frames` frames. A pad that fades already goes on as it was.
    fn hush(&mut self, frames: u32) {
        if !self.active || frames == 0 || self.hush_n > 0 {
            return;
        }
        self.hush_n = frames;
        self.hush_len = frames;
    }

    fn trigger(&mut self, accented: bool, accent_amount: f64, step_samples: f64, pitch: i8) {
        self.cut();
        let frames = self.data.len();
        if frames < 2 {
            return;
        }
        if self.dcl_n == 0 {
            self.lvl = self.lvl_t;
            self.lvl_n = 0;
        }
        // The part between the marks, inside the recording and at least two frames long.
        let from = (self.mark_in as usize).min(frames - 2);
        let to = self.mark_out as usize;
        let to = if to >= from + 2 && to <= frames { to } else { frames };
        self.from = from;
        self.len = to - from;
        self.back = self.reverse;
        self.fi = self.fade_in.min(self.len as f64);
        self.fo = self.fade_out.min(self.len as f64 - self.fi);
        self.pos = 0.0;
        self.inc = if self.fit > 0.0 && step_samples > 0.0 {
            // From the first frame to the last in `fit` steps.
            (self.len - 1) as f64 / (self.fit * step_samples)
        } else {
            self.rate / self.sr * math::pow(2.0, (self.tune - 0.5) * 2.0)
        };
        // A pitched hit: that many semitones faster or slower, fitted or not.
        if pitch != 0 {
            self.inc *= math::pow(2.0, pitch as f64 / 12.0);
        }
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
        let last_frame = (self.len.max(1) - 1) as f64;
        for o in &mut out[from..to] {
            let mut y = 0.0;
            if self.active {
                let i = self.pos as usize;
                let f = self.pos - i as f64;
                let (a, b) = if self.back {
                    let end = self.from + self.len - 1;
                    (self.data[end - i] as f64, self.data[end - i - 1] as f64)
                } else {
                    (self.data[self.from + i] as f64, self.data[self.from + i + 1] as f64)
                };
                y = (a + (b - a) * f) * self.gain * self.env * self.lvl;
                if self.fi > 0.0 && self.pos < self.fi {
                    y *= self.pos / self.fi;
                }
                if self.fo > 0.0 && last_frame - self.pos < self.fo {
                    y *= (last_frame - self.pos).max(0.0) / self.fo;
                }
                if self.hush_n > 0 {
                    y *= self.hush_n as f64 / self.hush_len as f64;
                    self.hush_n -= 1;
                    if self.hush_n == 0 {
                        // Faded out: it ends here, at silence.
                        self.active = false;
                    }
                }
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

    /// Where in its recording each pad is playing, as a frame (it counts down when reversed);
    /// -1 for a pad that does not sound.
    pub fn playing_at(&self) -> [i32; PADS] {
        let mut out = [-1; PADS];
        for (o, p) in out.iter_mut().zip(&self.pads) {
            if p.active {
                let i = p.pos as usize;
                *o = if p.back { p.from + p.len - 1 - i.min(p.len - 1) } else { p.from + i } as i32;
            }
        }
        out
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

    /// How a pad plays its recording, from its next hit on: the frames from `mark_in` up to
    /// `mark_out` (0, or anything that is not a mark inside the recording after `mark_in`: its
    /// end), backwards with `reverse`, rising over the first `fade_in` frames played and falling
    /// over the last `fade_out`. What is not a number of frames is 0.
    pub fn set_play(&mut self, pad: usize, mark_in: f64, mark_out: f64, reverse: bool, fade_in: f64, fade_out: f64) {
        let Some(p) = self.pads.get_mut(pad) else { return };
        let frames = |x: f64| if x.is_finite() && x > 0.0 { x.floor().min(MAX_FRAMES as f64) } else { 0.0 };
        p.mark_in = frames(mark_in);
        p.mark_out = frames(mark_out);
        p.reverse = reverse;
        p.fade_in = frames(fade_in);
        p.fade_out = frames(fade_out);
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
    /// Strike a pad, `pitch` semitones higher (-12..12; 0 as it is).
    pub fn trigger(&mut self, pad: usize, accent: bool, step_samples: f64, pitch: i8) {
        let amount = self.accent;
        if let Some(p) = self.pads.get_mut(pad) {
            p.trigger(accent, amount, step_samples, pitch);
        }
    }

    /// Write (overwrite) the mono sum of all pads into out[from..to).
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize) {
        out[from..to].fill(0.0);
        for p in self.pads.iter_mut() {
            p.render(out, from, to);
        }
    }

    /// Fade every pad that sounds to silence over `frames` frames (what a stop does).
    pub fn hush(&mut self, frames: u32) {
        for p in self.pads.iter_mut() {
            p.hush(frames);
        }
    }

    /// Silence, with the recordings and the knobs kept.
    pub fn reset(&mut self) {
        for p in self.pads.iter_mut() {
            p.active = false;
            p.hush_n = 0;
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
        s.trigger(0, false, step_samples, 0);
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

    /// Frames from a hit of pad 0 at `pitch` to the end of its sound.
    fn sounding_at(s: &mut Sampler, step_samples: f64, pitch: i8) -> usize {
        s.trigger(0, false, step_samples, pitch);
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
    fn a_pitched_hit_plays_its_sample_faster_or_slower() {
        let sr = 48000.0;
        let mut s = Sampler::new(sr);
        s.set_sample(0, 26040.0, vec![0.5; 26040]);
        let declick = 0.002 * sr;
        let near = |n: usize, want: f64| (n as f64 - want).abs() <= 3.0;
        // An octave up lasts half as long, an octave down twice; seven semitones up, 2^(-7/12).
        assert!(near(sounding_at(&mut s, 6000.0, 0), sr + declick));
        assert!(near(sounding_at(&mut s, 6000.0, 12), sr / 2.0 + declick));
        assert!(near(sounding_at(&mut s, 6000.0, -12), sr * 2.0 + declick));
        let fifth = sounding_at(&mut s, 6000.0, 7);
        assert!(near(fifth, sr * 2f64.powf(-7.0 / 12.0) + declick), "{fifth}");
        // Fitted, the pitch still plays it faster: a fitted loop an octave up lasts half its steps.
        s.set_fit(0, 16.0);
        assert!(near(sounding_at(&mut s, 3000.0, 12), 8.0 * 3000.0 + declick));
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

    #[test]
    fn playing_at_is_where_in_its_recording_a_pad_is() {
        let mut s = Sampler::new(26040.0);
        s.set_sample(0, 26040.0, vec![0.5; 1000]);
        s.set_play(0, 100.0, 600.0, false, 0.0, 0.0);
        assert_eq!(s.playing_at(), [-1; PADS]);
        s.trigger(0, false, 6000.0, 0);
        let mut out = [0f32; 50];
        s.process(&mut out, 0, 50);
        assert_eq!(s.playing_at()[0], 150);
        assert_eq!(s.playing_at()[1..], [-1; PADS - 1]);
        // Reversed, it counts down from the Out mark.
        s.set_play(0, 100.0, 600.0, true, 0.0, 0.0);
        s.trigger(0, false, 6000.0, 0);
        s.process(&mut out, 0, 50);
        assert_eq!(s.playing_at()[0], 599 - 50);
        // At its end, silent.
        for _ in 0..20 {
            s.process(&mut out, 0, 50);
        }
        assert_eq!(s.playing_at()[0], -1);
    }

    #[test]
    fn a_hush_fades_what_sounds_and_a_new_hit_plays_in_full() {
        let mut s = Sampler::new(48000.0);
        s.set_sample(0, 26040.0, vec![0.5; 26040]);
        s.set_sample(1, 26040.0, vec![0.5; 26040]);
        s.trigger(0, false, 6000.0, 0);
        let mut out = [0f32; 400];
        s.process(&mut out, 0, 100);
        let level = out[99];
        // Pad 1 does not sound, so it is left as it is: a hush is no hit.
        s.hush(200);
        s.process(&mut out, 0, 400);
        assert!((out[0] - level).abs() < 1e-6);
        assert!((out[100] - level * 0.5).abs() < 0.01, "{}", out[100]);
        assert!(out.windows(2).all(|w| w[1] <= w[0]));
        assert!(out[200..].iter().all(|&x| x == 0.0));
        // A second hush does not start the fade over; a hit after it plays at its level.
        s.trigger(0, false, 6000.0, 0);
        s.hush(100);
        s.process(&mut out, 0, 50);
        s.hush(1000);
        s.process(&mut out, 0, 400);
        assert!(out[52..].iter().all(|&x| x == 0.0), "{:?}", &out[48..60]);
        s.trigger(0, false, 6000.0, 0);
        s.process(&mut out, 0, 400);
        assert!((out[399] - level).abs() < 1e-6);
    }

    /// Every output frame of one hit of pad 0, at 26040 frames a second (one per frame of the
    /// recording), until it is silent.
    fn hit(s: &mut Sampler) -> Vec<f32> {
        s.trigger(0, false, 6000.0, 0);
        let mut all = Vec::new();
        let mut out = [0f32; 64];
        for _ in 0..200 {
            s.process(&mut out, 0, 64);
            all.extend_from_slice(&out);
        }
        while all.last() == Some(&0.0) {
            all.pop();
        }
        all
    }

    #[test]
    fn the_marks_reverse_and_the_fades_say_what_is_played() {
        let rate = 26040.0;
        let mut s = Sampler::new(rate);
        // A ramp: frame i is i / 1000, so what is heard says which frames were played.
        s.set_sample(0, rate, (0..1000).map(|i| i as f32 / 1000.0).collect());
        s.set_pad_param("p1", "level", 0.8);
        let declick = (0.002 * rate) as usize;
        let plain = hit(&mut s);
        assert_eq!(plain.len(), 999 + declick);
        assert!((plain[500] - 0.5).abs() < 1e-6);

        // From In up to Out: frames 200 to 599.
        s.set_play(0, 200.0, 600.0, false, 0.0, 0.0);
        let part = hit(&mut s);
        assert_eq!(part.len(), 399 + declick);
        assert!((part[0] - 0.2).abs() < 1e-6 && (part[398] - 0.598).abs() < 1e-6, "{} {}", part[0], part[398]);
        // Backwards: from frame 599 down.
        s.set_play(0, 200.0, 600.0, true, 0.0, 0.0);
        let back = hit(&mut s);
        assert_eq!(back.len(), 399 + declick);
        assert!((back[0] - 0.599).abs() < 1e-6 && (back[398] - 0.201).abs() < 1e-6, "{} {}", back[0], back[398]);

        // Fades, in the order it plays: rising over the first 100 frames, falling over the last 50.
        s.set_play(0, 200.0, 600.0, false, 100.0, 50.0);
        let faded = hit(&mut s);
        assert_eq!(faded[0], 0.0);
        assert!((faded[50] - 0.25 * 0.5).abs() < 1e-6, "{}", faded[50]);
        assert!((faded[200] - part[200]).abs() < 1e-9);
        assert!((faded[374] - part[374] * 0.5).abs() < 1e-6, "{}", faded[374]);
        assert!(faded[398].abs() < 0.02, "{}", faded[398]);
        // Fades longer than the part are cut to it.
        s.set_play(0, 200.0, 600.0, false, 5000.0, 5000.0);
        let long = hit(&mut s);
        assert!(long.iter().take(398).enumerate().all(|(i, &y)| (y - part[i] * i as f32 / 400.0).abs() < 1e-5));

        // Marks outside the recording, or out of order, are brought inside it.
        for (a, b) in [(5000.0, 0.0), (900.0, 100.0), (-3.0, f64::NAN), (f64::INFINITY, 2000.0)] {
            s.set_play(0, a, b, false, 0.0, 0.0);
            let got = hit(&mut s);
            assert!(got.len() >= 1 + declick && got.iter().all(|x| x.is_finite()), "{a} {b}");
        }
        s.set_play(0, 0.0, 0.0, false, 0.0, 0.0);
        assert_eq!(hit(&mut s), plain);
    }
}
