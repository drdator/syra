#![cfg(feature = "bass")]
mod common;

// Parity of the bass voice with the TypeScript one. `rust/parity/bass.ref.ts` writes the scenarios
// and what the TypeScript units render from them; the tests here replay them. See PORTING.md.
//
//   npx vitest run --config rust/parity/vitest.config.ts bass.ref        (from the repo root)
//   CARGO_TARGET_DIR=target/bass cargo test --no-default-features --features bass -- --nocapture
//
// The voice is compared as it is heard: f32 samples, within TOL. Its parts (oscillator, ladder,
// decimator, knob curves) are compared alone as well, in double precision, so that a difference
// in the voice can be traced to the part it comes from.

use std::collections::BTreeMap;

use serde_json::Value;
use syra_engine::dsp::bass::bass_voice::{decay_seconds_for, reso_to_feedback, slide_tau_for};
use syra_engine::dsp::bass::decimator::Decimator2;
use syra_engine::dsp::bass::diode_ladder::{tanh_approx, DiodeLadder};
use syra_engine::dsp::bass::oscillator::BassOscillator;
use syra_engine::dsp::bass::BassVoice;
use syra_engine::math;

/// Limit for the voice's renders (PORTING.md, "Tolerance").
const TOL: f64 = 1e-5;
/// The share of a group's samples that may differ from the reference at all. The library
/// functions that differ from JavaScript's in the last place (see `math_calls_of_the_voice`)
/// flip the rounding of a sample in a million; a single `f32` where the TypeScript voice has a
/// double flips most of them, and still stays far below TOL.
const INEXACT_SHARE: f64 = 1e-3;
/// Limit for the parts, compared as doubles. Their values are of the order of 1. The scenarios
/// that bass.ref.ts marks `exact` must come out bit for bit on top of that.
const TOL64: f64 = 1e-12;

// ---- the voice --------------------------------------------------------------------------------

/// A number of a scenario: JSON cannot carry NaN and the infinities, so those are strings.
fn num(v: &Value) -> f64 {
    match v {
        Value::String(s) => match s.as_str() {
            "NaN" => f64::NAN,
            "Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            other => panic!("not a number: {other:?}"),
        },
        other => other.as_f64().unwrap_or_else(|| panic!("not a number: {other}")),
    }
}

fn names<'a>(index: &'a Value, group: &str) -> Vec<&'a str> {
    index[group]
        .as_array()
        .unwrap_or_else(|| panic!("bass_index.json has no group {group:?}"))
        .iter()
        .map(|n| n.as_str().expect("a name"))
        .collect()
}

fn ops(scenario: &Value) -> &Vec<Value> {
    scenario["ops"].as_array().expect("ops")
}

fn op_name(op: &Value) -> &str {
    op["op"].as_str().expect("op")
}

/// What the Rust voice renders from a scenario.
fn render(scenario: &Value) -> Vec<f32> {
    let total: usize =
        ops(scenario).iter().filter(|o| op_name(o) == "process").map(|o| o["n"].as_u64().expect("n") as usize).sum();
    // Not zeros: a sample that `process` fails to write must show.
    let mut out = vec![7.0f32; total];
    let mut voice = BassVoice::new(scenario["sampleRate"].as_f64().expect("sampleRate"));
    let mut pos = 0;
    for o in ops(scenario) {
        match op_name(o) {
            "param" => voice.set_param(o["name"].as_str().expect("name"), num(&o["value"])),
            "noteOn" => {
                let accent = o["accent"].as_bool().expect("accent");
                let slide = o["slide"].as_bool().expect("slide");
                voice.note_on(num(&o["note"]), accent, slide)
            }
            "noteOff" => voice.note_off(),
            "reset" => voice.reset(),
            "process" => {
                let n = o["n"].as_u64().expect("n") as usize;
                voice.process(&mut out, pos, pos + n);
                pos += n;
            }
            other => panic!("unknown op {other:?}"),
        }
    }
    out
}

