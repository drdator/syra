//! The song: the same document the web app saves (`src/model/types.ts`), read and written as the
//! same JSON, so a song file opens in either. Reading is forgiving in the way the web app's
//! `normalizeSong` is: what is missing or out of range becomes a default.

use serde_json::Value;
use syra_engine::engine::song_state::MAX_ROLL;
use syra_engine::math::round_js;

use crate::data::{data, DEVICES, TRACKS};
use crate::samples::{self, Sample, PADS};

pub const STEPS: usize = 16;
pub const PATTERNS: usize = 32;
pub const BANKS: usize = 4;
pub const SLOTS: usize = 8;
pub const MIN_TEMPO: f64 = 40.0;
pub const MAX_TEMPO: f64 = 250.0;
pub const MAX_BARS: usize = 512;
pub const SONG_VERSION: i64 = 3;
/// What the keys step a drum hit's roll and chance through (as the app's Roll and Chance rows do).
pub const ROLLS: [u8; 4] = [1, 2, 3, 4];
pub const CHANCES: [u8; 4] = [100, 75, 50, 25];
/// The most semitones a hit of the sampler can be pitched up or down.
pub const MAX_PITCH: i8 = 12;
const DEFAULT_TEMPO: f64 = 126.0;
const DEFAULT_BARS: usize = 16;
const DEFAULT_CHORD: u8 = 3;
const MAX_NAME: usize = 100;
const MAX_SECTION_NAME: usize = 40;
const MAX_SECTIONS: usize = 128;
const MAX_AUTOMATION: usize = 100_000;
const MAX_TEMPO_POINTS: usize = 4096;

pub const T_BASS1: usize = 0;
pub const T_BASS2: usize = 1;
pub const T_DRUMA: usize = 2;
pub const T_DRUMB: usize = 3;
pub const T_PCF: usize = 4;
pub const T_CHORD: usize = 5;
pub const T_SAMPLER: usize = 6;
pub const TRACK_COUNT: usize = 7;

/// The sampler among the kits.
pub const SAMPLER_KIT: usize = 2;

pub const NOTE_NAMES: [&str; 13] = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B", "C'"];

/// "A1" .. "D8".
pub fn pattern_name(index: usize) -> String {
    format!("{}{}", ["A", "B", "C", "D"][(index / SLOTS).min(3)], index % SLOTS + 1)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TrackKind {
    Bass,
    /// Kit 0 (A) or 1 (B), or 2: the sampler, which is played like a kit, its pads as its voices.
    Drum(usize),
    Pcf,
    Chord,
}

pub fn track_kind(track: usize) -> TrackKind {
    match track {
        T_BASS1 | T_BASS2 => TrackKind::Bass,
        T_DRUMA => TrackKind::Drum(0),
        T_DRUMB => TrackKind::Drum(1),
        T_SAMPLER => TrackKind::Drum(SAMPLER_KIT),
        T_PCF => TrackKind::Pcf,
        _ => TrackKind::Chord,
    }
}

/// The mixer channel of a track, if it has one (the filter has not).
pub fn track_device(track: usize) -> Option<usize> {
    DEVICES.iter().position(|d| *d == TRACKS[track])
}

/// A step of a bass line or of the chord track. `chord` is only used by chords, where `slide`
/// is the tie into the next step.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Step {
    /// Semitones above C, 0..12.
    pub note: u8,
    pub oct: i8,
    pub chord: u8,
    pub gate: bool,
    pub accent: bool,
    pub slide: bool,
}

impl Step {
    pub const fn empty(chord: bool) -> Self {
        Step { note: 0, oct: 0, chord: if chord { DEFAULT_CHORD } else { 0 }, gate: false, accent: false, slide: false }
    }

    /// Semitones above note 0 of octave 0: -12..24.
    pub fn pitch(&self) -> i32 {
        self.note as i32 + 12 * self.oct as i32
    }

    /// Moved by `delta` semitones, carrying into the octave; unchanged where that leaves the range.
    pub fn transposed(self, delta: i32) -> Step {
        let mut note = self.note as i32 + delta;
        let mut oct = self.oct as i32;
        if note > 12 {
            note -= 12;
            oct += 1;
        } else if note < 0 {
            note += 12;
            oct -= 1;
        }
        if !(-1..=1).contains(&oct) || !(0..=12).contains(&note) {
            return self;
        }
        Step { note: note as u8, oct: oct as i8, ..self }
    }
}

#[derive(Clone, PartialEq, Debug)]
pub enum Pattern {
    /// A bass line or a chord pattern (the track says which).
    Notes { length: usize, steps: [Step; STEPS] },
    /// rows[voice][step]: 0 = no hit, 1 = a hit, 2 = an accented hit. A hit can be rolled
    /// (rolls[voice][step]: played that many times inside its step, 1 to MAX_ROLL) and have a
    /// chance (chance[voice][step]: it plays that often, in percent, 1 to 100). Where there is no
    /// hit they are 1 and 100. A hit of the sampler can be pitched (pitch[voice][step]: its pad's
    /// sample played that many semitones higher, -MAX_PITCH to MAX_PITCH); elsewhere it is 0.
    Drums {
        length: usize,
        rows: Vec<[u8; STEPS]>,
        rolls: Vec<[u8; STEPS]>,
        chance: Vec<[u8; STEPS]>,
        pitch: Vec<[i8; STEPS]>,
    },
    /// Triggers of the pattern filter's envelope.
    Trigs { length: usize, steps: [bool; STEPS] },
}

impl Pattern {
    pub fn empty(track: usize) -> Pattern {
        match track_kind(track) {
            TrackKind::Bass => Pattern::Notes { length: STEPS, steps: [Step::empty(false); STEPS] },
            TrackKind::Chord => Pattern::Notes { length: STEPS, steps: [Step::empty(true); STEPS] },
            TrackKind::Drum(kit) => Pattern::drums(STEPS, vec![[0; STEPS]; data().kits[kit].len()]),
            TrackKind::Pcf => Pattern::Trigs { length: STEPS, steps: [false; STEPS] },
        }
    }

