//! The whole engine (scenarios from `rust/scenarios/core.gen.ts`): the param registry against
//! the app's, offline renders of the demo songs, the arpeggiator against its notes written out,
//! and live sessions of protocol messages, with the audio and every report checked against
//! `golden/core.txt`. Everything goes through the C API. See TESTING.md.
//!
//!   npx vitest run --config rust/scenarios/vitest.config.ts core.gen     (from the repo root)
//!   cargo test --test core -- --nocapture
#![cfg(feature = "core")]

mod common;

use serde_json::Value;
use syra_engine::dsp::bass::bass_voice::{decay_seconds_for, slide_tau_for};
use syra_engine::dsp::fx::reverb::rt60_for;
use syra_engine::engine::channel_filter::{filter_hz_for, filter_position_for};
use syra_engine::engine::ducker::{duck_depth_for, duck_release_beats_for};
use syra_engine::engine::params::{ParamKind, Params};
use syra_engine::ffi::*;

/// The golden file of these tests.
const SUITE: &str = "core";

/// The engine's params are the app's (src/model/params.ts): the same ids in the same order (the
/// two talk in indexes), with the same kinds, defaults and ranges.
#[test]
fn registry_matches() {
    let params = Params::new();
    let reference = common::load_json("core_params");
    let reference = reference.as_array().unwrap();
    assert_eq!(params.len(), reference.len(), "param count");
    for (i, r) in reference.iter().enumerate() {
        let s = &params.specs[i];
        assert_eq!(s.id, r["id"].as_str().unwrap(), "id of param {i}");
        let kind = match s.kind {
            ParamKind::Knob => "knob",
            ParamKind::Switch => "switch",
            ParamKind::Select => "select",
        };
        assert_eq!(kind, r["kind"].as_str().unwrap(), "kind of {}", s.id);
        assert_eq!(s.def, r["def"].as_f64().unwrap(), "default of {}", s.id);
        assert_eq!(s.max, r["max"].as_f64().unwrap(), "max of {}", s.id);
        assert_eq!(params.index(&s.id), Some(i));
    }
}

/// The knob curves the app shows in real units (src/model/curves.ts) are the engine's.
#[test]
fn curves_match() {
    let c = common::load_json("core_curves");
    let list = |key: &str| -> Vec<f64> { c[key].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect() };
    let check = |what: &str, inputs: &[f64], f: fn(f64) -> f64| {
        let shown = list(what);
        assert_eq!(shown.len(), inputs.len(), "{what}");
        assert!(inputs.len() > 80, "{what}: {} values only", inputs.len());
        for (&x, &app) in inputs.iter().zip(&shown) {
            let engine = f(x);
            // The two `pow`s may differ in the last place.
            assert!(
                (engine - app).abs() <= 1e-12 * engine.abs().max(1.0),
                "{what} at {x}: the engine has {engine}, the app shows {app}"
            );
        }
    };
    let knobs = list("knobs");
    check("decaySeconds", &knobs, decay_seconds_for);
    check("slideTau", &knobs, slide_tau_for);
    check("rt60", &knobs, rt60_for);
    check("filterPosition", &knobs, filter_position_for);
    check("filterHz", &list("positions"), filter_hz_for);
    check("duckDepth", &knobs, duck_depth_for);
    check("duckReleaseBeats", &knobs, duck_release_beats_for);
}

/// Bytes handed to the engine the way a host does: copied into memory it allocated.
struct Bytes {
    ptr: *mut u8,
    len: usize,
}

impl Bytes {
    fn new(data: &[u8]) -> Self {
        let ptr = syra_alloc(data.len());
        unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), ptr, data.len()) };
        Self { ptr, len: data.len() }
    }
}

impl Drop for Bytes {
    fn drop(&mut self) {
        unsafe { syra_dealloc(self.ptr, self.len) };
    }
}

/// The song written as scenario `song`, rendered offline the way render `r` of an index says:
/// its mode, bars, tail and sample rate. Left and right.
fn render_offline(name: &str, r: &Value, song: &str) -> (Vec<f32>, Vec<f32>) {
    render_song(name, r, &common::load_json(song))
}