/// What a group of scenarios exercises, counted from the scenarios themselves.
#[derive(Default)]
struct Coverage {
    /// scenarios per sample rate
    rates: BTreeMap<u64, usize>,
    /// scenarios with a reset after the first rendered sample
    with_reset: usize,
    notes: usize,
    slides: usize,
    accents: usize,
    params: usize,
    /// knob values outside 0..1 or not finite
    wild_params: usize,
    unknown_params: usize,
    blocks: usize,
    empty_blocks: usize,
    /// blocks that are not a multiple of 8 samples
    odd_blocks: usize,
    longest_seconds: f64,
    shortest_seconds: f64,
}

impl Coverage {
    fn add(&mut self, scenario: &Value) {
        let rate = scenario["sampleRate"].as_u64().expect("sampleRate");
        *self.rates.entry(rate).or_default() += 1;
        let mut rendered = 0u64;
        let mut reset = false;
        for o in ops(scenario) {
            match op_name(o) {
                "param" => {
                    self.params += 1;
                    let v = num(&o["value"]);
                    if !(0.0..=1.0).contains(&v) {
                        self.wild_params += 1;
                    }
                    let known = ["wave", "tune", "cutoff", "reso", "envmod", "decay", "accent", "slide"];
                    if !known.contains(&o["name"].as_str().expect("name")) {
                        self.unknown_params += 1;
                    }
                }
                "noteOn" => {
                    self.notes += 1;
                    self.slides += o["slide"].as_bool().expect("slide") as usize;
                    self.accents += o["accent"].as_bool().expect("accent") as usize;
                }
                "reset" => reset |= rendered > 0,
                "process" => {
                    let n = o["n"].as_u64().expect("n");
                    rendered += n;
                    self.blocks += 1;
                    self.empty_blocks += (n == 0) as usize;
                    self.odd_blocks += (n % 8 != 0) as usize;
                }
                _ => {}
            }
        }
        self.with_reset += reset as usize;
        let seconds = rendered as f64 / rate as f64;
        self.longest_seconds = self.longest_seconds.max(seconds);
        self.shortest_seconds = if self.shortest_seconds == 0.0 { seconds } else { self.shortest_seconds.min(seconds) };
    }
}

/// Replay every scenario of a group and compare. Prints a line per scenario and one for the group.
fn voice_group(group: &str, at_least: usize) -> Coverage {
    let index = common::load_json("bass_index");
    let names = names(&index, group);
    assert!(names.len() >= at_least, "group {group}: {} scenarios, expected at least {at_least}", names.len());
    let mut coverage = Coverage::default();
    let (mut samples, mut inexact, mut worst, mut worst_name) = (0usize, 0usize, 0.0f64, "");
    for name in &names {
        let scenario = common::load_json(name);
        coverage.add(&scenario);
        let d = common::assert_close(name, &render(&scenario), &common::load_f32(name), TOL);
        samples += d.len;
        inexact += d.inexact;
        if d.max_abs >= worst {
            worst = d.max_abs;
            worst_name = name;
        }
    }
    println!(
        "parity summary bass voice [{group}]: {} scenarios ({:.1} to {:.1} s, by rate {:?}), {samples} samples, \
         largest max |diff| {worst:.3e} ({worst_name}), {inexact} not bit-identical ({:.4}%); \
         {} notes ({} accented, {} slid), {} knob changes ({} out of range or not finite, {} unknown names), \
         {} blocks ({} empty, {} not a multiple of 8), {} scenarios with a reset",
        names.len(),
        coverage.shortest_seconds,
        coverage.longest_seconds,
        coverage.rates,
        100.0 * inexact as f64 / samples.max(1) as f64,
        coverage.notes,
        coverage.accents,
        coverage.slides,
        coverage.params,
        coverage.wild_params,
        coverage.unknown_params,
        coverage.blocks,
        coverage.empty_blocks,
        coverage.odd_blocks,
        coverage.with_reset,
    );
    assert!(
        inexact as f64 <= INEXACT_SHARE * samples as f64,
        "group {group}: {inexact} of {samples} samples are not bit-identical: more than rounding in the last place \
         explains"
    );
    coverage
}

#[test]
fn voice_default_settings() {
    let c = voice_group("default", 6);
    for rate in [44100, 48000, 88200, 96000] {
        assert!(c.rates.contains_key(&rate), "no scenario at {rate}");
    }
}

