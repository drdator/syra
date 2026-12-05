#![cfg(feature = "fx_time")]
//! Parity of the time-based effects (`Delay`, `Reverb`, `PatternFilter`) with the TypeScript
//! units. The scenarios and what TypeScript rendered for them come from
//! `rust/parity/fx_time.ref.ts` (the format is described there); this file replays every scenario
//! in `fx_time_manifest.json` on the Rust units and compares.
//!
//! Generate the references first (from the repo root):
//! `npx vitest run --config rust/parity/vitest.config.ts fx_time.ref`

mod common;

use serde_json::Value;
use syra_engine::dsp::fx::{Delay, PatternFilter, Reverb};

/// The limit PORTING.md sets for the largest difference.
const TOL: f64 = 1e-5;

enum Op {
    Param(String, f64),
    Time(f64),
    Trigger,
    Reset,
    Process(usize),
}

struct Scenario {
    name: String,
    unit: String,
    group: String,
    sr: f64,
    total: usize,
    input: Option<String>,
    bg_l: Option<String>,
    bg_r: Option<String>,
    ops: Vec<Op>,
}

/// A double from its two 32-bit halves `[high, low]`.
fn from_bits(v: &Value) -> f64 {
    let hi = v[0].as_u64().expect("bits[0]");
    let lo = v[1].as_u64().expect("bits[1]");
    assert!(hi <= u32::MAX as u64 && lo <= u32::MAX as u64);
    f64::from_bits((hi << 32) | lo)
}

fn text(v: &Value) -> String {
    v.as_str().expect("a string").to_string()
}

fn optional_text(v: &Value) -> Option<String> {
    if v.is_null() {
        None
    } else {
        Some(text(v))
    }
}

fn load_scenario(name: &str) -> Scenario {
    let j = common::load_json(name);
    let ops = j["ops"]
        .as_array()
        .expect("ops")
        .iter()
        .map(|o| match o["op"].as_str().expect("op") {
            "param" => Op::Param(text(&o["name"]), from_bits(&o["bits"])),
            "time" => Op::Time(from_bits(&o["bits"])),
            "trigger" => Op::Trigger,
            "reset" => Op::Reset,
            "process" => Op::Process(o["n"].as_u64().expect("n") as usize),
            other => panic!("{name}: unknown operation {other}"),
        })
        .collect();
    Scenario {
        name: text(&j["name"]),
        unit: text(&j["unit"]),
        group: text(&j["group"]),
        sr: j["sr"].as_f64().expect("sr"),
        total: j["total"].as_u64().expect("total") as usize,
        input: optional_text(&j["input"]),
        bg_l: optional_text(&j["bgL"]),
        bg_r: optional_text(&j["bgR"]),
        ops,
    }
}

/// `total` samples of a signal file: cut off, or continued with silence.
fn padded(name: &Option<String>, total: usize) -> Vec<f32> {
    let mut out = vec![0.0f32; total];
    if let Some(name) = name {
        let s = common::load_f32(name);
        let n = s.len().min(total);
        out[..n].copy_from_slice(&s[..n]);
    }
    out
}

/// Calls `f(a, b)` for `[from, from + n)`: once, or in pieces of at most `chunk` samples.
fn pieces(from: usize, n: usize, chunk: usize, mut f: impl FnMut(usize, usize)) {
    if chunk == 0 || n == 0 {
        f(from, from + n);
        return;
    }
    let end = from + n;
    let mut a = from;
    while a < end {
        let b = (a + chunk).min(end);
        f(a, b);
        a = b;
    }
}

enum Send {
    Delay(Delay),
    Reverb(Reverb),
}

/// Renders a scenario with the Rust unit. `chunk` > 0 cuts every process call into pieces of at
/// most that many samples (which must not change the result).
fn render(sc: &Scenario, chunk: usize) -> Vec<f32> {
    let mut input = padded(&sc.input, sc.total);
    let mut pos = 0;
    if sc.unit == "pattern_filter" {
        let mut filter = PatternFilter::new(sc.sr);
        for op in &sc.ops {
            match op {
                Op::Param(name, value) => filter.set_param(name, *value),
                Op::Trigger => filter.trigger(),
                Op::Reset => filter.reset(),
                Op::Process(n) => {
                    pieces(pos, *n, chunk, |a, b| filter.process(&mut input, a, b));
                    pos += n;
                }
                Op::Time(_) => panic!("{}: a time on a pattern filter", sc.name),
            }
        }
        assert_eq!(pos, sc.total, "{}: the process calls do not add up", sc.name);
        return input;
    }
    let mut fx = match sc.unit.as_str() {
        "delay" => Send::Delay(Delay::new(sc.sr)),
        "reverb" => Send::Reverb(Reverb::new(sc.sr)),
        other => panic!("{}: unknown unit {other}", sc.name),
    };
    let mut l = padded(&sc.bg_l, sc.total);
    let mut r = padded(&sc.bg_r, sc.total);
    for op in &sc.ops {
        match (op, &mut fx) {
            (Op::Param(name, value), Send::Delay(d)) => d.set_param(name, *value),
            (Op::Param(name, value), Send::Reverb(v)) => v.set_param(name, *value),
            (Op::Time(seconds), Send::Delay(d)) => d.set_time(*seconds),
            (Op::Reset, Send::Delay(d)) => d.reset(),
            (Op::Reset, Send::Reverb(v)) => v.reset(),
            (Op::Process(n), Send::Delay(d)) => {
                pieces(pos, *n, chunk, |a, b| d.process(&input, &mut l, &mut r, a, b));
                pos += n;
            }
            (Op::Process(n), Send::Reverb(v)) => {
                pieces(pos, *n, chunk, |a, b| v.process(&input, &mut l, &mut r, a, b));
                pos += n;
            }
            _ => panic!("{}: operation does not fit a {}", sc.name, sc.unit),
        }
    }
    assert_eq!(pos, sc.total, "{}: the process calls do not add up", sc.name);
    l.extend_from_slice(&r);
    l
}

