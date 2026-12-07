//! The sound as it is drawn in the scopes view: for every instrument and for the master, the
//! wave as an oscilloscope shows it, and its spectrum. The samples come from the engine's scope
//! (the last few thousand of every channel); nothing here draws (see `ui`).

use syra_engine::engine::scope::{Scope, SCOPE_CHANNELS, SCOPE_LEN};
use syra_engine::host::Host;

/// The five instruments, then the master.
pub const CHANNELS: usize = SCOPE_CHANNELS;
/// Bands of the spectrum, evenly spaced in pitch from LOW to HIGH.
pub const BANDS: usize = 96;
const LOW: f64 = 32.0;
const HIGH: f64 = 16_000.0;
/// The quietest level the spectrum shows, in dB below a full-scale sine.
const FLOOR: f64 = -60.0;
/// What the height of a bar is raised to: over 1, the loud bands stand out from the rest.
const CURVE: f64 = 1.6;
/// Tilt of the spectrum, in dB per octave around 1 kHz: a saw wave falls by 6 dB per octave, and
/// without some tilt everything but the bass would hug the floor.
const TILT: f64 = 3.0;
/// How much a band falls per update, and its peak mark after it has been held.
const FALL: f32 = 0.05;
const PEAK_FALL: f32 = 0.014;
const PEAK_HOLD: u8 = 14;
/// The stretch of time a wave trace shows.
const TRACE_SECONDS: f64 = 0.030;

pub struct Scopes {
    raw: Scope,
    /// The latest samples of each channel, the oldest first.
    wave: Vec<Vec<f32>>,
    /// Each channel low-passed, to find where a trace should start (see `trace`).
    slow: Vec<Vec<f32>>,
    /// The spectrum of each channel, 0 to 1 per band, falling; and the marks its peaks leave.
    pub bands: [[f32; BANDS]; CHANNELS],
    pub peaks: [[f32; BANDS]; CHANNELS],
    held: [[u8; BANDS]; CHANNELS],
    fft: Fft,
    re: Vec<f32>,
    im: Vec<f32>,
}

impl Default for Scopes {
    fn default() -> Self {
        Self::new()
    }
}

impl Scopes {
    pub fn new() -> Scopes {
        Scopes {
            raw: Scope::new(),
            wave: vec![vec![0.0; SCOPE_LEN]; CHANNELS],
            slow: vec![vec![0.0; SCOPE_LEN]; CHANNELS],
            bands: [[0.0; BANDS]; CHANNELS],
            peaks: [[0.0; BANDS]; CHANNELS],
            held: [[0; BANDS]; CHANNELS],
            fft: Fft::new(SCOPE_LEN),
            re: vec![0.0; SCOPE_LEN],
            im: vec![0.0; SCOPE_LEN],
        }
    }

    /// Take the engine's latest samples; with `spectrum`, work the spectra out from them too.
    pub fn update(&mut self, host: &Host, sample_rate: f64, spectrum: bool) {
        if !host.read_scope(&mut self.raw) {
            return;
        }
        // The one-pole low-pass at about 150 Hz that the traces are lined up by.
        let k = (1.0 - (-std::f64::consts::TAU * 150.0 / sample_rate).exp()) as f32;
        for c in 0..CHANNELS {
            self.raw.read(c, &mut self.wave[c]);
            let mut y = 0.0f32;
            for (x, slow) in self.wave[c].iter_mut().zip(self.slow[c].iter_mut()) {
                if !x.is_finite() {
                    *x = 0.0;
                }
                y += (*x - y) * k;
                *slow = y;
            }
            if spectrum {
                self.analyse(c, sample_rate);
            }
        }
    }