/// The same, of a song that is here.
fn render_song(name: &str, r: &Value, song: &Value) -> (Vec<f32>, Vec<f32>) {
    let song = serde_json::to_vec(song).unwrap();
    let bars = r["bars"].as_f64().unwrap_or(f64::NAN);
    let tail = r["tail"].as_f64().unwrap_or(f64::NAN);
    let engine = syra_new(r["sampleRate"].as_f64().unwrap());
    assert!(!engine.is_null());
    let song = Bytes::new(&song);
    let total = unsafe {
        syra_render_start(engine, song.ptr, song.len, r["patternMode"].as_bool().unwrap() as i32, bars, tail)
    };
    let frames = total as usize;
    assert!(frames > 0, "{name}: nothing to render");
    let mut left = vec![0f32; frames];
    let mut right = vec![0f32; frames];
    // In slices of odd sizes, as the export does between yields.
    let mut done = 0;
    let mut k = 0usize;
    loop {
        let want = [4096usize, 1, 333, 20000, 128, 77777][k % 6].min(frames - done);
        k += 1;
        let n = unsafe { syra_render(engine, left[done..].as_mut_ptr(), right[done..].as_mut_ptr(), want) };
        if n == 0 {
            break;
        }
        done += n;
    }
    assert_eq!(done, frames, "{name}: frames rendered");
    unsafe { syra_free(engine) };
    (left, right)
}

#[test]
fn offline_renders() {
    let index = common::load_json("core_renders");
    let index = index.as_array().unwrap();
    assert!(index.len() >= 10, "{} renders only; write the scenarios again", index.len());
    for r in index {
        let name = r["name"].as_str().unwrap();
        let (left, right) = render_offline(name, r, r["song"].as_str().unwrap());
        let frames = left.len();
        let l = common::assert_golden(SUITE, &format!("{name}_l"), &left);
        let r = common::assert_golden(SUITE, &format!("{name}_r"), &right);
        println!("core {name}: {frames} frames, peak {} / {}, rms {} / {}", l.peak, r.peak, l.rms, r.rms);
        assert!(left.iter().chain(&right).any(|&x| x.abs() > 0.1), "{name}: next to silence");
    }
}

/// The arpeggiator strikes the notes of a chord one at a time, and the scenarios say which and
/// when: a song with `chord.arp` on is the very samples of a song with it off and every one of
/// those notes written out (a step with the chord "Single note"; at another rate than a note a
/// step, in a song at the tempo where a step is the time between two notes). That holds the
/// engine's walk through a chord, where it starts over, the time it keeps and what Random draws
/// from, to the app's statement of them.
#[test]
fn arpeggios_are_their_notes() {
    let index = common::load_json("core_arps");
    let index = index.as_array().unwrap();
    assert!(index.len() >= 24, "{} arpeggios only; write the scenarios again", index.len());
    let mut modes = [false; 5];
    let mut rates = [false; 7];
    for r in index {
        let name = r["name"].as_str().unwrap();
        let on_song = r["on"].as_str().unwrap();
        let params = &common::load_json(on_song)["params"];
        modes[params["chord.arp"].as_u64().unwrap() as usize] = true;
        rates[params["chord.arpRate"].as_u64().unwrap() as usize] = true;
        let (left, right) = render_offline(name, r, on_song);
        let (notes_left, notes_right) = render_offline(name, r, r["notes"].as_str().unwrap());
        let (off_left, off_right) = render_offline(name, r, r["off"].as_str().unwrap());
        assert!(left.iter().any(|&x| x.abs() > 0.02), "{name}: next to silence");
        // The first sample that differs says where in the song the two part ways.
        let differs = |a: &[f32], b: &[f32]| a.iter().zip(b).position(|(x, y)| x.to_bits() != y.to_bits());
        assert_eq!(left.len(), notes_left.len(), "{name}: frames");
        for (side, a, b) in [("left", &left, &notes_left), ("right", &right, &notes_right)] {
            if let Some(frame) = differs(a, b) {
                let rate = r["sampleRate"].as_f64().unwrap();
                panic!(
                    "{name}: the arpeggio is not its notes written out: {side} differs from frame {frame} ({:.3} s)",
                    frame as f64 / rate
                );
            }
        }
        // And it is not the chords: with the arpeggiator off the song is another sound.
        assert!(
            differs(&left, &off_left).is_some() && differs(&right, &off_right).is_some(),
            "{name}: the arpeggiator changes nothing"
        );
        let l = common::assert_golden(SUITE, &format!("{name}_l"), &left);
        let r = common::assert_golden(SUITE, &format!("{name}_r"), &right);
        println!("core {name}: {} frames, peak {} / {}, rms {} / {}", left.len(), l.peak, r.peak, l.rms, r.rms);
    }
    assert_eq!(modes, [false, true, true, true, true], "every way the arpeggiator walks is played");
    assert_eq!(rates, [true; 7], "at every rate");
}

