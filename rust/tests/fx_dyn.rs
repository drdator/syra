#![cfg(feature = "fx_dyn")]
//! The dynamics half of the effects (half-band filters, distortion, compressor, limiter): replays
//! the scenarios written by `rust/scenarios/fx_dyn.gen.ts` and checks what the units render
//! against `golden/fx_dyn.txt`. See TESTING.md.
//!
//!   npx vitest run --config rust/scenarios/vitest.config.ts fx_dyn.gen     (from the repo root)
//!   CARGO_TARGET_DIR=target/fx_dyn cargo test --no-default-features --features fx_dyn -- --nocapture
//!
//! A scenario is a list of operations (`param`, `process`, `processStereo`, `reset`) replayed on
//! an input signal; see the generator for the format. Three things are pinned:
//!  - the rendered output (f32): `<scenario>_out0`, `<scenario>_out1`;
//!  - snapshots of the unit's internal doubles, which show what an f32 output hides (an
//!    expression evaluated in another order, say): `<scenario>_state`;
//!  - on their own, in f64: the half-band filters (taps, interpolator, decimator) and the pure
//!    helper functions (curves, parameter mappings, the make-up table).

mod common;

use std::collections::BTreeSet;

use syra_engine::dsp::fx::compressor::{ratio_for, static_gain_db, threshold_db_for};
use syra_engine::dsp::fx::distortion::{
    drive_for, fold_div_for, fold_for, hard_sat, makeup_for, shape_curve, soft_sat,
};
use syra_engine::dsp::fx::halfband::{halfband_taps, HalfbandDown, HalfbandUp};
use syra_engine::dsp::fx::limiter::LIMITER_CEILING;
use syra_engine::dsp::fx::{Compressor, Distortion, Limiter};

/// The golden file of these tests.
const SUITE: &str = "fx_dyn";

/// A double from its 64 bits as hex digits (how the scenarios carry parameter values).
fn from_bits(hex: &str) -> f64 {
    f64::from_bits(u64::from_str_radix(hex, 16).unwrap_or_else(|e| panic!("bad bits {hex:?}: {e}")))
}

// ------------------------------------------------------------------------------------------------
// the half-band filters and the helper functions on their own (in f64)

#[test]
fn halfband_filters() {
    let cases = common::load_json("fx_dyn_halfband");
    let cases = cases.as_array().unwrap();
    assert!(cases.len() >= 3);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let k = case["k"].as_u64().unwrap() as usize;
        let beta = case["beta"].as_f64().unwrap();
        let reset_at = case["resetAt"].as_u64().unwrap() as usize;

        common::assert_golden64(SUITE, &format!("{name}_taps"), &halfband_taps(k, beta));

        let x = common::load_f64(&format!("{name}_in"));
        let n = x.len();
        let mut up = HalfbandUp::new(k, beta);
        let mut down = HalfbandDown::new(k, beta);
        let mut up2 = HalfbandUp::new(k, beta);
        let mut down2 = HalfbandDown::new(k, beta);
        let mut y_up = vec![0.0; 2 * n];
        let mut y_down = vec![0.0; n / 2];
        let mut y_round = vec![0.0; n];
        for i in 0..n {
            if i == reset_at {
                up.reset();
                down.reset();
                up2.reset();
                down2.reset();
            }
            up.push(x[i]);
            y_up[2 * i] = up.out0;
            y_up[2 * i + 1] = up.out1;
            if i % 2 == 1 {
                y_down[i / 2] = down.push(x[i - 1], x[i]);
            }
            up2.push(x[i]);
            y_round[i] = down2.push(up2.out0, up2.out1);
        }
        // The input has a stretch at 6e7: what a full-scale-times-1e6 sample becomes at full drive.
        common::assert_golden64(SUITE, &format!("{name}_up"), &y_up);
        common::assert_golden64(SUITE, &format!("{name}_down"), &y_down);
        common::assert_golden64(SUITE, &format!("{name}_round"), &y_round);
    }
}

