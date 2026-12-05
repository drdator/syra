//! The whole engine against the TypeScript one (references from `rust/parity/core.ref.ts`):
//! the param registry, offline renders of the demo songs, and live sessions of protocol messages
//! with the audio and every report compared. Everything goes through the C API.
#![cfg(feature = "core")]

mod common;

use serde_json::Value;
use syra_engine::engine::params::{ParamKind, Params};
use syra_engine::engine::routes::build_param_routes;
use syra_engine::ffi::*;

/// The limit for audio. Whole songs run every unit in feedback for a minute; see PORTING.md.
const TOL: f64 = 1e-5;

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

    let routes = build_param_routes(&params);
    let r = common::load_json("core_routes");
    let ints = |key: &str| -> Vec<i64> { r[key].as_array().unwrap().iter().map(|v| v.as_i64().unwrap()).collect() };
    let strs = |key: &str| -> Vec<String> {
        r[key].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect()
    };
    assert_eq!(routes.kind.iter().map(|&k| k as i64).collect::<Vec<_>>(), ints("kind"), "route kinds");
    assert_eq!(routes.dev.iter().map(|&k| k as i64).collect::<Vec<_>>(), ints("dev"), "route devices");
    assert_eq!(routes.track.iter().map(|&k| k as i64).collect::<Vec<_>>(), ints("track"), "route tracks");
    assert_eq!(routes.name, strs("name"), "route names");
    assert_eq!(routes.voice, strs("voice"), "route voices");
    assert_eq!(routes.delay_steps as i64, r["delaySteps"].as_i64().unwrap());
    assert_eq!(routes.delay_triplet as i64, r["delayTriplet"].as_i64().unwrap());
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

#[test]
fn offline_renders_match() {
    let index = common::load_json("core_renders");
    for r in index.as_array().unwrap() {
        let name = r["name"].as_str().unwrap();
        let song = serde_json::to_vec(&common::load_json(r["song"].as_str().unwrap())).unwrap();
        let frames = r["frames"].as_u64().unwrap() as usize;
        let bars = r["bars"].as_f64().unwrap_or(f64::NAN);
        let tail = r["tail"].as_f64().unwrap_or(f64::NAN);
        let engine = syra_new(r["sampleRate"].as_f64().unwrap());
        assert!(!engine.is_null());
        let song = Bytes::new(&song);
        let total = unsafe {
            syra_render_start(engine, song.ptr, song.len, r["patternMode"].as_bool().unwrap() as i32, bars, tail)
        };
        assert_eq!(total as usize, frames, "{name}: length of the render");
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
        common::assert_close(&format!("{name} L"), &left, &common::load_f32(&format!("{name}_l")), TOL);
        common::assert_close(&format!("{name} R"), &right, &common::load_f32(&format!("{name}_r")), TOL);
    }
}

/// Reports compare exactly, except meter peaks (audio levels), which get the audio's tolerance.
fn assert_events_match(name: &str, actual: &[Value], expected: &[Value]) {
    let describe = |list: &[Value], i: usize| list.get(i).map_or("(none)".to_string(), |v| v.to_string());
    for i in 0..actual.len().max(expected.len()) {
        let (a, e) = match (actual.get(i), expected.get(i)) {
            (Some(a), Some(e)) => (a, e),
            _ => panic!(
                "{name}: {} reports from rust, {} from the reference; report {i}: rust {} reference {}",
                actual.len(),
                expected.len(),
                describe(actual, i),
                describe(expected, i)
            ),
        };
        let same = if a["t"] == "meter" && e["t"] == "meter" {
            let levels = |v: &Value| -> Vec<f64> {
                v["d"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .chain(v["m"].as_array().unwrap())
                    .map(|x| x.as_f64().unwrap())
                    .collect()
            };
            let (la, le) = (levels(a), levels(e));
            la.len() == le.len() && la.iter().zip(&le).all(|(x, y)| (x - y).abs() <= TOL)
        } else if a["t"] == "pq" && e["t"] == "pq" {
            a["i"].as_f64() == e["i"].as_f64() && a["v"].as_f64() == e["v"].as_f64()
        } else {
            a == e
        };
        assert!(same, "{name}: report {i} differs\n  rust      {a}\n  reference {e}");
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
fn live_sessions_match() {
    let index = common::load_json("core_live");
    for name in index.as_array().unwrap() {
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
        common::assert_close(&format!("{name} L"), &left, &common::load_f32(&format!("{name}_l")), TOL);
        common::assert_close(&format!("{name} R"), &right, &common::load_f32(&format!("{name}_r")), TOL);
        assert_events_match(name, &events, session["events"].as_array().unwrap());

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