    fn analyse(&mut self, c: usize, sample_rate: f64) {
        let n = SCOPE_LEN;
        for i in 0..n {
            self.re[i] = self.wave[c][i] * self.fft.window[i];
            self.im[i] = 0.0;
        }
        self.fft.run(&mut self.re, &mut self.im);
        // A full-scale sine comes out as 1.
        let scale = 4.0 / n as f64;
        let mag = |i: usize, re: &[f32], im: &[f32]| ((re[i] as f64).hypot(im[i] as f64)) * scale;
        let last = n / 2 - 1;
        for b in 0..BANDS {
            let f0 = LOW * (HIGH / LOW).powf(b as f64 / BANDS as f64);
            let f1 = LOW * (HIGH / LOW).powf((b + 1) as f64 / BANDS as f64);
            let (p0, p1) = (f0 * n as f64 / sample_rate, f1 * n as f64 / sample_rate);
            let (i0, i1) = (p0.ceil() as usize, p1.floor() as usize);
            let m = if i0 > i1 || i0 > last {
                // Narrower than a bin: between the two bins around its middle.
                let p = ((p0 + p1) * 0.5).min(last as f64);
                let i = (p.floor() as usize).min(last - 1);
                let t = p - i as f64;
                mag(i, &self.re, &self.im) * (1.0 - t) + mag(i + 1, &self.re, &self.im) * t
            } else {
                (i0..=i1.min(last)).map(|i| mag(i, &self.re, &self.im)).fold(0.0, f64::max)
            };
            let db = 20.0 * m.max(1e-9).log10() + TILT * ((f0 * f1).sqrt() / 1000.0).log2();
            let level = ((db - FLOOR) / -FLOOR).clamp(0.0, 1.0).powf(CURVE) as f32;
            let band = &mut self.bands[c][b];
            *band = level.max(*band - FALL);
            let peak = &mut self.peaks[c][b];
            if *band >= *peak {
                *peak = *band;
                self.held[c][b] = PEAK_HOLD;
            } else if self.held[c][b] > 0 {
                self.held[c][b] -= 1;
            } else {
                *peak = (*peak - PEAK_FALL).max(*band);
            }
        }
    }

    /// Let the spectra go: for when the view is opened, so it does not start with old ones.
    pub fn clear(&mut self) {
        self.bands = [[0.0; BANDS]; CHANNELS];
        self.peaks = [[0.0; BANDS]; CHANNELS];
        self.held = [[0; BANDS]; CHANNELS];
        for wave in self.wave.iter_mut().chain(self.slow.iter_mut()) {
            wave.fill(0.0);
        }
    }

    /// The wave of a channel as an oscilloscope shows it: `out.len()` points across the last
    /// TRACE_SECONDS or so, one sample each. The trace starts where the low notes of the wave
    /// last went up through zero, so a held note stands still.
    pub fn trace(&self, c: usize, sample_rate: f64, out: &mut [f32]) {
        let n = SCOPE_LEN;
        let span = ((TRACE_SECONDS * sample_rate) as usize).clamp(64, n / 2);
        let slow = &self.slow[c];
        let latest = n - span;
        // The latest upward crossing that leaves room for the whole trace; none: the end.
        let start = (1..=latest).rev().find(|&i| slow[i - 1] < 0.0 && slow[i] >= 0.0).unwrap_or(latest);
        let points = out.len().max(1);
        for (k, o) in out.iter_mut().enumerate() {
            *o = self.wave[c][(start + k * span / points).min(n - 1)];
        }
    }

    /// The spectrum of a channel in `out.len()` bars (at most BANDS): the highest band of each.
    pub fn bars(&self, c: usize, peaks: bool, out: &mut [f32]) {
        let from = if peaks { &self.peaks[c] } else { &self.bands[c] };
        let bars = out.len().max(1);
        for (k, o) in out.iter_mut().enumerate() {
            let (a, b) = (k * BANDS / bars, ((k + 1) * BANDS / bars).max(k * BANDS / bars + 1));
            *o = from[a.min(BANDS - 1)..b.min(BANDS)].iter().copied().fold(0.0, f32::max);
        }
    }
}

/// A fast Fourier transform of a fixed length (a power of two), with its Hann window.
struct Fft {
    n: usize,
    /// Where each value goes before the passes (the bits of its index reversed).
    swap: Vec<usize>,
    cos: Vec<f32>,
    sin: Vec<f32>,
    window: Vec<f32>,
}