#[test]
fn helper_functions() {
    let list = common::load_json("fx_dyn_helpers");
    let mut seen = BTreeSet::new();
    for item in list.as_array().unwrap() {
        let fname = item["fn"].as_str().unwrap();
        let arity = item["arity"].as_u64().unwrap() as usize;
        let name = item["name"].as_str().unwrap();
        let args = common::load_f64(&format!("{name}_in"));
        assert_eq!(args.len() % arity, 0, "{fname}: whole calls");
        let f: fn(&[f64]) -> f64 = match fname {
            "driveFor" => |a| drive_for(a[0]),
            "foldFor" => |a| fold_for(a[0]),
            "foldDivFor" => |a| fold_div_for(a[0]),
            "thresholdDbFor" => |a| threshold_db_for(a[0]),
            "ratioFor" => |a| ratio_for(a[0]),
            "softSat" => |a| soft_sat(a[0]),
            "hardSat" => |a| hard_sat(a[0]),
            "shapeCurve" => |a| shape_curve(a[0], a[1], a[2], a[3]),
            "makeupFor" => |a| makeup_for(a[0], a[1]),
            "staticGainDb" => |a| static_gain_db(a[0], a[1], a[2]),
            other => panic!("unknown helper {other}"),
        };
        let actual: Vec<f64> = args.chunks_exact(arity).map(f).collect();
        // The arguments have NaN and the infinities among them. A NaN argument gives NaN, and so
        // does an infinite one in the saturators (infinity over infinity); the parameter mappings
        // clamp the infinities. Nothing else is NaN and nothing is infinite.
        for (i, (a, &y)) in args.chunks_exact(arity).zip(&actual).enumerate() {
            let nan = match fname {
                "softSat" | "hardSat" => !a[0].is_finite(),
                _ => a.iter().any(|v| v.is_nan()),
            };
            assert_eq!(y.is_nan(), nan, "{fname}{a:?} (call {i}) = {y:e}");
            assert!(!y.is_infinite(), "{fname}{a:?} (call {i}) = {y:e}");
        }
        // A golden holds finite values only (and the bits of a NaN are not the same on every
        // processor), so the NaNs checked above are left out of it.
        let finite: Vec<f64> = actual.iter().copied().filter(|y| !y.is_nan()).collect();
        let g = common::assert_golden64(SUITE, &format!("{name}_out"), &finite);
        println!(
            "fx_dyn helper {fname}: {} calls, {} of them NaN, peak {}",
            actual.len(),
            actual.len() - g.len,
            g.peak
        );
        seen.insert(fname.to_string());
    }
    assert_eq!(seen.len(), 10);
}

// ------------------------------------------------------------------------------------------------
// scenarios

#[derive(Debug)]
enum Unit {
    Distortion(Distortion),
    Compressor(Compressor),
    Limiter(Limiter),
}

/// `fooBar` -> `foo_bar`: the scenarios name the units' fields in camelCase.
fn snake(name: &str) -> String {
    let mut s = String::new();
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            s.push('_');
            s.push(c.to_ascii_lowercase());
        } else {
            s.push(c);
        }
    }
    s
}

/// Numeric fields of a unit, read from its `Debug` output (which prints every digit of an f64),
/// so the units need no accessors that only this test would use.
fn debug_fields(unit: &Unit, fields: &[String]) -> Vec<f64> {
    let debug = format!("{unit:?}");
    fields
        .iter()
        .map(|name| {
            let key = format!(", {name}: ");
            let at = debug.find(&key).unwrap_or_else(|| panic!("no field {name} in {debug}")) + key.len();
            let rest = &debug[at..];
            let text = &rest[..rest.find([',', ' ']).unwrap_or(rest.len())];
            text.parse().unwrap_or_else(|e| panic!("field {name}: {text:?}: {e}"))
        })
        .collect()
}

/// What a group of scenarios covered.
#[derive(Default)]
struct Stats {
    scenarios: usize,
    samples: usize,
    /// The internal doubles that were pinned: coefficients and running state.
    coefs: usize,
    state: usize,
    rates: BTreeSet<u64>,
    params: usize,
    resets_midway: usize,
    empty_blocks: usize,
    odd_blocks: usize,
}

/// The samples next to [from, to), as bits: a call must leave them as they were.
fn neighbours(buf: &[f32], from: usize, to: usize) -> (Option<u32>, Option<u32>) {
    (from.checked_sub(1).map(|i| buf[i].to_bits()), buf.get(to).map(|v| v.to_bits()))
}