#[test]
fn voice_busy_pattern_with_other_settings() {
    voice_group("pattern", 8);
}

#[test]
fn voice_every_corner_of_the_knob_space() {
    voice_group("corners", 64);
}

#[test]
fn voice_randomized_scenarios() {
    let c = voice_group("fuzz", 20);
    // what PORTING.md asks of the randomized scenarios
    for rate in [44100, 48000, 96000] {
        assert!(c.rates.contains_key(&rate), "no scenario at {rate}");
    }
    assert!(c.shortest_seconds >= 1.0 && c.longest_seconds <= 3.0);
    assert!(c.with_reset >= 5, "resets in {} scenarios only", c.with_reset);
    assert!(c.empty_blocks > 0 && c.odd_blocks > 0);
    assert!(c.wild_params > 0 && c.unknown_params > 0);
    assert!(c.slides > 0 && c.accents > 0);
}

#[test]
fn voice_edge_cases() {
    let c = voice_group("edge", 12);
    assert!(c.with_reset >= 1 && c.empty_blocks > 0);
}

/// `process` writes out[from..to) and nothing else; an empty range changes nothing at all.
#[test]
fn voice_writes_only_its_range() {
    let run = |empty_blocks: bool| {
        let mut voice = BassVoice::new(48000.0);
        voice.note_on(36.0, true, false);
        let mut buf = vec![7.0f32; 64];
        if empty_blocks {
            voice.process(&mut buf, 5, 5);
            voice.process(&mut buf, 64, 64);
            voice.process(&mut buf, 0, 0);
            assert!(buf.iter().all(|&x| x == 7.0));
        }
        voice.process(&mut buf, 3, 40);
        if empty_blocks {
            voice.process(&mut buf, 40, 40);
        }
        voice.process(&mut buf, 40, 61);
        buf
    };
    let buf = run(true);
    assert!(buf[..3].iter().chain(&buf[61..]).all(|&x| x == 7.0));
    assert!(buf[3..61].iter().all(|&x| x != 7.0 && x.is_finite()));
    assert!(buf[3..61].iter().any(|&x| x != 0.0));
    assert_eq!(buf, run(false));
}

// ---- the parts, in double precision --------------------------------------------------------------

/// A reference written by `writeF64(name, data)` in bass.ref.ts: little-endian f64.
fn load_f64(name: &str) -> Vec<f64> {
    let path = common::out_dir().join(format!("{name}.f64"));
    let bytes = std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read {}: {e}\nGenerate the references first: \
             npx vitest run --config rust/parity/vitest.config.ts bass.ref",
            path.display()
        )
    });
    assert!(bytes.len() % 8 == 0, "{name}.f64: length is not a multiple of 8");
    bytes.chunks_exact(8).map(|b| f64::from_le_bytes(b.try_into().expect("8 bytes"))).collect()
}

/// Position of a double among all doubles in order, so that the difference of two positions is
/// their distance in representable values ("units in the last place").
fn position(x: f64) -> i128 {
    let bits = x.to_bits();
    let magnitude = (bits & 0x7fff_ffff_ffff_ffff) as i128;
    if bits >> 63 == 1 {
        -magnitude
    } else {
        magnitude
    }
}

struct Diff64 {
    len: usize,
    max_abs: f64,
    /// Values that are not bit-identical, and the largest distance in units in the last place.
    inexact: usize,
    max_ulps: u128,
}

