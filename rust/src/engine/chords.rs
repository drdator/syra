//! The chords a chord step can play, and the arpeggiator: the ways it walks through a chord and
//! the rates it walks at (port of `src/model/chords.ts`). The lists are saved by index
//! (`ChordStep.chord`, the `chord.arp` and `chord.arpRate` params), so entries are only ever
//! added at the end and never reordered.

/// Semitones above the root, ascending, starting with 0. At most `MAX_CHORD_NOTES`.
pub const CHORD_TYPES: [&[f64]; 13] = [
    &[0.0, 4.0, 7.0],       // maj
    &[0.0, 3.0, 7.0],       // min
    &[0.0, 4.0, 7.0, 11.0], // maj7
    &[0.0, 3.0, 7.0, 10.0], // min7
    &[0.0, 4.0, 7.0, 10.0], // dom7
    &[0.0, 2.0, 7.0],       // sus2
    &[0.0, 5.0, 7.0],       // sus4
    // The ninths leave out the fifth, as a keyboard player would with four fingers.
    &[0.0, 3.0, 10.0, 14.0], // min9
    &[0.0, 4.0, 11.0, 14.0], // maj9
    &[0.0, 3.0, 6.0],        // dim
    &[0.0, 7.0, 12.0],       // fifth
    &[0.0],                  // note
    &[0.0, 12.0],            // octave
];

pub const CHORD_COUNT: usize = CHORD_TYPES.len();

/// The chord of a step nobody has chosen one for: a minor seventh.
pub const DEFAULT_CHORD: usize = 3;

/// Write the MIDI notes of chord `chord_type` on `root` into `out` (at least `MAX_CHORD_NOTES`
/// long) and return how many there are. An unknown type plays the default chord.
pub fn chord_notes(root: f64, chord_type: usize, out: &mut [f64]) -> usize {
    let notes = CHORD_TYPES.get(chord_type).copied().unwrap_or(CHORD_TYPES[DEFAULT_CHORD]);
    for (i, n) in notes.iter().enumerate() {
        out[i] = root + n;
    }
    notes.len()
}

/// `chord.arp` options: the arpeggiator of the chord track. Off: a step strikes every note of its
/// chord. Otherwise the notes of the chord are struck one at a time, walking through it: from
/// its lowest note up, from its highest down, up and back down, or any note at all.
pub const CHORD_ARPS: [&str; 5] = ["Off", "Up", "Down", "Up-Down", "Random"];

pub const ARP_OFF: usize = 0;
pub const ARP_UP: usize = 1;
pub const ARP_DOWN: usize = 2;
pub const ARP_UP_DOWN: usize = 3;
pub const ARP_RANDOM: usize = 4;

/// `chord.arpRate` options: how often the arpeggiator strikes a note while a chord is held, as
/// note values, slowest first. 1/16 is a note a step; 3/16 is a dotted eighth, a note every
/// three steps; 1/12 and 1/24 are triplets.
pub const CHORD_ARP_RATES: [&str; 7] = ["1/4", "3/16", "1/8", "1/12", "1/16", "1/24", "1/32"];
/// 1/16, a note a step: what a song from before there were rates was made with.
pub const ARP_RATE_DEFAULT: usize = 4;
/// A step in sixths: the finest all the rates can be counted in.
pub const STEP_SIXTHS: usize = 6;
/// The time from one note of the arpeggiator to the next at each rate, in sixths of a step.
pub const ARP_RATE_SIXTHS: [usize; 7] = [24, 18, 12, 8, 6, 4, 3];

/// The notes the arpeggiator strikes in one step: none, one or two.
#[derive(Debug, Default, PartialEq)]
pub struct ArpStep {
    pub count: usize,
    /// How far into the step each of them is struck, in sixths of the step.
    pub at: [u8; 2],
    /// Which note of the chord each of them is: an index into the chord, 0 being its lowest note.
    pub note: [u8; 2],
}

