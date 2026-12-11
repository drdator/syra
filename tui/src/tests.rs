//! The app end to end: keys go in, the song and the screen come out, and a real engine plays
//! (rendered by hand here, in place of the audio output).

use std::sync::Arc;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use syra_engine::host::Host;

use crate::app::{App, Item, Overlay, Play, PromptKind, Tab, Tag, CHANNELS, TABS};
use crate::audio::Audio;
use crate::data::{data, demo_json};
use crate::input;
use crate::model::{Pattern, Song, T_BASS1, T_DRUMA, T_SAMPLER};
use crate::ui::testing::screen;
use crate::ui::{Hit, View};

struct Rig {
    app: App,
    view: View,
    host: Arc<Host>,
}

impl Rig {
    fn new(demo: &str) -> Rig {
        let audio = Audio::silent("test");
        let song = Song::from_json(demo_json(demo).unwrap()).unwrap();
        let app = App::new(audio.host.clone(), false, "test".into(), song, None);
        Rig { app, view: View::new(true), host: audio.host.clone() }
    }

    /// Let the engine play for a while, as the audio output would, and take in what it reports.
    fn play(&mut self, seconds: f64) -> f32 {
        let (mut left, mut right) = (vec![0f32; 512], vec![0f32; 512]);
        let mut peak = 0f32;
        for _ in 0..(seconds * 48_000.0 / 512.0).ceil() as usize {
            self.host.render(&mut left, &mut right);
            peak = left.iter().chain(right.iter()).fold(peak, |p, x| p.max(x.abs()));
            self.app.tick();
        }
        peak
    }

    fn key(&mut self, code: KeyCode) {
        input::key(&mut self.app, &self.view, KeyEvent::new(code, KeyModifiers::NONE));
        self.app.tick();
    }

    fn keys(&mut self, text: &str) {
        for c in text.chars() {
            self.key(KeyCode::Char(c));
        }
    }

    fn screen(&mut self, w: u16, h: u16) -> Vec<String> {
        screen(&mut self.app, &mut self.view, w, h)
    }

    fn mouse(&mut self, kind: MouseEventKind, x: u16, y: u16) {
        let m = MouseEvent { kind, column: x, row: y, modifiers: KeyModifiers::NONE };
        input::mouse(&mut self.app, &self.view, m);
        self.app.tick();
    }

    fn click(&mut self, x: u16, y: u16) {
        self.mouse(MouseEventKind::Down(MouseButton::Left), x, y);
    }

    fn drag(&mut self, x: u16, y: u16) {
        self.mouse(MouseEventKind::Drag(MouseButton::Left), x, y);
    }

    fn release(&mut self, x: u16, y: u16) {
        self.mouse(MouseEventKind::Up(MouseButton::Left), x, y);
    }

    /// Where a piece of text is on the screen.
    fn find(&mut self, w: u16, h: u16, text: &str) -> (u16, u16) {
        let lines = self.screen(w, h);
        for (y, line) in lines.iter().enumerate() {
            if let Some(at) = line.find(text) {
                return (line[..at].chars().count() as u16, y as u16);
            }
        }
        panic!("{text:?} is not on the screen:\n{}", lines.join("\n"));
    }
}

#[test]
fn every_tab_draws_at_every_size() {
    let mut rig = Rig::new("voltage");
    for (w, h) in [(40, 10), (60, 12), (64, 16), (79, 20), (80, 24), (100, 30), (132, 43), (220, 70)] {
        for tab in TABS {
            rig.app.tab = tab;
            for pane in 0..tab.panes() {
                rig.app.pane[tab.index()] = pane;
                let lines = rig.screen(w, h);
                assert_eq!(lines.len(), h as usize);
                assert!(lines.iter().all(|l| l.chars().count() == w as usize));
            }
        }
        for overlay in [Overlay::Help { scroll: 0 }, Overlay::Menu { sel: 2 }] {
            rig.app.overlay = Some(overlay);
            rig.screen(w, h);
        }
        rig.app.overlay = None;
    }
    rig.app.tab = Tab::Bass1;
    let lines = rig.screen(80, 24).join("\n");
    for text in [
        "SYRA",
        "▶ Play",
        "1 Bass 1",
        "6 Sampler",
        "0 Sg",
        "Preset   ‹ Scream ›",
        "Cutoff",
        "Pattern A1",
        "16 steps",
        "Slide",
        "? keys",
    ] {
        assert!(lines.contains(text), "{text:?} is missing:\n{lines}");
    }
}

#[test]
fn a_note_is_placed_moved_and_taken_back() {
    let mut rig = Rig::new("voltage");
    let before = rig.app.song.clone();
    // The cursor starts on the top row (the high C) of the first step.
    rig.key(KeyCode::Enter);
    let Pattern::Notes { steps, .. } = rig.app.song.pattern(T_BASS1).clone() else { panic!() };
    assert!(steps[0].gate && steps[0].note == 12);
    assert!(rig.app.dirty);
    // Minus moves the note down a semitone, and the cursor with it.
    rig.keys("--");
    let Pattern::Notes { steps, .. } = rig.app.song.pattern(T_BASS1).clone() else { panic!() };
    assert_eq!(steps[0].note, 10);
    assert_eq!(rig.app.cur[0], (2, 0));
    rig.keys("as");
    let Pattern::Notes { steps, .. } = rig.app.song.pattern(T_BASS1).clone() else { panic!() };
    assert!(steps[0].slide && !steps[0].accent, "the step had an accent, a took it away");
    for _ in 0..5 {
        rig.key(KeyCode::Char('z'));
    }
    assert_eq!(rig.app.song, before);
    rig.keys("ZZZZZ");
    let Pattern::Notes { steps, .. } = rig.app.song.pattern(T_BASS1).clone() else { panic!() };
    assert!(steps[0].slide && steps[0].note == 10);
}

#[test]
fn playing_makes_sound_and_moves_the_playhead() {
    let mut rig = Rig::new("voltage");
    assert_eq!(rig.play(0.2), 0.0);
    rig.key(KeyCode::Char(' '));
    let peak = rig.play(1.0);
    assert!(rig.app.transport.playing);
    assert!(peak > 0.05, "{peak}");
    // A second at 140 bpm is nine sixteenths and a bit.
    assert_eq!(rig.app.transport.step, 9);
    assert_eq!(rig.app.playhead(T_BASS1), Some(9));
    assert!(rig.app.meters[CHANNELS] > 0.01);
    assert!(rig.screen(80, 24).join("\n").contains("■ Stop"));
    rig.key(KeyCode::Char(' '));
    rig.play(0.1);
    assert!(!rig.app.transport.playing);
    assert_eq!(rig.app.playhead(T_BASS1), None);
}

#[test]
fn a_pattern_chosen_while_playing_starts_at_the_end_of_the_one_playing() {
    let mut rig = Rig::new("voltage");
    rig.key(KeyCode::Char(' '));
    rig.play(0.3);
    rig.key(KeyCode::Char('.'));
    assert_eq!(rig.app.song.selected[T_BASS1], 1);
    rig.play(0.2);
    assert_eq!(rig.app.transport.active[T_BASS1], 0);
    assert!(rig.screen(80, 24).join("\n").contains("next: A2"));
    rig.play(1.6);
    assert_eq!(rig.app.transport.active[T_BASS1], 1);
}

#[test]
fn mute_waits_for_the_bar_while_the_music_plays() {
    let mut rig = Rig::new("voltage");
    let mute = data().param("bass1.mute");
    rig.key(KeyCode::Char('9'));
    assert_eq!(rig.app.tab, Tab::Mixer);
    // Stopped, it switches at once.
    rig.keys("m");
    assert_eq!(rig.app.song.params[mute], 1.0);
    rig.keys("m");
    assert_eq!(rig.app.song.params[mute], 0.0);
    rig.key(KeyCode::Char(' '));
    rig.play(0.3);
    rig.keys("m");
    assert_eq!(rig.app.song.params[mute], 0.0);
    assert!(rig.app.switch_on(mute), "it reads as where it is going");
    rig.play(0.5);
    assert_eq!(rig.app.song.params[mute], 0.0);
    // A bar at 140 bpm is 1.71 seconds.
    rig.play(1.2);
    assert_eq!(rig.app.song.params[mute], 1.0);
    assert!(rig.app.queued.is_empty());
    // The capital switches at once.
    rig.keys("M");
    assert_eq!(rig.app.song.params[mute], 0.0);
    // Flipped twice before the bar ends, nothing happens.
    rig.keys("mm");
    assert!(rig.app.queued.is_empty());
    rig.play(2.0);
    assert_eq!(rig.app.song.params[mute], 0.0);
    // Stopping lets what was waiting happen.
    rig.keys("s");
    rig.key(KeyCode::Char(' '));
    rig.play(0.1);
    assert_eq!(rig.app.song.params[data().param("bass1.solo")], 1.0);
}

