//! The ducker: a fake side chain (port of `src/engine/core/Ducker.ts`).
//!
//! The sequencer triggers one envelope, shared by all channels: on every beat (quarter note), or
//! on every bass drum hit of one of the drum machines (the `duck.source` param). It says how
//! ducked the mix is, from 0 (not at all) to 1 (as far as it goes):
//!
//! ```text
//!     1 |  _
//!       | / \_
//!       |/    \_
//!       |       \__
//!     0 +----------\_____________  -> time
//!       ^ trigger  ^ release (default 70 % of a beat)
//! ```
//!
//!   attack : DUCK_ATTACK_SECONDS up to 1, from wherever the envelope was (no click when a
//!            trigger arrives before the last one has let go: bass drums a step apart, or a tempo jump);
//!   release: back to 0 over a part of a beat at the tempo of the trigger (`duck.release`,
//!            duck_release_beats_for), along a curve picked by `duck.shape` (release_curve):
//!              shape 0   : eases back from the moment it is down (a soft pump);
//!              shape 0.5 : a smoothstep (the default): its flat start holds the duck for the length of
//!                          a kick drum's body, and by the off-beat only about a fifth of it is left;
//!              shape 1   : stays down most of the way, then snaps back (a hard side-chain compressor).
//!            Release and shape are taken at a trigger and kept until the next one, so turning
//!            them never makes a dip jump.
//!
//! A channel multiplies its signal by 1 - depth * envelope, where depth comes from its Duck knob
//! (duck_depth_for). The envelope is a function of whole frames since the trigger only, so the
//! output does not depend on how the caller chunks its calls.

use crate::math;

pub const DUCK_ATTACK_SECONDS: f64 = 0.005;
/// The release at the knob's centre (its default), as a part of the beat.
pub const DUCK_RELEASE_BEATS: f64 = 0.7;
/// The release at the ends of its knob, as parts of the beat.
pub const DUCK_RELEASE_MIN_BEATS: f64 = 0.1;
pub const DUCK_RELEASE_MAX_BEATS: f64 = 2.0;

