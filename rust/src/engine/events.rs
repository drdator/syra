//! What the core reports back to its host: positions, meter levels and queued param changes that
//! were applied. Collected from the core without allocating (the audio thread's side), written
//! out as the JSON messages of `src/engine/protocol.ts` (the listener's side):
//!
//! ```text
//!   {"t":"pq","i":12,"v":0.5}                                          a queued param was applied
//!   {"t":"pos","playing":true,"mode":"song","step":17,"bpm":126,"trimmed":0,"a":[0,0,1,0,-1,0]}
//!                                  `bpm` = the tempo playing, `trimmed` = bars cut off the front so far,
//!                                  `a` = active pattern per track
//!   {"t":"meter","d":[..5 device peaks..],"m":[left,right]}           post-fader peaks since the last one
//!                                  and, while a pad of the sampler sounds, `"pads":[..8..]`: the frame of
//!                                  its recording each pad plays at the time of the report (-1: silent)
//!   {"t":"lim","peak":1.31,"over":412,"ceil":0.98}                     asked for with `lim`: the highest level
//!                                  into the master limiter since the last one, the frames it was over
//!                                  the limiter's ceiling on, and that ceiling
//! ```

use std::fmt::Write;

use super::position_queue::PositionRecord;
use super::synth_core::{LimiterLoad, SynthCore, DEVICE_COUNT, MODE_SONG};
use crate::dsp::fx::limiter::LIMITER_CEILING;
use crate::dsp::sampler::PADS;

/// Most positions kept for a listener that has stopped listening; the oldest go first.
const MAX_POSITIONS: usize = 256;
const MAX_APPLIED: usize = 1024;

pub struct EventSink {
    positions: Vec<PositionRecord>,
    applied: Vec<(i16, f64)>,
    meters: [f32; DEVICE_COUNT + 2],
    has_meters: bool,
    /// Where the pads play, as of the latest meter report.
    pads: [i32; PADS],
    limiter: Option<LimiterLoad>,
}

impl Default for EventSink {
    fn default() -> Self {
        Self::new()
    }
}

impl EventSink {
    pub fn new() -> Self {
        Self {
            positions: Vec::with_capacity(MAX_POSITIONS),
            applied: Vec::with_capacity(MAX_APPLIED),
            meters: [0.0; DEVICE_COUNT + 2],
            has_meters: false,
            pads: [-1; PADS],
            limiter: None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.positions.is_empty() && self.applied.is_empty() && !self.has_meters && self.limiter.is_none()
    }

    /// Move everything the core has to report into the sink. Does not allocate.
    pub fn drain_from(&mut self, core: &mut SynthCore) {
        let a = &mut core.applied;
        for k in 0..a.count {
            if self.applied.len() < MAX_APPLIED {
                self.applied.push((a.param[k], a.value[k]));
            }
        }
        a.count = 0;
        while let Some(p) = core.positions.shift() {
            if self.positions.len() == MAX_POSITIONS {
                // Nobody is listening: the newest position is the one that matters.
                self.positions.clear();
            }
            self.positions.push(p);
        }
        if let Some(new) = core.take_limiter_report() {
            // The last one was not read: the two stretches as one.
            self.limiter = Some(match self.limiter {
                Some(kept) => LimiterLoad {
                    peak: if new.peak > kept.peak { new.peak } else { kept.peak },
                    over: kept.over + new.over,
                },
                None => new,
            });
        }
        if let Some(m) = core.take_meters() {
            self.pads = core.pads_playing_at();
            if self.has_meters {
                // The last report was not read: keep its peaks too.
                for (kept, new) in self.meters.iter_mut().zip(m.iter()) {
                    if *new > *kept {
                        *kept = *new;
                    }
                }
            } else {
                self.meters = m;
                self.has_meters = true;
            }
        }
    }

    /// Append the events to `out` as JSON objects separated by commas (no brackets), and empty
    /// the sink. Returns how many there were.
    pub fn write_json(&mut self, out: &mut String) -> usize {
        let mut n = 0;
        let sep = |out: &mut String, n: &mut usize| {
            if *n > 0 {
                out.push(',');
            }
            *n += 1;
        };
        for (i, v) in self.applied.drain(..) {
            sep(out, &mut n);
            let _ = write!(out, "{{\"t\":\"pq\",\"i\":{},\"v\":{}}}", i, finite(v));
        }
        for p in self.positions.drain(..) {
            sep(out, &mut n);
            let _ = write!(
                out,
                "{{\"t\":\"pos\",\"playing\":{},\"mode\":\"{}\",\"step\":{},\"bpm\":{},\"trimmed\":{},\"a\":[",
                p.playing,
                if p.mode == MODE_SONG { "song" } else { "pattern" },
                p.step,
                finite(p.tempo),
                p.trimmed
            );
            for (t, a) in p.active.iter().enumerate() {
                if t > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{}", a);
            }
            out.push_str("]}");
        }
        if self.has_meters {
            self.has_meters = false;
            sep(out, &mut n);
            out.push_str("{\"t\":\"meter\",\"d\":[");
            for d in 0..DEVICE_COUNT {
                if d > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{}", finite(self.meters[d] as f64));
            }
            let _ = write!(
                out,
                "],\"m\":[{},{}]",
                finite(self.meters[DEVICE_COUNT] as f64),
                finite(self.meters[DEVICE_COUNT + 1] as f64)
            );
            if self.pads.iter().any(|&f| f >= 0) {
                out.push_str(",\"pads\":[");
                for (i, f) in self.pads.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    let _ = write!(out, "{f}");
                }
                out.push(']');
            }
            out.push('}');
        }
        if let Some(load) = self.limiter.take() {
            sep(out, &mut n);
            let _ = write!(
                out,
                "{{\"t\":\"lim\",\"peak\":{},\"over\":{},\"ceil\":{}}}",
                finite(load.peak),
                load.over,
                LIMITER_CEILING
            );
        }
        n
    }
}

/// JSON has no NaN or infinity.
fn finite(x: f64) -> f64 {
    if x.is_finite() {
        x
    } else {
        0.0
    }
}