/// What the arpeggiator strikes in step `at` of a pattern, whose chord has `count` notes.
///
/// Nothing is remembered between steps, so that a pattern is the same notes every time it plays,
/// wherever playback starts. `row` has a bit for every step of the pattern that played this chord
/// in a row before this one (`SongState::chord_run`); rests among them are not in it.
///
/// Steps of the row that follow each other with no rest between them hold the chord down, and the
/// arpeggiator strikes a note every `every` sixths of a step from the start of the first of them:
/// a step after a rest, like the first step of a chord, is always struck on time. At a note a
/// step (`every` = 6) that is every step of the row.
///
/// The walk through the chord goes on by one for every note struck in the row, the rests passed
/// over: every chord starts from its end. Random never strikes the note it struck last in the
/// row, so it always moves. What it picks goes by where in the song the note is struck (`step`
/// is the number of this step in the song; in pattern mode, since Play), and by nothing else: it
/// differs from bar to bar, and a song is still the same notes every time it is rendered.
pub fn arp_step(arp: usize, every: usize, count: usize, row: u16, at: usize, step: i64) -> ArpStep {
    let mut out = ArpStep::default();
    let every = every.max(1);
    let at = at.min(15);
    // The first of the steps that follow each other up to the one looked at.
    let mut held = 0usize;
    let mut follows = false;
    // The notes struck in the row so far, and the last of them (`count`: none yet).
    let mut turn = 0usize;
    let mut last = count;
    for j in 0..=at {
        if j < at && row & (1 << j) == 0 {
            follows = false;
            continue;
        }
        if !follows {
            held = j;
        }
        follows = true;
        for sixth in 0..STEP_SIXTHS {
            if !((j - held) * STEP_SIXTHS + sixth).is_multiple_of(every) {
                continue;
            }
            let place = (step - (at - j) as i64) * STEP_SIXTHS as i64 + sixth as i64;
            let note = arp_note(arp, count, turn, last, place);
            turn += 1;
            last = note;
            if j == at && out.count < out.at.len() {
                out.at[out.count] = sixth as u8;
                out.note[out.count] = note as u8;
                out.count += 1;
            }
        }
    }
    out
}

/// The note of a chord of `count` notes the arpeggiator strikes when it has struck `turn` notes
/// of it in a row, the last of them `last` (`count` when there is none); `place` is where in the
/// song the note is struck, in sixths of a step.
fn arp_note(arp: usize, count: usize, turn: usize, last: usize, place: i64) -> usize {
    if count < 2 {
        return 0;
    }
    match arp {
        ARP_UP => turn % count,
        ARP_DOWN => count - 1 - turn % count,
        ARP_UP_DOWN => {
            // Up and back down without striking either end twice: 0 1 2 3 2 1, and around.
            let k = turn % (2 * count - 2);
            if k < count {
                k
            } else {
                2 * count - 2 - k
            }
        }
        ARP_RANDOM => {
            // The first of the row is any note; each one after it is any of the others.
            let h = place_hash(place) as usize;
            if last >= count {
                h % count
            } else {
                (last + 1 + h % (count - 1)) % count
            }
        }
        _ => 0,
    }
}

/// A well mixed 32-bit number for a place in the song (the integer hash known as lowbias32).
/// Whole numbers only, so it is the same on every target.
pub fn place_hash(place: i64) -> u32 {
    let mut x = place as u32;
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^= x >> 16;
    x
}

#[cfg(test)]
mod tests {
    use super::*;

    const STEP: usize = STEP_SIXTHS;

    /// A pattern with the same chord on every step, a note a step: what the arpeggiator strikes
    /// on its first `steps` steps.
    fn walk(arp: usize, count: usize, steps: usize) -> Vec<u8> {
        (0..steps)
            .map(|at| {
                let s = arp_step(arp, STEP, count, (1u16 << at) - 1, at, at as i64);
                assert_eq!((s.count, s.at[0]), (1, 0), "a note a step, on the step");
                s.note[0]
            })
            .collect()
    }