/// A drum hit rolled into n plays n times, evenly over its step, and the scenarios say so a second
/// time: a song with rolls is the very samples of the same song at n times the tempo with each of
/// those hits written out as a hit of its own (a step of the first is n steps of the second).
#[test]
fn rolls_are_their_hits() {
    let index = common::load_json("core_rolls");
    let index = index.as_array().unwrap();
    assert!(index.len() >= 6, "{} rolls only; write the scenarios again", index.len());
    let mut rolled = [false; 5];
    for r in index {
        let name = r["name"].as_str().unwrap();
        rolled[r["roll"].as_u64().unwrap() as usize] = true;
        let (left, right) = render_offline(name, r, r["on"].as_str().unwrap());
        let (notes_left, notes_right) = render_offline(name, r, r["notes"].as_str().unwrap());
        let (off_left, off_right) = render_offline(name, r, r["off"].as_str().unwrap());
        assert!(left.iter().any(|&x| x.abs() > 0.02), "{name}: next to silence");
        let differs = |a: &[f32], b: &[f32]| a.iter().zip(b).position(|(x, y)| x.to_bits() != y.to_bits());
        assert_eq!(left.len(), notes_left.len(), "{name}: frames");
        for (side, a, b) in [("left", &left, &notes_left), ("right", &right, &notes_right)] {
            if let Some(frame) = differs(a, b) {
                let rate = r["sampleRate"].as_f64().unwrap();
                panic!(
                    "{name}: the roll is not its hits written out: {side} differs from frame {frame} ({:.3} s)",
                    frame as f64 / rate
                );
            }
        }
        // And it is not the one hit: without the rolls the song is another sound.
        assert!(
            differs(&left, &off_left).is_some() && differs(&right, &off_right).is_some(),
            "{name}: the rolls change nothing"
        );
        let l = common::assert_golden(SUITE, &format!("{name}_l"), &left);
        let r = common::assert_golden(SUITE, &format!("{name}_r"), &right);
        println!("core {name}: {} frames, peak {} / {}, rms {} / {}", left.len(), l.peak, r.peak, l.rms, r.rms);
    }
    assert_eq!(rolled, [false, false, true, true, true], "every roll is played");
}

/// The sampler plays the recordings a song holds for its pads: the songs of the scenarios are
/// what they were, and they are their recordings (without them, and with the pads' track left
/// out of the arrangement, there is silence).
#[test]
fn the_sampler_plays_its_recordings() {
    let index = common::load_json("core_samplers");
    let index = index.as_array().unwrap();
    assert!(index.len() >= 3, "{} sampler songs only; write the scenarios again", index.len());
    for r in index {
        let name = r["name"].as_str().unwrap();
        let (left, right) = render_offline(name, r, r["song"].as_str().unwrap());
        assert!(left.iter().chain(&right).all(|x| x.is_finite()), "{name}: not a number");
        assert!(left.iter().any(|&x| x.abs() > 0.05), "{name}: next to silence");
        let l = common::assert_golden(SUITE, &format!("{name}_l"), &left);
        let g = common::assert_golden(SUITE, &format!("{name}_r"), &right);
        println!("core {name}: {} frames, peak {} / {}, rms {} / {}", left.len(), l.peak, g.peak, l.rms, g.rms);

        // The same song without its recordings: the pads are hit, and nothing is heard.
        let mut song = common::load_json(r["song"].as_str().unwrap());
        song.as_object_mut().unwrap().remove("samples");
        let (left, right) = render_song(name, r, &song);
        assert!(left.iter().chain(&right).all(|&x| x == 0.0), "{name}: a sound without a recording");
    }
}