// NaN -> 0
#[inline(always)]
fn clamp01(v: f64) -> f64 {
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

/// How far the Duck knob pulls a channel down on the beat: 0 = not at all, 1 = to silence.
/// The gain on the beat is 1 - depth = (1 - knob)^2: half-way is -12 dB, three quarters -24 dB.
pub fn duck_depth_for(knob: f64) -> f64 {
    let v = clamp01(knob);
    v * (2.0 - v)
}

/// The Release knob as a part of the beat: 0.1 at 0, 0.7 at the centre, 2 at 1, exponential on
/// each side. Longer than a beat, a duck that is set off on every beat never quite comes back up.
pub fn duck_release_beats_for(knob: f64) -> f64 {
    let v = if !knob.is_nan() { clamp01(knob) } else { 0.5 }; // NaN -> the centre
    if v == 0.5 {
        return DUCK_RELEASE_BEATS;
    }
    if v < 0.5 {
        DUCK_RELEASE_BEATS * math::pow(DUCK_RELEASE_MIN_BEATS / DUCK_RELEASE_BEATS, 1.0 - 2.0 * v)
    } else {
        DUCK_RELEASE_BEATS * math::pow(DUCK_RELEASE_MAX_BEATS / DUCK_RELEASE_BEATS, 2.0 * v - 1.0)
    }
}

/// How far back up the release has come, 0..1, a part x (0..1) of the way through it, for the
/// Shape knob s. Between the three curves of the ends and the centre it blends linearly, so every
/// shape rises steadily from 0 to 1.
#[inline]
pub fn release_curve(x: f64, s: f64) -> f64 {
    let smooth = x * x * (3.0 - 2.0 * x);
    if s == 0.5 {
        return smooth;
    }
    if s < 0.5 {
        let y = 1.0 - x;
        let ease = 1.0 - y * y * y; // back up fast at first, then gently
        return ease + (smooth - ease) * 2.0 * s;
    }
    let x2 = x * x;
    let hold = x2 * x2; // stays down, then snaps back
    smooth + (hold - smooth) * (2.0 * s - 1.0)
}

pub struct Ducker {
    attack: f64,
    /// Release length in frames.
    len: f64,
    /// Frames since the trigger; attack + len or more = at rest.
    pos: f64,
    /// The envelope's value when it was triggered.
    from: f64,
    /// Release (in beats) and shape for the next trigger.
    release_beats: f64,
    next_shape: f64,
    /// The shape of the release under way.
    shape: f64,
}

impl Ducker {
    pub fn new(sample_rate: f64) -> Self {
        let attack = math::max_js(1.0, math::round_js(DUCK_ATTACK_SECONDS * sample_rate));
        let len = 1.0;
        Self {
            attack,
            len,
            pos: attack + len,
            from: 0.0,
            release_beats: DUCK_RELEASE_BEATS,
            next_shape: 0.5,
            shape: 0.5,
        }
    }

    /// True while the envelope is not at rest.
    pub fn active(&self) -> bool {
        self.pos < self.attack + self.len
    }

    /// The Release knob (0..1); used from the next trigger on.
    pub fn set_release(&mut self, knob: f64) {
        self.release_beats = duck_release_beats_for(knob);
    }

    /// The Shape knob (0..1); used from the next trigger on.
    pub fn set_shape(&mut self, knob: f64) {
        self.next_shape = if !knob.is_nan() { clamp01(knob) } else { 0.5 };
    }

    /// Start the envelope at the next frame. `beat_frames` is the length of a beat at the current tempo.
    pub fn trigger(&mut self, beat_frames: f64) {
        self.from = self.value_at(self.pos - 1.0);
        let len = math::round_js(self.release_beats * beat_frames);
        self.len = if len >= 1.0 { len } else { 1.0 }; // NaN -> 1
        self.shape = self.next_shape;
        self.pos = 0.0;
    }

    /// Back to rest at once (a fresh render).
    pub fn reset(&mut self) {
        self.from = 0.0;
        self.pos = self.attack + self.len;
    }

    /// Write the envelope for frames a .. b - 1 and move on. Returns false if it is all zeros.
    pub fn render(&mut self, out: &mut [f32], a: usize, b: usize) -> bool {
        let end = self.attack + self.len;
        let mut pos = self.pos;
        if pos >= end {
            out[a..b].fill(0.0);
            return false;
        }
        let attack = self.attack;
        let from = self.from;
        let up = 1.0 - from;
        let inv_a = 1.0 / attack;
        let inv_l = 1.0 / self.len;
        let s = self.shape;
        for o in out[a..b].iter_mut() {
            if pos < attack {
                let u = (pos + 1.0) * inv_a;
                *o = (from + up * u * u * (3.0 - 2.0 * u)) as f32;
            } else if pos < end {
                *o = (1.0 - release_curve((pos - attack + 1.0) * inv_l, s)) as f32;
            } else {
                *o = 0.0;
            }
            pos += 1.0;
        }
        self.pos = if pos < end { pos } else { end };
        true
    }

    /// Move on by n frames without writing anything.
    pub fn skip(&mut self, n: f64) {
        let end = self.attack + self.len;
        let pos = self.pos + n;
        self.pos = if pos < end { pos } else { end };
    }

    /// The envelope `pos` frames after the trigger (before it: the value it started from).
    fn value_at(&self, pos: f64) -> f64 {
        if pos < 0.0 {
            return self.from;
        }
        if pos < self.attack {
            let u = (pos + 1.0) / self.attack;
            return self.from + (1.0 - self.from) * u * u * (3.0 - 2.0 * u);
        }
        if pos >= self.attack + self.len {
            return 0.0;
        }
        1.0 - release_curve((pos - self.attack + 1.0) / self.len, self.shape)
    }
}
