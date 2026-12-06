#![cfg(feature = "kit_a")]
//! Kit A: replays the scenarios written by `rust/scenarios/kit_a.gen.ts` (lists of operations,
//! see that file) and checks the samples against `golden/kit_a.txt`. See TESTING.md.
//!
//!   npx vitest run --config rust/scenarios/vitest.config.ts kit_a.gen     (from the repo root)
//!   CARGO_TARGET_DIR=target/kit_a cargo test --no-default-features --features kit_a -- --nocapture

mod common;

use serde_json::Value;
use syra_engine::dsp::drums::kit_a::{KitA, KIT_A_VOICES};

/// The golden file of these tests.
const SUITE: &str = "kit_a";

/// What `process` must overwrite.
const UNWRITTEN: f32 = 7.0;

/// The number of a `param` / `accent` operation: its exact bits, so NaN and the infinities come
/// through and nothing depends on how the JSON reader rounds decimals.
fn number(op: &Value) -> f64 {
    let bits = op["bits"].as_str().expect("bits");
    let x = f64::from_bits(u64::from_str_radix(bits, 16).expect("bits are hex"));
    // The readable copy next to it says the same thing.
    match op["value"].as_f64() {
        Some(v) => assert!((v - x).abs() <= 1e-12 * x.abs(), "value {v} and bits {x} disagree"),
        None => assert!(!x.is_finite(), "value null, bits {x}"),
    }
    x
}

fn length(ops: &[Value]) -> usize {
    ops.iter().filter(|o| o["op"] == "process").map(|o| o["n"].as_u64().unwrap() as usize).sum()
}

/// Run a scenario's operations on a new kit.
fn replay(scenario: &Value) -> Vec<f32> {
    let sr = scenario["sr"].as_f64().expect("sr");
    let ops = scenario["ops"].as_array().expect("ops");
    let mut out = vec![UNWRITTEN; length(ops)];
    let mut kit = KitA::new(sr);
    let mut pos = 0usize;
    for o in ops {
        match o["op"].as_str().expect("op") {
            "param" => kit.set_voice_param(o["voice"].as_str().unwrap(), o["name"].as_str().unwrap(), number(o)),
            "accent" => kit.set_accent(number(o)),
            "trigger" => kit.trigger(o["voice"].as_u64().unwrap() as usize, o["accent"].as_bool().unwrap()),
            "process" => {
                let n = o["n"].as_u64().unwrap() as usize;
                let before = if pos > 0 { Some(out[pos - 1]) } else { None };
                kit.process(&mut out, pos, pos + n);
                // Only [pos, pos + n) is written.
                if let Some(b) = before {
                    assert_eq!(out[pos - 1].to_bits(), b.to_bits(), "process wrote before `from` at {pos}");
                }
                if pos + n < out.len() {
                    assert_eq!(out[pos + n], UNWRITTEN, "process wrote past `to` at {}", pos + n);
                }
                pos += n;
            }
            "reset" => kit.reset(),
            other => panic!("unknown op {other}"),
        }
    }
    assert_eq!(pos, out.len());
    out
}

/// Replay every scenario of a group and check it; prints a summary. `each` sees every scenario
/// and what it rendered.
fn check_group(group: &str, at_least: usize, each: impl Fn(&str, &Value, &[f32])) {
    let manifest = common::load_json("kit_a_manifest");
    let mut count = 0usize;
    let mut samples = 0usize;
    let mut rates: Vec<u64> = Vec::new();
    for entry in manifest["scenarios"].as_array().expect("scenarios") {
        if entry["group"] != group {
            continue;
        }
        let name = entry["name"].as_str().unwrap();
        let scenario = common::load_json(name);
        let actual = replay(&scenario);
        assert_eq!(actual.len() as u64, entry["samples"].as_u64().unwrap(), "{name}: length");
        common::assert_golden(SUITE, name, &actual);
        each(name, &scenario, &actual);
        count += 1;
        samples += actual.len();
        let sr = scenario["sr"].as_u64().unwrap();
        if !rates.contains(&sr) {
            rates.push(sr);
        }
    }
    rates.sort_unstable();
    println!("kit_a summary [{group}]: {count} scenarios at {rates:?} Hz, {samples} samples");
    assert!(
        count >= at_least,
        "group {group}: {count} scenarios, expected at least {at_least}; write the scenarios again"
    );
    for sr in [44100, 48000, 96000] {
        assert!(rates.contains(&sr), "group {group}: no scenario at {sr} Hz");
    }
}

#[test]
fn voices_are_the_same_list() {
    let manifest = common::load_json("kit_a_manifest");
    let reference: Vec<&str> = manifest["voices"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert_eq!(reference, KIT_A_VOICES);
    assert_eq!(KitA::new(48000.0).voices(), &KIT_A_VOICES[..]);
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0, |m, v| m.max(v.abs()))
}

/// Every voice alone at default settings, plain and accented, until it has rung out.
#[test]
fn every_voice_alone() {
    check_group("voice", 55, |name, scenario, out| {
        assert!(peak(out) > 0.3, "{name}: peak {}", peak(out));
        // The tail rang out and the voice stopped: exact zeros at the end.
        let sr = scenario["sr"].as_f64().unwrap();
        let end = out.iter().rposition(|&v| v != 0.0).map_or(0, |i| i + 1);
        assert!((end as f64) < out.len() as f64 - 0.02 * sr, "{name}: still sounding at {end} of {}", out.len());
    });
}

/// A busy pattern on all eleven voices at default settings.
#[test]
fn pattern() {
    check_group("pattern", 4, |name, _, out| assert!(peak(out) > 0.5, "{name}: peak {}", peak(out)));
}

/// Chokes, rapid retriggers, resets, level ramps, knobs at their ends, call sizes, the shared
/// metal stages, ignored and clamped values.
#[test]
fn edge_cases() {
    check_group("edge", 22, |name, scenario, out| {
        assert!(peak(out) > 0.3, "{name}: peak {}", peak(out));
        if name.starts_with("kit_a_edge_extremes") {
            // The last round has every level at 0: silence, 600 ms of it.
            let sr = scenario["sr"].as_f64().unwrap();
            let from = out.len() - (0.59 * sr) as usize;
            assert_eq!(peak(&out[from..]), 0.0, "{name}: sound with every level at 0");
        }
    });
}

/// Random knob values, hits, retriggers, chokes, resets and call sizes.
#[test]
fn randomized() {
    check_group("fuzz", 20, |name, _, out| assert!(peak(out) > 0.05, "{name}: peak {}", peak(out)));
}