/// A hit with a chance plays some of the times it comes round. Which times is decided by where
/// the hit is in what has been played since the start, so a song is the same samples every time
/// it is rendered; and it is fewer hits than the same song with every hit sure, more of them the
/// higher the chance.
#[test]
fn chances_leave_hits_out_the_same_way_every_time() {
    let index = common::load_json("core_chances");
    let index = index.as_array().unwrap();
    assert!(index.len() >= 6, "{} chances only; write the scenarios again", index.len());
    let rms = |x: &[f32]| (x.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / x.len() as f64).sqrt();
    let mut modes = [false; 2];
    for r in index {
        let name = r["name"].as_str().unwrap();
        modes[r["patternMode"].as_bool().unwrap() as usize] = true;
        let (left, right) = render_offline(name, r, r["on"].as_str().unwrap());
        let (again_left, again_right) = render_offline(name, r, r["on"].as_str().unwrap());
        let (sure_left, _) = render_offline(name, r, r["sure"].as_str().unwrap());
        assert!(left.iter().any(|&x| x.abs() > 0.02), "{name}: next to silence");
        assert!(
            left.iter().zip(&again_left).all(|(a, b)| a.to_bits() == b.to_bits())
                && right.iter().zip(&again_right).all(|(a, b)| a.to_bits() == b.to_bits()),
            "{name}: another render, other hits"
        );
        assert_eq!(left.len(), sure_left.len(), "{name}: frames");
        // Hits are left out, and not all of them: quieter than the sure song, and not silent.
        let part = rms(&left) / rms(&sure_left);
        assert!(part > 0.2 && part < 0.97, "{name}: {part} of the level of the song with every hit sure");
        let l = common::assert_golden(SUITE, &format!("{name}_l"), &left);
        let r = common::assert_golden(SUITE, &format!("{name}_r"), &right);
        println!("core {name}: {} frames, {part:.3} of the sure level, peak {} / {}", left.len(), l.peak, r.peak);
    }
    assert_eq!(modes, [true, true], "in song mode and in pattern mode");
}

/// The reports as numbers, for the golden file: a line of them per report.
fn events_as_numbers(name: &str, events: &[Value]) -> Vec<f64> {
    let mut out = Vec::new();
    let number = |v: &Value| v.as_f64().unwrap_or_else(|| panic!("{name}: not a number in a report: {v}"));
    for e in events {
        match e["t"].as_str() {
            Some("pos") => {
                out.push(1.0);
                out.push(e["playing"].as_bool().expect("playing") as u8 as f64);
                out.push(match e["mode"].as_str() {
                    Some("pattern") => 0.0,
                    Some("song") => 1.0,
                    other => panic!("{name}: mode {other:?}"),
                });
                out.push(number(&e["step"]));
                out.push(number(&e["bpm"]));
                out.extend(e["a"].as_array().expect("a").iter().map(number));
            }
            Some("meter") => {
                out.push(2.0);
                out.extend(e["d"].as_array().expect("d").iter().chain(e["m"].as_array().expect("m")).map(number));
            }
            Some("pq") => out.extend([3.0, number(&e["i"]), number(&e["v"])]),
            _ => panic!("{name}: unexpected report {e}"),
        }
    }
    out
}

/// Two lists of reports are the same.
fn assert_events_match(name: &str, actual: &[Value], expected: &[Value]) {
    let describe = |list: &[Value], i: usize| list.get(i).map_or("(none)".to_string(), |v| v.to_string());
    for i in 0..actual.len().max(expected.len()) {
        let (a, e) = match (actual.get(i), expected.get(i)) {
            (Some(a), Some(e)) => (a, e),
            _ => panic!(
                "{name}: {} reports, {} expected; report {i}: {} expected {}",
                actual.len(),
                expected.len(),
                describe(actual, i),
                describe(expected, i)
            ),
        };
        let same = if a["t"] == "pq" && e["t"] == "pq" {
            a["i"].as_f64() == e["i"].as_f64() && a["v"].as_f64() == e["v"].as_f64()
        } else {
            a == e
        };
        assert!(same, "{name}: report {i} differs\n  got      {a}\n  expected {e}");
    }
}

fn events_of(engine: *mut Engine, into: &mut Vec<Value>) {
    unsafe {
        let len = syra_events(engine);
        if len == 0 {
            return;
        }
        let text = std::slice::from_raw_parts(syra_events_ptr(engine), len);
        let list: Value = serde_json::from_slice(text).expect("reports are JSON");
        into.extend(list.as_array().expect("a JSON array").iter().cloned());
    }
}

