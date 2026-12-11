//! The core's own copy of the song's sequencing data (patterns, selection, arrangement,
//! automation), held in pre-allocated arrays so the audio thread never chases object graphs or
//! allocates while sequencing. Every writer sanitizes its input: indices are clamped, garbage
//! becomes a rest / silence, so a malformed message can never make playback fail.
//!
//! Song data arrives as JSON (`serde_json::Value`): the documents the app keeps as objects.

use serde_json::Value;

use super::automation::{expand_ramps, AutoEvent};
use super::chords::{CHORD_COUNT, DEFAULT_CHORD};
use super::ids::{
    BASS_BASE_NOTE, CHORD_BASE_NOTE, KIT_A_VOICE_PARAMS, KIT_B_VOICE_PARAMS, MAX_SECTIONS, MAX_SONG_BARS, MAX_STEPS,
    MAX_TEMPO, MAX_TEMPO_POINTS, MIN_TEMPO, PATTERN_COUNT, TRACK_IDS,
};
use super::params::Params;
use crate::dsp::sampler::PADS;
use crate::math;

/// Tracks by their index in TRACK_IDS.
pub const TRACK_COUNT: usize = 7;
pub const T_BASS1: usize = 0;
pub const T_BASS2: usize = 1;
pub const T_DRUMA: usize = 2;
pub const T_DRUMB: usize = 3;
pub const T_PCF: usize = 4;
pub const T_CHORD: usize = 5;
pub const T_SAMPLER: usize = 6;

/// The kits, in DRUM_IDS order: the two drum machines, then the sampler.
pub const KIT_COUNT: usize = 3;
pub const K_SAMPLER: usize = 2;
/// The track of each kit.
pub const KIT_TRACK: [usize; KIT_COUNT] = [T_DRUMA, T_DRUMB, T_SAMPLER];
/// Voices per kit (the sampler's are its pads).
pub const KIT_VOICE_COUNT: [usize; KIT_COUNT] = [KIT_A_VOICE_PARAMS.len(), KIT_B_VOICE_PARAMS.len(), PADS];

pub const BASS_GATE: u8 = 1;
pub const BASS_ACCENT: u8 = 2;
pub const BASS_SLIDE: u8 = 4;

/// The most hits a drum step can be rolled into.
pub const MAX_ROLL: u8 = 4;

/// The most semitones a hit of the sampler can be pitched up or down.
pub const MAX_PITCH: i8 = 12;

pub const CHORD_GATE: u8 = 1;
pub const CHORD_ACCENT: u8 = 2;
pub const CHORD_TIE: u8 = 4;

/// A JSON number (JS `typeof v === 'number'`), or `None`.
pub fn num(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64)
}

/// Track id or index -> index in TRACK_IDS, or -1 if invalid.
pub fn track_index(track: Option<&Value>) -> i32 {
    match track {
        Some(Value::Number(n)) => {
            let x = n.as_f64().unwrap_or(f64::NAN);
            if x == x.trunc() && x >= 0.0 && x < TRACK_COUNT as f64 {
                x as i32
            } else {
                -1
            }
        }
        Some(Value::String(s)) => TRACK_IDS.iter().position(|t| t == s).map_or(-1, |i| i as i32),
        _ => -1,
    }
}

/// Clamp a number to an integer in [lo, hi]; non-finite numbers become `fallback`.
pub fn clamp_int_f64(v: f64, lo: i64, hi: i64, fallback: i64) -> i64 {
    if !v.is_finite() {
        return fallback;
    }
    let r = math::round_js(v);
    if r < lo as f64 {
        lo
    } else if r > hi as f64 {
        hi
    } else {
        r as i64
    }
}

/// Clamp to an integer in [lo, hi]; non-numbers become `fallback`.
pub fn clamp_int(v: Option<&Value>, lo: i64, hi: i64, fallback: i64) -> i64 {
    match num(v) {
        Some(x) => clamp_int_f64(x, lo, hi, fallback),
        None => fallback,
    }
}

/// `v[i]` of a JSON array, `None` for anything else.
pub fn at(v: Option<&Value>, i: usize) -> Option<&Value> {
    v.and_then(Value::as_array).and_then(|a| a.get(i))
}