    /// A drum pattern as a pattern of `track`, which has another number of voices: rows go by
    /// their place, with what belongs to their hits. Any other pattern is left as it is.
    pub fn fitted(mut self, track: usize) -> Pattern {
        if let (Pattern::Drums { rows, rolls, chance, pitch, .. }, TrackKind::Drum(kit)) =
            (&mut self, track_kind(track))
        {
            let voices = data().kits[kit].len();
            rows.resize(voices, [0; STEPS]);
            rolls.resize(voices, [1; STEPS]);
            chance.resize(voices, [100; STEPS]);
            pitch.resize(voices, [0; STEPS]);
            // Only the sampler's hits are pitched.
            if kit != SAMPLER_KIT {
                pitch.iter_mut().for_each(|r| r.fill(0));
            }
        }
        self
    }

    /// A drum pattern of plain hits: none rolled, each one sure.
    pub fn drums(length: usize, rows: Vec<[u8; STEPS]>) -> Pattern {
        let voices = rows.len();
        Pattern::Drums {
            length,
            rows,
            rolls: vec![[1; STEPS]; voices],
            chance: vec![[100; STEPS]; voices],
            pitch: vec![[0; STEPS]; voices],
        }
    }

    pub fn length(&self) -> usize {
        match self {
            Pattern::Notes { length, .. } | Pattern::Drums { length, .. } | Pattern::Trigs { length, .. } => *length,
        }
    }

    pub fn set_length(&mut self, n: usize) {
        let n = n.clamp(1, STEPS);
        match self {
            Pattern::Notes { length, .. } | Pattern::Drums { length, .. } | Pattern::Trigs { length, .. } => {
                *length = n
            }
        }
    }

    /// Nothing sounds in it.
    pub fn is_silent(&self) -> bool {
        match self {
            Pattern::Notes { steps, .. } => steps.iter().all(|s| !s.gate),
            Pattern::Drums { rows, .. } => rows.iter().all(|r| r.iter().all(|h| *h == 0)),
            Pattern::Trigs { steps, .. } => steps.iter().all(|s| !s),
        }
    }

    /// Every step taken out; the length stays.
    pub fn cleared(&self, track: usize) -> Pattern {
        let mut p = Pattern::empty(track);
        p.set_length(self.length());
        p
    }

    /// The played steps moved one place to the left (`dir` < 0) or to the right, around the end.
    pub fn shifted(&self, dir: i32) -> Pattern {
        fn rotate<T: Copy>(a: &[T; STEPS], len: usize, dir: i32) -> [T; STEPS] {
            let mut out = *a;
            for (i, slot) in out.iter_mut().enumerate().take(len) {
                *slot = a[if dir < 0 { (i + 1) % len } else { (i + len - 1) % len }];
            }
            out
        }
        match self {
            Pattern::Notes { length, steps } => Pattern::Notes { length: *length, steps: rotate(steps, *length, dir) },
            // A roll, a chance and a pitch belong to their hit: they move with it.
            Pattern::Drums { length, rows, rolls, chance, pitch } => {
                let turn = |table: &Vec<[u8; STEPS]>| table.iter().map(|r| rotate(r, *length, dir)).collect();
                Pattern::Drums {
                    length: *length,
                    rows: turn(rows),
                    rolls: turn(rolls),
                    chance: turn(chance),
                    pitch: pitch.iter().map(|r| rotate(r, *length, dir)).collect(),
                }
            }
            Pattern::Trigs { length, steps } => Pattern::Trigs { length: *length, steps: rotate(steps, *length, dir) },
        }
    }

    /// Every note moved by `delta` semitones (rests too, so that a rest switched on later is in key).
    pub fn transposed(&self, delta: i32) -> Pattern {
        match self {
            Pattern::Notes { length, steps } => {
                Pattern::Notes { length: *length, steps: steps.map(|s| s.transposed(delta)) }
            }
            other => other.clone(),
        }
    }

    fn write_json(&self, track: usize, out: &mut String) {
        use std::fmt::Write;
        let chord = track_kind(track) == TrackKind::Chord;
        let _ = write!(out, "{{\"length\":{},", self.length());
        match self {
            Pattern::Notes { steps, .. } => {
                out.push_str("\"steps\":[");
                for (i, s) in steps.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    let _ = write!(out, "{{\"note\":{},\"oct\":{},", s.note, s.oct);
                    if chord {
                        let _ = write!(
                            out,
                            "\"chord\":{},\"gate\":{},\"accent\":{},\"tie\":{}}}",
                            s.chord, s.gate, s.accent, s.slide
                        );
                    } else {
                        let _ = write!(out, "\"gate\":{},\"accent\":{},\"slide\":{}}}", s.gate, s.accent, s.slide);
                    }
                }
                out.push(']');
            }
            Pattern::Drums { rows, rolls, chance, pitch, .. } => {
                fn table<T: std::fmt::Display>(out: &mut String, key: &str, table: &[[T; STEPS]]) {
                    let _ = write!(out, "\"{key}\":[");
                    for (v, row) in table.iter().enumerate() {
                        if v > 0 {
                            out.push(',');
                        }
                        out.push('[');
                        for (i, h) in row.iter().enumerate() {
                            if i > 0 {
                                out.push(',');
                            }
                            let _ = write!(out, "{h}");
                        }
                        out.push(']');
                    }
                    out.push(']');
                }
                table(out, "rows", rows);
                // As the app writes them: a table only when one of its values says something.
                if rolls.iter().flatten().any(|r| *r != 1) {
                    out.push(',');
                    table(out, "rolls", rolls);
                }
                if chance.iter().flatten().any(|c| *c != 100) {
                    out.push(',');
                    table(out, "chance", chance);
                }
                if pitch.iter().flatten().any(|p| *p != 0) {
                    out.push(',');
                    table(out, "pitch", pitch);
                }
            }
            Pattern::Trigs { steps, .. } => {
                out.push_str("\"steps\":[");
                for (i, s) in steps.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    let _ = write!(out, "{s}");
                }
                out.push(']');
            }
        }
        out.push('}');
    }

    pub fn to_json(&self, track: usize) -> String {
        let mut out = String::new();
        self.write_json(track, &mut out);
        out
    }

    fn from_value(track: usize, v: Option<&Value>) -> Pattern {
        let length = int(field(v, "length"), 1, STEPS as i64, STEPS as i64) as usize;
        let list = |key: &str, i: usize| field(v, key).and_then(Value::as_array).and_then(|a| a.get(i));
        match track_kind(track) {
            kind @ (TrackKind::Bass | TrackKind::Chord) => {
                let chord = kind == TrackKind::Chord;
                let mut steps = [Step::empty(chord); STEPS];
                for (i, s) in steps.iter_mut().enumerate() {
                    let o = list("steps", i);
                    s.note = int(field(o, "note"), 0, 12, 0) as u8;
                    s.oct = int(field(o, "oct"), -1, 1, 0) as i8;
                    s.gate = boolean(field(o, "gate"));
                    s.accent = boolean(field(o, "accent"));
                    if chord {
                        // A chord this build does not know plays as the default one.
                        let c = field(o, "chord").and_then(Value::as_f64).unwrap_or(-1.0);
                        let known = c == c.trunc() && c >= 0.0 && c < data().chord_types.len() as f64;
                        s.chord = if known { c as u8 } else { DEFAULT_CHORD };
                        s.slide = boolean(field(o, "tie"));
                    } else {
                        s.slide = boolean(field(o, "slide"));
                    }
                }
                Pattern::Notes { length, steps }
            }
            TrackKind::Drum(kit) => {
                let voices = data().kits[kit].len();
                let mut rows = vec![[0u8; STEPS]; voices];
                let mut rolls = vec![[1u8; STEPS]; voices];
                let mut chance = vec![[100u8; STEPS]; voices];
                let mut pitch = vec![[0i8; STEPS]; voices];
                for (r, row) in rows.iter_mut().enumerate() {
                    let cells = list("rows", r).and_then(Value::as_array);
                    let rolled = list("rolls", r).and_then(Value::as_array);
                    let odds = list("chance", r).and_then(Value::as_array);
                    // Only the sampler's hits are pitched.
                    let tuned = list("pitch", r).and_then(Value::as_array).filter(|_| kit == SAMPLER_KIT);
                    for (i, h) in row.iter_mut().enumerate() {
                        let cell = cells.and_then(|c| c.get(i));
                        *h = if cell == Some(&Value::Bool(true)) { 1 } else { int(cell, 0, 2, 0) as u8 };
                        // They belong to hits: where there is none, they say nothing.
                        if *h != 0 {
                            rolls[r][i] = int(rolled.and_then(|c| c.get(i)), 1, MAX_ROLL as i64, 1) as u8;
                            chance[r][i] = int(odds.and_then(|c| c.get(i)), 1, 100, 100) as u8;
                            pitch[r][i] =
                                int(tuned.and_then(|c| c.get(i)), -(MAX_PITCH as i64), MAX_PITCH as i64, 0) as i8;
                        }
                    }
                }
                Pattern::Drums { length, rows, rolls, chance, pitch }
            }
            TrackKind::Pcf => {
                let mut steps = [false; STEPS];
                for (i, s) in steps.iter_mut().enumerate() {
                    *s = boolean(list("steps", i));
                }
                Pattern::Trigs { length, steps }
            }
        }
    }
}