    /// A pattern whose steps `gates` (bit 0 is the first step) all play one chord, the others
    /// rests: every note the arpeggiator strikes in its first `steps` steps, as where it is
    /// struck (in sixths of a step from the start of the pattern) and which note it is.
    fn struck(arp: usize, every: usize, count: usize, gates: u16, steps: usize, from: i64) -> Vec<(usize, u8)> {
        let mut out = Vec::new();
        for at in 0..steps {
            if gates & (1 << at) == 0 {
                continue;
            }
            let s = arp_step(arp, every, count, gates & ((1u16 << at) - 1), at, from + at as i64);
            for k in 0..s.count {
                out.push((at * STEP + s.at[k] as usize, s.note[k]));
            }
        }
        out
    }

    fn places(notes: &[(usize, u8)]) -> Vec<usize> {
        notes.iter().map(|n| n.0).collect()
    }

    fn notes(notes: &[(usize, u8)]) -> Vec<u8> {
        notes.iter().map(|n| n.1).collect()
    }

    #[test]
    fn the_lists_of_the_arpeggiator_go_together() {
        assert_eq!(CHORD_ARP_RATES.len(), ARP_RATE_SIXTHS.len());
        assert_eq!(CHORD_ARP_RATES[ARP_RATE_DEFAULT], "1/16");
        assert_eq!(ARP_RATE_SIXTHS[ARP_RATE_DEFAULT], STEP_SIXTHS);
        // A rate is a note value: a/b of the 16 steps of a bar from one note to the next.
        for (name, every) in CHORD_ARP_RATES.iter().zip(ARP_RATE_SIXTHS) {
            let (a, b) = name.split_once('/').unwrap();
            let (a, b): (usize, usize) = (a.parse().unwrap(), b.parse().unwrap());
            assert_eq!(b * every, a * 16 * STEP_SIXTHS, "{name}");
        }
        // Slowest first, and none a step can hold more than two notes of.
        assert!(ARP_RATE_SIXTHS.windows(2).all(|w| w[0] > w[1]));
        assert!(ARP_RATE_SIXTHS.iter().all(|&every| 2 * every >= STEP_SIXTHS));
    }

    #[test]
    fn up_and_down_walk_the_chord_and_start_over() {
        assert_eq!(walk(ARP_UP, 3, 7), [0, 1, 2, 0, 1, 2, 0]);
        assert_eq!(walk(ARP_UP, 4, 6), [0, 1, 2, 3, 0, 1]);
        assert_eq!(walk(ARP_DOWN, 3, 7), [2, 1, 0, 2, 1, 0, 2]);
        assert_eq!(walk(ARP_DOWN, 4, 6), [3, 2, 1, 0, 3, 2]);
    }

    #[test]
    fn up_down_turns_around_without_striking_an_end_twice() {
        assert_eq!(walk(ARP_UP_DOWN, 4, 13), [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1, 0]);
        assert_eq!(walk(ARP_UP_DOWN, 3, 9), [0, 1, 2, 1, 0, 1, 2, 1, 0]);
        assert_eq!(walk(ARP_UP_DOWN, 2, 5), [0, 1, 0, 1, 0]);
    }

    #[test]
    fn the_walk_counts_the_steps_of_the_row_wherever_they_are() {
        let note = |arp: usize, row: u16| arp_step(arp, STEP, 4, row, 9, 9).note[0];
        // Three steps of the chord before this one, with rests among them: the fourth note.
        assert_eq!(note(ARP_UP, 0b0010_0101), 3);
        assert_eq!(note(ARP_DOWN, 0b0010_0101), 0);
        assert_eq!(note(ARP_UP_DOWN, 0b0110_0101), 2);
        // None before it: the chord starts from its end.
        assert_eq!(note(ARP_UP, 0), 0);
        assert_eq!(note(ARP_DOWN, 0), 3);
    }

