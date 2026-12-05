//! Sample-accurate step clock (port of `src/engine/core/StepClock.ts`).
//!
//! Time is measured in absolute frames (a double holding an integer count of frames rendered
//! since the core was created). The unshuffled grid time of clock step n is
//!
//! ```text
//!     grid(n) = anchor_time + (n - anchor_step) * step_samples
//! ```
//!
//! computed by multiplication from an anchor, never by repeated addition, so there is no
//! accumulated drift however long playback runs. A tempo change while running re-anchors the
//! grid so the phase within the current step is kept: if we are a fraction f of the way through
//! the current step, the next step starts after (1 - f) of the NEW step length.
//!
//! Shuffle delays odd steps by shuffle * step_samples / 3. A step fires at the first whole frame
//! at or after its (shuffled) time; if that frame is already past (e.g. shuffle was reduced
//! inside the swing window) it fires immediately.

/// Absorbs floating point noise so that exact integer times land on themselves.
const EPS: f64 = 1e-6;

pub fn ceil_frame(t: f64) -> f64 {
    (t - EPS).ceil() + 0.0 // + 0 turns -0 into 0
}

pub struct StepClock {
    pub sample_rate: f64,
    pub step_samples: f64,
    pub shuffle: f64,
    anchor_step: i64,
    anchor_time: f64,
    /// Clock index of the next step to fire (steps since start).
    pub next: i64,
}

impl StepClock {
    pub fn new(sample_rate: f64, tempo: f64) -> Self {
        Self {
            sample_rate,
            step_samples: Self::samples_per_step(sample_rate, tempo),
            shuffle: 0.0,
            anchor_step: 0,
            anchor_time: 0.0,
            next: 0,
        }
    }

    pub fn samples_per_step(sample_rate: f64, tempo: f64) -> f64 {
        (sample_rate * 60.0) / tempo / 4.0
    }

    pub fn start(&mut self, now: f64) {
        self.anchor_step = 0;
        self.anchor_time = now;
        self.next = 0;
    }

    pub fn grid(&self, n: i64) -> f64 {
        self.anchor_time + (n - self.anchor_step) as f64 * self.step_samples
    }

    pub fn fire_time(&self, n: i64) -> f64 {
        let g = self.grid(n);
        if n & 1 != 0 {
            g + (self.shuffle * self.step_samples) / 3.0
        } else {
            g
        }
    }

    /// Frame at which the next step fires, never earlier than `now`.
    pub fn next_fire_frame(&self, now: f64) -> f64 {
        let f = ceil_frame(self.fire_time(self.next));
        if f < now {
            now
        } else {
            f
        }
    }

    /// Change tempo. When `running`, keep the phase within the current step (see above).
    pub fn set_tempo(&mut self, tempo: f64, now: f64, running: bool) {
        let new_step = Self::samples_per_step(self.sample_rate, tempo);
        if running && self.next > 0 {
            let prev_grid = self.grid(self.next - 1);
            let f = (now - prev_grid) / self.step_samples;
            self.anchor_time = now + (1.0 - f) * new_step;
            self.anchor_step = self.next;
        }
        self.step_samples = new_step;
    }

    pub fn advance(&mut self) {
        self.next += 1;
    }
}