#[test]
fn a_muted_channel_is_silent() {
    let mut rig = Rig::new("voltage");
    rig.key(KeyCode::Char('9'));
    for _ in 0..5 {
        rig.keys("m");
        rig.key(KeyCode::Down);
    }
    for d in ["bass1", "bass2", "drumA", "drumB", "chord"] {
        assert_eq!(rig.app.song.params[data().param(&format!("{d}.mute"))], 1.0, "{d}");
    }
    // The faders glide shut: a moment for that, as the running audio output gives them.
    rig.play(0.2);
    rig.key(KeyCode::Char(' '));
    let peak = rig.play(1.0);
    assert!(rig.app.transport.playing);
    assert!(peak < 0.001, "{peak} {:?}", rig.app.meters);
}

#[test]
fn controls_are_turned_from_the_list() {
    let mut rig = Rig::new("voltage");
    let cutoff = data().param("bass1.cutoff");
    rig.key(KeyCode::Tab);
    assert_eq!(rig.app.pane[0], 0);
    // Preset, Wave, Tune, Cutoff.
    for _ in 0..3 {
        rig.key(KeyCode::Down);
    }
    assert_eq!(rig.app.song.params[cutoff], 0.58);
    rig.key(KeyCode::Right);
    rig.key(KeyCode::Right);
    assert_eq!(rig.app.song.params[cutoff], 0.6);
    rig.keys("_");
    assert_eq!(rig.app.song.params[cutoff], 0.5);
    // One step back takes all of the turning back.
    rig.key(KeyCode::Char('z'));
    assert_eq!(rig.app.song.params[cutoff], 0.58);
    rig.key(KeyCode::Backspace);
    assert_eq!(rig.app.song.params[cutoff], 0.4);
    // The preset, at the top, with the arrows.
    for _ in 0..3 {
        rig.key(KeyCode::Up);
    }
    let was = rig.app.preset(0);
    rig.key(KeyCode::Right);
    assert_ne!(rig.app.preset(0), was);
    assert!(rig.app.preset(0).is_some());
    // The automation mark, and u to take the automation away.
    for _ in 0..3 {
        rig.key(KeyCode::Down);
    }
    assert!(rig.app.song.is_automated(cutoff));
    rig.keys("u");
    assert!(!rig.app.song.is_automated(cutoff));
}

#[test]
fn drums_are_hit_and_accented() {
    let mut rig = Rig::new("voltage");
    rig.key(KeyCode::Char('3'));
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Right);
    rig.keys("x");
    let hit = |rig: &Rig| match rig.app.song.pattern(T_DRUMA) {
        Pattern::Drums { rows, .. } => rows[1][1],
        _ => panic!(),
    };
    assert_eq!(hit(&rig), 1);
    rig.keys("a");
    assert_eq!(hit(&rig), 2);
    rig.keys("x");
    assert_eq!(hit(&rig), 0);
    // The voice under the cursor is the one whose knobs the list shows.
    assert!(rig.screen(80, 24).join("\n").contains("Voice    ‹ Snare ›"));
    rig.keys("]"); // already 16 steps: nothing
    rig.keys("[[");
    assert_eq!(rig.app.song.pattern(T_DRUMA).length(), 14);
    rig.keys("X");
    assert!(rig.app.song.pattern(T_DRUMA).is_silent());
    rig.keys("r");
    assert!(!rig.app.song.pattern(T_DRUMA).is_silent());
    assert_eq!(rig.app.song.pattern(T_DRUMA).length(), 14);
    rig.keys("c.v");
    assert_eq!(rig.app.song.selected[T_DRUMA], 3);
    assert_eq!(rig.app.song.patterns[T_DRUMA][3], rig.app.song.patterns[T_DRUMA][2]);
}

#[test]
fn a_drum_hit_is_rolled_and_given_a_chance() {
    let mut rig = Rig::new("voltage");
    rig.key(KeyCode::Char('3'));
    rig.keys("X"); // an empty pattern
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Right);
    let at = |rig: &Rig, col: usize| match rig.app.song.pattern(T_DRUMA) {
        Pattern::Drums { rows, rolls, chance, .. } => (rows[1][col], rolls[1][col], chance[1][col]),
        _ => panic!(),
    };
    // Where there is no hit there is nothing to roll.
    rig.keys("*%");
    assert_eq!(at(&rig, 1), (0, 1, 100));
    assert!(!rig.app.song.to_json().contains("rolls"));
    // A hit steps through its rolls and its chances, and comes round.
    rig.keys("x*");
    assert_eq!(at(&rig, 1), (1, 2, 100));
    rig.keys("**");
    assert_eq!(at(&rig, 1), (1, 4, 100));
    rig.keys("*");
    assert_eq!(at(&rig, 1), (1, 1, 100));
    rig.keys("**%%");
    assert_eq!(at(&rig, 1), (1, 3, 50));
    rig.keys("%%");
    assert_eq!(at(&rig, 1), (1, 3, 100));
    rig.keys("%");
    assert_eq!(at(&rig, 1), (1, 3, 75));
    // An accent keeps them. The song file says them, and they are read back.
    rig.keys("a");
    assert_eq!(at(&rig, 1), (2, 3, 75));
    let json = rig.app.song.to_json();
    assert!(json.contains("\"rolls\":[[") && json.contains("\"chance\":[["));
    assert_eq!(Song::from_json(&json).unwrap(), rig.app.song);
    // The grid shows it: a lighter block that ends in the number.
    let drawn = rig.screen(100, 30).join("\n");
    assert!(drawn.contains("▓3"), "the rolled hit with a chance is not drawn as one:\n{drawn}");
    // They move with the hit when the pattern is shifted.
    rig.keys("}");
    assert_eq!((at(&rig, 1), at(&rig, 2)), ((0, 1, 100), (2, 3, 75)));
    rig.keys("{");
    assert_eq!(at(&rig, 1), (2, 3, 75));
    // Taking the hit away takes them along, and undoing that brings them back with it.
    rig.keys("x");
    assert_eq!(at(&rig, 1), (0, 1, 100));
    rig.keys("z");
    assert_eq!(at(&rig, 1), (2, 3, 75));
    rig.keys("x");
    assert_eq!(at(&rig, 1), (0, 1, 100));
    rig.keys("x");
    assert_eq!(at(&rig, 1), (1, 1, 100));
    assert!(!rig.app.song.to_json().contains("rolls") && !rig.app.song.to_json().contains("chance"));
    // A song from the app with rolls where no hit is, or out of range: put right on the way in.
    let mut odd: serde_json::Value = serde_json::from_str(&json).unwrap();
    let pattern = &mut odd["patterns"]["drumA"][rig.app.song.selected[T_DRUMA]];
    assert_eq!(pattern["rolls"][1][1], 3);
    pattern["rolls"][0][0] = 4.into();
    pattern["rolls"][1][1] = 9.into();
    let read = Song::from_json(&odd.to_string()).unwrap();
    match read.pattern(T_DRUMA) {
        Pattern::Drums { rolls, .. } => assert_eq!((rolls[0][0], rolls[1][1]), (1, 4)),
        _ => panic!(),
    }
}