    #[test]
    fn a_rate_is_notes_evenly_apart_while_the_steps_follow_each_other() {
        // Eight steps in a row, at every rate: where the notes are struck.
        let all = 0b1111_1111;
        let at = |every: usize| places(&struck(ARP_UP, every, 4, all, 8, 0));
        assert_eq!(at(24), [0, 24]); // 1/4: every fourth step
        assert_eq!(at(18), [0, 18, 36]); // 3/16: every third step
        assert_eq!(at(12), [0, 12, 24, 36]); // 1/8: every other step
        assert_eq!(at(8), [0, 8, 16, 24, 32, 40]); // 1/12: three in four steps
        assert_eq!(at(6), [0, 6, 12, 18, 24, 30, 36, 42]); // 1/16: every step
        assert_eq!(at(4), (0..12).map(|k| 4 * k).collect::<Vec<_>>()); // 1/24: three in two steps
        assert_eq!(at(3), (0..16).map(|k| 3 * k).collect::<Vec<_>>()); // 1/32: two a step

        // And the walk goes on by one for each of them, whatever step it is in.
        for every in ARP_RATE_SIXTHS {
            let n = notes(&struck(ARP_UP, every, 3, all, 8, 0));
            assert_eq!(n, (0..n.len()).map(|k| (k % 3) as u8).collect::<Vec<_>>(), "every {every}");
        }
        assert_eq!(notes(&struck(ARP_UP_DOWN, 3, 3, 0b11, 2, 0)), [0, 1, 2, 1]);
        assert_eq!(notes(&struck(ARP_DOWN, 12, 3, all, 8, 0)), [2, 1, 0, 2]);
    }

    #[test]
    fn a_step_after_a_rest_is_struck_on_time() {
        // Steps 1 2 3, a rest, steps 5 6: each stretch keeps time from its own first step.
        let gates = 0b0110_1110;
        let at = |every: usize| places(&struck(ARP_UP, every, 4, gates, 8, 0));
        assert_eq!(at(24), [6, 30]);
        assert_eq!(at(18), [6, 30]);
        assert_eq!(at(12), [6, 18, 30]);
        assert_eq!(at(8), [6, 14, 22, 30, 38]);
        assert_eq!(at(6), [6, 12, 18, 30, 36]);
        assert_eq!(at(4), [6, 10, 14, 18, 22, 30, 34, 38]);
        assert_eq!(at(3), [6, 9, 12, 15, 18, 21, 30, 33, 36, 39]);
        // The walk does not start over for the rest: it is the same chord still.
        assert_eq!(notes(&struck(ARP_UP, 12, 4, gates, 8, 0)), [0, 1, 2]);
        assert_eq!(notes(&struck(ARP_UP, 3, 4, gates, 8, 0)), [0, 1, 2, 3, 0, 1, 2, 3, 0, 1]);
        // Steps apart from each other are a note each at the slow rates, and as many as fit at the fast ones.
        let apart = 0b0100_1001;
        for every in [24, 18, 12, 8, 6] {
            assert_eq!(struck(ARP_UP, every, 4, apart, 8, 0), [(0, 0), (18, 1), (36, 2)], "every {every}");
        }
        assert_eq!(places(&struck(ARP_UP, 4, 4, apart, 8, 0)), [0, 4, 18, 22, 36, 40]);
        assert_eq!(places(&struck(ARP_UP, 3, 4, apart, 8, 0)), [0, 3, 18, 21, 36, 39]);
    }

