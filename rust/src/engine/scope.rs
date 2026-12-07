//! The last samples of every channel, for a host that draws the sound (the terminal app's
//! scopes). It is off unless the host asks for it. Nothing in the engine reads it: with it on,
//! the output is the same.

use super::synth_core::DEVICE_COUNT;

/// Samples kept per channel.
pub const SCOPE_LEN: usize = 4096;
/// The devices in DEVICE_IDS order, each after its fader (before pan and sends), then the master
/// output: the mean of left and right.
pub const SCOPE_CHANNELS: usize = DEVICE_COUNT + 1;

/// A ring of SCOPE_LEN samples per channel. All of it is allocated when it is made.
pub struct Scope {
    buf: Vec<f32>,
    /// Where the next sample goes, in every channel.
    at: usize,
}

impl Default for Scope {
    fn default() -> Self {
        Self::new()
    }
}

impl Scope {
    pub fn new() -> Self {
        Self { buf: vec![0.0; SCOPE_LEN * SCOPE_CHANNELS], at: 0 }
    }

    /// The next samples of one device, each times `gain`. Every channel gets the same number of
    /// samples, then `advance` is called with that number.
    pub(crate) fn write(&mut self, channel: usize, samples: &[f32], gain: f32) {
        let ring = &mut self.buf[channel * SCOPE_LEN..(channel + 1) * SCOPE_LEN];
        let mut at = self.at;
        for x in samples {
            ring[at] = x * gain;
            at = (at + 1) % SCOPE_LEN;
        }
    }

    /// The next samples of the master output.
    pub(crate) fn write_master(&mut self, left: &[f32], right: &[f32]) {
        let ring = &mut self.buf[DEVICE_COUNT * SCOPE_LEN..];
        let mut at = self.at;
        for (l, r) in left.iter().zip(right) {
            ring[at] = (l + r) * 0.5;
            at = (at + 1) % SCOPE_LEN;
        }
    }

    pub(crate) fn advance(&mut self, samples: usize) {
        self.at = (self.at + samples) % SCOPE_LEN;
    }

    /// Become a copy of `other`. Does not allocate.
    pub fn copy_from(&mut self, other: &Scope) {
        self.buf.copy_from_slice(&other.buf);
        self.at = other.at;
    }

    /// The latest `out.len()` samples of a channel (at most SCOPE_LEN), the oldest first.
    pub fn read(&self, channel: usize, out: &mut [f32]) {
        let n = out.len().min(SCOPE_LEN);
        let ring = &self.buf[channel * SCOPE_LEN..(channel + 1) * SCOPE_LEN];
        let start = (self.at + SCOPE_LEN - n) % SCOPE_LEN;
        for (k, o) in out.iter_mut().take(n).enumerate() {
            *o = ring[(start + k) % SCOPE_LEN];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_latest_samples_come_out_oldest_first() {
        let mut scope = Scope::new();
        // More than the ring holds, in pieces that do not divide it.
        let mut next = 0.0f32;
        while next < (SCOPE_LEN * 2 + 100) as f32 {
            let piece: Vec<f32> = (0..37).map(|k| next + k as f32).collect();
            scope.write(1, &piece, 2.0);
            scope.write_master(&piece, &piece);
            scope.advance(piece.len());
            next += 37.0;
        }
        let mut out = [0f32; 5];
        scope.read(1, &mut out);
        assert_eq!(out, [next - 5.0, next - 4.0, next - 3.0, next - 2.0, next - 1.0].map(|x| x * 2.0));
        scope.read(DEVICE_COUNT, &mut out);
        assert_eq!(out[4], next - 1.0);
        scope.read(0, &mut out);
        assert_eq!(out, [0.0; 5], "a channel nothing was written to");
        let mut whole = vec![0f32; SCOPE_LEN];
        scope.read(1, &mut whole);
        assert_eq!(whole[0], (next - SCOPE_LEN as f32) * 2.0);
        let mut copy = Scope::new();
        copy.copy_from(&scope);
        copy.read(1, &mut out);
        assert_eq!(out[4], (next - 1.0) * 2.0);
    }
}