/// Compare doubles; fail if the largest difference exceeds `tol`. Prints a line, with the
/// distance in units in the last place if `ulps` (it says something about the values of a
/// function, nothing about a signal that crosses zero).
fn assert_close64(label: &str, actual: &[f64], expected: &[f64], tol: f64, ulps: bool) -> Diff64 {
    let (len, expected_len) = (actual.len(), expected.len());
    assert_eq!(len, expected_len, "{label}: lengths differ: rust {len} vs reference {expected_len}");
    let mut d = Diff64 { len: actual.len(), max_abs: 0.0, inexact: 0, max_ulps: 0 };
    let mut at = 0;
    for (i, (&a, &e)) in actual.iter().zip(expected).enumerate() {
        assert!(a.is_finite() && e.is_finite(), "{label}: not finite at {i}: rust {a}, reference {e}");
        if a.to_bits() == e.to_bits() {
            continue;
        }
        d.inexact += 1;
        d.max_ulps = d.max_ulps.max((position(a) - position(e)).unsigned_abs());
        let x = (a - e).abs();
        if x > d.max_abs {
            d.max_abs = x;
            at = i;
        }
    }
    let apart = if ulps { format!(" (at most {} ulp apart)", d.max_ulps) } else { String::new() };
    println!(
        "parity {label}: {} doubles, max |diff| {:.3e} at {at}, {} not bit-identical{apart}",
        d.len, d.max_abs, d.inexact
    );
    assert!(
        d.max_abs <= tol,
        "parity {label}: max |diff| {:.3e} > {tol:.1e} at {at}: rust {:e}, reference {:e}",
        d.max_abs,
        actual[at],
        expected[at]
    );
    d
}

fn summary64(what: &str, diffs: &[Diff64]) {
    println!(
        "parity summary bass {what}: {} scenarios, {} doubles, largest max |diff| {:.3e}, {} not bit-identical",
        diffs.len(),
        diffs.iter().map(|d| d.len).sum::<usize>(),
        diffs.iter().map(|d| d.max_abs).fold(0.0, f64::max),
        diffs.iter().map(|d| d.inexact).sum::<usize>(),
    );
}

/// Compare a part's render with its reference: within TOL64, and bit for bit if the scenario is
/// marked `exact`.
fn assert_part(name: &str, meta: &Value, actual: &[f64]) -> Diff64 {
    let d = assert_close64(name, actual, &load_f64(name), TOL64, false);
    if meta["exact"].as_bool().expect("exact") {
        assert_eq!(
            d.inexact, 0,
            "{name}: {} of {} doubles are not bit-identical. Either the arithmetic is not the TypeScript unit's \
             (a reordered expression?), or a library function gives another last bit for one of this scenario's \
             few constants (see math_calls_of_the_voice)",
            d.inexact, d.len
        );
    }
    d
}

fn indices(v: &Value) -> Vec<usize> {
    v.as_array().expect("a list of indices").iter().map(|i| i.as_u64().expect("an index") as usize).collect()
}

#[test]
fn oscillator_alone() {
    let index = common::load_json("bass_index");
    let mut diffs = Vec::new();
    for name in names(&index, "osc") {
        let meta = common::load_json(name);
        let resets = indices(&meta["resets"]);
        let dt = load_f64(&format!("{name}_dt"));
        let mix = load_f64(&format!("{name}_mix"));
        let mut osc = BassOscillator::new(meta["sampleRate"].as_f64().expect("sampleRate"));
        let mut y = Vec::with_capacity(dt.len());
        for i in 0..dt.len() {
            if resets.contains(&i) {
                osc.reset();
            }
            osc.mix = mix[i];
            y.push(osc.next(dt[i]));
        }
        diffs.push(assert_part(name, &meta, &y));
    }
    assert!(diffs.len() >= 5);
    summary64("oscillator", &diffs);
}

#[test]
fn diode_ladder_alone() {
    let index = common::load_json("bass_index");
    let mut diffs = Vec::new();
    for name in names(&index, "ladder") {
        let meta = common::load_json(name);
        let resets = indices(&meta["resets"]);
        let flush_every = meta["flushEvery"].as_u64().expect("flushEvery") as usize;
        let x = load_f64(&format!("{name}_x"));
        let fr = load_f64(&format!("{name}_fr"));
        let k = load_f64(&format!("{name}_k"));
        let sample_rate = meta["sampleRate"].as_f64().expect("sampleRate");
        let mut ladder = DiodeLadder::new(sample_rate, meta["feedbackHpHz"].as_f64().expect("feedbackHpHz"));
        let mut y = Vec::with_capacity(x.len());
        for i in 0..x.len() {
            if resets.contains(&i) {
                ladder.reset();
            }
            if flush_every > 0 && i % flush_every == 0 {
                ladder.flush();
            }
            ladder.set_cutoff(fr[i]);
            ladder.k = k[i];
            y.push(ladder.process(x[i]));
        }
        diffs.push(assert_part(name, &meta, &y));
    }
    assert!(diffs.len() >= 5);
    summary64("diode ladder", &diffs);
}