    #[test]
    fn a_step_is_struck_twice_at_most_and_some_not_at_all() {
        for every in ARP_RATE_SIXTHS {
            for at in 0..16usize {
                let s = arp_step(ARP_UP, every, 4, (1u16 << at) - 1, at, at as i64);
                let expected: Vec<u8> = (0..STEP)
                    .filter(|sixth| (at * STEP + sixth).is_multiple_of(every))
                    .map(|sixth| sixth as u8)
                    .collect();
                assert_eq!(&s.at[..s.count], &expected[..], "every {every}, step {at}");
            }
        }
        // 1/8: the steps in between are held, not struck. 3/16 against a bar of 16 steps: the
        // last note is on step 16, and the next bar starts from its first step again.
        assert_eq!(arp_step(ARP_UP, 12, 4, 0b1, 1, 1), ArpStep::default());
        assert_eq!(places(&struck(ARP_UP, 18, 4, 0xffff, 16, 0)), [0, 18, 36, 54, 72, 90]);
    }

    #[test]
    fn a_single_note_is_struck_again_and_again() {
        for arp in 0..CHORD_ARPS.len() + 2 {
            for count in 0..2 {
                for every in ARP_RATE_SIXTHS {
                    let n = struck(arp, every, count, 0xffff, 16, 77);
                    assert_eq!(n.len(), (16 * STEP).div_ceil(every));
                    assert!(n.iter().all(|x| x.1 == 0));
                }
            }
        }
    }

    #[test]
    fn random_always_moves_and_reaches_every_note() {
        for every in ARP_RATE_SIXTHS {
            for count in 2..=4usize {
                let mut seen = [0usize; 4];
                let mut total = 0;
                for bar in 0..64i64 {
                    let n = notes(&struck(ARP_RANDOM, every, count, 0xffff, 16, bar * 16));
                    assert!(n.iter().all(|&x| (x as usize) < count));
                    // Never the note before it in the bar.
                    assert!(n.windows(2).all(|w| w[0] != w[1]), "{count} notes, every {every}, bar {bar}: {n:?}");
                    for x in n {
                        seen[x as usize] += 1;
                        total += 1;
                    }
                }
                // Each note about as often as the others (within a quarter of an even share).
                let even = total / count;
                for (n, &times) in seen.iter().enumerate().take(count) {
                    assert!(
                        times > even * 3 / 4 && times < even * 5 / 4,
                        "{count} notes, every {every}: note {n} came {times} times of {total}"
                    );
                }
            }
        }
    }

    #[test]
    fn random_goes_by_the_place_in_the_song_alone() {
        let bar = |every: usize, from: i64| notes(&struck(ARP_RANDOM, every, 4, 0xffff, 16, from));
        // The first bar of a song, written down: what plays today plays tomorrow.
        assert_eq!(bar(6, 0), FIRST_BAR);
        // Another bar of the song is other notes, and the same ones every time.
        assert_ne!(bar(6, 16), bar(6, 0));
        assert_eq!(bar(6, 16), bar(6, 16));
        // A place in the song is the same draw at every rate: the first note of the bar is the same one.
        for every in ARP_RATE_SIXTHS {
            assert_eq!(bar(every, 0)[0], FIRST_BAR[0]);
        }
        // The first of a row is free, whatever came before it in the pattern.
        assert_eq!(arp_step(ARP_RANDOM, STEP, 3, 0, 5, 5).note[0], (place_hash(5 * 6) % 3) as u8);
        assert_eq!(arp_step(ARP_RANDOM, 3, 3, 0, 5, 5).note[0], (place_hash(5 * 6) % 3) as u8);
    }

    /// Random on four notes, a note a step, in the first bar of a song.
    const FIRST_BAR: [u8; 16] = [0, 1, 2, 3, 2, 0, 3, 1, 2, 1, 0, 2, 1, 3, 1, 2];

    #[test]
    fn something_that_is_not_an_arpeggiator_plays_the_lowest_note() {
        assert_eq!(arp_step(ARP_OFF, STEP, 4, 0b111, 3, 9).note[0], 0);
        assert_eq!(arp_step(99, STEP, 4, 0b111, 3, 9).note[0], 0);
        // And a rate of nothing is not a reason to stop.
        assert_eq!(arp_step(ARP_UP, 0, 4, 0, 0, 0).count, 2);
    }
}
