//! Offline rendering: run a fresh core in a loop, so the file is exactly what the live engine
//! plays (port of the planning and the render loop of `src/engine/wav.ts`). Deterministic: same
//! song + options = same samples.

use serde_json::Value;

use super::ids::{MAX_SONG_BARS, MAX_STEPS};
use super::song_state::clamp_int_f64;
use super::step_clock::{ceil_frame, StepClock};
use super::synth_core::{SynthCore, MODE_PATTERN, MODE_SONG};
use crate::math;

/// Frames rendered per process() call (the size does not change the result).
const CHUNK: usize = 4096;

pub struct RenderPlan {
    /// Frame at which the music ends (pattern mode: stop() is called here).
    pub music_frames: usize,
    pub total_frames: usize,
    pub pattern_mode: bool,
    /// Frames rendered so far.
    pub done: usize,
}

impl RenderPlan {
    /// Load `song` into a fresh core and start it playing.
    /// Pattern mode: `bars` bars of the selected patterns (default 4, when not a number).
    /// Song mode: the whole arrangement once, loop off. `tail_seconds` more are rendered after
    /// the last bar so delay and decay tails ring out (default 2, at most 60).
    pub fn start(core: &mut SynthCore, song: Option<&Value>, pattern_mode: bool, bars: f64, tail_seconds: f64) -> Self {
        let sample_rate = core.sample_rate;
        let tail = if tail_seconds.is_finite() { math::min_js(math::max_js(tail_seconds, 0.0), 60.0) } else { 2.0 };
        core.load_song(song);
        core.set_mode(if pattern_mode { MODE_PATTERN } else { MODE_SONG });
        let bars = if pattern_mode {
            clamp_int_f64(bars, 1, MAX_SONG_BARS as i64, 4)
        } else {
            // The whole arrangement once, loop off.
            core.song.loop_enabled = false;
            core.song.arr_length
        };
        core.settle();
        let mut music = 0.0;
        for s in 0..bars * MAX_STEPS as i64 {
            let bpm = if pattern_mode { core.tempo } else { core.song.tempo_at(s as f64, core.tempo) };
            music += StepClock::samples_per_step(sample_rate, bpm);
        }
        let music_frames = ceil_frame(music);
        let total_frames = music_frames + math::round_js(tail * sample_rate);
        core.play(0.0);
        Self { music_frames: music_frames as usize, total_frames: total_frames as usize, pattern_mode, done: 0 }
    }

    /// Render the next frames of the plan into `left` / `right` (as many as the shorter one
    /// holds, at most what is left). Calls stop() at the end of the music in pattern mode (song
    /// mode stops by itself at the end of the arrangement). Returns the frames written.
    pub fn render(&mut self, core: &mut SynthCore, left: &mut [f32], right: &mut [f32]) -> usize {
        let mut frames = left.len().min(right.len());
        if frames > self.total_frames - self.done {
            frames = self.total_frames - self.done;
        }
        let mut written = 0;
        while written < frames {
            let pos = self.done;
            let mut n = frames - written;
            if n > CHUNK {
                n = CHUNK;
            }
            if self.pattern_mode && pos < self.music_frames && pos + n > self.music_frames {
                n = self.music_frames - pos;
            }
            core.process(&mut left[written..written + n], &mut right[written..written + n], n);
            written += n;
            self.done += n;
            if self.pattern_mode && self.done == self.music_frames && core.playing {
                core.stop();
            }
            core.positions.clear();
            core.take_meters();
            core.applied.count = 0;
        }
        written
    }
}