impl Fft {
    fn new(n: usize) -> Fft {
        assert!(n.is_power_of_two() && n >= 4);
        let bits = n.trailing_zeros();
        let swap = (0..n).map(|i| i.reverse_bits() >> (usize::BITS - bits)).collect();
        let angle = |i: usize| std::f64::consts::TAU * i as f64 / n as f64;
        Fft {
            n,
            swap,
            cos: (0..n / 2).map(|i| angle(i).cos() as f32).collect(),
            sin: (0..n / 2).map(|i| -angle(i).sin() as f32).collect(),
            window: (0..n).map(|i| (0.5 - 0.5 * angle(i).cos()) as f32).collect(),
        }
    }

    /// In place: `re` and `im` become the transform.
    fn run(&self, re: &mut [f32], im: &mut [f32]) {
        let n = self.n;
        for i in 0..n {
            let j = self.swap[i];
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut size = 2;
        while size <= n {
            let (half, step) = (size / 2, n / size);
            for start in (0..n).step_by(size) {
                for k in 0..half {
                    let (wr, wi) = (self.cos[k * step], self.sin[k * step]);
                    let (a, b) = (start + k, start + k + half);
                    let (tr, ti) = (re[b] * wr - im[b] * wi, re[b] * wi + im[b] * wr);
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
            size *= 2;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sine_is_one_line_of_the_transform() {
        let n = 1024;
        let fft = Fft::new(n);
        // 37 whole cycles: all of it in bin 37, at half the length.
        let mut re: Vec<f32> =
            (0..n).map(|i| (std::f64::consts::TAU * 37.0 * i as f64 / n as f64).sin() as f32).collect();
        let mut im = vec![0f32; n];
        fft.run(&mut re, &mut im);
        let mag: Vec<f32> = (0..n / 2).map(|i| re[i].hypot(im[i])).collect();
        assert!((mag[37] - n as f32 / 2.0).abs() < 0.01, "{}", mag[37]);
        assert!(mag.iter().enumerate().all(|(i, m)| i == 37 || *m < 0.01));
    }

    #[test]
    fn a_tone_shows_in_its_band_and_a_trace_starts_on_its_way_up() {
        let mut scopes = Scopes::new();
        let sr = 48_000.0;
        // 440 Hz at half of full scale, as the engine's scope would hand it over.
        for (i, x) in scopes.wave[0].iter_mut().enumerate() {
            *x = 0.5 * (std::f64::consts::TAU * 440.0 * i as f64 / sr).sin() as f32;
        }
        let k = (1.0 - (-std::f64::consts::TAU * 150.0 / sr).exp()) as f32;
        let mut y = 0.0;
        for i in 0..SCOPE_LEN {
            y += (scopes.wave[0][i] - y) * k;
            scopes.slow[0][i] = y;
        }
        scopes.analyse(0, sr);
        let top = (0..BANDS).max_by(|a, b| scopes.bands[0][*a].total_cmp(&scopes.bands[0][*b])).unwrap();
        let hz = LOW * (HIGH / LOW).powf((top as f64 + 0.5) / BANDS as f64);
        assert!((400.0..480.0).contains(&hz), "{hz}");
        // -6 dB, less the tilt at 440 Hz (about 3.5 dB), less what the window loses of a tone
        // that falls between two lines of the transform (up to 1.4 dB).
        let level = (scopes.bands[0][top] as f64).powf(1.0 / CURVE) * -FLOOR + FLOOR;
        assert!((-11.5..-9.0).contains(&level), "{level}");
        assert!(scopes.bands[0][8] < 0.05 && scopes.bands[0][90] < 0.05);
        // Thirty milliseconds of it: thirteen cycles, the first one going up from zero. (The
        // low-pass the start is found by is a little behind the wave.)
        let mut trace = [0f32; 1440];
        scopes.trace(0, sr, &mut trace);
        assert!(trace[0] > -0.1 && trace[0] < 0.49 && trace[10] > trace[0], "{:?}", &trace[..12]);
        let ups = trace.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count();
        assert!((12..=14).contains(&ups), "{ups}");
        // Bars are the highest of the bands they cover.
        let mut bars = [0f32; 24];
        scopes.bars(0, false, &mut bars);
        assert_eq!(bars[top / 4], scopes.bands[0][top]);
    }
}