/// `v[key]` of a JSON object, `None` for anything else.
pub fn field<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    v.and_then(Value::as_object).and_then(|o| o.get(key))
}

pub fn is_true(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true)))
}

pub struct SongState {
    /// Pattern lengths, [track * PATTERN_COUNT + pattern].
    pub lengths: Vec<u8>,
    /// Bass: MIDI note per step, [(bass * PATTERN_COUNT + pattern) * MAX_STEPS + step].
    pub bass_note: Vec<u8>,
    /// Bass: BASS_GATE | BASS_ACCENT | BASS_SLIDE per step, same indexing.
    pub bass_flags: Vec<u8>,
    /// Drums: hit 0/1/2 per kit, [((pattern * voices) + voice) * MAX_STEPS + step].
    pub drum_hits: [Vec<u8>; KIT_COUNT],
    /// Drums: how many hits a hit is rolled into, evenly over its step, 1..MAX_ROLL (1: the one
    /// hit). Same indexing. A pattern says it in `rolls`, shaped like `rows`; without it, 1.
    pub drum_rolls: [Vec<u8>; KIT_COUNT],
    /// Drums: the chance that a hit plays, in percent, 1..100. Same indexing. A pattern says it
    /// in `chance`, shaped like `rows`; without it, 100.
    pub drum_chance: [Vec<u8>; KIT_COUNT],
    /// The sampler: how many semitones higher a hit plays its pad's sample, -MAX_PITCH..MAX_PITCH
    /// (0: as it is). Indexed as the sampler's drum_hits. A pattern says it in `pitch`, shaped
    /// like `rows`; without it, 0. The drum kits have no pitch.
    pub pad_pitch: Vec<i8>,
    /// PCF: 0/1 per step, [pattern * MAX_STEPS + step].
    pub pcf_steps: Vec<u8>,
    /// Chords: MIDI note of the root per step, [pattern * MAX_STEPS + step].
    pub chord_root: Vec<u8>,
    /// Chords: index into CHORD_TYPES per step, same indexing.
    pub chord_type: Vec<u8>,
    /// Chords: CHORD_GATE | CHORD_ACCENT | CHORD_TIE per step, same indexing.
    pub chord_flags: Vec<u8>,

    pub selected: [i8; TRACK_COUNT],

    pub arr_length: i64,
    /// [track * MAX_SONG_BARS + bar] = pattern index or -1.
    pub arr: Vec<i8>,
    pub loop_enabled: bool,
    pub loop_start: i64,
    pub loop_end: i64,
    /// Sections: first bar and whether it loops, `sec_count` of them, sorted by start.
    pub sec_count: usize,
    pub sec_start: Vec<i16>,
    pub sec_loop: Vec<u8>,

    /// Tempo track: time (steps) and bpm of each point, sorted by time; none = the base tempo.
    pub tempo_count: usize,
    pub tempo_t: Vec<f64>,
    pub tempo_v: Vec<f64>,

    pub auto_count: usize,
    pub auto_t: Vec<f64>,
    pub auto_p: Vec<usize>,
    pub auto_v: Vec<f64>,
}

impl Default for SongState {
    fn default() -> Self {
        Self::new()
    }
}

impl SongState {
    pub fn new() -> Self {
        Self {
            lengths: vec![MAX_STEPS as u8; TRACK_COUNT * PATTERN_COUNT],
            bass_note: vec![BASS_BASE_NOTE as u8; 2 * PATTERN_COUNT * MAX_STEPS],
            bass_flags: vec![0; 2 * PATTERN_COUNT * MAX_STEPS],
            drum_hits: KIT_VOICE_COUNT.map(|voices| vec![0; PATTERN_COUNT * voices * MAX_STEPS]),
            drum_rolls: KIT_VOICE_COUNT.map(|voices| vec![1; PATTERN_COUNT * voices * MAX_STEPS]),
            drum_chance: KIT_VOICE_COUNT.map(|voices| vec![100; PATTERN_COUNT * voices * MAX_STEPS]),
            pad_pitch: vec![0; PATTERN_COUNT * KIT_VOICE_COUNT[K_SAMPLER] * MAX_STEPS],
            pcf_steps: vec![0; PATTERN_COUNT * MAX_STEPS],
            chord_root: vec![CHORD_BASE_NOTE as u8; PATTERN_COUNT * MAX_STEPS],
            chord_type: vec![DEFAULT_CHORD as u8; PATTERN_COUNT * MAX_STEPS],
            chord_flags: vec![0; PATTERN_COUNT * MAX_STEPS],
            selected: [0; TRACK_COUNT],
            arr_length: 1,
            arr: vec![-1; TRACK_COUNT * MAX_SONG_BARS],
            loop_enabled: false,
            loop_start: 0,
            loop_end: 1,
            sec_count: 0,
            sec_start: vec![0; MAX_SECTIONS],
            sec_loop: vec![0; MAX_SECTIONS],
            tempo_count: 0,
            tempo_t: vec![0.0; MAX_TEMPO_POINTS],
            tempo_v: vec![0.0; MAX_TEMPO_POINTS],
            auto_count: 0,
            auto_t: Vec::new(),
            auto_p: Vec::new(),
            auto_v: Vec::new(),
        }
    }

