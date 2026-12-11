//! The app's state and everything it can do: the song, where the cursor is, what the engine
//! reports. Nothing here draws or reads keys (see `ui` and `input`).
//!
//! Every edit goes through `App::edit`: it changes the song, remembers the song as it was for
//! undo, and tells the engine what changed (`sync`), by comparing with the song the engine has.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::Value;
use syra_engine::host::Host;

use crate::data::{data, demo_json, Kind, DEVICES, DEVICE_NAMES};
use crate::export::render_wav;
use crate::model::{
    pattern_name, random_pattern, safe_file_name, track_device, track_kind, Pattern, Rng, Song, Step, TrackKind,
    CHANCES, MAX_BARS, MAX_PITCH, PATTERNS, ROLLS, SAMPLER_KIT, SLOTS, STEPS, TRACK_COUNT, T_BASS1, T_BASS2, T_CHORD,
    T_DRUMA, T_DRUMB, T_PCF, T_SAMPLER,
};
use crate::samples::{sample_from_file, Sample, MAX_FIT_STEPS, PADS};
use crate::scope::Scopes;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tab {
    Bass1,
    Bass2,
    DrumA,
    DrumB,
    Chords,
    Sampler,
    Filter,
    Effects,
    Mixer,
    Song,
}

pub const TAB_COUNT: usize = 10;
pub const TABS: [Tab; TAB_COUNT] = [
    Tab::Bass1,
    Tab::Bass2,
    Tab::DrumA,
    Tab::DrumB,
    Tab::Chords,
    Tab::Sampler,
    Tab::Filter,
    Tab::Effects,
    Tab::Mixer,
    Tab::Song,
];
/// The mixer's channels: one for each instrument.
pub const CHANNELS: usize = DEVICES.len();

impl Tab {
    pub fn index(self) -> usize {
        TABS.iter().position(|t| *t == self).unwrap_or(0)
    }

    pub fn name(self) -> &'static str {
        ["Bass 1", "Bass 2", "Drum A", "Drum B", "Chords", "Sampler", "Filter", "Effects", "Mixer", "Song"]
            [self.index()]
    }

    /// The key that shows the tab: 1 to 9, and 0 for the tenth.
    pub fn key(self) -> char {
        char::from_digit(((self.index() + 1) % 10) as u32, 10).unwrap_or('1')
    }

    /// The track whose patterns the tab edits.
    pub fn track(self) -> Option<usize> {
        match self {
            Tab::Bass1 => Some(T_BASS1),
            Tab::Bass2 => Some(T_BASS2),
            Tab::DrumA => Some(T_DRUMA),
            Tab::DrumB => Some(T_DRUMB),
            Tab::Chords => Some(T_CHORD),
            Tab::Sampler => Some(T_SAMPLER),
            Tab::Filter => Some(T_PCF),
            _ => None,
        }
    }

    pub fn of_track(track: usize) -> Tab {
        TABS.iter().copied().find(|t| t.track() == Some(track)).unwrap_or(Tab::Bass1)
    }

    /// The mixer channel of the tab's instrument.
    pub fn device(self) -> Option<usize> {
        self.track().and_then(track_device)
    }

    pub fn panes(self) -> usize {
        if self == Tab::Mixer {
            1
        } else {
            2
        }
    }
}

/// A line of a list of controls.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Item {
    Head(&'static str),
    Param(usize),
    /// The presets of a device.
    Preset(usize),
    /// Which voice of a kit the knobs below are for.
    Voice(usize),
    /// The recording on the pad of the sampler that the knobs below are for.
    Sample,
    /// Whether that recording is fitted to the length of the sampler's pattern.
    Fit,
    /// How the pad plays it: its marks, its direction, its fades; and copying the pad to another.
    Play(Play),
    Name,
    Tempo,
    Shuffle,
    Mode,
    Length,
    LoopOn,
    LoopStart,
    LoopEnd,
}

impl Item {
    pub fn selectable(self) -> bool {
        !matches!(self, Item::Head(_))
    }
}

/// A row of a pattern's grid.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Row {
    Note(u8),
    Chord,
    Oct,
    Accent,
    /// Slide on a bass line, tie on chords.
    Slide,
    Voice(usize),
    Trig,
}

pub fn grid_rows(track: usize) -> Vec<Row> {
    let notes = (0..=12u8).rev().map(Row::Note);
    match track_kind(track) {
        TrackKind::Bass => notes.chain([Row::Oct, Row::Accent, Row::Slide]).collect(),
        TrackKind::Chord => notes.chain([Row::Chord, Row::Oct, Row::Accent, Row::Slide]).collect(),
        TrackKind::Drum(kit) => (0..data().kits[kit].len()).map(Row::Voice).collect(),
        TrackKind::Pcf => vec![Row::Trig],
    }
}

/// The rows of the arrangement, top to bottom, as tracks.
pub const SONG_ROWS: [usize; TRACK_COUNT] = [T_BASS1, T_BASS2, T_DRUMA, T_DRUMB, T_CHORD, T_SAMPLER, T_PCF];
/// The columns of the mixer, as channel controls.
pub const MIX_COLS: [&str; 9] = ["level", "pan", "filter", "delaySend", "reverbSend", "duck", "dist", "mute", "solo"];
/// Controls that wait for the end of the pattern while the music plays.
const WAITING: [&str; 3] = ["dist", "mute", "solo"];
/// What of how a pad plays its sample a line of the sampler's panel sets.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Play {
    In,
    Out,
    /// The part between the marks, moved as a whole: both marks at once.
    Move,
    Reverse,
    FadeIn,
    FadeOut,
    /// Copy the pad: its sample, how it plays it and its knobs.
    Copy,
    /// Put the copied pad on this one.
    Paste,
}

pub const PLAYS: [Play; 8] =
    [Play::In, Play::Out, Play::Move, Play::Reverse, Play::FadeIn, Play::FadeOut, Play::Copy, Play::Paste];

/// The knobs of a pad of the sampler, as they follow `sampler.pN.`.
pub const PAD_KNOBS: [&str; 3] = ["level", "tune", "decay"];

/// The parts of the sampler's pattern a sample can be fitted to: their names, and how many of
/// each the pattern holds.
pub const FIT_PARTS: [(&str, usize); 3] = [("1", 1), ("1/2", 2), ("1/4", 4)];

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum PromptKind {
    Open,
    SaveAs,
    Export,
    Name,
    Tempo,
    Shuffle,
    /// The path of an audio file for this pad of the sampler.
    Sample(usize),
}

/// What was asked for while the song had unsaved changes.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Pending {
    Quit,
    New,
    Demo(usize),
    Open,
}

#[derive(Clone, PartialEq, Debug)]
pub enum Overlay {
    Help { scroll: usize },
    Menu { sel: usize },
    Prompt { kind: PromptKind, text: String },
    Confirm { then: Pending },
}

/// The lines of the File menu.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum MenuItem {
    New,
    Open,
    Save,
    SaveAs,
    Export,
    Demo(usize),
    Quit,
}

pub fn menu_items() -> Vec<MenuItem> {
    let mut items = vec![MenuItem::New, MenuItem::Open, MenuItem::Save, MenuItem::SaveAs, MenuItem::Export];
    items.extend((0..data().demos.len()).map(MenuItem::Demo));
    items.push(MenuItem::Quit);
    items
}

#[derive(Clone, Copy, Debug)]
pub struct Transport {
    pub playing: bool,
    pub song_mode: bool,
    /// Steps since Play in pattern mode, steps from the start of the song in song mode.
    pub step: i64,
    pub bpm: f64,
    /// The pattern sounding on each track, -1 for none.
    pub active: [i16; TRACK_COUNT],
    /// Where Play starts in song mode.
    pub start_bar: usize,
    /// The bar playback goes to at the next bar line.
    pub jump: Option<usize>,
}

/// Something the mouse took hold of with a press: a drag turns it, wherever the pointer goes.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Grab {
    /// A value bar: its control, and where the bar is (x, width).
    Bar(Item, (u16, u16)),
    /// The tempo or the shuffle in the top bar: where the press was, the number as it was then,
    /// and whether the pointer has moved since (a press let go where it was is a click).
    Number { item: Item, at: (u16, u16), from: f64, moved: bool },
}

/// What an edit is, for undo: turns of the same control in a row are one step back.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Tag {
    Once,
    Param(usize),
    /// A mark or a fade of a pad's sample, moved again and again.
    Play(usize, Play),
    Tempo,
    Shuffle,
    Length,
    Loop,
}