/// Replay a scenario and check what it rendered. `each` sees the scenario's name, the buffers
/// before the unit ran (the input signals) and after.
fn run_scenario(name: &str, stats: &mut Stats, each: &impl Fn(&str, &[Vec<f32>], &[Vec<f32>])) {
    let sc = common::load_json(name);
    let sr = sc["sampleRate"].as_f64().unwrap();
    let channels = sc["channels"].as_u64().unwrap() as usize;
    let length = sc["length"].as_u64().unwrap() as usize;
    // The buffer starts as the input signal, cut or zero-padded to the scenario's length.
    let inputs: Vec<Vec<f32>> = (0..channels)
        .map(|c| match sc["inputs"][c].as_str() {
            Some(input) => {
                let mut b = common::load_f32(input);
                b.resize(length, 0.0);
                b
            }
            None => vec![0.0; length],
        })
        .collect();
    let mut bufs = inputs.clone();
    let mut unit = match sc["unit"].as_str().unwrap() {
        "distortion" => Unit::Distortion(Distortion::new(sr)),
        "compressor" => Unit::Compressor(Compressor::new(sr)),
        "limiter" => Unit::Limiter(Limiter::new(sr)),
        other => panic!("{name}: unknown unit {other}"),
    };
    // The scenario's `state`: which of the unit's internal doubles to record (the first `coefs`
    // of them its coefficients, the rest its running state), and when.
    let every = sc["state"]["every"].as_u64().unwrap() as usize;
    let coefs = sc["state"]["coefs"].as_u64().unwrap() as usize;
    let fields: Vec<String> =
        sc["state"]["fields"].as_array().unwrap().iter().map(|f| snake(f.as_str().unwrap())).collect();
    assert!(coefs <= fields.len(), "{name}: {coefs} coefficients among {} fields", fields.len());
    let mut state: Vec<f64> = Vec::new();
    let ops = sc["ops"].as_array().unwrap();
    let mut pos = 0;
    for (i, op) in ops.iter().enumerate() {
        let kind = op["op"].as_str().unwrap();
        match kind {
            "param" => {
                let param = op["name"].as_str().unwrap();
                let value = from_bits(op["bits"].as_str().unwrap());
                match &mut unit {
                    Unit::Distortion(d) => d.set_param(param, value),
                    Unit::Compressor(c) => c.set_param(param, value),
                    Unit::Limiter(_) => panic!("{name}: the limiter has no parameters"),
                }
                if pos > 0 {
                    stats.params += 1;
                }
            }
            "reset" => {
                match &mut unit {
                    Unit::Distortion(d) => d.reset(),
                    Unit::Compressor(c) => c.reset(),
                    Unit::Limiter(l) => l.reset(),
                }
                if pos > 0 && pos < length {
                    stats.resets_midway += 1;
                }
            }
            "process" | "processStereo" => {
                let n = op["n"].as_u64().unwrap() as usize;
                if n == 0 {
                    stats.empty_blocks += 1;
                } else if n % 2 == 1 {
                    stats.odd_blocks += 1;
                }
                let before: Vec<_> = bufs.iter().map(|b| neighbours(b, pos, pos + n)).collect();
                if kind == "process" {
                    match &mut unit {
                        Unit::Distortion(d) => d.process(&mut bufs[0], pos, pos + n),
                        Unit::Compressor(c) => c.process(&mut bufs[0], pos, pos + n),
                        Unit::Limiter(_) => panic!("{name}: the limiter has no mono process"),
                    }
                } else {
                    let (l, r) = bufs.split_at_mut(1);
                    match &mut unit {
                        Unit::Compressor(c) => c.process_stereo(&mut l[0], &mut r[0], pos, pos + n),
                        Unit::Limiter(lim) => lim.process_stereo(&mut l[0], &mut r[0], pos, pos + n),
                        Unit::Distortion(_) => panic!("{name}: the distortion has no stereo process"),
                    }
                }
                // Only [pos, pos + n) is written.
                for (c, b) in bufs.iter().enumerate() {
                    assert_eq!(
                        neighbours(b, pos, pos + n),
                        before[c],
                        "{name}: op {i} wrote outside {pos}..{} in channel {c}",
                        pos + n
                    );
                }
                pos += n;
            }
            other => panic!("{name}: unknown op {other}"),
        }
        if kind == "param" || kind == "reset" || i % every == 0 || i == ops.len() - 1 {
            state.extend(debug_fields(&unit, &fields));
            stats.coefs += coefs;
            stats.state += fields.len() - coefs;
        }
    }
    assert_eq!(pos, length, "{name}: the operations must cover the whole buffer");
    for (c, buf) in bufs.iter().enumerate() {
        common::assert_golden(SUITE, &format!("{name}_out{c}"), buf);
        stats.samples += buf.len();
    }
    // The snapshots one after the other, each in the order of the scenario's `fields`.
    common::assert_golden64(SUITE, &format!("{name}_state"), &state);
    if matches!(unit, Unit::Limiter(_)) {
        // Whatever comes in (far above full scale, NaN, the infinities), the limiter holds its ceiling.
        for (c, buf) in bufs.iter().enumerate() {
            let peak = buf.iter().fold(0.0f32, |m, v| m.max(v.abs()));
            assert!(peak <= LIMITER_CEILING as f32, "{name}: channel {c} peaks at {peak}, above the ceiling");
        }
    }
    each(name, &inputs, &bufs);
    stats.scenarios += 1;
    stats.rates.insert(sr as u64);
}