#[derive(Clone, PartialEq, Debug)]
pub struct Section {
    pub start: usize,
    /// Plays through instead of repeating (only matters to the web app's live mode).
    pub once: bool,
    pub name: String,
}

/// Song mode: which pattern each track plays in each bar.
#[derive(Clone, PartialEq, Debug)]
pub struct Arrangement {
    pub length: usize,
    /// Per track, `length` cells: a pattern index, or -1 for silence.
    pub tracks: [Vec<i16>; TRACK_COUNT],
    pub loop_on: bool,
    pub loop_start: usize,
    /// The bar after the loop's last one.
    pub loop_end: usize,
    pub sections: Vec<Section>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct AutoEvent {
    /// Song time in steps.
    pub t: f64,
    /// Param index.
    pub p: usize,
    pub v: f64,
}

#[derive(Clone, PartialEq, Debug)]
pub struct Song {
    pub name: String,
    pub tempo: f64,
    pub shuffle: f64,
    /// The value of every param, by its index.
    pub params: Vec<f64>,
    pub patterns: [Vec<Pattern>; TRACK_COUNT],
    /// The pattern each track plays in pattern mode and shows in its editor.
    pub selected: [usize; TRACK_COUNT],
    pub arr: Arrangement,
    /// Control moves over song time. The terminal app plays them and keeps them, but has no
    /// editor for them.
    pub automation: Vec<AutoEvent>,
    /// Tempo over song time: (step, bpm). Kept and played like the automation.
    pub tempo_map: Vec<(f64, f64)>,
    /// The recording on each of the sampler's pads.
    pub samples: [Option<Sample>; PADS],
}

/// What a song says of the recording on a pad, if it makes sense (as the web app's normSamples).
fn read_sample(v: Option<&Value>) -> Option<Sample> {
    let whole = |key: &str| field(v, key).and_then(Value::as_f64).filter(|x| *x == x.trunc());
    let id = field(v, "id").and_then(Value::as_str).filter(|id| samples::is_sample_id(id))?;
    let rate = whole("rate").filter(|r| (samples::MIN_RATE as f64..=samples::MAX_RATE as f64).contains(r))?;
    let frames = whole("frames").filter(|f| (2.0..=samples::MAX_FRAMES as f64).contains(f))?;
    let name = field(v, "name").and_then(Value::as_str).unwrap_or("");
    let frames = frames as usize;
    let count = |key: &str| whole(key).filter(|x| *x >= 0.0 && *x <= samples::MAX_FRAMES as f64).map(|x| x as usize);
    Some(
        Sample {
            id: id.into(),
            name: name.chars().take(samples::MAX_NAME).collect(),
            rate: rate as u32,
            frames,
            fit: whole("fit").filter(|f| (1.0..=samples::MAX_FIT_STEPS as f64).contains(f)).unwrap_or(0.0) as usize,
            mark_in: count("in").unwrap_or(0),
            mark_out: count("out").unwrap_or(frames),
            reverse: is_true(field(v, "reverse")),
            fade_in: count("fadeIn").unwrap_or(0),
            fade_out: count("fadeOut").unwrap_or(0),
            audio: None,
        }
        .normalized(),
    )
}

fn is_true(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true)))
}

fn field<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    v.and_then(Value::as_object).and_then(|o| o.get(key))
}

/// A whole number in min..max, or `def` for what is not a number.
fn int(v: Option<&Value>, min: i64, max: i64, def: i64) -> i64 {
    match v.and_then(Value::as_f64) {
        Some(x) => (round_js(x).max(min as f64).min(max as f64)) as i64,
        None => def,
    }
}

fn number(v: Option<&Value>, min: f64, max: f64, def: f64) -> f64 {
    match v.and_then(Value::as_f64) {
        Some(x) => x.max(min).min(max),
        None => def,
    }
}

