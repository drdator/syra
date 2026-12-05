#![cfg(feature = "kit_b")]
//! Parity of drum kit B with the TypeScript KitB. The scenarios and their reference renders come
//! from `rust/parity/kit_b.ref.ts`:
//!
//!   npx vitest run --config rust/parity/vitest.config.ts kit_b.ref
//!
//! A scenario is a sample rate and a list of operations; this file replays the list on the Rust
//! kit and compares the output with what the TypeScript kit rendered from the same list.

mod common;

use serde::Deserialize;
use syra_engine::dsp::drums::kit_b::{KitB, KIT_B_VOICES};

/// The limit of PORTING.md. What is actually reached is printed per scenario and per group.
const TOL: f64 = 1e-5;

/// The output buffer starts out full of this, on both sides: `process` has to overwrite it.
const FILL: f32 = 0.25;

/// A knob value: a number, or `"NaN"`, `"Infinity"`, `"-Infinity"` (which JSON cannot write).
#[derive(Deserialize)]
#[serde(untagged)]
enum Value {
    Number(f64),
    Special(String),
}

impl Value {
    fn get(&self) -> f64 {
        match self {
            Value::Number(x) => {
                // The generator rounds knob values to six decimals so that the JSON parser gives
                // the very same double as the TypeScript side used.
                assert!((x * 1e6).round() / 1e6 == *x, "knob value {x} is not a six-decimal number");
                *x
            }
            Value::Special(s) => match s.as_str() {
                "NaN" => f64::NAN,
                "Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                other => panic!("unknown value {other:?}"),
            },
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Op {
    Param { voice: String, name: String, value: Value },
    Accent { value: Value },
    Trigger { voice: usize, accent: bool },
    Process { n: usize },
    Reset,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scenario {
    sample_rate: f64,
    ops: Vec<Op>,
}

/// Runs the operations on a fresh kit; the `process` operations fill one buffer back to back.
fn render(scenario: &Scenario) -> Vec<f32> {
    let total: usize = scenario.ops.iter().map(|op| if let Op::Process { n } = op { *n } else { 0 }).sum();
    let mut out = vec![FILL; total];
    let mut kit = KitB::new(scenario.sample_rate);
    let mut pos = 0;
    for op in &scenario.ops {
        match op {
            Op::Param { voice, name, value } => kit.set_voice_param(voice, name, value.get()),
            Op::Accent { value } => kit.set_accent(value.get()),
            Op::Trigger { voice, accent } => kit.trigger(*voice, *accent),
            Op::Reset => kit.reset(),
            Op::Process { n } => {
                kit.process(&mut out, pos, pos + n);
                pos += n;
            }
        }
    }
    out
}

/// Replays every scenario of a group and prints the group's totals.
fn run_group(group: &str, at_least: usize) {
    let index = common::load_json("kit_b_index");
    let names = index[group].as_array().unwrap_or_else(|| panic!("no group {group:?} in kit_b_index.json"));
    assert!(names.len() >= at_least, "group {group}: {} scenarios, expected at least {at_least}", names.len());
    let mut samples = 0;
    let mut inexact = 0;
    let mut worst = 0.0f64;
    let mut worst_name = "";
    for name in names {
        let name = name.as_str().expect("a scenario name");
        let scenario: Scenario =
            serde_json::from_value(common::load_json(name)).unwrap_or_else(|e| panic!("{name}.json: {e}"));
        let d = common::assert_close(name, &render(&scenario), &common::load_f32(name), TOL);
        samples += d.len;
        inexact += d.inexact;
        if d.max_abs > worst {
            worst = d.max_abs;
            worst_name = name;
        }
    }
    println!(
        "kit_b group {group}: {} scenarios, {samples} samples, largest max |diff| {worst:.3e} ({worst_name}), {inexact} not bit-identical",
        names.len()
    );
}

/// Every voice alone at default settings, a plain hit and an accented hit, rung out (48 kHz).
#[test]
fn single_voices() {
    run_group("single", 22);
}

/// Every voice alone, plain then accented, at 44.1 and 96 kHz.
#[test]
fn single_voices_at_other_rates() {
    run_group("single_rates", 22);
}

/// Every knob of every voice at 0 and at 1, with an accented retrigger.
#[test]
fn knob_extremes() {
    run_group("extremes", 54);
}

/// The whole kit playing a pattern at 48, 44.1, 96 and 88.2 kHz and in different block sizes.
#[test]
fn patterns() {
    run_group("pattern", 8);
}

/// 1, 8, 22.05 and 192 kHz: the frequency limits of the filters and oscillators come into play.
#[test]
fn unusual_sample_rates() {
    run_group("odd_rates", 4);
}

/// Every voice retriggered rapidly, around the length of the de-click.
#[test]
fn rapid_retriggers() {
    run_group("retrigger", 22);
}

/// The closed hat choking the open hat.
#[test]
fn hat_choke() {
    run_group("choke", 25);
}

/// Untriggered kit, reset, level / decay / accent moves while sounding, unknown names, values
/// and voice indexes out of range, muted voices, all voices at once.
#[test]
fn edge_cases() {
    run_group("edges", 12);
}

/// Randomized scenarios: random knobs, hits, rolls, chokes, resets and block sizes.
#[test]
fn randomized() {
    run_group("fuzz", 20);
}

/// All eleven voices hammered with hits a few samples apart while knobs move.
#[test]
fn randomized_dense() {
    run_group("fuzz_dense", 4);
}

#[test]
fn voices_are_listed_in_trigger_order() {
    let kit = KitB::new(48000.0);
    assert_eq!(kit.voices(), &KIT_B_VOICES[..]);
    assert_eq!(kit.voices(), &["bd", "sd", "lt", "mt", "ht", "rs", "cp", "cr", "rd", "oh", "ch"][..]);
}

#[test]
fn process_writes_only_from_to() {
    let mut kit = KitB::new(48000.0);
    kit.trigger(0, false);
    let mut out = vec![7.0f32; 256];
    kit.process(&mut out, 10, 10);
    assert!(out.iter().all(|&x| x == 7.0));
    kit.process(&mut out, 10, 20);
    assert_eq!(out[9], 7.0);
    assert_eq!(out[20], 7.0);
    assert!(out[10..20].iter().all(|&x| x != 7.0));
    // A range that runs backwards is a no-op too.
    kit.process(&mut out, 30, 20);
    assert!(out[20..].iter().all(|&x| x == 7.0));
}