enum ExportMsg {
    Progress(f32),
    Done(Result<(), String>),
}

pub struct Export {
    rx: Receiver<ExportMsg>,
    cancel: Arc<AtomicBool>,
    pub path: PathBuf,
    pub progress: f32,
}

const UNDO_DEPTH: usize = 200;

pub struct App {
    pub song: Song,
    /// The song as the engine has it.
    synced: Song,
    pub path: Option<PathBuf>,
    pub dirty: bool,
    undo: Vec<Song>,
    redo: Vec<Song>,
    last_edit: Option<(Tag, Instant)>,

    pub tab: Tab,
    /// The pane with the keyboard, per tab.
    pub pane: [usize; TAB_COUNT],
    /// The selected line of each list of controls, per tab and pane.
    pub sel: [[usize; 2]; TAB_COUNT],
    /// Row and step of the cursor in each pattern grid; row and column in the mixer.
    pub cur: [(usize, usize); TAB_COUNT],
    /// Row (see SONG_ROWS) and bar of the cursor in the arrangement.
    pub song_cur: (usize, usize),
    /// What the mouse holds, from the press on it until the button is let go.
    pub grab: Option<Grab>,

    /// The scopes view (w): the sound of every instrument drawn as it plays, in place of the tabs.
    pub scope_view: bool,
    /// The view shows spectra, not waves.
    pub scope_spectrum: bool,
    pub scopes: Scopes,
    /// Of the audio output, for the scopes: what a sample is in time.
    pub sample_rate: f64,

    pub transport: Transport,
    /// Peaks of the channels and of the master's two sides, falling.
    pub meters: [f32; CHANNELS + 2],
    /// Switches waiting for the end of the pattern, with what they will become.
    pub queued: HashMap<usize, f64>,

    pub overlay: Option<Overlay>,
    /// A line for the footer: text, whether it is an error, when it was said.
    pub status: Option<(String, bool, Instant)>,
    pub export: Option<Export>,
    pattern_clip: Option<(TrackKind, Pattern)>,
    bar_clip: Option<[i16; TRACK_COUNT]>,
    rng: Rng,
    pub quit: bool,

    host: Arc<Host>,
    /// The recording the engine has on each pad of the sampler, by id ("" for none): the audio
    /// of a recording is sent once, and after that the pad is told to keep it.
    engine_pads: [String; PADS],
    /// The pad copied last (Copy on the sampler's panel): its sample and its knobs (PAD_KNOBS).
    pub pad_clip: Option<(Sample, [f64; PAD_KNOBS.len()])>,
    /// Nothing plays the engine: messages are applied here instead.
    host_idle: bool,
    pub audio_label: String,
    events: String,
}

/// A file of the kind songs were saved in before the sampler: the song's text, no audio.
fn is_json(path: &std::path::Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("json"))
}