/// true, or 1 as hand-written files have it.
fn boolean(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() == Some(1.0),
        _ => false,
    }
}

fn truncate(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

impl Song {
    /// A silent song: default sounds, empty patterns, every bar plays pattern A1.
    pub fn empty() -> Song {
        Song {
            name: "Untitled".into(),
            tempo: DEFAULT_TEMPO,
            shuffle: 0.0,
            params: data().params.iter().map(|p| p.def).collect(),
            patterns: std::array::from_fn(|t| vec![Pattern::empty(t); PATTERNS]),
            selected: [0; TRACK_COUNT],
            arr: Arrangement {
                length: DEFAULT_BARS,
                tracks: std::array::from_fn(|_| vec![0; DEFAULT_BARS]),
                loop_on: false,
                loop_start: 0,
                loop_end: DEFAULT_BARS,
                sections: Vec::new(),
            },
            automation: Vec::new(),
            tempo_map: Vec::new(),
            samples: Default::default(),
        }
    }

    pub fn from_json(text: &str) -> Result<Song, String> {
        let v: Value =
            serde_json::from_str(text).map_err(|_| "Not a song file: the text is not valid JSON.".to_string())?;
        Song::from_value(&v)
    }

    pub fn from_value(input: &Value) -> Result<Song, String> {
        let d = data();
        let o = input.as_object().ok_or("Not a song: expected an object.")?;
        match o.get("version").and_then(Value::as_f64) {
            Some(v) if v == SONG_VERSION as f64 => {}
            Some(v) if v == 1.0 || v == 2.0 => {
                return Err("This song is from an older SYRA. Open it in the web app and save it again.".into());
            }
            Some(v) => return Err(format!("Unsupported song version: {v} (expected {SONG_VERSION}).")),
            None => return Err("Not a song: missing version.".into()),
        }
        let name = match o.get("name") {
            Some(Value::String(s)) => truncate(s, MAX_NAME),
            _ => "Untitled".into(),
        };
        let tempo = number(o.get("tempo"), MIN_TEMPO, MAX_TEMPO, DEFAULT_TEMPO);
        let shuffle = number(o.get("shuffle"), 0.0, 1.0, 0.0);
        let params: Vec<f64> = d
            .params
            .iter()
            .enumerate()
            .map(|(i, p)| d.clamp(i, field(o.get("params"), &p.id).and_then(Value::as_f64).unwrap_or(f64::NAN)))
            .collect();
        let patterns: [Vec<Pattern>; TRACK_COUNT] = std::array::from_fn(|t| {
            let list = field(o.get("patterns"), TRACKS[t]).and_then(Value::as_array);
            (0..PATTERNS).map(|i| Pattern::from_value(t, list.and_then(|l| l.get(i)))).collect()
        });
        let selected =
            std::array::from_fn(|t| int(field(o.get("selected"), TRACKS[t]), 0, PATTERNS as i64 - 1, 0) as usize);
        let arr = Arrangement::from_value(o.get("arrangement"));
        let end = (arr.length * STEPS) as f64;
        let automation = read_automation(o.get("automation"), &params, end);
        let tempo_map = read_tempo_map(o.get("tempoMap"), tempo, end);
        let samples =
            std::array::from_fn(|pad| read_sample(o.get("samples").and_then(Value::as_array).and_then(|a| a.get(pad))));
        Ok(Song { name, tempo, shuffle, params, patterns, selected, arr, automation, tempo_map, samples })
    }

    /// The song of a song file: its JSON, and with it the audio of its recordings if the file
    /// is of the kind that holds them (see `samples`).
    pub fn from_file(bytes: &[u8]) -> Result<Song, String> {
        let (text, audio) = samples::read_file(bytes)?;
        let mut song = Song::from_json(&text)?;
        for sample in song.samples.iter_mut().flatten() {
            if let Some((rate, pcm)) = audio.get(&sample.id) {
                (sample.rate, sample.frames, sample.audio) = (*rate, pcm.len(), Some(pcm.clone()));
            }
        }
        Ok(song)
    }

    /// The bytes of a song file: the song and the audio of its recordings.
    pub fn to_file(&self) -> Vec<u8> {
        samples::write_file(&self.to_json(), &self.samples)
    }

    /// Pads that are named a recording whose audio is not here: they are silent.
    pub fn silent_pads(&self) -> usize {
        self.samples.iter().flatten().filter(|s| s.audio.is_none()).count()
    }

    /// What the engine is told of a pad: its recording with its audio; or, when the engine has
    /// that recording on the pad already (`has` is its id), the id alone, which keeps it; or
    /// null, for a pad that is empty or has no audio.
    pub fn pad_json(&self, pad: usize, has: &str) -> String {
        match &self.samples[pad] {
            Some(s @ Sample { id, rate, audio: Some(_), .. }) if id == has => {
                format!("{{\"id\":\"{id}\",\"rate\":{rate}{}}}", s.play_json())
            }
            Some(s @ Sample { id, rate, audio: Some(pcm), .. }) => {
                format!(
                    "{{\"id\":\"{id}\",\"rate\":{rate},\"data\":\"{}\"{}}}",
                    samples::pcm_base64(pcm),
                    s.play_json()
                )
            }
            _ => "null".into(),
        }
    }

    /// The song as the engine's `load` message takes it: with the audio of its recordings, but
    /// of those the engine has on their pads already (`has`: the id on each pad).
    pub fn engine_json(&self, has: &[String; PADS]) -> String {
        let mut out = self.json(false);
        out.pop();
        out.push_str(",\"samples\":[");
        for pad in 0..PADS {
            if pad > 0 {
                out.push(',');
            }
            out.push_str(&self.pad_json(pad, &has[pad]));
        }
        out.push_str("]}");
        out
    }

    /// The ids the engine has on its pads after it was given this song.
    pub fn pad_ids(&self) -> [String; PADS] {
        std::array::from_fn(|pad| match &self.samples[pad] {
            Some(Sample { id, audio: Some(_), .. }) => id.clone(),
            _ => String::new(),
        })
    }

    /// The song as the JSON of a song file: it names its recordings, without their audio.
    pub fn to_json(&self) -> String {
        self.json(true)
    }

    fn json(&self, samples: bool) -> String {
        use std::fmt::Write;
        let d = data();
        let mut out = String::with_capacity(160_000);
        let _ = write!(
            out,
            "{{\"version\":{},\"name\":{},\"tempo\":{},\"shuffle\":{},\"params\":{{",
            SONG_VERSION,
            Value::String(self.name.clone()),
            self.tempo,
            self.shuffle
        );
        for (i, p) in d.params.iter().enumerate() {
            let _ = write!(out, "{}\"{}\":{}", if i > 0 { "," } else { "" }, p.id, self.params[i]);
        }
        out.push_str("},\"patterns\":{");
        for t in 0..TRACK_COUNT {
            let _ = write!(out, "{}\"{}\":[", if t > 0 { "," } else { "" }, TRACKS[t]);
            for (i, p) in self.patterns[t].iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                p.write_json(t, &mut out);
            }
            out.push(']');
        }
        out.push_str("},\"selected\":{");
        for t in 0..TRACK_COUNT {
            let _ = write!(out, "{}\"{}\":{}", if t > 0 { "," } else { "" }, TRACKS[t], self.selected[t]);
        }
        out.push_str("},\"arrangement\":");
        out.push_str(&self.arr.to_json());
        out.push_str(",\"automation\":");
        out.push_str(&self.automation_json());
        out.push_str(",\"tempoMap\":");
        out.push_str(&self.tempo_map_json());
        // A song without recordings says nothing of them, as before there were any.
        if samples && self.samples.iter().any(Option::is_some) {
            out.push_str(",\"samples\":[");
            for (pad, sample) in self.samples.iter().enumerate() {
                if pad > 0 {
                    out.push(',');
                }
                match sample {
                    Some(s) => {
                        let _ = write!(
                            out,
                            "{{\"id\":\"{}\",\"name\":{},\"rate\":{},\"frames\":{}{}}}",
                            s.id,
                            Value::String(s.name.clone()),
                            s.rate,
                            s.frames,
                            s.play_json()
                        );
                    }
                    None => out.push_str("null"),
                }
            }
            out.push(']');
        }
        out.push('}');
        out
    }

    pub fn automation_json(&self) -> String {
        use std::fmt::Write;
        let d = data();
        let mut out = String::from("[");
        for (i, e) in self.automation.iter().enumerate() {
            let _ = write!(
                out,
                "{}{{\"t\":{},\"p\":\"{}\",\"v\":{}}}",
                if i > 0 { "," } else { "" },
                e.t,
                d.params[e.p].id,
                e.v
            );
        }
        out.push(']');
        out
    }

    pub fn tempo_map_json(&self) -> String {
        use std::fmt::Write;
        let mut out = String::from("[");
        for (i, (t, bpm)) in self.tempo_map.iter().enumerate() {
            let _ = write!(out, "{}{{\"t\":{},\"bpm\":{}}}", if i > 0 { "," } else { "" }, t, bpm);
        }
        out.push(']');
        out
    }

    /// The pattern a track shows in its editor.
    pub fn pattern(&self, track: usize) -> &Pattern {
        &self.patterns[track][self.selected[track]]
    }

    pub fn pattern_mut(&mut self, track: usize) -> &mut Pattern {
        &mut self.patterns[track][self.selected[track]]
    }

    pub fn is_automated(&self, param: usize) -> bool {
        self.automation.iter().any(|e| e.p == param)
    }

    /// Set a control. Where it has automation, this is its value at the start of the song.
    pub fn set_param(&mut self, i: usize, v: f64) {
        let v = data().clamp(i, v);
        self.params[i] = v;
        for e in self.automation.iter_mut().filter(|e| e.p == i && e.t == 0.0) {
            e.v = v;
        }
    }

    pub fn set_tempo(&mut self, bpm: f64) {
        if !bpm.is_finite() {
            return;
        }
        self.tempo = bpm.clamp(MIN_TEMPO, MAX_TEMPO);
        if let Some(first) = self.tempo_map.first_mut() {
            first.1 = self.tempo;
        }
    }

    /// Take the automation of one control away; it stays where the song starts it.
    pub fn clear_automation(&mut self, param: usize) {
        self.automation.retain(|e| e.p != param);
    }

    /// Change the number of bars. New bars repeat the last one; what lies beyond a shorter song
    /// is dropped, automation included.
    pub fn set_length(&mut self, bars: usize) {
        let len = bars.clamp(1, MAX_BARS);
        let a = &mut self.arr;
        if len == a.length {
            return;
        }
        for cells in a.tracks.iter_mut() {
            let last = cells.last().copied().unwrap_or(-1);
            cells.resize(len, last);
        }
        // A loop that was "the whole song" stays that; another one keeps its bars if it can.
        if !a.loop_on && a.loop_start == 0 && a.loop_end == a.length {
            a.loop_end = len;
        }
        a.length = len;
        a.fix_loop();
        a.sections.retain(|s| s.start < len);
        let end = (len * STEPS) as f64;
        self.automation.retain(|e| e.t == 0.0 || e.t < end);
        self.tempo_map.retain(|p| p.0 < end);
        if self.tempo_map.len() < 2 {
            self.tempo_map.clear();
        }
    }
}

