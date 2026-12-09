//! Identifiers and fixed dimensions shared by the model and the engine (port of
//! `src/model/ids.ts`, the parts the engine needs). Orders are canonical and saved in songs:
//! only ever add at the end.

/// Every pattern stores exactly this many steps (16th notes; a bar is always 16 steps).
pub const MAX_STEPS: usize = 16;
/// Patterns per track.
pub const PATTERN_COUNT: usize = 32;

pub const MIN_TEMPO: f64 = 40.0;
pub const MAX_TEMPO: f64 = 250.0;
pub const MAX_SONG_BARS: usize = 512;
/// Sections an arrangement may be cut into.
pub const MAX_SECTIONS: usize = 128;
/// Most points the tempo track keeps.
pub const MAX_TEMPO_POINTS: usize = 4096;

pub const BASS_IDS: [&str; 2] = ["bass1", "bass2"];
/// What is played from a grid of hits: the two drum machines, then the sampler, whose voices are
/// its pads.
pub const DRUM_IDS: [&str; 3] = ["drumA", "drumB", "sampler"];
/// The sampler: eight pads, each with one recording.
pub const SAMPLER_ID: &str = "sampler";
/// The chord synth: one polyphonic FM instrument whose steps are chords.
pub const CHORD_ID: &str = "chord";
/// Sound-producing devices. Each has a mixer channel. `comp.target` / `pcf.target` values count
/// along this order.
pub const DEVICE_IDS: [&str; 6] = ["bass1", "bass2", "drumA", "drumB", "chord", "sampler"];
/// Everything that owns patterns: the devices plus the pattern-controlled filter.
pub const TRACK_IDS: [&str; 7] = ["bass1", "bass2", "drumA", "drumB", "pcf", "chord", "sampler"];

/// Per-voice knobs of kit A, in voice (trigger index) order. Every voice has `level`.
pub const KIT_A_VOICE_PARAMS: [(&str, &[&str]); 11] = [
    ("bd", &["level", "tune", "tone", "decay"]),
    ("sd", &["level", "tune", "tone", "snappy"]),
    ("lt", &["level", "tune", "decay"]),
    ("mt", &["level", "tune", "decay"]),
    ("ht", &["level", "tune", "decay"]),
    ("rs", &["level"]),
    ("cp", &["level", "tone", "decay"]),
    ("cb", &["level", "tune", "decay"]),
    ("cy", &["level", "tone", "decay"]),
    ("oh", &["level", "decay"]),
    ("ch", &["level", "decay"]),
];

/// Per-voice knobs of kit B, in voice (trigger index) order.
pub const KIT_B_VOICE_PARAMS: [(&str, &[&str]); 11] = [
    ("bd", &["level", "tune", "attack", "decay"]),
    ("sd", &["level", "tune", "tone", "snappy"]),
    ("lt", &["level", "tune", "decay"]),
    ("mt", &["level", "tune", "decay"]),
    ("ht", &["level", "tune", "decay"]),
    ("rs", &["level"]),
    ("cp", &["level", "tone", "decay"]),
    ("cr", &["level", "tune", "decay"]),
    ("rd", &["level", "tune", "decay"]),
    ("oh", &["level", "decay"]),
    ("ch", &["level", "decay"]),
];

/// Bass synth knobs, in panel order.
pub const BASS_SYNTH_PARAMS: [&str; 8] = ["wave", "tune", "cutoff", "reso", "envmod", "decay", "accent", "slide"];
/// Chord synth controls. `ratio` is a select (the FM ratios, or the waves of analog mode), then
/// come six knobs, in panel order; `mode` is the select that chooses how the synth makes its sound.
pub const CHORD_SYNTH_PARAMS: [&str; 8] = ["ratio", "fm", "decay", "attack", "release", "detune", "accent", "mode"];
/// The arpeggiator of the chord track (`chord.arp`, CHORD_ARPS in chords.rs). It is not one of the
/// synth's controls: it says which notes the sequencer strikes, not what they sound like.
pub const CHORD_ARP_PARAM: &str = "arp";
/// How often it strikes a note (`chord.arpRate`, CHORD_ARP_RATES in chords.rs).
pub const CHORD_ARP_RATE_PARAM: &str = "arpRate";
/// Mixer channel controls every device has.
pub const CHANNEL_PARAMS: [&str; 9] =
    ["level", "pan", "delaySend", "reverbSend", "dist", "mute", "solo", "duck", "filter"];

/// MIDI note of a bass step with note = 0 and oct = 0 (C2, 65.41 Hz).
pub const BASS_BASE_NOTE: i64 = 36;
/// MIDI note of a chord step's root with note = 0 and oct = 0 (C3, 130.81 Hz).
pub const CHORD_BASE_NOTE: i64 = 48;