#[test]
fn decimator_alone() {
    let index = common::load_json("bass_index");
    let mut diffs = Vec::new();
    for name in names(&index, "decim") {
        let meta = common::load_json(name);
        let resets = indices(&meta["resets"]);
        let x = load_f64(&format!("{name}_x"));
        let mut decim = Decimator2::new();
        let mut y = Vec::with_capacity(x.len() / 2);
        for i in 0..x.len() / 2 {
            if resets.contains(&i) {
                decim.reset();
            }
            y.push(decim.process(x[2 * i], x[2 * i + 1]));
        }
        diffs.push(assert_part(name, &meta, &y));
    }
    assert!(diffs.len() >= 4);
    summary64("decimator", &diffs);
}

#[test]
fn knob_curves_and_tanh_approximation() {
    let knobs = load_f64("bass_curve_knob");
    let curve = |f: fn(f64) -> f64| knobs.iter().map(|&x| f(x)).collect::<Vec<f64>>();
    let diffs = [
        assert_close64("bass_curve_decay", &curve(decay_seconds_for), &load_f64("bass_curve_decay"), TOL64, true),
        assert_close64("bass_curve_slide", &curve(slide_tau_for), &load_f64("bass_curve_slide"), TOL64, true),
        assert_close64("bass_curve_reso", &curve(reso_to_feedback), &load_f64("bass_curve_reso"), TOL64, true),
    ];
    summary64("knob curves", &diffs);

    let xs = load_f64("bass_curve_tanh_x");
    let tanh: Vec<f64> = xs.iter().map(|&x| tanh_approx(x)).collect();
    let d = assert_close64("bass_curve_tanh", &tanh, &load_f64("bass_curve_tanh"), 0.0, true);
    assert_eq!(d.inexact, 0, "tanh_approx is plain arithmetic: it must be exact");
}

/// The library calls the voice makes per sample, against what JavaScript returned for the same
/// arguments. This is the port's noise floor rather than a check of it: where a function differs
/// from JavaScript's in the last place, samples of the voice are not bit-identical.
#[test]
fn math_calls_of_the_voice() {
    let report = |what: &str, input: &str, reference: &str, f: fn(f64) -> f64| {
        let actual: Vec<f64> = load_f64(input).iter().map(|&x| f(x)).collect();
        let expected = load_f64(reference);
        let d = assert_close64(&format!("{reference} [{what}]"), &actual, &expected, f64::INFINITY, true);
        // A unit in the last place of the function, perhaps doubled by the arithmetic around it.
        assert!(d.max_ulps <= 4, "{what}: {} units in the last place from JavaScript", d.max_ulps);
    };
    report("440 * pow(2, (semis - 69) / 12)", "bass_math_semis", "bass_math_pitch", |s| {
        440.0 * math::pow(2.0, (s - 69.0) / 12.0)
    });
    report("300 * pow(2, oct)", "bass_math_oct", "bass_math_cutoff", |o| 300.0 * math::pow(2.0, o));
    report("0.8 + 0.2 * tanh((v - 0.8) * 5)", "bass_math_over", "bass_math_ceiling", |v| {
        0.8 + 0.2 * math::tanh((v - 0.8) * 5.0)
    });
    report("tan(a)", "bass_math_angle", "bass_math_tan", math::tan);
    report("exp(a)", "bass_math_arg", "bass_math_exp", math::exp);

    let constants = [
        1.0 / math::ln(20.0),
        math::sin((std::f64::consts::PI * 31.0) / 2.0),
        math::pow(6.0, 0.0),
        math::pow(100.0, 0.7),
    ];
    let label = "bass_math_const [1/ln 20, sin(31 pi/2), pow(6, 0), pow(100, 0.7)]";
    assert_close64(label, &constants, &load_f64("bass_math_const"), 1e-14, true);
}