    pub fn length(&self, track: usize, pattern: usize) -> i64 {
        self.lengths[track * PATTERN_COUNT + pattern] as i64
    }

    /// The steps of chord pattern `pattern` that have played the chord of step `step` in a row
    /// before it, a bit for each (bit 0 is the first step): the steps with a chord between it and
    /// the start of the pattern, or the last step with another chord (another root, another
    /// type). Rests in between are not in the row and do not end it. It is what the
    /// arpeggiator has walked through of that chord (`arp_step` in chords.rs).
    pub fn chord_run(&self, pattern: usize, step: usize) -> u16 {
        let base = pattern * MAX_STEPS;
        let root = self.chord_root[base + step];
        let chord = self.chord_type[base + step];
        let mut run = 0u16;
        for s in (0..step).rev() {
            if self.chord_flags[base + s] & CHORD_GATE == 0 {
                continue;
            }
            if self.chord_root[base + s] != root || self.chord_type[base + s] != chord {
                break;
            }
            run |= 1 << s;
        }
        run
    }

    /// Copy one pattern in (sanitized). Returns false if track/index are invalid.
    pub fn set_pattern(&mut self, track: i32, index: f64, pattern: Option<&Value>) -> bool {
        if track < 0 || track >= TRACK_COUNT as i32 {
            return false;
        }
        if !(index == index.trunc()) || index < 0.0 || index >= PATTERN_COUNT as f64 {
            return false;
        }
        let track = track as usize;
        let index = index as usize;
        let p = pattern;
        self.lengths[track * PATTERN_COUNT + index] =
            clamp_int(field(p, "length"), 1, MAX_STEPS as i64, MAX_STEPS as i64) as u8;
        if track == T_BASS1 || track == T_BASS2 {
            let steps = field(p, "steps");
            let base = (track * PATTERN_COUNT + index) * MAX_STEPS;
            for s in 0..MAX_STEPS {
                let st = at(steps, s);
                let note = clamp_int(field(st, "note"), 0, 12, 0);
                let oct = clamp_int(field(st, "oct"), -1, 1, 0);
                self.bass_note[base + s] = (BASS_BASE_NOTE + note + 12 * oct) as u8;
                self.bass_flags[base + s] = (if is_true(field(st, "gate")) { BASS_GATE } else { 0 })
                    | (if is_true(field(st, "accent")) { BASS_ACCENT } else { 0 })
                    | (if is_true(field(st, "slide")) { BASS_SLIDE } else { 0 });
            }
        } else if let Some(kit) = KIT_TRACK.iter().position(|&t| t == track) {
            let voices = KIT_VOICE_COUNT[kit];
            let rows = field(p, "rows");
            let rolls = field(p, "rolls");
            let chance = field(p, "chance");
            let pitch = field(p, "pitch");
            for v in 0..voices {
                let row = at(rows, v);
                let roll = at(rolls, v);
                let odds = at(chance, v);
                let tune = at(pitch, v);
                let base = (index * voices + v) * MAX_STEPS;
                for s in 0..MAX_STEPS {
                    self.drum_hits[kit][base + s] = clamp_int(at(row, s), 0, 2, 0) as u8;
                    self.drum_rolls[kit][base + s] = clamp_int(at(roll, s), 1, MAX_ROLL as i64, 1) as u8;
                    self.drum_chance[kit][base + s] = clamp_int(at(odds, s), 1, 100, 100) as u8;
                    if kit == K_SAMPLER {
                        self.pad_pitch[base + s] =
                            clamp_int(at(tune, s), -(MAX_PITCH as i64), MAX_PITCH as i64, 0) as i8;
                    }
                }
            }
        } else if track == T_CHORD {
            let steps = field(p, "steps");
            let base = index * MAX_STEPS;
            for s in 0..MAX_STEPS {
                let st = at(steps, s);
                self.chord_root[base + s] = (CHORD_BASE_NOTE
                    + clamp_int(field(st, "note"), 0, 12, 0)
                    + 12 * clamp_int(field(st, "oct"), -1, 1, 0)) as u8;
                let chord = match num(field(st, "chord")) {
                    Some(t) if t == t.trunc() && t >= 0.0 && t < CHORD_COUNT as f64 => t as usize,
                    _ => DEFAULT_CHORD,
                };
                self.chord_type[base + s] = chord as u8;
                self.chord_flags[base + s] = (if is_true(field(st, "gate")) { CHORD_GATE } else { 0 })
                    | (if is_true(field(st, "accent")) { CHORD_ACCENT } else { 0 })
                    | (if is_true(field(st, "tie")) { CHORD_TIE } else { 0 });
            }
        } else {
            let steps = field(p, "steps");
            for s in 0..MAX_STEPS {
                self.pcf_steps[index * MAX_STEPS + s] = if is_true(at(steps, s)) { 1 } else { 0 };
            }
        }
        true
    }