#[test]
fn a_rolled_hit_sounds_more_than_once() {
    // An empty song with a closed hat on the first step: the sound of the first step, with the
    // hat as it is and with it rolled into four.
    let power = |keys: &str| {
        let audio = Audio::silent("test");
        let app = App::new(audio.host.clone(), false, "test".into(), Song::empty(), None);
        let mut rig = Rig { app, view: View::new(true), host: audio.host.clone() };
        rig.key(KeyCode::Char('3'));
        rig.key(KeyCode::PageDown);
        rig.keys(keys);
        rig.keys(" ");
        let (mut left, mut right) = (vec![0f32; 512], vec![0f32; 512]);
        let mut sum = 0f64;
        for _ in 0..9 {
            rig.host.render(&mut left, &mut right);
            sum += left.iter().map(|x| *x as f64 * *x as f64).sum::<f64>();
            rig.app.tick();
        }
        sum
    };
    let (none, once, rolled) = (power(""), power("x"), power("x***"));
    assert_eq!(none, 0.0, "an empty song is silent");
    assert!(once > 0.0, "no hat");
    assert!(rolled > once * 1.5, "rolled: {rolled}, once: {once}");
}

#[test]
fn the_arrangement_is_edited_bar_by_bar() {
    let mut rig = Rig::new("voltage");
    rig.key(KeyCode::Char('0'));
    assert_eq!(rig.app.song.arr.tracks[T_BASS1][0], -1);
    rig.keys("=");
    assert_eq!(rig.app.song.arr.tracks[T_BASS1][0], 0);
    rig.keys("==-");
    assert_eq!(rig.app.song.arr.tracks[T_BASS1][0], 1);
    rig.keys("x");
    assert_eq!(rig.app.song.arr.tracks[T_BASS1][0], -1);
    rig.keys("]]");
    assert_eq!(rig.app.song.arr.length, 42);
    rig.key(KeyCode::End);
    assert_eq!(rig.app.song_cur.1, 41);
    rig.keys("[[[");
    assert_eq!((rig.app.song.arr.length, rig.app.song_cur.1), (39, 38));
    // Copy bar 5, paste it over bars 1 and 2.
    rig.key(KeyCode::Home);
    for _ in 0..4 {
        rig.key(KeyCode::Right);
    }
    rig.keys("c");
    rig.key(KeyCode::Home);
    rig.keys("vv");
    for t in 0..6 {
        let cells = &rig.app.song.arr.tracks[t];
        assert_eq!((cells[0], cells[1]), (cells[4], cells[4]));
    }
    rig.keys("()l");
    let a = &rig.app.song.arr;
    assert_eq!((a.loop_on, a.loop_start, a.loop_end), (false, 2, 3));
    // e opens the pattern under the cursor in its editor.
    rig.key(KeyCode::Down);
    rig.keys("e");
    assert_eq!(rig.app.tab, Tab::Bass2);
    // The song is still one the web app takes.
    assert_eq!(Song::from_json(&rig.app.song.to_json()).unwrap(), rig.app.song);
}

#[test]
fn song_mode_plays_the_arrangement_and_goes_to_a_bar_at_the_bar_line() {
    let mut rig = Rig::new("voltage");
    rig.keys("0p");
    assert!(rig.app.transport.song_mode);
    rig.key(KeyCode::Char(' '));
    rig.play(0.5);
    assert!(rig.app.transport.playing && rig.app.transport.song_mode);
    assert_eq!(rig.app.transport.step / 16, 0);
    for _ in 0..8 {
        rig.key(KeyCode::Right);
    }
    rig.keys("b");
    assert_eq!(rig.app.transport.jump, Some(8));
    rig.play(0.5);
    assert_eq!(rig.app.transport.step / 16, 0, "it waits for the bar line");
    rig.play(1.0);
    assert_eq!(rig.app.transport.step / 16, 8);
    assert_eq!(rig.app.transport.jump, None);
    // The capital goes at once.
    rig.key(KeyCode::Home);
    rig.keys("B");
    rig.play(0.2);
    assert_eq!(rig.app.transport.step / 16, 0);
    // Stopped, b says where Play starts.
    rig.key(KeyCode::Char(' '));
    rig.play(0.1);
    rig.key(KeyCode::End);
    rig.keys("b");
    assert_eq!(rig.app.transport.start_bar, 39);
    rig.key(KeyCode::Char(' '));
    rig.play(0.3);
    assert_eq!(rig.app.transport.step / 16, 39);
    // The song ends, and playback with it.
    rig.play(2.0);
    assert!(!rig.app.transport.playing);
}