/// A path as typed, or as a terminal types it when a file is dropped on it: in quotes, or with
/// its spaces escaped.
fn expand(path: &str) -> PathBuf {
    let path = path.trim();
    let quoted = path.len() > 1
        && (path.starts_with('\'') && path.ends_with('\'') || path.starts_with('"') && path.ends_with('"'));
    let path = if quoted { path[1..path.len() - 1].to_string() } else { path.replace("\\ ", " ") };
    let path = path.as_str();
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

impl App {
    pub fn new(host: Arc<Host>, host_idle: bool, audio_label: String, song: Song, path: Option<PathBuf>) -> App {
        let seed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(7, |d| d.as_nanos() as u64);
        let mut app = App {
            synced: song.clone(),
            song,
            path: None,
            dirty: false,
            undo: Vec::new(),
            redo: Vec::new(),
            last_edit: None,
            tab: Tab::Bass1,
            pane: [1, 1, 1, 1, 1, 1, 1, 0, 0, 1],
            sel: [[0; 2]; TAB_COUNT],
            cur: [(0, 0); TAB_COUNT],
            song_cur: (0, 0),
            grab: None,
            scope_view: false,
            scope_spectrum: false,
            scopes: Scopes::new(),
            sample_rate: 48_000.0,
            transport: Transport {
                playing: false,
                song_mode: false,
                step: 0,
                bpm: 126.0,
                active: [0; TRACK_COUNT],
                start_bar: 0,
                jump: None,
            },
            meters: [0.0; CHANNELS + 2],
            queued: HashMap::new(),
            overlay: None,
            status: None,
            export: None,
            pattern_clip: None,
            bar_clip: None,
            rng: Rng::new(seed),
            quit: false,
            host,
            engine_pads: Default::default(),
            pad_clip: None,
            host_idle,
            audio_label,
            events: String::new(),
        };
        let song = app.song.clone();
        app.load(song, path);
        app
    }

    // ------------------------------------------------------------------------------------------
    // The engine
    // ------------------------------------------------------------------------------------------

    fn post(&self, message: &str) {
        self.host.post(message.as_bytes());
    }

    /// Tell the engine what has changed in the song since it last heard.
    fn sync(&mut self) {
        let (a, b) = (&self.synced, &self.song);
        let mut ms: Vec<String> = Vec::new();
        if a.tempo != b.tempo {
            ms.push(format!("{{\"t\":\"tempo\",\"v\":{}}}", b.tempo));
        }
        if a.tempo_map != b.tempo_map {
            ms.push(format!("{{\"t\":\"tm\",\"p\":{}}}", b.tempo_map_json()));
        }
        if a.shuffle != b.shuffle {
            ms.push(format!("{{\"t\":\"shuffle\",\"v\":{}}}", b.shuffle));
        }
        for i in 0..b.params.len() {
            if a.params[i] != b.params[i] {
                ms.push(format!("{{\"t\":\"p\",\"i\":{},\"v\":{}}}", i, b.params[i]));
            }
        }
        for t in 0..TRACK_COUNT {
            for i in 0..PATTERNS {
                if a.patterns[t][i] != b.patterns[t][i] {
                    ms.push(format!(
                        "{{\"t\":\"pat\",\"track\":{},\"index\":{},\"pattern\":{}}}",
                        t,
                        i,
                        b.patterns[t][i].to_json(t)
                    ));
                }
            }
            if a.selected[t] != b.selected[t] {
                ms.push(format!("{{\"t\":\"sel\",\"track\":{},\"index\":{}}}", t, b.selected[t]));
            }
        }
        if a.arr != b.arr {
            ms.push(format!("{{\"t\":\"arr\",\"arrangement\":{}}}", b.arr.to_json()));
        }
        if a.automation != b.automation {
            ms.push(format!("{{\"t\":\"auto\",\"events\":{}}}", b.automation_json()));
        }
        for pad in 0..PADS {
            if a.samples[pad] != b.samples[pad] {
                ms.push(format!(
                    "{{\"t\":\"sample\",\"pad\":{pad},\"sample\":{}}}",
                    b.pad_json(pad, &self.engine_pads[pad])
                ));
            }
        }
        self.engine_pads = b.pad_ids();
        if !ms.is_empty() {
            self.post(&format!("{{\"t\":\"batch\",\"ms\":[{}]}}", ms.join(",")));
            self.synced = self.song.clone();
        }
    }

    /// Take in what the engine has reported: where it plays, how loud, which waiting switches
    /// have switched. Called for every frame drawn.
    pub fn tick(&mut self) {
        if self.host_idle {
            self.host.flush();
        }
        for m in self.meters.iter_mut() {
            *m *= 0.86;
        }
        if self.scope_view {
            self.scopes.update(&self.host, self.sample_rate, self.scope_spectrum);
        }
        self.events.clear();
        self.events.push('[');
        let mut text = std::mem::take(&mut self.events);
        let count = self.host.poll(&mut text);
        text.push(']');
        if count > 0 {
            if let Ok(Value::Array(list)) = serde_json::from_str::<Value>(&text) {
                for e in &list {
                    self.report(e);
                }
            }
        }
        self.events = text;
        if !self.transport.playing && !self.queued.is_empty() {
            // Nothing is playing that they could wait for.
            let waiting: Vec<(usize, f64)> = self.queued.drain().collect();
            for (i, v) in waiting {
                self.edit(Tag::Once, |s| s.set_param(i, v));
            }
        }
        if let Some((_, _, at)) = &self.status {
            if at.elapsed() > Duration::from_secs(5) {
                self.status = None;
            }
        }
        self.tick_export();
    }

    fn report(&mut self, e: &Value) {
        match e["t"].as_str() {
            Some("pos") => {
                let t = &mut self.transport;
                let was_playing = t.playing;
                t.playing = e["playing"].as_bool().unwrap_or(false);
                t.song_mode = e["mode"].as_str() == Some("song");
                t.step = e["step"].as_i64().unwrap_or(0);
                t.bpm = e["bpm"].as_f64().unwrap_or(self.song.tempo);
                for (i, a) in t.active.iter_mut().enumerate() {
                    *a = e["a"][i].as_i64().unwrap_or(-1) as i16;
                }
                if !t.playing || (t.jump == Some((t.step / 16) as usize) && t.step % 16 == 0) {
                    t.jump = None;
                }
                if was_playing && !t.playing {
                    self.meters = [0.0; CHANNELS + 2];
                }
            }
            Some("meter") => {
                for i in 0..CHANNELS {
                    self.meters[i] = self.meters[i].max(e["d"][i].as_f64().unwrap_or(0.0) as f32);
                }
                for i in 0..2 {
                    self.meters[CHANNELS + i] = self.meters[CHANNELS + i].max(e["m"][i].as_f64().unwrap_or(0.0) as f32);
                }
            }
            Some("pq") => {
                let (Some(i), Some(v)) = (e["i"].as_u64().map(|i| i as usize), e["v"].as_f64()) else { return };
                if i < self.song.params.len() && self.queued.remove(&i).is_some() && self.song.params[i] != v {
                    // The engine has made the change already: only the song has to follow.
                    self.checkpoint(Tag::Once);
                    self.song.set_param(i, v);
                    self.synced.set_param(i, v);
                    self.dirty = true;
                }
            }
            _ => {}
        }
    }

    // ------------------------------------------------------------------------------------------
    // Edits and undo
    // ------------------------------------------------------------------------------------------

    fn checkpoint(&mut self, tag: Tag) {
        let now = Instant::now();
        let same = matches!(self.last_edit, Some((last, at)) if tag != Tag::Once && last == tag && now.duration_since(at) < Duration::from_millis(1200));
        self.last_edit = Some((tag, now));
        if same {
            return;
        }
        self.undo.push(self.song.clone());
        if self.undo.len() > UNDO_DEPTH {
            self.undo.remove(0);
        }
    }

    /// Change the song. Returns whether anything changed.
    pub fn edit(&mut self, tag: Tag, change: impl FnOnce(&mut Song)) -> bool {
        let before = self.song.clone();
        change(&mut self.song);
        if self.song == before {
            return false;
        }
        let after = std::mem::replace(&mut self.song, before);
        self.checkpoint(tag);
        self.song = after;
        self.redo.clear();
        self.dirty = true;
        self.sync();
        true
    }

    pub fn undo(&mut self) {
        match self.undo.pop() {
            Some(song) => {
                self.redo.push(std::mem::replace(&mut self.song, song));
                self.after_history("Undone");
            }
            None => self.say("Nothing to undo"),
        }
    }

    pub fn redo(&mut self) {
        match self.redo.pop() {
            Some(song) => {
                self.undo.push(std::mem::replace(&mut self.song, song));
                self.after_history("Redone");
            }
            None => self.say("Nothing to redo"),
        }
    }

    fn after_history(&mut self, what: &str) {
        self.last_edit = None;
        self.dirty = true;
        self.queued.clear();
        self.sync();
        self.keep_cursors_inside();
        self.say(what);
    }

    fn keep_cursors_inside(&mut self) {
        self.song_cur.1 = self.song_cur.1.min(self.song.arr.length - 1);
        self.transport.start_bar = self.transport.start_bar.min(self.song.arr.length - 1);
    }

    pub fn say(&mut self, text: &str) {
        self.status = Some((text.into(), false, Instant::now()));
    }

    /// Open the scopes view, or close it.
    pub fn toggle_scopes(&mut self) {
        self.scope_view = !self.scope_view;
        if self.scope_view {
            self.scopes.clear();
        }
    }

    pub fn complain(&mut self, text: &str) {
        self.status = Some((text.into(), true, Instant::now()));
    }

    // ------------------------------------------------------------------------------------------
    // Songs and files
    // ------------------------------------------------------------------------------------------

    /// Make `song` the song: playback stops, undo starts over.
    fn load(&mut self, song: Song, path: Option<PathBuf>) {
        self.song = song;
        self.synced = self.song.clone();
        self.path = path;
        self.dirty = false;
        self.undo.clear();
        self.redo.clear();
        self.last_edit = None;
        self.queued.clear();
        self.song_cur = (0, 0);
        let t = &mut self.transport;
        *t = Transport {
            playing: false,
            song_mode: t.song_mode,
            step: 0,
            bpm: self.song.tempo,
            active: [0; TRACK_COUNT],
            start_bar: 0,
            jump: None,
        };
        for (track, a) in t.active.iter_mut().enumerate() {
            *a = self.song.selected[track] as i16;
        }
        let mode = if t.song_mode { "song" } else { "pattern" };
        self.post(&format!(
            "{{\"t\":\"batch\",\"ms\":[{{\"t\":\"stop\"}},{{\"t\":\"load\",\"song\":{}}},{{\"t\":\"mode\",\"mode\":\"{mode}\"}}]}}",
            self.song.engine_json(&self.engine_pads)
        ));
        self.engine_pads = self.song.pad_ids();
    }

    /// Do `then` now, or ask first if the song has changes that are not saved.
    pub fn ask(&mut self, then: Pending) {
        if self.dirty {
            self.overlay = Some(Overlay::Confirm { then });
        } else {
            self.proceed(then);
        }
    }

    pub fn proceed(&mut self, then: Pending) {
        self.overlay = None;
        match then {
            Pending::Quit => self.quit = true,
            Pending::New => {
                self.load(Song::empty(), None);
                self.say("New song");
            }
            Pending::Demo(i) => {
                let demo = &data().demos[i];
                match demo_json(&demo.id).map(Song::from_json) {
                    Some(Ok(song)) => {
                        self.load(song, None);
                        self.say(&format!("Loaded {}", demo.name));
                    }
                    _ => self.complain("That demo could not be read"),
                }
            }
            Pending::Open => self.overlay = Some(Overlay::Prompt { kind: PromptKind::Open, text: String::new() }),
        }
    }

    pub fn open(&mut self, path: &str) {
        let path = expand(path);
        let read = std::fs::read(&path).map_err(|e| format!("Could not read {}: {e}", path.display()));
        match read.and_then(|bytes| Song::from_file(&bytes)) {
            Ok(song) => {
                let silent = song.silent_pads();
                self.load(song, Some(path.clone()));
                match silent {
                    0 => self.say(&format!("Opened {}", path.display())),
                    n => self.say(&format!(
                        "Opened {}. The file has no audio for {n} pad{} of the sampler",
                        path.display(),
                        if n == 1 { "" } else { "s" }
                    )),
                }
            }
            Err(why) => self.complain(&why),
        }
    }

    /// The name a file gets when none has been given: the song's file with this ending, or the
    /// song's name. A song file is a .syra file; one opened from a .syra.json file, as they were
    /// before the sampler, gets the new ending beside it.
    pub fn default_path(&self, extension: &str) -> String {
        match &self.path {
            Some(p) => {
                // The song's file without its ending (.syra, or .syra.json as they were), with this one.
                let mut base = p.clone();
                if is_json(&base) {
                    base.set_extension("");
                }
                if base.extension().is_some_and(|e| e.eq_ignore_ascii_case("syra")) {
                    base.set_extension("");
                }
                format!("{}.{extension}", base.display())
            }
            None => format!("{}.{extension}", safe_file_name(&self.song.name)),
        }
    }

    /// Save to the song's file. A song without one is asked where it goes; and so is one opened
    /// from a .syra.json file, which cannot hold recordings: it goes into a .syra file from now on.
    pub fn save(&mut self) {
        match self.path.clone() {
            Some(path) if !is_json(&path) => self.save_as(&path.display().to_string()),
            _ => self.overlay = Some(Overlay::Prompt { kind: PromptKind::SaveAs, text: self.default_path("syra") }),
        }
    }

    /// Write the song to a file: the song with the audio of its recordings; or, to a path that
    /// ends in .json, the song's text alone, as files were before the sampler.
    pub fn save_as(&mut self, path: &str) {
        let path = expand(path);
        let text_only = is_json(&path);
        let bytes = if text_only { self.song.to_json().into_bytes() } else { self.song.to_file() };
        match std::fs::write(&path, bytes) {
            Ok(()) => {
                if text_only && self.song.samples.iter().flatten().any(|s| s.audio.is_some()) {
                    self.say(&format!(
                        "Saved {}, without the audio of the samples: a .syra file holds it",
                        path.display()
                    ));
                } else {
                    self.say(&format!("Saved {}", path.display()));
                }
                self.path = Some(path);
                self.dirty = false;
            }
            Err(e) => self.complain(&format!("Could not save {}: {e}", path.display())),
        }
    }

    // ------------------------------------------------------------------------------------------
    // The sampler's pads
    // ------------------------------------------------------------------------------------------

    /// The pad the sampler's tab is on.
    pub fn pad(&self) -> usize {
        self.cur[Tab::Sampler.index()].0.min(PADS - 1)
    }

    /// Put the recording of an audio file on a pad, and play it once.
    pub fn load_sample(&mut self, pad: usize, path: &str) {
        match sample_from_file(&expand(path)) {
            Ok(mut sample) => {
                let said =
                    format!("Pad {}: {} ({:.2} s)", pad + 1, sample.name, sample.frames as f64 / sample.rate as f64);
                // Another recording on a fitted pad is fitted the same.
                sample.fit = self.song.samples[pad].as_ref().map_or(0, |s| s.fit);
                self.edit(Tag::Once, |s| s.samples[pad] = Some(sample));
                self.say(&said);
                if !self.transport.playing {
                    self.post(&format!("{{\"t\":\"drum\",\"device\":{SAMPLER_KIT},\"voice\":{pad},\"accent\":false}}"));
                }
            }
            Err(why) => self.complain(&why),
        }
    }

    /// Take the recording off a pad.
    pub fn clear_sample(&mut self, pad: usize) {
        if self.song.samples[pad].is_some() {
            self.edit(Tag::Once, |s| s.samples[pad] = None);
            self.say(&format!("Pad {}: no sample", pad + 1));
        }
    }

    /// The steps a sample can be fitted to, from Off (0): all of the sampler's pattern, a half
    /// and a quarter of it ([`FIT_PARTS`]), each where it is a whole number of steps.
    pub fn fit_choices(&self) -> Vec<usize> {
        let length = self.song.patterns[T_SAMPLER][self.song.selected[T_SAMPLER]].length();
        let mut out = vec![0];
        out.extend(FIT_PARTS.iter().filter(|(_, of)| length.is_multiple_of(*of)).map(|(_, of)| length / of));
        out
    }

    /// The name of the part of the pattern `steps` is ("1/2"), if it is one.
    pub fn fit_part(&self, steps: usize) -> Option<&'static str> {
        let length = self.song.patterns[T_SAMPLER][self.song.selected[T_SAMPLER]].length();
        FIT_PARTS.iter().find(|(_, of)| length.is_multiple_of(*of) && length / of == steps).map(|(name, _)| *name)
    }

    /// Fit the recording on a pad to the next of [`fit_choices`](Self::fit_choices) (`dir` 1)
    /// or the one before (-1); with `wrap`, from the last back to Off. A pad fitted to steps that
    /// are none of them (its pattern got another length) goes to the first part, or Off.
    pub fn step_fit(&mut self, pad: usize, dir: i32, wrap: bool) {
        let Some(had) = &self.song.samples[pad] else { return };
        let choices = self.fit_choices();
        let next = match choices.iter().position(|&s| s == had.fit) {
            Some(i) => {
                let n = choices.len() as i32;
                let j = i as i32 + dir;
                if wrap {
                    j.rem_euclid(n)
                } else {
                    j.clamp(0, n - 1)
                }
            }
            None if dir > 0 => 1.min(choices.len() as i32 - 1),
            None => 0,
        };
        self.set_fit(pad, choices[next as usize]);
    }

    /// Fit the recording on a pad to `steps` steps (it plays all of it in them, at any tempo), or
    /// (0) let its Tune set its speed again.
    pub fn set_fit(&mut self, pad: usize, steps: usize) {
        let changed = self.edit(Tag::Once, |s| {
            if let Some(sample) = s.samples[pad].as_mut() {
                sample.fit = steps.min(MAX_FIT_STEPS);
            }
        });
        if !changed {
            return;
        }
        self.say(&if steps > 0 {
            format!("Pad {}: fitted to {steps} steps; Tune does nothing", pad + 1)
        } else {
            format!("Pad {}: not fitted; Tune sets its speed", pad + 1)
        });
    }

    /// Move a mark or a fade of a pad's sample by `steps` (In and Out, and the part between them
    /// as a whole, 10 ms each, 100 ms `coarse`; the fades a millisecond, ten `coarse`), kept where
    /// it makes sense; or turn Reverse on (steps > 0), off (< 0) or over (0).
    pub fn adjust_play(&mut self, pad: usize, what: Play, steps: i32, coarse: bool) {
        if matches!(what, Play::Copy | Play::Paste) {
            return;
        }
        let Some(s) = &self.song.samples[pad] else { return };
        let ms = (s.rate as f64 / 1000.0).round().max(1.0) as i64;
        let by = steps as i64
            * ms
            * if matches!(what, Play::In | Play::Out | Play::Move) { 10 } else { 1 }
            * if coarse { 10 } else { 1 };
        let (from, to, len) = (s.mark_in as i64, s.mark_out as i64, (s.mark_out - s.mark_in) as i64);
        let mut next = s.clone();
        match what {
            Play::In => next.mark_in = (from + by).clamp(0, to - 2) as usize,
            Play::Out => next.mark_out = (to + by).clamp(from + 2, s.frames as i64) as usize,
            Play::Move => {
                next.mark_in = (from + by).clamp(0, s.frames as i64 - len) as usize;
                next.mark_out = next.mark_in + len as usize;
            }
            Play::FadeIn => next.fade_in = (s.fade_in as i64 + by).clamp(0, len - s.fade_out as i64) as usize,
            Play::FadeOut => next.fade_out = (s.fade_out as i64 + by).clamp(0, len - s.fade_in as i64) as usize,
            Play::Reverse => next.reverse = if steps == 0 { !s.reverse } else { steps > 0 },
            Play::Copy | Play::Paste => {}
        }
        let tag = if what == Play::Reverse { Tag::Once } else { Tag::Play(pad, what) };
        self.edit(tag, |song| song.samples[pad] = Some(next.normalized()));
    }

    /// Put a mark, a fade or the direction of a pad's sample back as it is plainly.
    pub fn reset_play(&mut self, pad: usize, what: Play) {
        let Some(s) = &self.song.samples[pad] else { return };
        let mut next = s.clone();
        match what {
            Play::In => next.mark_in = 0,
            Play::Out => next.mark_out = s.frames,
            // To the start of the recording, as long as it was.
            Play::Move => {
                next.mark_out -= next.mark_in;
                next.mark_in = 0;
            }
            Play::Reverse => next.reverse = false,
            Play::FadeIn => next.fade_in = 0,
            Play::FadeOut => next.fade_out = 0,
            Play::Copy | Play::Paste => return,
        }
        self.edit(Tag::Once, |song| song.samples[pad] = Some(next.normalized()));
    }

    /// Copy a pad: its sample, how it plays it and its knobs (as the web app's Copy pad).
    pub fn copy_pad(&mut self, pad: usize) {
        match self.song.samples[pad].clone() {
            Some(s) if s.audio.is_some() => {
                let knobs = PAD_KNOBS.map(|k| self.param(&format!("sampler.p{}.{k}", pad + 1)));
                self.say(&format!(
                    "Copied pad {}: {}",
                    pad + 1,
                    if s.name.is_empty() { "its sample" } else { &s.name }
                ));
                self.pad_clip = Some((s, knobs));
            }
            _ => self.say(&format!("Pad {} has no sample to copy", pad + 1)),
        }
    }

    /// Put the copied pad on a pad, in place of its sample and its knobs: one undo step.
    pub fn paste_pad(&mut self, pad: usize) {
        let Some((sample, knobs)) = self.pad_clip.clone() else {
            self.say("Nothing to paste: copy a pad first (Enter on Copy)");
            return;
        };
        let name = sample.name.clone();
        self.edit(Tag::Once, |song| {
            song.samples[pad] = Some(sample);
            for (k, v) in PAD_KNOBS.iter().zip(knobs) {
                song.set_param(data().param(&format!("sampler.p{}.{k}", pad + 1)), v);
            }
        });
        self.say(&format!("Pasted {name} on pad {}", pad + 1));
    }

    /// A pad by its number and, when it has a recording, the name of that: "3 snare".
    pub fn pad_name(&self, pad: usize) -> String {
        match &self.song.samples[pad] {
            Some(s) if !s.name.is_empty() => format!("{} {}", pad + 1, s.name),
            _ => format!("Pad {}", pad + 1),
        }
    }

    /// Render the song to a WAV file, on another thread: the arrangement in song mode, four bars
    /// of the selected patterns in pattern mode.
    pub fn export(&mut self, path: &str) {
        let path = expand(path);
        let (tx, rx) = channel();
        let cancel = Arc::new(AtomicBool::new(false));
        let (json, pattern_mode, out, stop) =
            (self.song.engine_json(&Default::default()), !self.transport.song_mode, path.clone(), Arc::clone(&cancel));
        std::thread::spawn(move || {
            let rendered = render_wav(&json, pattern_mode, |f| {
                let _ = tx.send(ExportMsg::Progress(f));
                !stop.load(Ordering::Relaxed)
            });
            let done = rendered.and_then(|bytes| std::fs::write(&out, bytes).map_err(|e| e.to_string()));
            let _ = tx.send(ExportMsg::Done(done));
        });
        self.export = Some(Export { rx, cancel, path, progress: 0.0 });
    }

    pub fn cancel_export(&mut self) {
        if let Some(e) = &self.export {
            e.cancel.store(true, Ordering::Relaxed);
        }
    }

    fn tick_export(&mut self) {
        let Some(export) = &mut self.export else { return };
        let mut done = None;
        while let Ok(m) = export.rx.try_recv() {
            match m {
                ExportMsg::Progress(f) => export.progress = f,
                ExportMsg::Done(result) => done = Some(result),
            }
        }
        if let Some(result) = done {
            let path = export.path.display().to_string();
            self.export = None;
            match result {
                Ok(()) => self.say(&format!("Exported {path}")),
                Err(why) if why == "cancelled" => self.say("Export cancelled"),
                Err(why) => self.complain(&format!("Could not export {path}: {why}")),
            }
        }
    }

    /// Wait for an export under way to end.
    #[cfg(test)]
    pub fn finish_export(&mut self) {
        while self.export.is_some() {
            std::thread::sleep(Duration::from_millis(5));
            self.tick_export();
        }
    }

    // ------------------------------------------------------------------------------------------
    // Transport
    // ------------------------------------------------------------------------------------------

    pub fn toggle_play(&mut self) {
        if self.transport.playing {
            self.post("{\"t\":\"stop\"}");
        } else {
            self.post(&format!("{{\"t\":\"play\",\"bar\":{}}}", self.transport.start_bar));
        }
    }

    pub fn set_song_mode(&mut self, song_mode: bool) {
        if song_mode == self.transport.song_mode {
            return;
        }
        // The engine stops when the mode changes.
        self.transport.song_mode = song_mode;
        self.transport.playing = false;
        self.transport.jump = None;
        self.transport.step = 0;
        self.post(&format!("{{\"t\":\"mode\",\"mode\":\"{}\"}}", if song_mode { "song" } else { "pattern" }));
    }

    /// Go to a bar of the song. While the song plays it waits for the bar line, unless `now`;
    /// otherwise it is where Play starts.
    pub fn locate(&mut self, bar: usize, now: bool) {
        let bar = bar.min(self.song.arr.length - 1);
        let t = &mut self.transport;
        if t.playing && t.song_mode {
            if now {
                t.jump = None;
                self.post(&format!("{{\"t\":\"play\",\"bar\":{bar}}}"));
            } else {
                t.jump = Some(bar);
                self.post(&format!("{{\"t\":\"loc\",\"bar\":{bar}}}"));
            }
        } else {
            t.start_bar = bar;
        }
    }

    /// The step of a track's pattern that is sounding, if the track's editor shows that pattern.
    pub fn playhead(&self, track: usize) -> Option<usize> {
        let t = &self.transport;
        if !t.playing || t.active[track] != self.song.selected[track] as i16 {
            return None;
        }
        let len = self.song.pattern(track).length() as i64;
        let step = if t.song_mode { t.step.rem_euclid(16) } else { t.step };
        Some(step.rem_euclid(len.max(1)) as usize)
    }

    // ------------------------------------------------------------------------------------------
    // Controls
    // ------------------------------------------------------------------------------------------

    pub fn param(&self, id: &str) -> f64 {
        self.song.params[data().param(id)]
    }

    /// The chord synth's mode: what two of its controls are called by.
    pub fn chord_mode(&self) -> f64 {
        self.param("chord.mode")
    }

    fn waits(&self, i: usize) -> bool {
        let id = &data().params[i].id;
        self.transport.playing && WAITING.iter().any(|w| id.rsplit('.').next() == Some(w))
    }

    /// What a switch reads: where it is going if it is waiting, else where it is.
    pub fn switch_on(&self, i: usize) -> bool {
        self.queued.get(&i).copied().unwrap_or(self.song.params[i]) >= 0.5
    }

    pub fn set_param(&mut self, i: usize, v: f64) {
        if self.queued.remove(&i).is_some() {
            // Setting it by hand takes the waiting change back: the engine has to hear of it
            // even when the value stays as it is.
            self.post(&format!("{{\"t\":\"p\",\"i\":{},\"v\":{}}}", i, data().clamp(i, v)));
        }
        self.edit(Tag::Param(i), |s| s.set_param(i, v));
    }

    /// Flip a switch. Dist, Mute and Solo wait for the end of the pattern while the music
    /// plays, unless `now`.
    pub fn toggle(&mut self, i: usize, now: bool) {
        let target = if self.switch_on(i) { 0.0 } else { 1.0 };
        if !now && self.waits(i) {
            if target == self.song.params[i] {
                // Flipped back before it happened.
                self.queued.remove(&i);
                self.post(&format!("{{\"t\":\"p\",\"i\":{i},\"v\":{target}}}"));
            } else {
                self.queued.insert(i, target);
                self.post(&format!("{{\"t\":\"pq\",\"i\":{i},\"v\":{target}}}"));
            }
            return;
        }
        self.last_edit = None;
        self.set_param(i, target);
    }

    /// Turn a control by `steps` (hundredths of a knob, positions of a selector), ten times as
    /// far when `coarse`.
    pub fn adjust_param(&mut self, i: usize, steps: i32, coarse: bool) {
        let p = &data().params[i];
        let v = self.song.params[i];
        match p.kind {
            Kind::Knob => {
                let step = if coarse { 0.1 } else { 0.01 } * steps as f64;
                self.set_param(i, ((v + step) * 100.0).round() / 100.0);
            }
            Kind::Select => self.set_param(i, v + steps.signum() as f64),
            Kind::Switch => {
                if self.switch_on(i) != (steps > 0) {
                    self.toggle(i, false);
                }
            }
        }
    }

    /// The preset whose values the device's controls have exactly.
    pub fn preset(&self, device: usize) -> Option<usize> {
        data().presets[device].iter().position(|p| p.values.iter().all(|(i, v)| self.song.params[*i] == *v))
    }

    pub fn step_preset(&mut self, device: usize, delta: i32) {
        let presets = &data().presets[device];
        if presets.is_empty() {
            return;
        }
        let n = presets.len() as i32;
        let next = match self.preset(device) {
            Some(i) => (i as i32 + delta).rem_euclid(n),
            None if delta > 0 => 0,
            None => n - 1,
        } as usize;
        self.edit(Tag::Once, |s| {
            for (i, v) in &presets[next].values {
                s.set_param(*i, *v);
            }
        });
        self.say(&format!("{}: {}", DEVICE_NAMES[device], presets[next].name));
    }

    /// The lists of controls of a tab: what its panes show, top to bottom.
    pub fn items(&self, tab: Tab, pane: usize) -> Vec<Item> {
        let d = data();
        let p = |id: &str| Item::Param(d.param(id));
        let strip = |device: usize| {
            MIX_COLS.iter().map(move |c| Item::Param(d.param(&format!("{}.{c}", DEVICES[device])))).collect::<Vec<_>>()
        };
        let mut items: Vec<Item> = Vec::new();
        match (tab, pane) {
            (Tab::Bass1 | Tab::Bass2, 0) => {
                let device = tab.device().unwrap_or(0);
                items.push(Item::Preset(device));
                for name in ["wave", "tune", "cutoff", "reso", "envmod", "decay", "accent", "slide"] {
                    items.push(p(&format!("{}.{name}", DEVICES[device])));
                }
                items.push(Item::Head("Channel"));
                items.extend(strip(device));
            }
            (Tab::DrumA | Tab::DrumB, 0) => {
                let device = tab.device().unwrap_or(2);
                let kit = device - 2;
                let voice = &d.kits[kit][self.cur[tab.index()].0.min(d.kits[kit].len() - 1)];
                items.push(Item::Preset(device));
                items.push(Item::Voice(kit));
                for name in &voice.params {
                    items.push(p(&format!("{}.{}.{name}", DEVICES[device], voice.id)));
                }
                items.push(p(&format!("{}.accent", DEVICES[device])));
                items.push(Item::Head("Channel"));
                items.extend(strip(device));
            }
            (Tab::Sampler, 0) => {
                let device = tab.device().unwrap_or(5);
                let voice = &d.kits[SAMPLER_KIT][self.pad()];
                items.push(Item::Voice(SAMPLER_KIT));
                items.push(Item::Sample);
                items.push(Item::Fit);
                items.extend(PLAYS.map(Item::Play));
                for name in &voice.params {
                    items.push(p(&format!("{}.{}.{name}", DEVICES[device], voice.id)));
                }
                items.push(p(&format!("{}.accent", DEVICES[device])));
                items.push(Item::Head("Channel"));
                items.extend(strip(device));
            }
            (Tab::Chords, 0) => {
                items.push(Item::Preset(4));
                // The synth's controls, then the arpeggiator: how the chords are played.
                for name in ["mode", "ratio", "fm", "decay", "attack", "release", "detune", "accent", "arp", "arpRate"]
                {
                    items.push(p(&format!("chord.{name}")));
                }
                items.push(Item::Head("Channel"));
                items.extend(strip(4));
            }
            (Tab::Filter, 0) => {
                items.push(Item::Head("Pattern filter"));
                for name in ["target", "mode", "freq", "q", "amount", "decay"] {
                    items.push(p(&format!("pcf.{name}")));
                }
            }
            (Tab::Effects, 0) => {
                items.push(Item::Head("Delay"));
                items.extend(["delay.steps", "delay.triplet", "delay.feedback", "delay.pan", "delay.level"].map(p));
                items.push(Item::Head("Reverb"));
                items.extend(["reverb.size", "reverb.decay", "reverb.damp", "reverb.level"].map(p));
                items.push(Item::Head("Distortion"));
                items.extend(["dist.amount", "dist.shape"].map(p));
            }
            (Tab::Effects, _) => {
                items.push(Item::Head("Compressor"));
                items.extend(["comp.target", "comp.ratio", "comp.threshold"].map(p));
                items.push(Item::Head("Ducker"));
                items.extend(["duck.source", "duck.amount", "duck.release", "duck.shape"].map(p));
                items.push(Item::Head("Master"));
                items.push(p("master.level"));
            }
            (Tab::Song, 0) => {
                items.push(Item::Head("Song"));
                items.extend([Item::Name, Item::Tempo, Item::Shuffle, Item::Mode]);
                items.push(Item::Head("Arrangement"));
                items.extend([Item::Length, Item::LoopOn, Item::LoopStart, Item::LoopEnd]);
            }
            _ => {}
        }
        items
    }

    /// The selected line of the list in the tab's pane, kept on a line that can be selected.
    pub fn selected_item(&mut self, pane: usize) -> Option<Item> {
        let items = self.items(self.tab, pane);
        let sel = &mut self.sel[self.tab.index()][pane];
        if items.is_empty() {
            return None;
        }
        *sel = (*sel).min(items.len() - 1);
        if !items[*sel].selectable() {
            *sel = (*sel..items.len()).chain(0..*sel).find(|i| items[*i].selectable())?;
        }
        Some(items[*sel])
    }

    pub fn move_selection(&mut self, pane: usize, delta: i32) {
        let items = self.items(self.tab, pane);
        if self.selected_item(pane).is_none() {
            return;
        }
        let sel = &mut self.sel[self.tab.index()][pane];
        let mut i = *sel as i32;
        loop {
            i += delta.signum();
            if i < 0 || i >= items.len() as i32 {
                return;
            }
            if items[i as usize].selectable() {
                *sel = i as usize;
                return;
            }
        }
    }

    pub fn adjust_item(&mut self, item: Item, steps: i32, coarse: bool) {
        match item {
            Item::Param(i) => self.adjust_param(i, steps, coarse),
            Item::Preset(device) => self.step_preset(device, steps.signum()),
            Item::Voice(kit) => {
                let row = &mut self.cur[self.tab.index()].0;
                *row = (*row as i32 + steps.signum()).clamp(0, data().kits[kit].len() as i32 - 1) as usize;
            }
            Item::Tempo => {
                let bpm = (self.song.tempo + steps as f64 * if coarse { 10.0 } else { 1.0 }).round();
                self.edit(Tag::Tempo, |s| s.set_tempo(bpm));
            }
            Item::Shuffle => {
                let v = ((self.song.shuffle + steps as f64 * if coarse { 0.1 } else { 0.01 }) * 100.0).round() / 100.0;
                self.edit(Tag::Shuffle, |s| s.shuffle = v.clamp(0.0, 1.0));
            }
            Item::Mode => self.set_song_mode(steps > 0),
            Item::Length => self.change_length(steps * if coarse { 4 } else { 1 }),
            Item::LoopOn => self.set_loop(Some(steps > 0), None, None),
            Item::LoopStart => self.set_loop(None, Some(self.song.arr.loop_start as i32 + steps), None),
            Item::LoopEnd => self.set_loop(None, None, Some(self.song.arr.loop_end as i32 + steps)),
            Item::Fit => self.step_fit(self.pad(), steps.signum(), false),
            Item::Play(what) => self.adjust_play(self.pad(), what, steps, coarse),
            Item::Name | Item::Sample | Item::Head(_) => {}
        }
    }

    /// Enter on a line of controls.
    pub fn press_item(&mut self, item: Item) {
        match item {
            Item::Param(i) => match data().params[i].kind {
                Kind::Switch => self.toggle(i, false),
                Kind::Select => {
                    let p = &data().params[i];
                    let next = if self.song.params[i] >= p.max() { 0.0 } else { self.song.params[i] + 1.0 };
                    self.set_param(i, next);
                }
                Kind::Knob => {}
            },
            Item::Preset(device) => self.step_preset(device, 1),
            Item::Sample => {
                self.overlay = Some(Overlay::Prompt { kind: PromptKind::Sample(self.pad()), text: String::new() })
            }
            Item::Fit => self.step_fit(self.pad(), 1, true),
            Item::Play(Play::Reverse) => self.adjust_play(self.pad(), Play::Reverse, 0, false),
            Item::Play(Play::Copy) => self.copy_pad(self.pad()),
            Item::Play(Play::Paste) => self.paste_pad(self.pad()),
            Item::Name => self.overlay = Some(Overlay::Prompt { kind: PromptKind::Name, text: self.song.name.clone() }),
            Item::Tempo => {
                self.overlay = Some(Overlay::Prompt { kind: PromptKind::Tempo, text: format!("{}", self.song.tempo) })
            }
            Item::Shuffle => {
                let text = format!("{}", (self.song.shuffle * 100.0).round());
                self.overlay = Some(Overlay::Prompt { kind: PromptKind::Shuffle, text })
            }
            Item::Mode => self.set_song_mode(!self.transport.song_mode),
            Item::LoopOn => self.set_loop(Some(!self.song.arr.loop_on), None, None),
            _ => {}
        }
    }

    /// Put a control back where an empty song has it.
    pub fn reset_item(&mut self, item: Item) {
        match item {
            Item::Param(i) => {
                self.last_edit = None;
                self.set_param(i, data().params[i].def);
            }
            Item::Shuffle => {
                self.edit(Tag::Once, |s| s.shuffle = 0.0);
            }
            Item::Sample => self.clear_sample(self.pad()),
            Item::Fit => self.set_fit(self.pad(), 0),
            Item::Play(what) => self.reset_play(self.pad(), what),
            _ => {}
        }
    }

    pub fn clear_automation(&mut self, item: Item) {
        let Item::Param(i) = item else { return };
        if self.edit(Tag::Once, |s| s.clear_automation(i)) {
            self.say("Automation removed from this control");
        } else {
            self.say("This control has no automation");
        }
    }

    // ------------------------------------------------------------------------------------------
    // Patterns
    // ------------------------------------------------------------------------------------------

    pub fn select_pattern(&mut self, track: usize, index: usize) {
        let index = index.min(PATTERNS - 1);
        if self.song.selected[track] == index {
            return;
        }
        // Choosing a pattern is not something to undo.
        self.song.selected[track] = index;
        self.dirty = true;
        self.sync();
        if !self.transport.playing && !self.transport.song_mode {
            self.transport.active[track] = index as i16;
        }
    }

    pub fn step_pattern(&mut self, track: usize, delta: i32) {
        let i = (self.song.selected[track] as i32 + delta).clamp(0, PATTERNS as i32 - 1);
        self.select_pattern(track, i as usize);
    }

    pub fn change_pattern_length(&mut self, track: usize, delta: i32) {
        let n = (self.song.pattern(track).length() as i32 + delta).clamp(1, STEPS as i32) as usize;
        self.edit(Tag::Length, |s| s.pattern_mut(track).set_length(n));
    }

    pub fn shift_pattern(&mut self, track: usize, dir: i32) {
        self.edit(Tag::Once, |s| *s.pattern_mut(track) = s.pattern(track).shifted(dir));
    }

    pub fn transpose_pattern(&mut self, track: usize, delta: i32) {
        if !matches!(track_kind(track), TrackKind::Bass | TrackKind::Chord) {
            return;
        }
        self.edit(Tag::Once, |s| *s.pattern_mut(track) = s.pattern(track).transposed(delta));
    }

    pub fn randomize_pattern(&mut self, track: usize) {
        let p = random_pattern(track, self.song.pattern(track).length(), &mut self.rng);
        self.edit(Tag::Once, |s| *s.pattern_mut(track) = p);
        self.say(&format!("{} is new (z takes it back)", pattern_name(self.song.selected[track])));
    }

    pub fn clear_pattern(&mut self, track: usize) {
        if self.edit(Tag::Once, |s| *s.pattern_mut(track) = s.pattern(track).cleared(track)) {
            self.say(&format!("{} cleared", pattern_name(self.song.selected[track])));
        }
    }

    pub fn copy_pattern(&mut self, track: usize) {
        self.pattern_clip = Some((track_kind(track), self.song.pattern(track).clone()));
        self.say(&format!("{} copied", pattern_name(self.song.selected[track])));
    }

    pub fn paste_pattern(&mut self, track: usize) {
        let fits = |kind: TrackKind| {
            kind == track_kind(track) || matches!((kind, track_kind(track)), (TrackKind::Drum(_), TrackKind::Drum(_)))
        };
        match self.pattern_clip.clone() {
            Some((kind, p)) if fits(kind) => {
                // Between a drum machine and the sampler the rows go by their place.
                self.edit(Tag::Once, |s| *s.pattern_mut(track) = p.fitted(track));
                self.say(&format!("Pasted into {}", pattern_name(self.song.selected[track])));
            }
            Some(_) => self.complain("The copied pattern is from another kind of instrument"),
            None => self.say("Nothing copied yet (c copies)"),
        }
    }

    fn audition(&self, track: usize, col: usize) {
        if self.transport.playing {
            return;
        }
        if let Pattern::Notes { steps, .. } = self.song.pattern(track) {
            let s = steps[col];
            match track_kind(track) {
                TrackKind::Bass => self.post(&format!(
                    "{{\"t\":\"bass\",\"device\":{},\"note\":{},\"accent\":{}}}",
                    track,
                    36 + s.pitch(),
                    s.accent
                )),
                _ => self.post(&format!(
                    "{{\"t\":\"chord\",\"note\":{},\"type\":{},\"accent\":{}}}",
                    48 + s.pitch(),
                    s.chord,
                    s.accent
                )),
            }
        }
    }

    fn edit_step(&mut self, track: usize, col: usize, change: impl FnOnce(&mut Step)) -> bool {
        self.edit(Tag::Once, |s| {
            if let Pattern::Notes { steps, .. } = s.pattern_mut(track) {
                change(&mut steps[col]);
            }
        })
    }

    /// Enter (or a click) on a cell of a pattern's grid.
    pub fn press_cell(&mut self, track: usize, row: Row, col: usize) {
        let col = col.min(STEPS - 1);
        match row {
            Row::Note(n) => {
                let mut on = false;
                self.edit_step(track, col, |s| {
                    if s.gate && s.note == n {
                        s.gate = false;
                    } else {
                        s.note = n;
                        s.gate = true;
                        on = true;
                    }
                });
                if on {
                    self.audition(track, col);
                }
            }
            Row::Chord => {
                self.adjust_cell(track, row, col, 1);
            }
            Row::Oct => {
                self.edit_step(track, col, |s| {
                    s.oct = match s.oct {
                        0 => 1,
                        1 => -1,
                        _ => 0,
                    }
                });
                self.audition(track, col);
            }
            Row::Accent => {
                self.edit_step(track, col, |s| s.accent = !s.accent);
            }
            Row::Slide => {
                self.edit_step(track, col, |s| s.slide = !s.slide);
            }
            Row::Voice(v) => {
                let mut on = false;
                self.edit(Tag::Once, |s| {
                    if let Pattern::Drums { rows, rolls, chance, pitch, .. } = s.pattern_mut(track) {
                        rows[v][col] = if rows[v][col] == 0 { 1 } else { 0 };
                        on = rows[v][col] > 0;
                        // A roll, a chance and a pitch belong to the hit: they go with it.
                        if !on {
                            (rolls[v][col], chance[v][col], pitch[v][col]) = (1, 100, 0);
                        }
                    }
                });
                if on && !self.transport.playing {
                    self.post(&format!(
                        "{{\"t\":\"drum\",\"device\":{},\"voice\":{},\"accent\":false}}",
                        match track_kind(track) {
                            TrackKind::Drum(kit) => kit,
                            _ => 0,
                        },
                        v
                    ));
                }
            }
            Row::Trig => {
                self.edit(Tag::Once, |s| {
                    if let Pattern::Trigs { steps, .. } = s.pattern_mut(track) {
                        steps[col] = !steps[col];
                    }
                });
            }
        }
    }

    /// Minus and plus on a cell: the note a semitone down or up (the cursor's row follows: the
    /// new row is returned), the chord before or after, the octave, a harder or softer hit.
    pub fn adjust_cell(&mut self, track: usize, row: Row, col: usize, delta: i32) -> Option<Row> {
        let chords = data().chord_types.len() as i32;
        match row {
            Row::Note(_) => {
                let mut moved = None;
                self.edit_step(track, col, |s| {
                    if s.gate {
                        *s = s.transposed(delta);
                        moved = Some(Row::Note(s.note));
                    }
                });
                if moved.is_some() {
                    self.audition(track, col);
                }
                moved
            }
            Row::Chord => {
                self.edit_step(track, col, |s| s.chord = (s.chord as i32 + delta).rem_euclid(chords) as u8);
                self.audition(track, col);
                None
            }
            Row::Oct => {
                self.edit_step(track, col, |s| s.oct = (s.oct as i32 + delta).clamp(-1, 1) as i8);
                self.audition(track, col);
                None
            }
            Row::Accent => {
                self.edit_step(track, col, |s| s.accent = delta > 0);
                None
            }
            Row::Slide => {
                self.edit_step(track, col, |s| s.slide = delta > 0);
                None
            }
            Row::Voice(v) => {
                self.edit(Tag::Once, |s| {
                    if let Pattern::Drums { rows, rolls, chance, pitch, .. } = s.pattern_mut(track) {
                        rows[v][col] = (rows[v][col] as i32 + delta).clamp(0, 2) as u8;
                        if rows[v][col] == 0 {
                            (rolls[v][col], chance[v][col], pitch[v][col]) = (1, 100, 0);
                        }
                    }
                });
                None
            }
            Row::Trig => {
                self.edit(Tag::Once, |s| {
                    if let Pattern::Trigs { steps, .. } = s.pattern_mut(track) {
                        steps[col] = delta > 0;
                    }
                });
                None
            }
        }
    }

    /// Take the step under the cursor out: the note (with its accent and slide), the hit.
    pub fn clear_cell(&mut self, track: usize, row: Row, col: usize) {
        match row {
            Row::Voice(_) | Row::Trig => {
                self.adjust_cell(track, row, col, -2);
            }
            _ => {
                self.edit_step(track, col, |s| {
                    s.gate = false;
                    s.accent = false;
                    s.slide = false;
                });
            }
        }
    }

    /// The * and % keys: the drum hit under the cursor a step on through its rolls (played 2, 3
    /// or 4 times inside its step, then once again) or its chances (75, 50, 25 in a hundred, then
    /// always again). Where there is no hit there is nothing to step.
    pub fn roll_cell(&mut self, track: usize, row: Row, col: usize, chance_key: bool) {
        let Row::Voice(v) = row else { return };
        let mut said = None;
        self.edit(Tag::Once, |s| {
            if let Pattern::Drums { rows, rolls, chance, .. } = s.pattern_mut(track) {
                if rows[v][col] == 0 {
                    return;
                }
                let next =
                    |list: &[u8; 4], now: u8| list[(list.iter().position(|x| *x == now).map_or(0, |i| i + 1)) % 4];
                if chance_key {
                    chance[v][col] = next(&CHANCES, chance[v][col]);
                    said = Some(if chance[v][col] == 100 {
                        "Plays every time.".into()
                    } else {
                        format!("Plays {} times in a hundred.", chance[v][col])
                    });
                } else {
                    rolls[v][col] = next(&ROLLS, rolls[v][col]);
                    said = Some(if rolls[v][col] == 1 {
                        "Played once.".into()
                    } else {
                        format!("Played {} times in its step.", rolls[v][col])
                    });
                }
            }
        });
        match said {
            Some(text) => self.say(&text),
            None => self.say("No hit here to roll or give a chance: Enter puts one."),
        }
    }

    /// Minus and plus on a hit of the sampler: its pad's sample a semitone (`by`) lower or
    /// higher on that hit, as far as an octave either way, heard so when the song is stopped.
    /// Where there is no hit there is nothing to pitch.
    pub fn pitch_cell(&mut self, track: usize, v: usize, col: usize, by: i32) {
        let mut now = None;
        self.edit(Tag::Once, |s| {
            if let Pattern::Drums { rows, pitch, .. } = s.pattern_mut(track) {
                if rows[v][col] != 0 {
                    pitch[v][col] = (pitch[v][col] as i32 + by).clamp(-(MAX_PITCH as i32), MAX_PITCH as i32) as i8;
                    now = Some(pitch[v][col]);
                }
            }
        });
        let Some(p) = now else {
            self.say("No hit here to pitch: Enter puts one.");
            return;
        };
        self.say(&match p {
            0 => "Played as it is.".into(),
            _ => format!(
                "Played {} semitone{} {}.",
                p.abs(),
                if p.abs() == 1 { "" } else { "s" },
                if p > 0 { "higher" } else { "lower" }
            ),
        });
        if !self.transport.playing {
            self.post(&format!(
                "{{\"t\":\"drum\",\"device\":{SAMPLER_KIT},\"voice\":{v},\"accent\":false,\"pitch\":{p}}}"
            ));
        }
    }

    /// The a key: an accent on the step under the cursor (on the drum hit: accented or plain).
    pub fn accent_cell(&mut self, track: usize, row: Row, col: usize) {
        match row {
            Row::Voice(v) => {
                self.edit(Tag::Once, |s| {
                    if let Pattern::Drums { rows, .. } = s.pattern_mut(track) {
                        rows[v][col] = if rows[v][col] == 2 { 1 } else { 2 };
                    }
                });
            }
            Row::Trig => {}
            _ => self.press_cell(track, Row::Accent, col),
        }
    }

    // ------------------------------------------------------------------------------------------
    // The arrangement
    // ------------------------------------------------------------------------------------------

    pub fn change_length(&mut self, delta: i32) {
        let n = (self.song.arr.length as i32 + delta).clamp(1, MAX_BARS as i32) as usize;
        self.edit(Tag::Length, |s| s.set_length(n));
        self.keep_cursors_inside();
    }

    pub fn set_loop(&mut self, on: Option<bool>, start: Option<i32>, end: Option<i32>) {
        self.edit(Tag::Loop, |s| {
            let a = &mut s.arr;
            let len = a.length as i32;
            if let Some(on) = on {
                a.loop_on = on;
            }
            if let Some(start) = start {
                a.loop_start = start.clamp(0, a.loop_end as i32 - 1) as usize;
            }
            if let Some(end) = end {
                a.loop_end = end.clamp(a.loop_start as i32 + 1, len) as usize;
            }
            a.fix_loop();
        });
    }

    /// Loop the bars from the one given: the start of the loop, or its last bar.
    pub fn loop_from_cursor(&mut self, end: bool) {
        let bar = self.song_cur.1;
        self.edit(Tag::Once, |s| {
            let a = &mut s.arr;
            if end {
                a.loop_end = bar + 1;
                a.loop_start = a.loop_start.min(bar);
            } else {
                a.loop_start = bar;
                a.loop_end = a.loop_end.max(bar + 1);
            }
            a.loop_on = true;
            a.fix_loop();
        });
    }

    /// What a track plays in a bar: a pattern, or -1 for nothing.
    pub fn set_cell(&mut self, track: usize, bar: usize, pattern: i32) {
        let p = pattern.clamp(-1, PATTERNS as i32 - 1) as i16;
        self.edit(Tag::Once, |s| {
            if let Some(cell) = s.arr.tracks[track].get_mut(bar) {
                *cell = p;
            }
        });
    }

    pub fn copy_bar(&mut self) {
        let bar = self.song_cur.1;
        self.bar_clip = Some(std::array::from_fn(|t| self.song.arr.tracks[t][bar]));
        self.say(&format!("Bar {} copied", bar + 1));
    }

    pub fn paste_bar(&mut self) {
        let bar = self.song_cur.1;
        match self.bar_clip {
            Some(cells) => {
                self.edit(Tag::Once, |s| {
                    for t in 0..TRACK_COUNT {
                        s.arr.tracks[t][bar] = cells[t];
                    }
                });
                // On to the next bar, so that a bar is pasted along the song by repeating the key.
                self.song_cur.1 = (bar + 1).min(self.song.arr.length - 1);
            }
            None => self.say("No bar copied yet (c copies)"),
        }
    }

    /// Open the pattern under the arrangement's cursor in its instrument's editor.
    pub fn edit_cell_pattern(&mut self) {
        let track = SONG_ROWS[self.song_cur.0];
        let p = self.song.arr.tracks[track][self.song_cur.1];
        if p >= 0 {
            self.select_pattern(track, p as usize);
        }
        self.tab = Tab::of_track(track);
        self.pane[self.tab.index()] = 1;
    }

    // ------------------------------------------------------------------------------------------
    // Prompts and menus
    // ------------------------------------------------------------------------------------------

    pub fn submit_prompt(&mut self, kind: PromptKind, text: &str) {
        self.overlay = None;
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        match kind {
            PromptKind::Open => self.open(text),
            PromptKind::SaveAs => self.save_as(text),
            PromptKind::Export => self.export(text),
            PromptKind::Sample(pad) => self.load_sample(pad, text),
            PromptKind::Name => {
                let name: String = text.chars().take(100).collect();
                self.edit(Tag::Once, |s| s.name = name);
            }
            PromptKind::Tempo => match text.replace(',', ".").parse::<f64>() {
                Ok(bpm) if bpm.is_finite() => {
                    self.edit(Tag::Once, |s| s.set_tempo(bpm));
                }
                _ => self.complain("A tempo is a number, 40 to 250"),
            },
            PromptKind::Shuffle => match text.trim().trim_end_matches('%').trim().replace(',', ".").parse::<f64>() {
                Ok(percent) if percent.is_finite() => {
                    self.edit(Tag::Once, |s| s.shuffle = percent.round().clamp(0.0, 100.0) / 100.0);
                }
                _ => self.complain("A shuffle is a number, 0 to 100"),
            },
        }
    }

    pub fn choose(&mut self, item: MenuItem) {
        self.overlay = None;
        match item {
            MenuItem::New => self.ask(Pending::New),
            MenuItem::Open => self.ask(Pending::Open),
            MenuItem::Save => self.save(),
            MenuItem::SaveAs => {
                self.overlay = Some(Overlay::Prompt { kind: PromptKind::SaveAs, text: self.default_path("syra") })
            }
            MenuItem::Export => {
                self.overlay = Some(Overlay::Prompt { kind: PromptKind::Export, text: self.default_path("wav") })
            }
            MenuItem::Demo(i) => self.ask(Pending::Demo(i)),
            MenuItem::Quit => self.ask(Pending::Quit),
        }
    }

    /// The name of the pattern each track would be asked for by its number.
    pub fn slot_of(&self, track: usize) -> (usize, usize) {
        (self.song.selected[track] / SLOTS, self.song.selected[track] % SLOTS)
    }

    pub fn track_name(track: usize) -> &'static str {
        crate::data::TRACK_NAMES[track]
    }
}
