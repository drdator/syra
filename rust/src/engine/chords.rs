//! The chords a chord step can play (port of `src/model/chords.ts`). Saved by index
//! (`ChordStep.chord`), so entries are only ever added at the end and never reordered.

/// Semitones above the root, ascending, starting with 0. At most `MAX_CHORD_NOTES`.
pub const CHORD_TYPES: [&[f64]; 12] = [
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