#[test]
fn a_song_is_saved_and_opened_again() {
    let mut rig = Rig::new("blue-hour");
    let dir = std::env::temp_dir().join(format!("syra-tui-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("song.syra");
    rig.key(KeyCode::Enter);
    assert!(rig.app.dirty);
    // Ctrl+S asks for a name the first time.
    input::key(&mut rig.app, &rig.view, KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL));
    let Some(Overlay::Prompt { text, .. }) = rig.app.overlay.clone() else { panic!() };
    assert_eq!(text, "Blue-Hour-demo.syra");
    for _ in 0..text.len() {
        rig.key(KeyCode::Backspace);
    }
    rig.keys(&path.display().to_string());
    rig.key(KeyCode::Enter);
    assert!(!rig.app.dirty, "{:?}", rig.app.status);
    let saved = rig.app.song.clone();
    assert_eq!(Song::from_file(&std::fs::read(&path).unwrap()).unwrap(), saved);
    // A new song, then the file again.
    rig.keys("f");
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.song, Song::empty());
    rig.app.open(&path.display().to_string());
    assert_eq!(rig.app.song, saved);
    assert_eq!(rig.app.path.as_ref(), Some(&path));
    rig.app.open(&dir.join("nothing.json").display().to_string());
    assert!(rig.app.status.as_ref().unwrap().1, "a file that is not there is an error");
    assert_eq!(rig.app.song, saved);

    // And as sound: a bar of it, as a WAV file.
    rig.app.edit(Tag::Once, |s| s.set_length(1));
    rig.keys("p");
    let wav = dir.join("song.wav");
    rig.app.export(&wav.display().to_string());
    rig.app.finish_export();
    let bytes = std::fs::read(&wav).unwrap();
    assert_eq!(&bytes[..4], b"RIFF");
    assert!(bytes.len() > 44 + 4 * 44_100 * 2);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn changes_are_asked_about_before_they_are_lost() {
    let mut rig = Rig::new("voltage");
    rig.keys("q");
    assert!(rig.app.quit, "nothing to lose: it just quits");
    let mut rig = Rig::new("voltage");
    rig.key(KeyCode::Enter);
    rig.keys("q");
    assert!(matches!(rig.app.overlay, Some(Overlay::Confirm { .. })));
    rig.key(KeyCode::Esc);
    assert!(!rig.app.quit && rig.app.overlay.is_none());
    // A demo from the File menu: asked about too, then loaded.
    rig.keys("f");
    for _ in 0..7 {
        rig.key(KeyCode::Down);
    }
    rig.key(KeyCode::Enter);
    assert!(matches!(rig.app.overlay, Some(Overlay::Confirm { .. })));
    rig.keys("d");
    assert!(rig.app.song.name.starts_with("Blue Hour"), "{}", rig.app.song.name);
    assert!(!rig.app.dirty);
    rig.keys("q");
    assert!(rig.app.quit);
}

#[test]
fn clicks_land_on_what_is_drawn() {
    let mut rig = Rig::new("voltage");
    let (x, y) = rig.find(80, 24, "5 Chords");
    rig.click(x + 3, y);
    assert_eq!(rig.app.tab, Tab::Chords);
    let (x, y) = rig.find(80, 24, "1 Bass 1");
    rig.click(x, y);
    assert_eq!(rig.app.tab, Tab::Bass1);
    // The step grid: the row of the note A, the second step.
    let (x, y) = rig.find(80, 24, "││A  ");
    rig.click(x + 2 + 6 + 2, y);
    let Pattern::Notes { steps, .. } = rig.app.song.pattern(T_BASS1).clone() else { panic!() };
    assert!(steps[1].gate && steps[1].note == 9);
    assert_eq!(rig.app.cur[0], (3, 1));
    // The pattern's number.
    let (x, y) = rig.find(80, 24, "1 2 3 4 5 6 7 8");
    rig.click(x + 4, y);
    assert_eq!(rig.app.song.selected[T_BASS1], 2);
    // A knob's bar: its far end is all the way up.
    let (x, y) = rig.find(80, 24, "Reso");
    rig.screen(80, 24);
    rig.click(x + 9 + 16, y);
    assert_eq!(rig.app.song.params[data().param("bass1.reso")], 1.0);
    // A switch, and Play.
    let (x, y) = rig.find(80, 24, "Mute     ○ Off");
    rig.click(x + 10, y);
    assert_eq!(rig.app.song.params[data().param("bass1.mute")], 1.0);
    let (x, y) = rig.find(80, 24, "▶ Play");
    rig.click(x, y);
    rig.play(0.2);
    assert!(rig.app.transport.playing);
    // The wheel turns the control under it.
    let (x, y) = rig.find(80, 24, "Accent");
    let wheel = MouseEvent { kind: MouseEventKind::ScrollUp, column: x + 12, row: y, modifiers: KeyModifiers::NONE };
    input::mouse(&mut rig.app, &rig.view, wheel);
    assert_eq!(rig.app.song.params[data().param("bass1.accent")], 0.86);
}

#[test]
fn a_drag_turns_the_bar_that_was_pressed_and_no_other() {
    let mut rig = Rig::new("voltage");
    let d = data();
    let (reso, env) = (d.param("bass1.reso"), d.param("bass1.envmod"));
    let before = rig.app.song.params.clone();
    // The bar of Reso, with Env Mod on the line under it.
    let (x, y) = rig.find(80, 24, "Reso");
    assert_eq!(rig.find(80, 24, "Env Mod").1, y + 1);
    let (bar, last) = (x + 9, x + 9 + 16);
    rig.click(bar + 4, y);
    assert_eq!(rig.app.song.params[reso], 0.25);
    // Down over the other controls, and back up over the ones above: still Reso.
    for (dx, dy, v) in [(8, 1, 0.5), (12, 3, 0.75), (8, -2, 0.5)] {
        rig.drag(bar + dx, (y as i32 + dy) as u16);
        assert_eq!(rig.app.song.params[reso], v);
    }
    // Past the ends of the bar it stays at the end, and off the pane altogether.
    rig.drag(last + 9, y + 2);
    assert_eq!(rig.app.song.params[reso], 1.0);
    rig.drag(0, y + 5);
    assert_eq!(rig.app.song.params[reso], 0.0);
    rig.drag(60, y);
    assert_eq!(rig.app.song.params[reso], 1.0);
    let mut after = rig.app.song.params.clone();
    after[reso] = before[reso];
    assert_eq!(after, before, "only Reso was turned");
    let line = rig.app.items(Tab::Bass1, 0).iter().position(|i| *i == Item::Param(reso));
    assert_eq!(Some(rig.app.sel[0][0]), line, "and its line is the chosen one");
    // Let go, and a drag turns nothing.
    rig.release(60, y);
    rig.drag(bar + 4, y);
    rig.drag(bar + 4, y + 1);
    assert_eq!(rig.app.song.params[reso], 1.0);
    assert_eq!(rig.app.song.params[env], before[env]);
    // A press beside a bar chooses the line; dragging from there into the bars turns nothing.
    rig.click(x, y + 1);
    rig.drag(bar + 4, y + 1);
    rig.drag(bar + 4, y);
    assert_eq!((rig.app.song.params[reso], rig.app.song.params[env]), (1.0, before[env]));
    // A drag that starts on a tab, or anywhere that is not a bar, turns nothing either.
    let (tx, ty) = rig.find(80, 24, "1 Bass 1");
    rig.click(tx, ty);
    rig.drag(bar + 4, y);
    assert_eq!(rig.app.song.params[reso], 1.0);

    // The mixer's bars are held the same way.
    rig.keys("9");
    let before = rig.app.song.params.clone();
    rig.screen(80, 24);
    let level = rig.view.hits.iter().find_map(|(r, h)| match h {
        Hit::Mix { row: 0, col: 0, bar: Some(bar) } => Some((*r, *bar)),
        _ => None,
    });
    let (r, (bx, bw)) = level.unwrap();
    rig.click(bx, r.y);
    assert_eq!(rig.app.song.params[d.param("bass1.level")], 0.0);
    // Over the level of Bass 2, then over the pans further down.
    rig.drag(bx + bw - 1, r.y + 3);
    rig.drag(bx + bw + 4, r.y + 9);
    let mut after = rig.app.song.params.clone();
    assert_eq!(after[d.param("bass1.level")], 1.0);
    after[d.param("bass1.level")] = before[d.param("bass1.level")];
    assert_eq!(after, before, "only the level of Bass 1 was turned");
}

#[test]
fn the_top_bar_turns_the_tempo_and_the_shuffle() {
    let mut rig = Rig::new("voltage");
    let up = MouseEventKind::ScrollUp;
    let down = MouseEventKind::ScrollDown;
    // The shuffle is there at 0, to be turned.
    let (sx, y) = rig.find(80, 24, "shuffle 0%");
    let (tx, _) = rig.find(80, 24, "140 bpm");
    assert_eq!(y, 0);
    rig.mouse(up, sx + 3, y);
    rig.mouse(up, sx + 3, y);
    assert_eq!(rig.app.song.shuffle, 0.02);
    rig.mouse(down, sx, y);
    rig.mouse(down, sx, y);
    rig.mouse(down, sx, y);
    assert_eq!(rig.app.song.shuffle, 0.0);
    rig.mouse(up, tx, y);
    rig.mouse(up, tx + 6, y);
    assert_eq!(rig.app.song.tempo, 142.0);
    rig.mouse(down, tx + 1, y);
    assert_eq!(rig.app.song.tempo, 141.0);
    assert!(rig.screen(80, 24)[0].contains("141 bpm  shuffle 0%"));
    // Between the two, and on the position, the wheel turns nothing.
    rig.mouse(up, tx - 2, y);
    rig.mouse(up, tx + 8, y);
    assert_eq!((rig.app.song.tempo, rig.app.song.shuffle), (141.0, 0.0));
    // A drag goes by how far the pointer is from the press: right and up are more, left and
    // down less, a cell for 1% or 1 bpm. The pointer can be anywhere on the way.
    rig.click(sx + 2, y);
    rig.drag(sx + 12, y);
    assert_eq!(rig.app.song.shuffle, 0.1);
    rig.drag(sx + 12, y + 4);
    assert_eq!(rig.app.song.shuffle, 0.06);
    rig.drag(sx - 40, y + 9);
    assert_eq!(rig.app.song.shuffle, 0.0, "not under 0");
    rig.drag(sx + 9, y);
    rig.release(sx + 9, y);
    assert_eq!(rig.app.song.shuffle, 0.07);
    assert!(rig.app.overlay.is_none() && rig.app.grab.is_none());
    // The next drag starts from where the last one left it.
    let (sx, _) = rig.find(80, 24, "shuffle 7%");
    rig.click(sx, y);
    rig.drag(sx + 5, y);
    rig.release(sx + 5, y);
    assert_eq!(rig.app.song.shuffle, 0.12);
    rig.click(tx, y);
    rig.drag(tx - 20, y + 1);
    assert_eq!(rig.app.song.tempo, 120.0);
    rig.drag(tx + 3, y);
    assert_eq!(rig.app.song.tempo, 144.0);
    // Back where it was pressed and let go there: it was a drag all the same, not a click.
    rig.drag(tx, y);
    rig.release(tx, y);
    assert_eq!(rig.app.song.tempo, 141.0);
    assert!(rig.app.overlay.is_none());
    // A drag from the top bar turns no control it passes over.
    let params = rig.app.song.params.clone();
    let (rx, ry) = rig.find(80, 24, "Reso");
    rig.click(sx, y);
    rig.drag(rx + 12, ry);
    rig.release(rx + 12, ry);
    assert_eq!(rig.app.song.params, params);
    rig.keys("z");
    // A click on the tempo asks for one, like t.
    rig.click(tx + 4, y);
    assert!(rig.app.overlay.is_none(), "not before the button is let go: it may be a drag");
    rig.release(tx + 4, y);
    assert!(matches!(rig.app.overlay, Some(Overlay::Prompt { kind: PromptKind::Tempo, .. })));
    for _ in 0..3 {
        rig.key(KeyCode::Backspace);
    }
    rig.keys("128");
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.song.tempo, 128.0);
    // And a click on the shuffle for the shuffle: a number of percent.
    rig.click(sx + 1, y);
    rig.release(sx + 1, y);
    assert!(matches!(rig.app.overlay, Some(Overlay::Prompt { kind: PromptKind::Shuffle, .. })));
    assert!(rig.screen(80, 24).join("\n").contains("Shuffle (0 to 100 %)"));
    for _ in 0..3 {
        rig.key(KeyCode::Backspace);
    }
    rig.keys("42%");
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.song.shuffle, 0.42);
    assert!(rig.screen(80, 24)[0].contains("128 bpm  shuffle 42%"));
    for (typed, shuffle, complaint) in [("250", 1.0, false), ("lots", 1.0, true), ("0", 0.0, false)] {
        rig.click(sx + 1, y);
        rig.release(sx + 1, y);
        for _ in 0..3 {
            rig.key(KeyCode::Backspace);
        }
        rig.keys(typed);
        rig.key(KeyCode::Enter);
        assert_eq!(rig.app.song.shuffle, shuffle, "{typed}");
        assert_eq!(rig.app.status.as_ref().is_some_and(|s| s.1), complaint, "{typed}");
    }
    // A song with a tempo track, playing: the bar shows the tempo at the playhead, and the
    // wheel leaves the tempo the song starts at alone.
    rig.app.edit(Tag::Once, |s| s.tempo_map = vec![(0.0, 128.0), (64.0, 150.0)]);
    rig.keys("p ");
    rig.play(0.2);
    assert!(rig.app.transport.playing && rig.app.transport.song_mode);
    let (tx, _) = rig.find(80, 24, " bpm");
    rig.mouse(up, tx + 1, 0);
    assert_eq!(rig.app.song.tempo, 128.0);
    assert!(!rig.app.status.as_ref().unwrap().1);
    rig.click(tx + 1, 0);
    rig.drag(tx + 9, 0);
    rig.release(tx + 9, 0);
    assert_eq!(rig.app.song.tempo, 128.0);
    rig.keys(" ");
    rig.play(0.1);
    let (tx, _) = rig.find(80, 24, "128 bpm");
    rig.mouse(up, tx, 0);
    assert_eq!(rig.app.song.tempo, 129.0);
}

