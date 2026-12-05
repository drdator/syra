//! Routing state of one insert effect: a distortion, the pattern filter or the compressor (port
//! of `src/engine/core/InsertSlot.ts`).
//!
//! `want` is where the params say the unit should sit (a target index, -1 = nowhere); `cur` is
//! where it actually sits. A change never jumps: the unit's wet/dry mix ramps down to dry on the
//! old target (still processing it), then the unit is reset, moved to the new target and ramped
//! back up from dry. The ramp is an integer sample counter `pos` in 0..len, mix = pos / len, so
//! the switch moment is an exact frame the core can schedule as an event; that keeps output
//! independent of how process() calls are chunked.

pub struct InsertSlot {
    pub cur: i32,
    pub want: i32,
    /// Whole frames, held as a double like every time in the core.
    pub pos: f64,
    pub len: f64,
    pub inv_len: f64,
}

impl InsertSlot {
    pub fn new(len: f64) -> Self {
        Self { cur: -1, want: -1, pos: 0.0, len, inv_len: 1.0 / len }
    }

    /// Apply a pending switch whose fade-out has finished. Returns true when the unit has just
    /// entered the signal path (the caller must reset it).
    pub fn transition(&mut self) -> bool {
        if self.cur != self.want && self.pos == 0.0 {
            self.cur = self.want;
            return self.cur >= 0;
        }
        false
    }

    /// Frames until the fade-out of a pending switch completes, or infinity.
    pub fn frames_to_switch(&self) -> f64 {
        if self.cur != self.want && self.cur >= 0 {
            self.pos
        } else {
            f64::INFINITY
        }
    }

    /// Fully wet and staying there: the unit can process in place with no blend.
    pub fn steady(&self) -> bool {
        self.cur == self.want && self.pos == self.len
    }

    /// Snap to the target state (no ramp). Returns true if the unit is now in the path.
    pub fn settle(&mut self) -> bool {
        self.cur = self.want;
        self.pos = if self.cur >= 0 { self.len } else { 0.0 };
        self.cur >= 0
    }
}
