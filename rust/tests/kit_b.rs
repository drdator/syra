#![cfg(feature = "kit_b")]
//! Drum kit B. The scenarios come from `rust/scenarios/kit_b.gen.ts`:
//!
//!   npx vitest run --config rust/scenarios/vitest.config.ts kit_b.gen     (from the repo root)
//!   CARGO_TARGET_DIR=target/kit_b cargo test --no-default-features --features kit_b -- --nocapture
//!
//! A scenario is a sample rate and a list of operations; this file replays the list on the kit
//! and checks the output against `golden/kit_b.txt`. See TESTING.md.

mod common;

use serde::Deserialize;
use syra_engine::dsp::drums::kit_b::{KitB, KIT_B_VOICES};

/// The golden file of these tests.
const SUITE: &str = "kit_b";

/// The output buffer starts out full of this: `process` has to overwrite it.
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
                // The generator rounds knob values to six decimals, so that any JSON parser
                // gives the very same double.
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
    Param {
        voice: String,
        name: String,
        value: Value,
    },
    Accent {
        value: Value,
    },
    Trigger {
        voice: usize,
        accent: bool,
    },
    Process {
        n: usize,
    },
    #[serde(rename_all = "camelCase")]
    RingOut {
        max_seconds: f64,
    },
    Reset,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scenario {
    sample_rate: f64,
    ops: Vec<Op>,
}

/// Runs the operations on a fresh kit; the `process` operations fill one buffer back to back.
fn render(name: &str, scenario: &Scenario) -> Vec<f32> {
    let mut out: Vec<f32> = Vec::new();
    let mut kit = KitB::new(scenario.sample_rate);
    // One more block: `n` samples from the end of the buffer on.
    let block = |kit: &mut KitB, out: &mut Vec<f32>, n: usize| {
        let pos = out.len();
        out.resize(pos + n, FILL);
        kit.process(out, pos, pos + n);
    };
    for op in &scenario.ops {
        match op {
            Op::Param { voice, name, value } => kit.set_voice_param(voice, name, value.get()),
            Op::Accent { value } => kit.set_accent(value.get()),
            Op::Trigger { voice, accent } => kit.trigger(*voice, *accent),
            Op::Reset => kit.reset(),
            Op::Process { n } => block(&mut kit, &mut out, *n),
            Op::RingOut { max_seconds } => {
                // Blocks of 128 until a whole block of zeros has come out (every voice has
                // stopped), then 2 more.
                let max = (max_seconds * scenario.sample_rate / 128.0).ceil() as usize;
                let mut blocks = 0;
                loop {
                    assert!(blocks < max, "{name}: still sounding after {max_seconds} s");
                    block(&mut kit, &mut out, 128);
                    blocks += 1;
                    if out[out.len() - 128..].iter().all(|&x| x == 0.0) {
                        break;
                    }
                }
                block(&mut kit, &mut out, 128);
                block(&mut kit, &mut out, 128);
            }
        }
    }
    out
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0, |m, v| m.max(v.abs()))
}

/// Replays every scenario of a group and prints the group's totals. `each` sees every scenario's
/// name and what it rendered.
fn run_group(group: &str, at_least: usize, each: impl Fn(&str, &[f32])) {
    let index = common::load_json("kit_b_index");
    let names = index[group].as_array().unwrap_or_else(|| panic!("no group {group:?} in kit_b_index.json"));
    assert!(names.len() >= at_least, "group {group}: {} scenarios, expected at least {at_least}", names.len());
    let mut samples = 0;
    for name in names {
        let name = name.as_str().expect("a scenario name");
        let scenario: Scenario =
            serde_json::from_value(common::load_json(name)).unwrap_or_else(|e| panic!("{name}.json: {e}"));
        let out = render(name, &scenario);
        common::assert_golden(SUITE, name, &out);
        each(name, &out);
        samples += out.len();
    }
    println!("kit_b group {group}: {} scenarios, {samples} samples", names.len());
}

/// A group whose scenarios all come out louder than `floor`.
fn run_loud_group(group: &str, at_least: usize, floor: f32) {
    run_group(group, at_least, |name, out| assert!(peak(out) > floor, "{name}: peak {}", peak(out)));
}

/// Every voice alone at default settings, a plain hit and an accented hit, rung out (48 kHz).
#[test]
fn single_voices() {
    run_loud_group("single", 22, 0.3);
    // An accented hit is the louder one.
    let rendered = |name: String| -> Vec<f32> {
        let scenario: Scenario = serde_json::from_value(common::load_json(&name)).expect("a scenario");
        render(&name, &scenario)
    };
    for v in KIT_B_VOICES {
        let plain = peak(&rendered(format!("kit_b_single_{v}_plain_48k")));
        let accent = peak(&rendered(format!("kit_b_single_{v}_accent_48k")));
        assert!(accent > plain, "{v}: accented {accent}, plain {plain}");
    }
}

/// Every voice alone, plain then accented, at 44.1 and 96 kHz.
#[test]
fn single_voices_at_other_rates() {
    run_loud_group("single_rates", 22, 0.3);
}

/// Every knob of every voice at 0 and at 1, with an accented retrigger.
#[test]
fn knob_extremes() {
    run_group("extremes", 54, |_, _| {});
}

/// The whole kit playing a pattern at 48, 44.1, 96 and 88.2 kHz and in different block sizes.
#[test]
fn patterns() {
    run_loud_group("pattern", 8, 0.8);
}

/// 1, 8, 22.05 and 192 kHz: the frequency limits of the filters and oscillators come into play.
#[test]
fn unusual_sample_rates() {
    run_loud_group("odd_rates", 4, 0.5);
}

/// Every voice retriggered rapidly, around the length of the de-click.
#[test]
fn rapid_retriggers() {
    run_group("retrigger", 22, |_, _| {});
}

/// The closed hat choking the open hat.
#[test]
fn hat_choke() {
    run_group("choke", 25, |_, _| {});
}

/// Untriggered kit, reset, level / decay / accent moves while sounding, unknown names, values
/// and voice indexes out of range, muted voices, all voices at once.
#[test]
fn edge_cases() {
    run_group("edges", 12, |name, out| {
        if name == "kit_b_edge_untriggered" {
            assert_eq!(peak(out), 0.0, "{name}: an untriggered kit makes a sound");
        }
    });
}

/// Randomized scenarios: random knobs, hits, rolls, chokes, resets and block sizes.
#[test]
fn randomized() {
    run_loud_group("fuzz", 20, 0.2);
}

/// All eleven voices hammered with hits a few samples apart while knobs move.
#[test]
fn randomized_dense() {
    run_loud_group("fuzz_dense", 4, 0.5);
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