#[test]
fn a_long_name_is_cut_and_keeps_its_star() {
    let mut rig = Rig::new("voltage");
    assert!(rig.screen(100, 24)[0].ends_with("Voltage (demo) "));
    let line = rig.screen(80, 24)[0].clone();
    assert!(line.ends_with("  Voltag… "), "{line:?}");
    rig.keys("=");
    assert!(rig.app.dirty);
    let line = rig.screen(80, 24)[0].clone();
    assert!(line.ends_with("  Volt… * "), "{line:?}");
    assert!(rig.screen(100, 24)[0].ends_with("Voltage (demo) * "));
}

#[test]
fn the_tempo_is_typed() {
    let mut rig = Rig::new("voltage");
    rig.keys("t");
    for _ in 0..3 {
        rig.key(KeyCode::Backspace);
    }
    rig.keys("128.5");
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.song.tempo, 128.5);
    assert!(rig.screen(80, 24)[0].contains("128.5 bpm"));
    rig.keys("t");
    for _ in 0..5 {
        rig.key(KeyCode::Backspace);
    }
    rig.keys("999");
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.song.tempo, 250.0, "too fast: the fastest tempo is taken");
    rig.keys("t");
    for _ in 0..3 {
        rig.key(KeyCode::Backspace);
    }
    rig.keys("fast");
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.song.tempo, 250.0);
    assert!(rig.app.status.as_ref().unwrap().1);
}

#[test]
fn the_scopes_draw_what_plays() {
    let mut rig = Rig::new("voltage");
    let d = data();
    let braille = |lines: &[String]| -> Vec<char> {
        lines.iter().flat_map(|l| l.chars()).filter(|c| ('\u{2800}'..='\u{28ff}').contains(c)).collect()
    };
    // w opens the view in place of the tabs. Nothing plays: seven boxes, a flat line in each.
    rig.keys("w");
    assert!(rig.app.scope_view && !rig.app.scope_spectrum);
    let lines = rig.screen(80, 24);
    for name in ["1 Bass 1", "2 Bass 2", "3 Drum A", "4 Drum B", "5 Chords", "6 Sampler", "M Master"] {
        assert!(lines.iter().any(|l| l.contains(name)), "{name}");
    }
    assert!(lines[0].contains("SYRA") && !lines.join("\n").contains("0 Sg"));
    let dots = braille(&lines);
    // Two rows of boxes: four in the first, as wide as the screen less the five lines of the
    // grid; three in the second, where the master's is as wide as two and the line between them.
    assert_eq!(dots.len(), 75 + 76);
    // A flat line is one row of dots: which of a cell's four depends on the height of the box.
    let flat = |c: &char| "⠉⠒⠤⣀".contains(*c);
    assert!(dots.iter().all(flat), "{}", lines.join("\n"));

    // Playing, with Bass 2 muted: Bass 1 is a wave, the master too, Bass 2 stays flat.
    rig.app.toggle(d.param("bass2.mute"), true);
    rig.keys(" ");
    rig.play(1.0);
    let trace = |rig: &Rig, c: usize| {
        let mut trace = [0f32; 64];
        rig.app.scopes.trace(c, 48_000.0, &mut trace);
        trace.iter().fold(0f32, |m, v| m.max(v.abs()))
    };
    assert!(trace(&rig, 0) > 0.05, "{}", trace(&rig, 0));
    assert!(trace(&rig, CHANNELS) > 0.05, "{}", trace(&rig, CHANNELS));
    assert_eq!(trace(&rig, 1), 0.0);
    let lines = rig.screen(80, 24);
    assert!(!braille(&lines).iter().all(flat), "{}", lines.join("\n"));
    assert!(!lines.join("\n").contains('█'));

    // Tab: the spectra. A bass line is low notes: its low bands are the high bars.
    rig.key(KeyCode::Tab);
    rig.play(0.5);
    assert!(rig.app.scope_spectrum);
    let bands = &rig.app.scopes.bands;
    let top = |from: usize, to: usize| bands[0][from..to].iter().fold(0f32, |m, v| m.max(*v));
    assert!(top(0, 40) > 0.3 && top(0, 40) > top(80, 96) + 0.2, "{} {}", top(0, 40), top(80, 96));
    assert!(bands[1].iter().all(|v| *v == 0.0), "Bass 2 is muted");
    let lines = rig.screen(80, 24);
    assert!(braille(&lines).is_empty() && lines.join("\n").contains('█'), "{}", lines.join("\n"));
    // The view draws at every size, both ways.
    for (w, h) in [(60, 12), (64, 16), (79, 20), (80, 24), (100, 30), (132, 43), (220, 70), (400, 30)] {
        for _ in 0..2 {
            rig.key(KeyCode::Tab);
            let lines = rig.screen(w, h);
            assert_eq!(lines.len(), h as usize);
            assert!(lines.iter().all(|l| l.chars().count() == w as usize));
        }
    }

    // The tabs are not on the screen, and their keys do nothing: Enter would put a note.
    let song = rig.app.song.clone();
    rig.key(KeyCode::Enter);
    rig.keys("x-=rX,.");
    assert!(rig.app.song == song);
    // What works everywhere still does.
    rig.keys(" ");
    rig.play(0.1);
    assert!(!rig.app.transport.playing);
    // Esc leaves, w comes back; the key of a tab goes to it.
    rig.key(KeyCode::Esc);
    assert!(!rig.app.scope_view && rig.screen(80, 24).join("\n").contains("0 Sg"));
    rig.keys("w");
    assert!(rig.app.scope_view && rig.app.scope_spectrum, "as it was left");
    rig.keys("0");
    assert!(!rig.app.scope_view);
    rig.keys("03");
    assert!(!rig.app.scope_view && rig.app.tab == Tab::DrumA);
}