    pub fn set_selected(&mut self, track: i32, index: f64) {
        if track < 0 || track >= TRACK_COUNT as i32 {
            return;
        }
        self.selected[track as usize] = clamp_int_f64(index, 0, PATTERN_COUNT as i64 - 1, 0) as i8;
    }

    pub fn set_arrangement(&mut self, a: Option<&Value>) {
        let len = clamp_int(field(a, "length"), 1, MAX_SONG_BARS as i64, 1);
        self.arr_length = len;
        let tracks = field(a, "tracks");
        for t in 0..TRACK_COUNT {
            let list = field(tracks, TRACK_IDS[t]);
            let base = t * MAX_SONG_BARS;
            for b in 0..MAX_SONG_BARS {
                self.arr[base + b] =
                    if (b as i64) < len { clamp_int(at(list, b), -1, PATTERN_COUNT as i64 - 1, -1) as i8 } else { -1 };
            }
        }
        let lp = field(a, "loop");
        self.loop_enabled = is_true(field(lp, "enabled"));
        self.loop_start = clamp_int(field(lp, "start"), 0, len - 1, 0);
        self.loop_end = clamp_int(field(lp, "end"), self.loop_start + 1, len, len);
        self.sec_count = 0;
        if let Some(list) = field(a, "sections").and_then(Value::as_array) {
            for s in list {
                let sec = Some(s);
                let start = clamp_int(field(sec, "start"), 0, len - 1, -1);
                let prev = if self.sec_count > 0 { self.sec_start[self.sec_count - 1] as i64 } else { -1 };
                if start <= prev || self.sec_count == MAX_SECTIONS {
                    continue;
                }
                self.sec_start[self.sec_count] = start as i16;
                let once = matches!(field(sec, "mode"), Some(Value::String(m)) if m == "once");
                self.sec_loop[self.sec_count] = if once { 0 } else { 1 };
                self.sec_count += 1;
            }
        }
    }

    /// Replace the tempo track (see Song.tempoMap). Points out of order are dropped. Allocates nothing.
    pub fn set_tempo_map(&mut self, points: Option<&Value>) {
        self.tempo_count = 0;
        let mut prev = 0.0;
        if let Some(list) = points.and_then(Value::as_array) {
            for x in list {
                let p = Some(x);
                let (t, v) = match (num(field(p, "t")), num(field(p, "bpm"))) {
                    (Some(t), Some(v)) if t.is_finite() && v.is_finite() && t >= prev => (t, v),
                    _ => continue,
                };
                if self.tempo_count == MAX_TEMPO_POINTS {
                    break;
                }
                self.tempo_t[self.tempo_count] = t;
                self.tempo_v[self.tempo_count] = if v < MIN_TEMPO {
                    MIN_TEMPO
                } else if v > MAX_TEMPO {
                    MAX_TEMPO
                } else {
                    v
                };
                self.tempo_count += 1;
                prev = t;
            }
        }
    }