#[test]
fn live_sessions() {
    let index = common::load_json("core_live");
    let index = index.as_array().unwrap();
    assert!(index.len() >= 23, "{} sessions only; write the scenarios again", index.len());
    for name in index {
        let name = name.as_str().unwrap();
        let session = common::load_json(name);
        let sample_rate = session["sampleRate"].as_f64().unwrap();
        let frames = session["frames"].as_u64().unwrap() as usize;
        let ops = session["ops"].as_array().unwrap();

        // Straight through the engine, as the worklet drives it.
        let engine = syra_new(sample_rate);
        assert!(!engine.is_null());
        let mut left = vec![0f32; frames];
        let mut right = vec![0f32; frames];
        let mut events: Vec<Value> = Vec::new();
        let mut pos = 0usize;
        for op in ops {
            if op["op"] == "m" {
                let text = Bytes::new(&serde_json::to_vec(&op["m"]).unwrap());
                assert_eq!(unsafe { syra_message(engine, text.ptr, text.len) }, 1);
            } else {
                let n = op["n"].as_u64().unwrap() as usize;
                unsafe { syra_process(engine, left[pos..].as_mut_ptr(), right[pos..].as_mut_ptr(), n) };
                pos += n;
            }
            events_of(engine, &mut events);
        }
        unsafe { syra_free(engine) };
        assert_eq!(pos, frames, "{name}: frames");
        common::assert_golden(SUITE, &format!("{name}_l"), &left);
        common::assert_golden(SUITE, &format!("{name}_r"), &right);
        common::assert_golden64(SUITE, &format!("{name}_events"), &events_as_numbers(name, &events));
        let count = |kind: &str| events.iter().filter(|e| e["t"] == kind).count();
        println!(
            "core {name}: {frames} frames, {} messages, reports: {} pos, {} meter, {} pq",
            ops.iter().filter(|o| o["op"] == "m").count(),
            count("pos"),
            count("meter"),
            count("pq")
        );

        // And behind the audio-callback host: messages posted, then picked up by the next render.
        // The audio must be the very same samples.
        let host = syra_host_new(sample_rate);
        assert!(!host.is_null());
        let mut host_left = vec![0f32; frames];
        let mut host_right = vec![0f32; frames];
        let mut host_events: Vec<Value> = Vec::new();
        let mut pos = 0usize;
        let poll = |into: &mut Vec<Value>| unsafe {
            let mut ptr: *const u8 = std::ptr::null();
            let len = syra_host_poll(host, &mut ptr);
            if len > 0 {
                let list: Value =
                    serde_json::from_slice(std::slice::from_raw_parts(ptr, len)).expect("reports are JSON");
                into.extend(list.as_array().unwrap().iter().cloned());
            }
        };
        for op in ops {
            if op["op"] == "m" {
                let text = serde_json::to_vec(&op["m"]).unwrap();
                assert_eq!(unsafe { syra_host_post(host, text.as_ptr(), text.len()) }, 1);
            } else {
                let n = op["n"].as_u64().unwrap() as usize;
                unsafe { syra_host_render(host, host_left[pos..].as_mut_ptr(), host_right[pos..].as_mut_ptr(), n) };
                pos += n;
                poll(&mut host_events);
            }
        }
        unsafe { syra_host_flush(host) };
        poll(&mut host_events);
        unsafe { syra_host_free(host) };
        assert!(left == host_left && right == host_right, "{name}: the host renders other samples than the engine");
        // The same positions and applied params too. (Not in the same order between the two kinds:
        // a message's reports come with those of the render that picks it up. And not the meters:
        // a report that is not read in time is merged into the next one.)
        for kind in ["pos", "pq"] {
            let only = |list: &[Value]| -> Vec<Value> { list.iter().filter(|e| e["t"] == kind).cloned().collect() };
            assert_events_match(&format!("{name} (host, {kind})"), &only(&host_events), &only(&events));
        }
    }
}

#[test]
fn bad_input_is_refused() {
    assert!(syra_new(0.0).is_null());
    assert!(syra_new(f64::NAN).is_null());
    assert!(syra_host_new(-1.0).is_null());
    let engine = syra_new(48000.0);
    let text = b"{not json";
    assert_eq!(unsafe { syra_message(engine, text.as_ptr(), text.len()) }, 0);
    assert_eq!(unsafe { syra_events(engine) }, 0);
    unsafe { syra_free(engine) };
}