impl Arrangement {
    /// Keep the loop inside the song and at least a bar long.
    pub fn fix_loop(&mut self) {
        self.loop_start = self.loop_start.min(self.length - 1);
        self.loop_end = self.loop_end.clamp(self.loop_start + 1, self.length);
    }

    fn from_value(v: Option<&Value>) -> Arrangement {
        let tracks_in = field(v, "tracks").filter(|t| t.is_object());
        let cells = |t: usize| field(tracks_in, TRACKS[t]).and_then(Value::as_array);
        // Without a usable length, the longest track says how long the song is.
        let inferred = (0..TRACK_COUNT).map(|t| cells(t).map_or(0, |c| c.len())).max().unwrap_or(0);
        let fallback = if inferred > 0 { inferred.min(MAX_BARS) } else { DEFAULT_BARS };
        let length = int(field(v, "length"), 1, MAX_BARS as i64, fallback as i64) as usize;
        let tracks = std::array::from_fn(|t| match cells(t) {
            // A missing track plays pattern A1 in every bar, as in an empty song.
            None => vec![0; length],
            Some(c) => (0..length).map(|b| int(c.get(b), -1, PATTERNS as i64 - 1, -1) as i16).collect(),
        });
        let lp = field(v, "loop");
        let loop_start = int(field(lp, "start"), 0, length as i64 - 1, 0) as usize;
        let loop_end = int(field(lp, "end"), loop_start as i64 + 1, length as i64, length as i64) as usize;
        let mut sections: Vec<Section> = Vec::new();
        for s in field(v, "sections").and_then(Value::as_array).map(|a| a.as_slice()).unwrap_or(&[]) {
            let start = match field(Some(s), "start").and_then(Value::as_f64) {
                Some(x) if x == x.trunc() && x >= 0.0 && x < length as f64 => x as usize,
                _ => continue,
            };
            if !s.is_object() || sections.iter().any(|k| k.start == start) {
                continue;
            }
            sections.push(Section {
                start,
                once: field(Some(s), "mode").and_then(Value::as_str) == Some("once"),
                name: field(Some(s), "name")
                    .and_then(Value::as_str)
                    .map_or(String::new(), |n| truncate(n, MAX_SECTION_NAME)),
            });
        }
        sections.sort_by_key(|s| s.start);
        sections.truncate(MAX_SECTIONS);
        Arrangement { length, tracks, loop_on: boolean(field(lp, "enabled")), loop_start, loop_end, sections }
    }