/// A folder of this test's own, with a WAV file of a tone in it.
fn sample_folder(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("syra-tui-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let frames: Vec<f32> =
        (0..11_025).map(|i| (0.8 * (i as f64 * 2.0 * std::f64::consts::PI * 220.0 / 22_050.0).cos()) as f32).collect();
    let wav = dir.join("My Tone.wav");
    std::fs::write(&wav, crate::samples::tests::wav(&frames, 22_050)).unwrap();
    (dir, wav)
}

#[test]
fn the_sampler_plays_a_recording_from_a_file() {
    let mut rig = Rig::new("voltage");
    let (dir, wav) = sample_folder("sampler");
    // Tab 6, in the grid: eight pads, none with a sample.
    rig.keys("6");
    assert_eq!(rig.app.tab, Tab::Sampler);
    let lines = rig.screen(100, 30).join("\n");
    for text in ["6 Sampler", "Pad 1", "Pad 8", "Sample", "none", "Tune", "Decay", "Accent"] {
        assert!(lines.contains(text), "{text:?} is missing:\n{lines}");
    }
    // Where a hit starts is the In mark's to say: there is no Start knob.
    assert!(!lines.contains("Start"), "no Start knob:\n{lines}");
    assert!(!lines.contains("Preset"), "the sampler has no presets");
    // A hit on a pad without a sample is silence.
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Enter);
    assert_eq!(rig.play(0.3), 0.0);

    // l asks for a file for the pad under the cursor. It is heard at once.
    rig.keys("l");
    assert!(matches!(rig.app.overlay, Some(Overlay::Prompt { kind: PromptKind::Sample(2), .. })));
    rig.keys(&wav.display().to_string().replace(' ', "\\ "));
    rig.key(KeyCode::Enter);
    assert!(rig.app.overlay.is_none());
    assert_eq!(rig.app.status.as_ref().map(|s| (s.0.as_str(), s.1)), Some(("Pad 3: My Tone (0.50 s)", false)));
    let sample = rig.app.song.samples[2].clone().unwrap();
    assert_eq!((sample.name.as_str(), sample.rate, sample.frames), ("My Tone", 26_040, 13_020));
    assert_eq!(sample.id, crate::samples::sample_id(sample.rate, sample.audio.as_ref().unwrap()));
    assert!(rig.play(0.3) > 0.1, "the pad is heard when its sample is loaded");
    rig.play(1.0);
    let lines = rig.screen(100, 30).join("\n");
    assert!(lines.contains("3 My Tone") && lines.contains("0.50 s"), "{lines}");
    // Undo takes the sample off the pad again; redo puts it back.
    let with = rig.app.song.clone();
    rig.keys("z");
    assert!(rig.app.song.samples[2].is_none());
    rig.keys("Z");
    assert!(rig.app.song == with);

    // Its hits play it; its knobs are the pad's.
    for kit in ["drumA", "drumB", "bass1", "bass2", "chord"] {
        rig.app.toggle(data().param(&format!("{kit}.mute")), true);
    }
    rig.keys(" ");
    let loud = rig.play(0.3);
    assert!(loud > 0.1, "{loud}");
    assert!(rig.app.meters[5] > 0.01, "the sampler's meter moves");
    rig.play(0.7);
    rig.keys(" ");
    rig.play(1.0);
    assert_eq!(rig.app.items(Tab::Sampler, 0)[11], Item::Param(data().param("sampler.p3.level")));
    rig.app.set_param(data().param("sampler.p3.level"), 0.0);
    rig.play(0.2);
    rig.keys(" ");
    assert!(rig.play(0.5) < loud / 50.0, "the pad's level turned down");
    rig.keys(" ");
    rig.app.set_param(data().param("sampler.p3.level"), 0.8);

    // Backspace on the Sample line clears the pad.
    let with = rig.app.song.clone();
    rig.key(KeyCode::Tab);
    rig.key(KeyCode::Down);
    assert_eq!(rig.app.selected_item(0), Some(Item::Sample));
    rig.key(KeyCode::Backspace);
    assert!(rig.app.song.samples[2].is_none());
    rig.play(2.0);
    rig.keys(" ");
    assert!(rig.play(0.5) < 0.001, "the engine has taken the recording off the pad too");
    rig.keys(" ");
    rig.play(0.2);
    rig.keys("z");
    assert!(rig.app.song == with);
    rig.keys(" ");
    assert!(rig.play(0.5) > 0.1, "and has it back");
    rig.keys(" ");
    rig.play(0.2);
    // Enter there asks for a file, as l does in the grid.
    rig.key(KeyCode::Enter);
    assert!(matches!(rig.app.overlay, Some(Overlay::Prompt { kind: PromptKind::Sample(2), .. })));
    rig.key(KeyCode::Esc);
    rig.key(KeyCode::Tab);

    // What is no audio file changes nothing and says why.
    rig.app.load_sample(0, &dir.join("nothing.wav").display().to_string());
    assert!(rig.app.status.as_ref().unwrap().1);
    std::fs::write(dir.join("notes.wav"), "hello").unwrap();
    rig.app.load_sample(0, &dir.join("notes.wav").display().to_string());
    assert!(rig.app.status.as_ref().unwrap().0.contains("not a WAV file"));
    std::fs::write(dir.join("quiet.wav"), crate::samples::tests::wav(&[0.0; 500], 22_050)).unwrap();
    rig.app.load_sample(0, &dir.join("quiet.wav").display().to_string());
    assert!(rig.app.status.as_ref().unwrap().0.contains("silent"));
    assert!(rig.app.song == with);

    // A drum pattern pasted on the sampler keeps the rows the sampler has, and the other way.
    rig.keys("3rc6");
    rig.key(KeyCode::Char('.'));
    rig.keys("v");
    let Pattern::Drums { rows, rolls, chance, .. } = rig.app.song.pattern(T_SAMPLER) else { panic!() };
    assert_eq!((rows.len(), rolls.len(), chance.len()), (8, 8, 8));
    rig.keys("rc3v");
    let Pattern::Drums { rows, .. } = rig.app.song.pattern(T_DRUMA) else { panic!() };
    assert_eq!(rows.len(), 11);
    assert_eq!(Song::from_json(&rig.app.song.to_json()).unwrap().patterns, rig.app.song.patterns);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_hit_of_the_sampler_can_be_pitched() {
    let mut rig = Rig::new("voltage");
    let (dir, wav) = sample_folder("pitch");
    rig.app.load_sample(0, &wav.display().to_string());
    rig.keys("6");
    let pitch = |rig: &Rig| match rig.app.song.pattern(T_SAMPLER) {
        Pattern::Drums { pitch, .. } => pitch[0][0],
        _ => unreachable!(),
    };
    // No hit: nothing to pitch.
    rig.keys("=");
    assert_eq!(pitch(&rig), 0);
    assert!(rig.app.status.as_ref().unwrap().0.contains("No hit"));
    rig.key(KeyCode::Enter);
    rig.keys("===");
    assert_eq!(pitch(&rig), 3);
    assert_eq!(rig.app.status.as_ref().unwrap().0, "Played 3 semitones higher.");
    rig.keys("+");
    assert_eq!(pitch(&rig), 12, "no more than an octave");
    rig.keys("__-");
    assert_eq!(pitch(&rig), -12);
    rig.keys("+===");
    assert_eq!(pitch(&rig), 3);
    assert!(rig.screen(100, 40).join("\n").contains('↑'));
    // The song keeps it, as the web app writes it, and the engine is told.
    let json = rig.app.song.to_json();
    assert!(json.contains("\"pitch\":[[3,0,"), "{json}");
    assert_eq!(Song::from_json(&json).unwrap().pattern(T_SAMPLER), rig.app.song.pattern(T_SAMPLER));
    assert!(rig.app.song.engine_json(&Default::default()).contains("\"pitch\":[[3,0,"));
    // A drum kit has none: a pitch in a song for one is not read.
    let kit = json.replacen("\"rows\":[[", "\"pitch\":[[5],[5]],\"rows\":[[", 1);
    if let Pattern::Drums { pitch, .. } = Song::from_json(&kit).unwrap().pattern(T_DRUMA) {
        assert!(pitch.iter().flatten().all(|p| *p == 0));
    }
    // Taking the hit away takes its pitch with it.
    rig.key(KeyCode::Enter);
    assert_eq!(pitch(&rig), 0);
    // On a drum kit, minus and plus still make a hit softer and harder.
    rig.keys("3");
    rig.key(KeyCode::Enter);
    rig.keys("=");
    match rig.app.song.pattern(T_DRUMA) {
        Pattern::Drums { rows, pitch, .. } => assert_eq!((rows[0][0], pitch[0][0]), (2, 0)),
        _ => unreachable!(),
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn the_marks_reverse_fades_and_copy_of_a_pad() {
    let mut rig = Rig::new("voltage");
    let (dir, wav) = sample_folder("marks");
    rig.app.load_sample(0, &wav.display().to_string());
    let s = |rig: &Rig, pad: usize| rig.app.song.samples[pad].clone().unwrap();
    assert_eq!((s(&rig, 0).mark_in, s(&rig, 0).mark_out), (0, 13_020));
    // The lines under Fit, on the sampler's panel.
    rig.keys("6");
    rig.key(KeyCode::Tab);
    for _ in 0..3 {
        rig.key(KeyCode::Down);
    }
    assert_eq!(rig.app.selected_item(0), Some(Item::Play(Play::In)));
    // In: 10 ms a turn (260 frames at 26 kHz), 100 ms coarse; a run of turns is one undo step.
    rig.keys("==");
    rig.keys("+");
    assert_eq!(s(&rig, 0).mark_in, 520 + 2600);
    assert!(rig.screen(100, 40).join("\n").contains("0.120 s"));
    rig.keys("z");
    assert_eq!(s(&rig, 0).mark_in, 0);
    rig.keys("Z");
    // Out, the other way; it keeps two frames after In.
    rig.key(KeyCode::Down);
    rig.keys("-");
    assert_eq!(s(&rig, 0).mark_out, 13_020 - 260);
    for _ in 0..20 {
        rig.keys("_");
    }
    assert_eq!(s(&rig, 0).mark_out, 3120 + 2);
    rig.key(KeyCode::Backspace);
    assert_eq!(s(&rig, 0).mark_out, 13_020);
    // Move: In and Out together, as long as the part was; not past the end, and back to the start.
    rig.key(KeyCode::Down);
    assert_eq!(rig.app.selected_item(0), Some(Item::Play(Play::Move)));
    rig.keys("=");
    assert_eq!((s(&rig, 0).mark_in, s(&rig, 0).mark_out), (3120, 13_020));
    rig.keys("-");
    assert_eq!((s(&rig, 0).mark_in, s(&rig, 0).mark_out), (2860, 12_760));
    assert!(rig.screen(100, 40).join("\n").contains("0.110–0.490 s"));
    rig.key(KeyCode::Backspace);
    assert_eq!((s(&rig, 0).mark_in, s(&rig, 0).mark_out), (0, 9900));
    rig.keys("zz");
    assert_eq!((s(&rig, 0).mark_in, s(&rig, 0).mark_out), (3120, 13_020));
    // Reverse, and the fades (a millisecond is 26 frames).
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Enter);
    assert!(s(&rig, 0).reverse);
    rig.key(KeyCode::Down);
    rig.keys("=+");
    assert_eq!(s(&rig, 0).fade_in, 26 + 260);
    rig.key(KeyCode::Down);
    rig.keys("=");
    assert_eq!(s(&rig, 0).fade_out, 26);
    let screen = rig.screen(100, 40).join("\n");
    assert!(screen.contains("11 ms") && screen.contains("1 ms"), "{screen}");

    // The song says it as the web app does, and the engine is told.
    let json = rig.app.song.to_json();
    assert!(json.contains("\"frames\":13020,\"in\":3120,\"reverse\":true,\"fadeIn\":286,\"fadeOut\":26}"), "{json}");
    assert_eq!(
        Song::from_json(&json).unwrap().samples[0].as_ref().map(|x| x.play_json()),
        Some(s(&rig, 0).play_json())
    );
    assert!(rig.app.song.engine_json(&Default::default()).contains("\"in\":3120,\"reverse\":true"));
    // A song from elsewhere with marks that make no sense: brought inside the recording.
    let odd = json.replace("\"in\":3120", "\"in\":13019,\"out\":99999").replace("\"fadeIn\":286", "\"fadeIn\":20000");
    let read = Song::from_json(&odd).unwrap().samples[0].clone().unwrap();
    assert_eq!((read.mark_in, read.mark_out, read.fade_in, read.fade_out), (0, 13_020, 13_020, 0));

    // Played backwards: the end of the tone comes first, so it starts where the plain one ends.
    for kit in ["drumA", "drumB", "bass1", "bass2", "chord"] {
        rig.app.toggle(data().param(&format!("{kit}.mute")), true);
    }
    rig.key(KeyCode::Tab);
    rig.app.edit(Tag::Once, |song| {
        if let Pattern::Drums { rows, .. } = song.pattern_mut(T_SAMPLER) {
            rows.iter_mut().for_each(|r| r.fill(0));
            rows[0][0] = 1;
        }
    });
    rig.keys(" ");
    assert!(rig.play(0.3) > 0.05, "the reversed pad is heard");
    rig.keys(" ");
    rig.play(0.5);

    // Copy pad and Paste pad: the sample, how it plays it and its knobs, onto another pad.
    rig.key(KeyCode::Tab);
    rig.key(KeyCode::Down);
    assert_eq!(rig.app.selected_item(0), Some(Item::Play(Play::Copy)));
    rig.app.edit(Tag::Once, |song| song.set_param(data().param("sampler.p1.tune"), 0.8));
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.status.as_ref().unwrap().0, "Copied pad 1: My Tone");
    let copied = s(&rig, 0);
    rig.app.paste_pad(3);
    assert_eq!(s(&rig, 3), copied);
    assert_eq!(rig.app.param("sampler.p4.tune"), 0.8);
    assert_eq!(rig.app.pad_name(3), "4 My Tone");
    assert!(rig.app.song.to_json().contains("\"in\":3120,\"reverse\":true"));
    // One undo step takes it all back.
    rig.keys("z");
    assert!(rig.app.song.samples[3].is_none());
    assert_eq!(rig.app.param("sampler.p4.tune"), 0.5);
    // Enter on Paste pad puts it on the pad under the cursor.
    rig.key(KeyCode::Down);
    assert_eq!(rig.app.selected_item(0), Some(Item::Play(Play::Paste)));
    assert!(rig.screen(100, 40).join("\n").contains("Enter: My Tone"));
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.status.as_ref().unwrap().0, "Pasted My Tone on pad 1");
    // A pad without a sample is not copied.
    rig.app.copy_pad(6);
    assert_eq!(rig.app.pad_clip.as_ref().map(|c| c.0.name.as_str()), Some("My Tone"));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_sample_fitted_to_the_pattern_lasts_the_pattern() {
    let mut rig = Rig::new("voltage");
    let (dir, wav) = sample_folder("fit");
    rig.app.load_sample(0, &wav.display().to_string());
    rig.app.edit(Tag::Once, |s| {
        s.set_tempo(120.0);
        let p = s.pattern_mut(T_SAMPLER);
        p.set_length(16);
        if let Pattern::Drums { rows, .. } = p {
            rows.iter_mut().for_each(|r| r.fill(0));
            rows[0][0] = 1;
        }
    });
    for kit in ["drumA", "drumB", "bass1", "bass2", "chord"] {
        rig.app.toggle(data().param(&format!("{kit}.mute")), true);
    }
    rig.play(0.5);
    /// Play the pattern once from its start: how loud its first 0.4 s are, and the 0.4 s after 0.6 s.
    fn heard(rig: &mut Rig) -> (f32, f32) {
        rig.keys(" ");
        let first = rig.play(0.4);
        rig.play(0.2);
        let later = rig.play(0.4);
        rig.keys(" ");
        rig.play(0.5);
        (first, later)
    }
    // Half a second of sound as it is; fitted to the 16 steps of the pattern, two seconds of it.
    let (first, later) = heard(&mut rig);
    assert!(first > 0.1 && later < 0.001, "{first} {later}");

    // On the panel: the line under Sample, and Enter on it.
    rig.keys("6");
    rig.key(KeyCode::Tab);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Down);
    assert_eq!(rig.app.selected_item(0), Some(Item::Fit));
    rig.key(KeyCode::Enter);
    assert_eq!(rig.app.song.samples[0].as_ref().unwrap().fit, 16);
    assert!(rig.screen(100, 30).join("\n").contains("1  16 steps"));
    let (first, later) = heard(&mut rig);
    assert!(first > 0.1 && later > 0.1, "fitted: {first} {later}");
    // Tune does nothing to it.
    rig.app.set_param(data().param("sampler.p1.tune"), 1.0);
    let (_, later) = heard(&mut rig);
    assert!(later > 0.1, "fitted, with Tune up: {later}");
    rig.app.set_param(data().param("sampler.p1.tune"), 0.5);

    // The song names it, and so does the engine's copy; another sample on the pad keeps it.
    let song = Song::from_json(&rig.app.song.to_json()).unwrap();
    assert_eq!(song.samples[0].as_ref().unwrap().fit, 16);
    assert!(rig.app.song.engine_json(&Default::default()).contains("\"fit\":16"));
    rig.app.load_sample(0, &wav.display().to_string());
    assert_eq!(rig.app.song.samples[0].as_ref().unwrap().fit, 16);

    // Enter goes on to a half and a quarter of the pattern, then Off; undo goes back.
    let fit = |rig: &Rig| rig.app.song.samples[0].as_ref().unwrap().fit;
    rig.key(KeyCode::Enter);
    assert_eq!(fit(&rig), 8);
    assert!(rig.screen(100, 30).join("\n").contains("1/2  8 steps"));
    rig.key(KeyCode::Enter);
    assert_eq!(fit(&rig), 4);
    rig.key(KeyCode::Enter);
    assert_eq!(fit(&rig), 0);
    rig.keys("z");
    assert_eq!(fit(&rig), 4);
    // Left and Right step through them and stop at the ends.
    for (key, want) in
        [(KeyCode::Right, 4), (KeyCode::Left, 8), (KeyCode::Left, 16), (KeyCode::Left, 0), (KeyCode::Left, 0)]
    {
        rig.key(key);
        assert_eq!(fit(&rig), want, "{key:?}");
    }
    // A part that is no whole number of steps is passed over: a quarter of 6 steps.
    rig.app.edit(Tag::Once, |s| s.pattern_mut(T_SAMPLER).set_length(6));
    assert_eq!(rig.app.fit_choices(), [0, 6, 3]);
    rig.app.set_fit(0, 16);
    // Steps that are no part of the pattern any more: shown as they are, and the next is 1.
    assert!(rig.screen(100, 30).join("\n").contains("16 steps"));
    rig.key(KeyCode::Right);
    assert_eq!(fit(&rig), 6);
    rig.app.edit(Tag::Once, |s| s.pattern_mut(T_SAMPLER).set_length(16));
    rig.key(KeyCode::Backspace);
    assert_eq!(rig.app.song.samples[0].as_ref().unwrap().fit, 0);
    rig.key(KeyCode::Tab);
    let (_, later) = heard(&mut rig);
    assert!(later < 0.001, "let go: {later}");
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_song_file_holds_the_samples() {
    let mut rig = Rig::new("voltage");
    let (dir, wav) = sample_folder("file");
    rig.app.load_sample(4, &wav.display().to_string());
    rig.app.edit(Tag::Once, |s| {
        if let Pattern::Drums { rows, .. } = s.pattern_mut(T_SAMPLER) {
            rows[4][0] = 2;
        }
    });
    let saved = rig.app.song.clone();
    let path = dir.join("with samples.syra");
    rig.app.save_as(&path.display().to_string());
    assert!(!rig.app.dirty, "{:?}", rig.app.status);
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(&bytes[..12], b"SYRA\x01\0\0\0song");
    // Twelve bits a frame: about a byte and a half each, after the song.
    assert!(bytes.len() > saved.to_json().len() + 13_020 * 3 / 2);
    assert!(bytes.len() < saved.to_json().len() + 13_020 * 3 / 2 + 100);

    // A new song, then the file again: the pad has its sample, and it is heard.
    rig.keys("f");
    rig.key(KeyCode::Enter);
    assert!(rig.app.song.samples.iter().all(Option::is_none));
    rig.keys("6");
    rig.key(KeyCode::Enter);
    assert_eq!(rig.play(0.3), 0.0, "a new song has nothing on its pads, in the engine too");
    rig.app.dirty = false;
    rig.app.open(&path.display().to_string());
    assert!(rig.app.song == saved);
    assert!(!rig.app.status.as_ref().unwrap().1 && !rig.app.status.as_ref().unwrap().0.contains("no audio"));
    for kit in ["drumA", "drumB", "bass1", "bass2", "chord"] {
        rig.app.toggle(data().param(&format!("{kit}.mute")), true);
    }
    rig.keys(" ");
    assert!(rig.play(0.5) > 0.1);
    rig.keys(" ");
    rig.play(0.3);
    // Ctrl+S goes to the same file without asking.
    rig.app.edit(Tag::Once, |s| s.set_tempo(111.0));
    input::key(&mut rig.app, &rig.view, KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL));
    assert!(rig.app.overlay.is_none() && !rig.app.dirty);
    assert_eq!(Song::from_file(&std::fs::read(&path).unwrap()).unwrap().tempo, 111.0);
    // The WAV export has the sampler in it.
    rig.app.edit(Tag::Once, |s| s.set_length(1));
    let out = dir.join("out.wav");
    rig.app.export(&out.display().to_string());
    rig.app.finish_export();
    let rendered = std::fs::read(&out).unwrap();
    let peak = rendered[44..].chunks(2).map(|b| i16::from_le_bytes([b[0], b[1]]).unsigned_abs()).max().unwrap();
    assert!(peak > 3000, "{peak}");

    // The song's text alone, as files were: it names the sample, and the pad is silent.
    let text = dir.join("old.syra.json");
    rig.app.save_as(&text.display().to_string());
    assert!(rig.app.status.as_ref().unwrap().0.contains("without the audio"));
    assert!(std::fs::read_to_string(&text).unwrap().starts_with("{\"version\":3"));
    rig.app.open(&text.display().to_string());
    assert!(rig.app.status.as_ref().unwrap().0.contains("no audio for 1 pad"), "{:?}", rig.app.status);
    let named = rig.app.song.samples[4].clone().unwrap();
    assert!(named.audio.is_none() && named.name == "My Tone" && named.frames == 13_020, "{named:?}");
    rig.app.cur[Tab::Sampler.index()].0 = 4;
    let lines = rig.screen(100, 30).join("\n");
    assert!(lines.contains("5 My Tone") && lines.contains("no audio"), "{lines}");
    rig.keys(" ");
    assert!(rig.play(0.5) < 0.01, "the engine does not keep the audio of a song it no longer has");
    rig.keys(" ");
    // Save from there asks for a .syra file beside it: the old kind cannot hold a recording.
    input::key(&mut rig.app, &rig.view, KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL));
    let Some(Overlay::Prompt { kind: PromptKind::SaveAs, text: asked }) = rig.app.overlay.clone() else { panic!() };
    assert_eq!(asked, dir.join("old.syra").display().to_string());
    rig.app.overlay = None;
    assert_eq!(rig.app.default_path("wav"), dir.join("old.wav").display().to_string());
    // A file that is cut short says so.
    std::fs::write(dir.join("cut.syra"), &bytes[..bytes.len() - 40]).unwrap();
    rig.app.open(&dir.join("cut.syra").display().to_string());
    assert_eq!(rig.app.status.as_ref().map(|s| (s.0.as_str(), s.1)), Some(("The file is cut short.", true)));
    std::fs::remove_dir_all(&dir).unwrap();
}
