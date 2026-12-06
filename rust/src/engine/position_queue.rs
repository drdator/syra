//! Fixed-capacity FIFO of position records, pre-allocated so the audio thread never allocates
//! to report a position. The caller drains it after
//! `process()`. If it is not drained and fills up, the oldest records are overwritten (the newest
//! position is always the most useful one).

use super::song_state::TRACK_COUNT;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PositionRecord {
    /// Absolute frame at which this position took effect.
    pub frame: f64,
    pub playing: bool,
    /// 0 = pattern, 1 = song
    pub mode: u8,
    pub step: i64,
    /// The tempo playing, bpm.
    pub tempo: f64,
    /// Bars cut off the front of the arrangement so far (see SynthCore::shift_back).
    pub trimmed: i64,
    /// Active pattern per track, TRACK_IDS order, -1 = silent.
    pub active: [i16; TRACK_COUNT],
}

pub struct PositionQueue {
    slots: Vec<PositionRecord>,
    head: usize,
    count: usize,
    /// Number of records overwritten because the queue was full (diagnostics).
    pub dropped: u64,
}

impl PositionQueue {
    pub fn new(capacity: usize) -> Self {
        let slot = PositionRecord { tempo: 120.0, ..PositionRecord::default() };
        Self { slots: vec![slot; capacity], head: 0, count: 0, dropped: 0 }
    }

    pub fn capacity(&self) -> usize {
        self.slots.len()
    }

    pub fn size(&self) -> usize {
        self.count
    }

    /// Reserve the next slot for writing.
    pub fn push(&mut self) -> &mut PositionRecord {
        let cap = self.slots.len();
        if self.count == cap {
            self.head = (self.head + 1) % cap;
            self.count -= 1;
            self.dropped += 1;
        }
        let i = (self.head + self.count) % cap;
        self.count += 1;
        &mut self.slots[i]
    }

    /// Oldest record, or `None` if empty.
    pub fn shift(&mut self) -> Option<PositionRecord> {
        if self.count == 0 {
            return None;
        }
        let slot = self.slots[self.head];
        self.head = (self.head + 1) % self.slots.len();
        self.count -= 1;
        Some(slot)
    }

    pub fn clear(&mut self) {
        self.head = 0;
        self.count = 0;
    }
}
