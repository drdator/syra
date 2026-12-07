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

/// One hit of `voice` at 48 kHz, ten seconds of it, with its knobs set as in `before` ahead of the
/// hit and as in `after` just after it.
fn hit(voice: &str, before: &[(&str, f64)], after: &[(&str, f64)]) -> Vec<f32> {
    let mut kit = KitA::new(48000.0);
    for (name, v) in before {
        kit.set_voice_param(voice, name, *v);
    }
    let mut out = vec![0.0f32; 480_000];
    kit.trigger(KIT_A_VOICES.iter().position(|&v| v == voice).unwrap(), false);
    for (name, v) in after {
        kit.set_voice_param(voice, name, *v);
    }
    kit.process(&mut out, 0, 480_000);
    out
}

fn bits(x: &[f32]) -> Vec<u32> {
    x.iter().map(|v| v.to_bits()).collect()
}

/// Where a sound ends, in samples.
fn end(x: &[f32]) -> usize {
    x.iter().rposition(|&v| v != 0.0).map_or(0, |i| i + 1)
}

/// Sign changes in the first `n` samples of a sound averaged over `smooth` samples (which keeps
/// what is above the pitch out of the count): fewer the lower the sound.
fn crossings(x: &[f32], n: usize, smooth: usize) -> usize {
    let y: Vec<f64> = x[..n].windows(smooth).map(|w| w.iter().map(|&v| v as f64).sum()).collect();
    y.windows(2).filter(|w| (w[0] < 0.0) != (w[1] < 0.0)).count()
}

/// Knobs that were added to voices with a fixed sound: at their defaults the voice renders what
/// it did before it had them, to the bit, so songs from before sound the same.
#[test]
fn added_knobs_at_their_defaults_change_nothing() {
    for (voice, name, default) in ADDED_KNOBS {
        let plain = bits(&hit(voice, &[], &[]));
        assert_eq!(
            bits(&hit(voice, &[(name, default)], &[])),
            plain,
            "{voice} {name} at {default} is not {voice} untouched"
        );
    }
}

/// The decay knobs among them make the sound shorter and longer, around the default.
#[test]
fn added_decay_knobs() {
    for (voice, _, default) in ADDED_KNOBS.iter().filter(|k| k.1 == "decay") {
        let ends: Vec<usize> =
            [0.0, default / 2.0, *default, 1.0].iter().map(|&v| end(&hit(voice, &[("decay", v)], &[]))).collect();
        assert!(ends.windows(2).all(|w| w[0] < w[1]), "{voice} does not grow with its decay: {ends:?}");
        assert!(ends[0] * 2 < ends[2], "the shortest {voice} is not much shorter: {ends:?}");
        assert!(ends[3] < 480_000, "the longest {voice} does not ring out");
    }
}

/// The clap's tone knob: lower is lower in pitch and about as loud; and it waits for the next hit.
#[test]
fn clap_tone() {
    let plain = hit("cp", &[], &[]);
    assert_eq!(
        bits(&hit("cp", &[], &[("tone", 0.0)])),
        bits(&plain),
        "the tone knob changed a clap that was already sounding"
    );
    let rms = |x: &[f32]| (x[..4800].iter().map(|&v| (v as f64) * (v as f64)).sum::<f64>() / 4800.0).sqrt();
    let at = |v: f64| hit("cp", &[("tone", v)], &[]);
    let (low, high) = (at(0.0), at(1.0));
    let counts: Vec<usize> =
        [&low, &at(0.25), &plain, &at(0.75), &high].iter().map(|x| crossings(x, 4800, 1)).collect();
    assert!(counts.windows(2).all(|w| w[0] < w[1]), "the clap does not rise with its tone: {counts:?}");
    assert!(counts[0] * 2 < counts[2], "the lowest clap is not much lower: {counts:?}");
    for (name, x) in [("lowest", &low), ("highest", &high)] {
        let ratio = rms(x) / rms(&plain);
        assert!((0.6..1.6).contains(&ratio), "the {name} clap is {ratio} times as loud as the plain one");
    }
}

/// The knobs added to voices that had a fixed sound, with the default of each.
const ADDED_KNOBS: [(&str, &str, f64); 10] = [
    ("bd", "tune", 0.5),
    ("sd", "tune", 0.5),
    ("lt", "decay", 0.4),
    ("mt", "decay", 0.4),
    ("ht", "decay", 0.4),
    ("cp", "tone", 0.5),
    ("cp", "decay", 0.7),
    ("cb", "tune", 0.5),
    ("cb", "decay", 0.4),
    ("ch", "decay", 0.4),
];

/// The tune knobs among them: an octave from end to end, and they wait for the next hit.
#[test]
fn added_tune_knobs() {
    // Per voice: the knobs that leave the pitch alone to hear, how much of the hit to look at and
    // how much to smooth it.
    let cases: [(&str, &[(&str, f64)], usize, usize); 3] =
        [("bd", &[], 19_200, 48), ("sd", &[("snappy", 0.0)], 2400, 96), ("cb", &[], 4800, 1)];
    for (voice, fixed, n, smooth) in cases {
        let at = |tune: f64| hit(voice, &[fixed, &[("tune", tune)]].concat(), &[]);
        let plain = hit(voice, fixed, &[]);
        assert_eq!(
            bits(&hit(voice, fixed, &[("tune", 0.0)])),
            bits(&plain),
            "the tune knob changed a {voice} that was already sounding"
        );
        let counts = [crossings(&at(0.0), n, smooth), crossings(&plain, n, smooth), crossings(&at(1.0), n, smooth)];
        assert!(counts.windows(2).all(|w| w[0] < w[1]), "{voice} does not rise with its tune: {counts:?}");
        let octave = counts[2] as f64 / counts[0] as f64;
        assert!(
            (1.6..2.4).contains(&octave),
            "{voice}: {octave} from one end of the tune knob to the other: {counts:?}"
        );
    }
}

/// Random knob values, hits, retriggers, chokes, resets and call sizes.
#[test]
fn randomized() {
    check_group("fuzz", 20, |name, _, out| assert!(peak(out) > 0.05, "{name}: peak {}", peak(out)));
}