    /// Tempo at step `t` (as `tempoAt` in `src/model/tempo.ts`): ramps between points, `base`
    /// before the first.
    pub fn tempo_at(&self, t: f64, base: f64) -> f64 {
        let n = self.tempo_count;
        let tt = &self.tempo_t;
        let mut lo = 0;
        let mut hi = n;
        while lo < hi {
            let mid = (lo + hi) >> 1;
            if tt[mid] <= t {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if lo == 0 {
            return base;
        }
        let i = lo - 1;
        if i + 1 >= n || tt[i + 1] == tt[i] {
            return self.tempo_v[i];
        }
        self.tempo_v[i] + ((self.tempo_v[i + 1] - self.tempo_v[i]) * (t - tt[i])) / (tt[i + 1] - tt[i])
    }

    /// Whether a tempo point lies in steps [from, to).
    pub fn tempo_point_in(&self, from: f64, to: f64) -> bool {
        for i in 0..self.tempo_count {
            if self.tempo_t[i] >= from && self.tempo_t[i] < to {
                return true;
            }
        }
        false
    }

    /// The section `bar` is in, or -1 for the bars before the first section (all of them if there is none).
    pub fn section_of(&self, bar: i64) -> i64 {
        let mut i: i64 = -1;
        while i + 1 < self.sec_count as i64 && self.sec_start[(i + 1) as usize] as i64 <= bar {
            i += 1;
        }
        i
    }

    /// First bar of section `i` (-1: the bars before the first section).
    pub fn section_start(&self, i: i64) -> i64 {
        if i < 0 {
            0
        } else {
            self.sec_start[i as usize] as i64
        }
    }

    /// The bar after section `i`: the next section's first bar, or the end of the song.
    pub fn section_end(&self, i: i64) -> i64 {
        if i + 1 < self.sec_count as i64 {
            self.sec_start[(i + 1) as usize] as i64
        } else {
            self.arr_length
        }
    }

    /// Whether section `i` repeats; the bars before the first section play once.
    pub fn section_loops(&self, i: i64) -> bool {
        i >= 0 && self.sec_loop[i as usize] == 1
    }

    /// Pattern of `track` in `bar` of the arrangement, -1 = silent or out of range.
    pub fn arr_at(&self, track: usize, bar: i64) -> i16 {
        if bar < 0 || bar >= self.arr_length {
            return -1;
        }
        self.arr[track * MAX_SONG_BARS + bar as usize] as i16
    }

    /// Replace the automation list. Events with unknown params or non-finite times/values are
    /// dropped; values are clamped; the list is (stably) sorted by t in case the caller did not;
    /// knobs' ramps are cut into held values (expand_ramps).
    /// Allocates: call from message handling, never from process().
    pub fn set_automation(&mut self, events: Option<&Value>, params: &Params) {
        let mut clean: Vec<AutoEvent> = Vec::new();
        if let Some(list) = events.and_then(Value::as_array) {
            for e in list {
                let e = Some(e);
                let t = match num(field(e, "t")) {
                    Some(t) if t.is_finite() && t >= 0.0 => t,
                    _ => continue,
                };
                let v = match num(field(e, "v")) {
                    Some(v) if v.is_finite() => v,
                    _ => continue,
                };
                let p = match field(e, "p").and_then(Value::as_str).and_then(|id| params.index(id)) {
                    Some(p) => p,
                    None => continue,
                };
                clean.push(AutoEvent { t, p, v: params.clamp(p, v) });
            }
        }
        clean.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
        // Knobs glide from point to point: played as values RAMP_RESOLUTION steps apart (the
        // synth's own smoothing irons out the stairs).
        let expanded = expand_ramps(&clean, params);
        let n = expanded.len();
        self.auto_count = n;
        self.auto_t = expanded.iter().map(|e| e.t).collect();
        self.auto_p = expanded.iter().map(|e| e.p).collect();
        self.auto_v = expanded.iter().map(|e| e.v).collect();
    }
}
