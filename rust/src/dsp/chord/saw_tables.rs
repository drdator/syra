//! Sawtooth tables for the analog engine of the chord synth. (Port of `src/dsp/chord/sawTables.ts`.)
//!
//! A sawtooth is all the harmonics of its pitch, the h-th at 1/h of the first. Read from one table
//! at any pitch, the harmonics above half the sample rate would fold back down as tones that
//! belong to no note. So there is a table per number of harmonics, and an oscillator reads the one
//! that holds as many as fit under the limit at its pitch. A pulse wave is a sawtooth minus the
//! same sawtooth a part of a cycle later, so it comes out of the same tables.
//!
//! A table is one cycle rising from -1 to 1 with the jump at phase 0, and two guard entries so
//! that interpolating at the very end stays inside. The numbers of harmonics go 1, 2, 3, ... and,
//! once that is the bigger step (from 17 on), grow by STEP (a whole tone) at a time: what a note
//! misses for want of a table in between is no more than that far below the limit. No table holds
//! more than SAW_MAX_HARMONICS: read with linear interpolation, the last of those is 1.8 dB down
//! and the strongest tone the interpolation adds is 75 dB below the note's first harmonic. (Only
//! notes under 42 Hz at 48 kHz have more to give.)
//!
//! The tables do not depend on the sample rate: there is one set, for every synth. They are built
//! once (a millisecond or two), when the first analog engine is made (`prepare_saw_tables`), so
//! that no note has to wait for them.

use std::f64::consts::PI;
use std::sync::OnceLock;

use crate::math;

pub const SAW_SIZE: usize = 2048;
pub const SAW_MAX_HARMONICS: usize = 512;
/// A whole tone: 2 to the power of 1/6.
const STEP: f64 = 1.122462048309373;

struct Tables {
    tables: Vec<Vec<f32>>,
    /// For every number of harmonics up to the most: the table with the most that are not more.
    table_of: [u8; SAW_MAX_HARMONICS + 1],
}

static TABLES: OnceLock<Tables> = OnceLock::new();
/// What an oscillator reads when not even its first harmonic fits.
static SILENT: [f32; SAW_SIZE + 2] = [0.0; SAW_SIZE + 2];

#[allow(clippy::needless_range_loop)]
fn build() -> Tables {
    let mut counts: Vec<usize> = Vec::new();
    let mut h = 1;
    while h <= SAW_MAX_HARMONICS {
        counts.push(h);
        h = (h + 1).max((h as f64 * STEP).floor() as usize);
    }

    let mut sine = vec![0.0f64; SAW_SIZE];
    for i in 0..SAW_SIZE {
        sine[i] = math::sin((2.0 * PI * i as f64) / SAW_SIZE as f64);
    }

    // 2t - 1 = -(2 / pi) * sum over h of sin(2 pi h t) / h. Add a harmonic at a time and keep a
    // copy at every count.
    let mut out: Vec<Vec<f32>> = Vec::with_capacity(counts.len());
    let mut sum = vec![0.0f64; SAW_SIZE];
    for h in 1.. {
        if out.len() >= counts.len() {
            break;
        }
        let a = -2.0 / (PI * h as f64);
        for i in 0..SAW_SIZE {
            sum[i] += a * sine[(h * i) & (SAW_SIZE - 1)];
        }
        if h != counts[out.len()] {
            continue;
        }
        let mut table = vec![0.0f32; SAW_SIZE + 2];
        for i in 0..SAW_SIZE {
            table[i] = sum[i] as f32;
        }
        table[SAW_SIZE] = table[0];
        table[SAW_SIZE + 1] = table[1];
        out.push(table);
    }

    let mut table_of = [0u8; SAW_MAX_HARMONICS + 1];
    let mut t = 0;
    for h in 1..=SAW_MAX_HARMONICS {
        if t + 1 < counts.len() && counts[t + 1] <= h {
            t += 1;
        }
        table_of[h] = t as u8;
    }
    Tables { tables: out, table_of }
}

/// Build the tables now, unless they have been built already.
pub fn prepare_saw_tables() {
    TABLES.get_or_init(build);
}

/// The sawtooth with as many harmonics as there is a table for, but no more than `harmonics`
/// (the number that fit under the limit at the oscillator's pitch). Fewer than one: silence.
#[allow(clippy::neg_cmp_op_on_partial_ord)]
pub fn saw_table(harmonics: f64) -> &'static [f32] {
    if !(harmonics >= 1.0) {
        return &SILENT;
    }
    let t = TABLES.get_or_init(build);
    let h = if harmonics > SAW_MAX_HARMONICS as f64 { SAW_MAX_HARMONICS } else { harmonics.floor() as usize };
    &t.tables[t.table_of[h] as usize]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_is_a_whole_tone() {
        assert_eq!(STEP, math::pow(2.0, 1.0 / 6.0));
    }
}