/// The scenarios of one unit, in the order they were generated.
fn scenarios(unit: &str) -> Vec<Scenario> {
    let manifest = common::load_json("fx_time_manifest");
    manifest["scenarios"]
        .as_array()
        .expect("scenarios")
        .iter()
        .filter(|e| e["unit"] == unit)
        .map(|e| load_scenario(e["name"].as_str().expect("name")))
        .collect()
}

fn peak(x: &[f32]) -> f64 {
    x.iter().fold(0.0f64, |m, &v| m.max((v as f64).abs()))
}

#[derive(Default)]
struct Group {
    name: String,
    scenarios: usize,
    samples: usize,
    max_abs: f64,
    worst: String,
    inexact: usize,
    peak: f64,
}

/// Replays every scenario of `unit`, compares each with its reference and prints a line per
/// scenario group. Returns the number of randomized scenarios.
fn check_unit(unit: &str) -> usize {
    let mut groups: Vec<Group> = Vec::new();
    for sc in scenarios(unit) {
        let actual = render(&sc, 0);
        let expected = common::load_f32(&sc.name);
        let d = common::assert_close(&sc.name, &actual, &expected, TOL);
        if !groups.iter().any(|g| g.name == sc.group) {
            groups.push(Group { name: sc.group.clone(), ..Group::default() });
        }
        let g = groups.iter_mut().find(|g| g.name == sc.group).unwrap();
        g.scenarios += 1;
        g.samples += d.len;
        g.inexact += d.inexact;
        g.peak = g.peak.max(peak(&expected));
        if d.max_abs > g.max_abs || g.worst.is_empty() {
            g.max_abs = d.max_abs;
            g.worst = sc.name.clone();
        }
    }
    assert!(!groups.is_empty(), "no scenarios for {unit}: generate the references first");
    for g in &groups {
        println!(
            "summary {unit} / {}: {} scenarios, {} samples (peak {:.3}), largest max |diff| {:.3e} ({}), {} not bit-identical",
            g.name, g.scenarios, g.samples, g.peak, g.max_abs, g.worst, g.inexact
        );
    }
    groups.iter().find(|g| g.name == "fuzz").map_or(0, |g| g.scenarios)
}

#[test]
fn delay_matches_typescript() {
    assert!(check_unit("delay") >= 20);
}

#[test]
fn reverb_matches_typescript() {
    assert!(check_unit("reverb") >= 20);
}

#[test]
fn pattern_filter_matches_typescript() {
    assert!(check_unit("pattern_filter") >= 20);
}

/// Where the process calls are cut must not change a single bit: the `chunk` scenarios (one
/// scenario written in several splits) render the same, and so does any scenario when every one of
/// its calls is cut further.
#[test]
fn sub_block_split_does_not_change_the_output() {
    fn same_bits(a: &[f32], b: &[f32]) -> bool {
        a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.to_bits() == y.to_bits())
    }
    for unit in ["delay", "reverb", "pattern_filter"] {
        let all = scenarios(unit);
        let mut first: Option<(usize, Vec<f32>)> = None;
        let mut checked = 0;
        let mut fuzz = 0;
        for sc in &all {
            let is_fuzz = sc.group == "fuzz";
            if sc.group != "chunk" && !(is_fuzz && fuzz < 6) {
                continue;
            }
            let whole = render(sc, 0);
            if is_fuzz {
                fuzz += 1;
            } else {
                // the same scenario in another split (per sample rate)
                match &first {
                    Some((total, out)) if *total == sc.total => {
                        assert!(same_bits(&whole, out), "{}: differs from the first split", sc.name)
                    }
                    _ => first = Some((sc.total, whole.clone())),
                }
            }
            for chunk in [1, 16, 37, 1000] {
                assert!(same_bits(&render(sc, chunk), &whole), "{}: differs when cut into pieces of {chunk}", sc.name);
            }
            checked += 1;
        }
        assert!(checked >= 12, "{unit}: only {checked} scenarios to check");
        println!("split {unit}: {checked} scenarios bit-identical in every split");
    }
}