    pub fn to_json(&self) -> String {
        use std::fmt::Write;
        let mut out = String::new();
        let _ = write!(out, "{{\"length\":{},\"tracks\":{{", self.length);
        for t in 0..TRACK_COUNT {
            let _ = write!(out, "{}\"{}\":[", if t > 0 { "," } else { "" }, TRACKS[t]);
            for (b, c) in self.tracks[t].iter().enumerate() {
                let _ = write!(out, "{}{}", if b > 0 { "," } else { "" }, c);
            }
            out.push(']');
        }
        let _ = write!(
            out,
            "}},\"loop\":{{\"enabled\":{},\"start\":{},\"end\":{}}},\"sections\":[",
            self.loop_on, self.loop_start, self.loop_end
        );
        for (i, s) in self.sections.iter().enumerate() {
            let _ = write!(
                out,
                "{}{{\"start\":{},\"mode\":\"{}\",\"name\":{}}}",
                if i > 0 { "," } else { "" },
                s.start,
                if s.once { "once" } else { "loop" },
                Value::String(s.name.clone())
            );
        }
        out.push_str("]}");
        out
    }
}

/// The automation list as the web app keeps it: known controls, times inside the song, sorted,
/// and one event at the start for every automated control, holding the control's value.
fn read_automation(v: Option<&Value>, params: &[f64], end: f64) -> Vec<AutoEvent> {
    let d = data();
    let mut kept: Vec<AutoEvent> = Vec::new();
    let mut automated = vec![false; params.len()];
    for o in v.and_then(Value::as_array).map(|a| a.as_slice()).unwrap_or(&[]) {
        if kept.len() >= MAX_AUTOMATION {
            break;
        }
        let o = Some(o);
        let (Some(p), Some(t), Some(val)) = (
            field(o, "p").and_then(Value::as_str).and_then(|id| d.find(id)),
            field(o, "t").and_then(Value::as_f64),
            field(o, "v").and_then(Value::as_f64),
        ) else {
            continue;
        };
        if t < 0.0 || t >= end {
            continue;
        }
        automated[p] = true;
        if t != 0.0 {
            kept.push(AutoEvent { t, p, v: d.clamp(p, val) });
        }
    }
    kept.sort_by(|a, b| a.t.total_cmp(&b.t).then(a.p.cmp(&b.p)));
    // A control has at most two events at one time (a jump): the first and the last.
    let same = |a: &AutoEvent, b: &AutoEvent| a.t == b.t && a.p == b.p;
    let middle = |k: usize| k > 0 && k + 1 < kept.len() && same(&kept[k - 1], &kept[k]) && same(&kept[k], &kept[k + 1]);
    let mut out: Vec<AutoEvent> =
        (0..params.len()).filter(|p| automated[*p]).map(|p| AutoEvent { t: 0.0, p, v: params[p] }).collect();
    out.extend((0..kept.len()).filter(|k| !middle(*k)).map(|k| kept[k]));
    out
}

fn read_tempo_map(v: Option<&Value>, tempo: f64, end: f64) -> Vec<(f64, f64)> {
    let mut pts: Vec<(f64, f64)> = Vec::new();
    for p in v.and_then(Value::as_array).map(|a| a.as_slice()).unwrap_or(&[]) {
        let p = Some(p);
        let (Some(t), Some(_)) = (field(p, "t").and_then(Value::as_f64), field(p, "bpm").and_then(Value::as_f64))
        else {
            continue;
        };
        if t <= 0.0 || t >= end {
            continue;
        }
        pts.push((t, number(field(p, "bpm"), MIN_TEMPO, MAX_TEMPO, tempo)));
        if pts.len() == MAX_TEMPO_POINTS - 1 {
            break;
        }
    }
    if pts.is_empty() {
        return pts;
    }
    pts.sort_by(|a, b| a.0.total_cmp(&b.0));
    pts.insert(0, (0.0, tempo));
    pts
}

/// A file name for a song: letters, digits, dashes.
pub fn safe_file_name(name: &str) -> String {
    let kept: String =
        name.trim().chars().filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-' || *c == ' ').collect();
    let s = kept.split_whitespace().collect::<Vec<_>>().join("-");
    if s.is_empty() {
        "untitled".into()
    } else {
        s
    }
}

// ----------------------------------------------------------------------------------------------
// Random patterns
// ----------------------------------------------------------------------------------------------

/// A small random number generator (xorshift): good enough for throwing dice on patterns.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        Rng(seed | 1)
    }

    /// 0 <= x < 1.
    pub fn next(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }

    fn chance(&mut self, p: f64) -> bool {
        self.next() < p
    }

    fn pick<T: Copy>(&mut self, items: &[T], weights: &[f64]) -> T {
        let total: f64 = weights.iter().sum();
        let mut r = self.next() * total;
        for (item, w) in items.iter().zip(weights) {
            r -= w;
            if r < 0.0 {
                return *item;
            }
        }
        items[items.len() - 1]
    }
}

fn step_at(pitch: i32, chord: u8) -> Step {
    let mut pitch = pitch;
    while pitch > 24 {
        pitch -= 12;
    }
    while pitch < -12 {
        pitch += 12;
    }
    let oct = if pitch >= 12 {
        1
    } else if pitch < 0 {
        -1
    } else {
        0
    };
    Step { note: (pitch - 12 * oct) as u8, oct: oct as i8, chord, gate: false, accent: false, slide: false }
}