/// For the groups that have nothing more to check than the goldens.
fn nothing(_: &str, _: &[Vec<f32>], _: &[Vec<f32>]) {}

/// Replay every scenario of a group (`fx_dyn_<group>.json` lists them).
fn run_group(group: &str, at_least: usize, each: impl Fn(&str, &[Vec<f32>], &[Vec<f32>])) -> Stats {
    let names = common::load_json(&format!("fx_dyn_{group}"));
    let names = names.as_array().unwrap();
    assert!(names.len() >= at_least, "{group}: {} scenarios, expected at least {at_least}", names.len());
    let mut stats = Stats::default();
    for name in names {
        run_scenario(name.as_str().unwrap(), &mut stats, &each);
    }
    println!(
        "summary fx_dyn {group}: {} scenarios, {} samples | internal f64: {} coefficients and {} state values | rates {:?}, {} param changes while running, {} resets midway, {} empty and {} odd-sized blocks",
        stats.scenarios,
        stats.samples,
        stats.coefs,
        stats.state,
        stats.rates,
        stats.params,
        stats.resets_midway,
        stats.empty_blocks,
        stats.odd_blocks
    );
    stats
}

/// What every randomized group must contain.
fn assert_fuzz_coverage(stats: &Stats, has_params: bool) {
    for rate in [44100, 48000, 96000] {
        assert!(stats.rates.contains(&rate), "no scenario at {rate} Hz");
    }
    assert!(stats.resets_midway > 0, "no reset in the middle of a scenario");
    assert!(stats.empty_blocks > 0 && stats.odd_blocks > 0, "no empty or odd-sized blocks");
    if has_params {
        assert!(stats.params > 0, "no parameter change while processing");
    }
}

fn assert_default_coverage(stats: &Stats) {
    for rate in [44100, 48000, 96000] {
        assert!(stats.rates.contains(&rate), "no scenario at {rate} Hz");
    }
}

#[test]
fn distortion_default() {
    assert_default_coverage(&run_group("dist_default", 16, nothing));
}

#[test]
fn distortion_corners() {
    run_group("dist_corner", 9, nothing);
}

#[test]
fn distortion_fuzz() {
    assert_fuzz_coverage(&run_group("dist_fuzz", 20, nothing), true);
}

#[test]
fn compressor_default_mono() {
    assert_default_coverage(&run_group("comp_default_mono", 16, nothing));
}

#[test]
fn compressor_default_stereo() {
    assert_default_coverage(&run_group("comp_default_stereo", 16, nothing));
}

#[test]
fn compressor_corners() {
    run_group("comp_corner", 18, |name, input, output| {
        // Ratio 0 is 1:1: the signal passes bit for bit, whatever the threshold.
        if name.contains("_r0_") {
            for (c, (x, y)) in input.iter().zip(output).enumerate() {
                let same = x.iter().zip(y).all(|(a, b)| a.to_bits() == b.to_bits());
                assert!(same, "{name}: channel {c} is not the input");
            }
        }
    });
}

#[test]
fn compressor_fuzz_mono() {
    assert_fuzz_coverage(&run_group("comp_fuzz_mono", 20, nothing), true);
}

#[test]
fn compressor_fuzz_stereo() {
    assert_fuzz_coverage(&run_group("comp_fuzz_stereo", 20, nothing), true);
}

#[test]
fn compressor_fuzz_mixed() {
    run_group("comp_fuzz_mixed", 4, nothing);
}

#[test]
fn limiter_default() {
    assert_default_coverage(&run_group("lim_default", 16, nothing));
}

#[test]
fn limiter_fuzz() {
    assert_fuzz_coverage(&run_group("lim_fuzz", 20, nothing), false);
}

#[test]
fn limiter_other_rates() {
    let stats = run_group("lim_rates", 6, nothing);
    // 600 Hz: a window of one sample, no delay at all
    assert_eq!(Limiter::new(600.0).latency(), 0);
    assert!(stats.rates.contains(&600));
}
