#![cfg(feature = "bass")]
mod common;

// The bass voice: replays the scenarios written by `rust/scenarios/bass.gen.ts` and checks what is
// rendered from them against `golden/bass.txt`. See TESTING.md.
//
//   npx vitest run --config rust/scenarios/vitest.config.ts bass.gen        (from the repo root)
//   CARGO_TARGET_DIR=target/bass cargo test --no-default-features --features bass -- --nocapture
//
// The voice is checked as it is heard: f32 samples. Its parts (oscillator, ladder, decimator, knob
// curves) are checked alone as well, in double precision, so that a change in the voice can be
// traced to the part it comes from.

use std::collections::BTreeMap;

use common::Golden;
use serde_json::Value;
use syra_engine::dsp::bass::bass_voice::{decay_seconds_for, reso_to_feedback, slide_tau_for};
use syra_engine::dsp::bass::decimator::Decimator2;
use syra_engine::dsp::bass::diode_ladder::{tanh_approx, DiodeLadder};
use syra_engine::dsp::bass::oscillator::BassOscillator;
use syra_engine::dsp::bass::BassVoice;

/// The golden file of these tests.
const SUITE: &str = "bass";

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

/// What the voice renders from a scenario.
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

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0, |m, v| m.max(v.abs()))
}

/// Replay every scenario of a group and check what it renders. Prints a line for the group.
fn voice_group(group: &str, at_least: usize) -> Coverage {
    let index = common::load_json("bass_index");
    let names = names(&index, group);
    assert!(names.len() >= at_least, "group {group}: {} scenarios, expected at least {at_least}", names.len());
    let mut coverage = Coverage::default();
    let mut samples = 0usize;
    for name in &names {
        let scenario = common::load_json(name);
        coverage.add(&scenario);
        let out = render(&scenario);
        // Every scenario makes a sound, and the voice stays within full scale.
        let peak = peak(&out);
        assert!(peak > 0.01 && peak <= 1.0, "{name}: peak {peak}");
        samples += common::assert_golden(SUITE, name, &out).len;
    }
    println!(
        "bass summary voice [{group}]: {} scenarios ({:.1} to {:.1} s, by rate {:?}), {samples} samples; \
         {} notes ({} accented, {} slid), {} knob changes ({} out of range or not finite, {} unknown names), \
         {} blocks ({} empty, {} not a multiple of 8), {} scenarios with a reset",
        names.len(),
        coverage.shortest_seconds,
        coverage.longest_seconds,
        coverage.rates,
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
    // what the randomized scenarios are there to cover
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

fn summary(what: &str, goldens: &[Golden]) {
    println!(
        "bass summary {what}: {} scenarios, {} doubles",
        goldens.len(),
        goldens.iter().map(|g| g.len).sum::<usize>()
    );
}

fn indices(v: &Value) -> Vec<usize> {
    v.as_array().expect("a list of indices").iter().map(|i| i.as_u64().expect("an index") as usize).collect()
}

#[test]
fn oscillator_alone() {
    let index = common::load_json("bass_index");
    let mut goldens = Vec::new();
    for name in names(&index, "osc") {
        let meta = common::load_json(name);
        let resets = indices(&meta["resets"]);
        let dt = common::load_f64(&format!("{name}_dt"));
        let mix = common::load_f64(&format!("{name}_mix"));
        let mut osc = BassOscillator::new(meta["sampleRate"].as_f64().expect("sampleRate"));
        let mut y = Vec::with_capacity(dt.len());
        for i in 0..dt.len() {
            if resets.contains(&i) {
                osc.reset();
            }
            osc.mix = mix[i];
            y.push(osc.next(dt[i]));
        }
        goldens.push(common::assert_golden64(SUITE, name, &y));
    }
    assert!(goldens.len() >= 5);
    summary("oscillator", &goldens);
}

#[test]
fn diode_ladder_alone() {
    let index = common::load_json("bass_index");
    let mut goldens = Vec::new();
    for name in names(&index, "ladder") {
        let meta = common::load_json(name);
        let resets = indices(&meta["resets"]);
        let flush_every = meta["flushEvery"].as_u64().expect("flushEvery") as usize;
        let x = common::load_f64(&format!("{name}_x"));
        let fr = common::load_f64(&format!("{name}_fr"));
        let k = common::load_f64(&format!("{name}_k"));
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
        match name {
            // More feedback than the voice ever asks for: the loop still oscillates at the end.
            "bass_ladder_selfosc" => {
                let top = y[29000..].iter().fold(f64::MIN, |m, &v| m.max(v));
                assert!(top > 0.01, "{name}: died away, the top of the last samples is {top}");
            }
            // A burst, then silence: the states fall below the flush threshold, and from there on the
            // output is exactly zero, until the burst at 80000.
            "bass_ladder_flush" => {
                let first_zero = 2000 + y[2000..].iter().position(|&v| v == 0.0).expect("an exact zero");
                assert!(first_zero > 10000 && first_zero < 70000, "{name}: first exact zero at {first_zero}");
                assert!(y[first_zero..80000].iter().all(|&v| v == 0.0), "{name}: sound after the flush");
                assert!(y[80000..].iter().any(|&v| v != 0.0), "{name}: the second burst is silent");
            }
            _ => {}
        }
        goldens.push(common::assert_golden64(SUITE, name, &y));
    }
    assert!(goldens.len() >= 5);
    summary("diode ladder", &goldens);
}

#[test]
fn decimator_alone() {
    let index = common::load_json("bass_index");
    let mut goldens = Vec::new();
    for name in names(&index, "decim") {
        let meta = common::load_json(name);
        let resets = indices(&meta["resets"]);
        let x = common::load_f64(&format!("{name}_x"));
        let mut decim = Decimator2::new();
        let mut y = Vec::with_capacity(x.len() / 2);
        for i in 0..x.len() / 2 {
            if resets.contains(&i) {
                decim.reset();
            }
            y.push(decim.process(x[2 * i], x[2 * i + 1]));
        }
        goldens.push(common::assert_golden64(SUITE, name, &y));
    }
    assert!(goldens.len() >= 4);
    summary("decimator", &goldens);
}

/// The knob curves and the ladder's tanh approximation, at the arguments bass.gen.ts wrote: inside,
/// at and far beyond the ends of their ranges.
#[test]
fn knob_curves_and_tanh_approximation() {
    let knobs = common::load_f64("bass_curve_knob");
    let curve = |f: fn(f64) -> f64| knobs.iter().map(|&x| f(x)).collect::<Vec<f64>>();
    let goldens = [
        common::assert_golden64(SUITE, "bass_curve_decay", &curve(decay_seconds_for)),
        common::assert_golden64(SUITE, "bass_curve_slide", &curve(slide_tau_for)),
        common::assert_golden64(SUITE, "bass_curve_reso", &curve(reso_to_feedback)),
    ];
    summary("knob curves", &goldens);

    let xs = common::load_f64("bass_curve_tanh_x");
    let tanh: Vec<f64> = xs.iter().map(|&x| tanh_approx(x)).collect();
    summary("tanh approximation", &[common::assert_golden64(SUITE, "bass_curve_tanh", &tanh)]);
}