/// A pattern of the track's kind, thrown together by rules that make it sound like music: a
/// bass line in a minor key around a root, a beat with the kick on the floor, a few chords.
pub fn random_pattern(track: usize, length: usize, rng: &mut Rng) -> Pattern {
    match track_kind(track) {
        TrackKind::Bass => {
            let root = rng.pick(&[0, 2, 5, 7, 9], &[3.0, 1.0, 2.0, 1.0, 3.0]);
            let intervals = [0, 12, 3, 5, 7, 10, 1, 15, -2];
            let weights = [10.0, 4.0, 4.0, 2.0, 4.0, 3.0, 1.0, 1.0, 1.0];
            let density = 0.55 + rng.next() * 0.3;
            let accents = 0.2 + rng.next() * 0.15;
            let slides = 0.12 + rng.next() * 0.12;
            let mut steps = [Step::empty(false); STEPS];
            for (i, s) in steps.iter_mut().enumerate() {
                // Steps on the beat sound more often than the ones between.
                let strength = if i % 4 == 0 {
                    0.25
                } else if i % 2 == 0 {
                    0.05
                } else {
                    -0.05
                };
                let gate = i == 0 || rng.chance(density + strength);
                let mut pitch = root + rng.pick(&intervals, &weights);
                let jump = rng.next();
                if jump < 0.12 {
                    pitch += 12;
                } else if jump < 0.17 {
                    pitch -= 12;
                }
                *s = step_at(pitch, 0);
                s.gate = gate;
                s.accent = gate && rng.chance(accents + if i % 4 == 0 { 0.1 } else { 0.0 });
                s.slide = gate && rng.chance(slides);
            }
            Pattern::Notes { length, steps }
        }
        TrackKind::Drum(SAMPLER_KIT) => {
            // Nothing is known of what is on the pads: the first is taken for the one that
            // carries the beat, and the others come in here and there, the higher the fewer.
            let mut rows = vec![[0u8; STEPS]; data().kits[SAMPLER_KIT].len()];
            for (v, row) in rows.iter_mut().enumerate() {
                let density = if v == 0 { 0.1 } else { 0.22 / (1.0 + v as f64 * 0.5) };
                for (i, h) in row.iter_mut().enumerate() {
                    let on =
                        (v == 0 && i % 4 == 0) || rng.chance(density + if v > 0 && i % 2 == 0 { 0.04 } else { 0.0 });
                    *h = if !on {
                        0
                    } else if rng.chance(0.2) {
                        2
                    } else {
                        1
                    };
                }
            }
            Pattern::drums(length, rows)
        }
        TrackKind::Drum(kit) => {
            // The two kits share their voice order: 0 bass drum, 1 snare, 2-4 toms, 5 rim shot,
            // 6 clap, 7 cowbell or crash, 8 cymbal or ride, 9 open hat, 10 closed hat.
            let mut rows = vec![[0u8; STEPS]; data().kits[kit].len()];
            for i in (0..STEPS).step_by(4) {
                rows[0][i] = if i == 0 { 2 } else { 1 };
            }
            for i in [3, 7, 10, 14, 15] {
                if rng.chance(0.14) {
                    rows[0][i] = 1;
                }
            }
            let backbeat = if rng.chance(0.5) { 6 } else { 1 };
            rows[backbeat][4] = 1;
            rows[backbeat][12] = if rng.chance(0.3) { 2 } else { 1 };
            if rng.chance(0.3) {
                rows[1][15] = 1;
            }
            let sixteenths = rng.chance(0.45);
            for i in 0..STEPS {
                let off = i % 4 == 2;
                if off && rng.chance(0.6) {
                    rows[9][i] = 1;
                } else if sixteenths || i % 2 == 0 || rng.chance(0.2) {
                    rows[10][i] = if i % 4 == 0 && rng.chance(0.4) { 2 } else { 1 };
                }
            }
            for i in 0..STEPS {
                if i % 2 == 1 && rng.chance(0.12) {
                    rows[5][i] = 1;
                }
            }
            if rng.chance(0.35) {
                let tom = 2 + (rng.next() * 3.0) as usize;
                for i in [13, 14, 15] {
                    if rng.chance(0.5) {
                        rows[tom.min(4)][i] = 1;
                    }
                }
            }
            if rng.chance(0.15) {
                rows[7][0] = 1;
            }
            Pattern::drums(length, rows)
        }
        TrackKind::Pcf => {
            let mut steps = [false; STEPS];
            let every = rng.pick(&[2usize, 3, 4], &[2.0, 2.0, 3.0]);
            let offset = if rng.chance(0.4) { every / 2 } else { 0 };
            for (i, s) in steps.iter_mut().enumerate() {
                *s = (i + offset) % every == 0 || rng.chance(0.08);
            }
            Pattern::Trigs { length, steps }
        }
        TrackKind::Chord => {
            // Two chords of a minor key, struck as stabs on a rhythm, each held a little.
            let root = rng.pick(&[0, 2, 5, 7, 9], &[3.0, 1.0, 2.0, 1.0, 3.0]);
            // (semitones above the root, chord type): i, iv, v, VI, VII, III.
            let degrees = [(0, 3u8), (5, 3), (7, 3), (8, 2), (10, 4), (3, 2)];
            let first = degrees[0];
            let second = rng.pick(&degrees[1..], &[3.0, 2.0, 3.0, 2.0, 1.0]);
            let rhythm: &[usize] = rng.pick(
                &[
                    &[0usize, 3, 6, 10, 13][..],
                    &[2, 6, 10, 14][..],
                    &[0, 6, 8, 14][..],
                    &[0, 4, 7, 10][..],
                    &[0, 8][..],
                ],
                &[3.0, 3.0, 2.0, 2.0, 1.0],
            );
            let hold = rng.chance(0.4);
            let mut steps = [Step::empty(true); STEPS];
            for (i, s) in steps.iter_mut().enumerate() {
                let (interval, chord) = if i < 8 { first } else { second };
                *s = step_at(root + interval, chord);
                s.gate = rhythm.contains(&i) || (hold && i > 0 && rhythm.contains(&(i - 1)));
                s.slide = hold && rhythm.contains(&i);
                s.accent = s.gate && i % 8 == 0 && rng.chance(0.5);
            }
            Pattern::Notes { length, steps }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::demo_json;

    #[test]
    fn every_demo_reads_and_writes_back_the_same() {
        for demo in &data().demos {
            let song = Song::from_json(demo_json(&demo.id).unwrap()).unwrap();
            assert!(song.name.starts_with(&demo.name), "{}", song.name);
            let text = song.to_json();
            let again = Song::from_json(&text).unwrap();
            assert_eq!(song, again, "{}", demo.id);
            // What the terminal app writes says the same as the file it read: only the empty
            // patterns, which the built-in demos leave out, are written in full.
            let (mut a, b): (Value, Value) =
                (serde_json::from_str(demo_json(&demo.id).unwrap()).unwrap(), serde_json::from_str(&text).unwrap());
            for t in 0..TRACK_COUNT {
                for (i, p) in a["patterns"][TRACKS[t]].as_array_mut().unwrap().iter_mut().enumerate() {
                    if p.is_null() {
                        *p = serde_json::from_str(&Pattern::empty(t).to_json(t)).unwrap();
                        assert!(song.patterns[t][i].is_silent());
                    }
                }
            }
            for key in a.as_object().unwrap().keys() {
                assert_eq!(a[key], b[key], "{} {}", demo.id, key);
            }
            assert_eq!(a, b, "{}", demo.id);
        }
    }

    #[test]
    fn an_empty_song_is_what_the_web_app_starts_with() {
        let song = Song::empty();
        let again = Song::from_json(&song.to_json()).unwrap();
        assert_eq!(song, again);
        assert_eq!(song.arr.length, 16);
        assert_eq!(song.arr.loop_end, 16);
    }

    #[test]
    fn what_is_not_a_song_is_refused_with_a_reason() {
        assert!(Song::from_json("nope").unwrap_err().contains("JSON"));
        assert!(Song::from_json("[]").unwrap_err().contains("object"));
        assert!(Song::from_json("{}").unwrap_err().contains("version"));
        assert!(Song::from_json("{\"version\":2}").unwrap_err().contains("older"));
        assert!(Song::from_json("{\"version\":9}").unwrap_err().contains("Unsupported"));
    }

    #[test]
    fn a_bare_song_gets_defaults() {
        let song = Song::from_json("{\"version\":3,\"tempo\":999,\"params\":{\"bass1.cutoff\":7},\"arrangement\":{\"tracks\":{\"bass1\":[3,99,-4]}}}")
            .unwrap();
        assert_eq!(song.tempo, 250.0);
        assert_eq!(song.params[data().param("bass1.cutoff")], 1.0);
        assert_eq!(song.params[data().param("bass1.reso")], 0.6);
        assert_eq!(song.arr.length, 3);
        assert_eq!(song.arr.tracks[T_BASS1], vec![3, 31, -1]);
        assert_eq!(song.arr.tracks[T_CHORD], vec![0, 0, 0]);
        assert_eq!(song.pattern(T_CHORD), &Pattern::empty(T_CHORD));
    }

    #[test]
    fn a_control_with_automation_keeps_its_start_in_step() {
        let mut song = Song::from_json(demo_json("voltage").unwrap()).unwrap();
        let p = data().param("bass1.cutoff");
        assert!(song.is_automated(p));
        song.set_param(p, 0.2);
        assert_eq!(song.automation.iter().find(|e| e.p == p && e.t == 0.0).unwrap().v, 0.2);
        // Read back, the song is unchanged: the invariant the web app relies on holds.
        assert_eq!(Song::from_json(&song.to_json()).unwrap(), song);
        song.clear_automation(p);
        assert!(!song.is_automated(p));
        assert_eq!(song.params[p], 0.2);
    }

    #[test]
    fn a_shorter_song_drops_what_lies_beyond_it() {
        let mut song = Song::from_json(demo_json("voltage").unwrap()).unwrap();
        assert_eq!((song.arr.length, song.arr.loop_end), (40, 40));
        song.set_length(8);
        assert_eq!((song.arr.length, song.arr.loop_end), (8, 8));
        assert!(song.arr.tracks.iter().all(|t| t.len() == 8));
        assert!(song.automation.iter().all(|e| e.t < 128.0));
        assert_eq!(Song::from_json(&song.to_json()).unwrap(), song);
        let last = song.arr.tracks[T_BASS1][7];
        song.set_length(10);
        assert_eq!(song.arr.tracks[T_BASS1][9], last);
    }

    #[test]
    fn shifting_goes_around_the_played_steps_only() {
        let mut p = Pattern::empty(T_PCF);
        p.set_length(4);
        if let Pattern::Trigs { steps, .. } = &mut p {
            steps[0] = true;
            steps[9] = true;
        }
        let Pattern::Trigs { steps, .. } = p.shifted(-1) else { panic!() };
        assert!(steps[3] && steps[9] && !steps[0]);
        let Pattern::Trigs { steps, .. } = p.shifted(1).shifted(1) else { panic!() };
        assert!(steps[2] && steps[9]);
        assert_eq!(p.shifted(1).shifted(-1), p);
    }

    #[test]
    fn transposing_carries_into_the_octave_and_stops_at_the_ends() {
        let s = Step { note: 11, ..Step::empty(false) };
        assert_eq!(s.transposed(1).note, 12);
        let up = s.transposed(2);
        assert_eq!((up.note, up.oct), (1, 1));
        let top = Step { note: 12, oct: 1, ..Step::empty(false) };
        assert_eq!(top.transposed(1), top);
        let low = Step { note: 0, oct: -1, ..Step::empty(false) };
        assert_eq!(low.transposed(-1), low);
        assert_eq!(s.transposed(5).transposed(-5).pitch(), s.pitch());
    }

    #[test]
    fn random_patterns_are_valid_songs() {
        let mut rng = Rng::new(42);
        for _ in 0..50 {
            let mut song = Song::empty();
            for t in 0..TRACK_COUNT {
                song.patterns[t][0] = random_pattern(t, 16, &mut rng);
                assert!(!song.patterns[t][0].is_silent());
            }
            assert_eq!(Song::from_json(&song.to_json()).unwrap(), song);
        }
    }

    #[test]
    fn file_names_are_plain() {
        assert_eq!(safe_file_name("  En God  Technoupplevelse! "), "En-God-Technoupplevelse");
        assert_eq!(safe_file_name("//"), "untitled");
    }
}
