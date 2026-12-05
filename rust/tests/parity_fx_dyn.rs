#![cfg(feature = "fx_dyn")]
//! Parity of the dynamics half of the effects (half-band filters, distortion, compressor,
//! limiter) with the TypeScript units. References: `rust/parity/fx_dyn.ref.ts`
//! (`npx vitest run --config rust/parity/vitest.config.ts fx_dyn.ref`).
//!
//! A scenario is a list of operations (`param`, `process`, `processStereo`, `reset`) that both
//! sides replay on the same input signal; see the generator for the format. Three things are
//! compared:
//!  - the rendered output (f32), against the limit of PORTING.md;
//!  - snapshots of the unit's internal doubles, which show what an f32 output hides: where the
//!    coefficients are bit-identical the distortion's and the limiter's state must be too (they
//!    use no transcendental function per sample);
//!  - on their own, in f64: the half-band filters (taps, interpolator, decimator) and the pure
//!    helper functions (curves, parameter mappings, the make-up table).

mod common;

use std::collections::BTreeSet;

use syra_engine::dsp::fx::compressor::{ratio_for, static_gain_db, threshold_db_for};
use syra_engine::dsp::fx::distortion::{
    drive_for, fold_div_for, fold_for, hard_sat, makeup_for, shape_curve, soft_sat,
};
use syra_engine::dsp::fx::halfband::{halfband_taps, HalfbandDown, HalfbandUp};
use syra_engine::dsp::fx::{Compressor, Distortion, Limiter};

/// The limit of the parity tests (PORTING.md), relative to max(1, |reference|): a rounding step
/// of an f32 grows with its magnitude, and the compressor is fed samples up to 1e6.
const TOL: f64 = 1e-5;

/// A reference written as little-endian f64.
fn load_f64(name: &str) -> Vec<f64> {
    let path = common::out_dir().join(format!("{name}.f64"));
    let bytes = std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read {}: {e}\nGenerate the references first: npx vitest run --config rust/parity/vitest.config.ts fx_dyn.ref",
            path.display()
        )
    });
    assert!(bytes.len() % 8 == 0, "{name}.f64: length is not a multiple of 8");
    bytes.chunks_exact(8).map(|b| f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])).collect()
}

/// A double from its 64 bits as hex digits (how the scenarios carry parameter values).
fn from_bits(hex: &str) -> f64 {
    f64::from_bits(u64::from_str_radix(hex, 16).unwrap_or_else(|e| panic!("bad bits {hex:?}: {e}")))
}

/// Compare doubles. `tol` is relative to max(1, |expected|); a NaN must meet a NaN. Returns how
/// many are not bit-identical (any NaN equals any NaN).
fn check_f64(label: &str, actual: &[f64], expected: &[f64], tol: f64) -> usize {
    assert_eq!(
        actual.len(),
        expected.len(),
        "{label}: lengths differ: rust {} vs reference {}",
        actual.len(),
        expected.len()
    );
    let mut inexact = 0;
    let mut max = 0.0f64;
    let mut at = 0;
    for (i, (&a, &e)) in actual.iter().zip(expected).enumerate() {
        if a.is_nan() || e.is_nan() {
            assert!(a.is_nan() && e.is_nan(), "{label}: at {i} rust {a:e}, reference {e:e}");
            continue;
        }
        if a.to_bits() != e.to_bits() {
            inexact += 1;
        }
        if a == e {
            continue;
        }
        let x = (a - e).abs() / e.abs().max(1.0);
        assert!(x <= tol, "{label}: at {i} rust {a:e}, reference {e:e}: relative difference {x:.3e} > {tol:.1e}");
        if x > max {
            max = x;
            at = i;
        }
    }
    println!(
        "parity {label}: {} values, max relative diff {max:.3e} at {at}, {inexact} not bit-identical",
        actual.len()
    );
    inexact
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

        let taps_inexact =
            check_f64(&format!("{name} taps"), &halfband_taps(k, beta), &load_f64(&format!("{name}_taps")), 1e-15);

        let x = load_f64(&format!("{name}_in"));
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
        // The input has a stretch at 6e7 (what a full-scale-times-1e6 sample becomes at full
        // drive), so a last-place difference in a tap would show as about 1e-8 here.
        let tol = if taps_inexact == 0 { 0.0 } else { 1e-7 };
        let mut inexact = 0;
        inexact += check_f64(&format!("{name} up"), &y_up, &load_f64(&format!("{name}_up")), tol);
        inexact += check_f64(&format!("{name} down"), &y_down, &load_f64(&format!("{name}_down")), tol);
        inexact += check_f64(&format!("{name} up+down"), &y_round, &load_f64(&format!("{name}_round")), tol);
        if taps_inexact == 0 {
            assert_eq!(inexact, 0, "{name}: identical taps must give identical output");
        }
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
        let args = load_f64(&format!("{name}_in"));
        let expected = load_f64(&format!("{name}_out"));
        assert_eq!(args.len(), expected.len() * arity);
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
        // Functions that are plain arithmetic must agree to the bit; those built on pow / sin
        // (drive, fold divisor, ratio, the make-up table) to a few units in the last place.
        let exact =
            matches!(fname, "foldFor" | "thresholdDbFor" | "softSat" | "hardSat" | "shapeCurve" | "staticGainDb");
        let inexact = check_f64(&format!("fx_dyn helper {fname}"), &actual, &expected, if exact { 0.0 } else { 1e-14 });
        if exact {
            assert_eq!(inexact, 0, "{fname} must be bit-identical");
        } else {
            // pow differs from JavaScript's in the last place in about one call in ten; many more
            // differences mean another formula
            assert!(
                inexact * 4 <= actual.len(),
                "{fname}: {inexact} of {} values are not bit-identical: more than last-place differences in pow / sin explain",
                actual.len()
            );
        }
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

/// `fooBar` -> `foo_bar`: the Rust name of a TypeScript field.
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

/// What a group of scenarios covered and how close it came.
#[derive(Default)]
struct Stats {
    scenarios: usize,
    samples: usize,
    /// Largest |rust - reference|, and the same relative to max(1, |reference|).
    max_abs: f64,
    max_scaled: f64,
    worst: String,
    inexact: usize,
    /// The internal doubles: coefficients and running state, and how many are not bit-identical.
    coefs: usize,
    coefs_inexact: usize,
    state: usize,
    state_inexact: usize,
    state_max: f64,
    /// Scenarios whose coefficients were bit-identical from start to end, and their state values.
    same_coefs: usize,
    clean_state: usize,
    clean_state_inexact: usize,
    rates: BTreeSet<u64>,
    params: usize,
    resets_midway: usize,
    empty_blocks: usize,
    odd_blocks: usize,
}

/// Compare a rendered channel with its reference and add it to the group's numbers.
fn compare(label: &str, actual: &[f32], expected: &[f32], stats: &mut Stats) {
    let peak = expected.iter().fold(0.0f64, |p, &e| p.max((e as f64).abs()));
    let d = common::assert_close(label, actual, expected, TOL * peak.max(1.0));
    let mut max_scaled = 0.0f64;
    for (i, (&a, &e)) in actual.iter().zip(expected).enumerate() {
        let (a, e) = (a as f64, e as f64);
        let x = (a - e).abs() / e.abs().max(1.0);
        assert!(
            x <= TOL,
            "parity {label}: at {i} rust {a:e}, reference {e:e}: difference {x:.3e} of max(1, |reference|) > {TOL:.1e}"
        );
        max_scaled = max_scaled.max(x);
    }
    // Rounding steps apart are rare; many samples off, however little, is a different signal
    // (a tail that should have reached exact zero, say).
    assert!(d.inexact * 1000 <= d.len, "parity {label}: {} of {} samples are not bit-identical", d.inexact, d.len);
    stats.samples += d.len;
    stats.inexact += d.inexact;
    stats.max_scaled = stats.max_scaled.max(max_scaled);
    if d.max_abs > stats.max_abs {
        stats.max_abs = d.max_abs;
        stats.worst = format!("{label} at {}", d.at);
    }
}

/// The scenario's `state`: which of the unit's internal doubles were recorded, and when. They are
/// compared to see what the f32 output hides (an expression evaluated in another order, say).
struct StateSpec {
    every: usize,
    coefs: usize,
    fields: Vec<String>,
    /// No transcendental function per sample: with the same coefficients the state must be the
    /// same to the bit.
    exact: bool,
    /// Otherwise, how far the state may be from the reference, relative to max(1, |reference|).
    tol: f64,
}

/// Compare one snapshot of the unit's internal numbers. `same_coefs`: whether every coefficient
/// has been bit-identical so far.
fn compare_state(
    label: &str,
    spec: &StateSpec,
    unit: &Unit,
    expected: &[f64],
    same_coefs: &mut bool,
    stats: &mut Stats,
) {
    let actual = debug_fields(unit, &spec.fields);
    for (j, (&a, &e)) in actual.iter().zip(expected).enumerate() {
        let field = &spec.fields[j];
        let same = a.to_bits() == e.to_bits();
        let x = if a == e { 0.0 } else { (a - e).abs() / e.abs().max(1.0) };
        assert!(
            x <= spec.tol,
            "parity {label}: {field} rust {a:e}, reference {e:e}: relative difference {x:.3e} > {:.1e}",
            spec.tol
        );
        if j < spec.coefs {
            stats.coefs += 1;
            if !same {
                stats.coefs_inexact += 1;
                *same_coefs = false;
            }
        } else {
            stats.state += 1;
            if !same {
                stats.state_inexact += 1;
                assert!(!(spec.exact && *same_coefs), "parity {label}: {field} rust {a:e}, reference {e:e}: the coefficients are identical, so the state must be too");
            }
            stats.state_max = stats.state_max.max(x);
        }
    }
}

fn run_scenario(name: &str, stats: &mut Stats) {
    let sc = common::load_json(name);
    let sr = sc["sampleRate"].as_f64().unwrap();
    let channels = sc["channels"].as_u64().unwrap() as usize;
    let length = sc["length"].as_u64().unwrap() as usize;
    // The buffer starts as the input signal, cut or zero-padded to the scenario's length.
    let mut bufs: Vec<Vec<f32>> = (0..channels)
        .map(|c| match sc["inputs"][c].as_str() {
            Some(input) => {
                let mut b = common::load_f32(input);
                b.resize(length, 0.0);
                b
            }
            None => vec![0.0; length],
        })
        .collect();
    let mut unit = match sc["unit"].as_str().unwrap() {
        "distortion" => Unit::Distortion(Distortion::new(sr)),
        "compressor" => Unit::Compressor(Compressor::new(sr)),
        "limiter" => Unit::Limiter(Limiter::new(sr)),
        other => panic!("{name}: unknown unit {other}"),
    };
    let spec = StateSpec {
        every: sc["state"]["every"].as_u64().unwrap() as usize,
        coefs: sc["state"]["coefs"].as_u64().unwrap() as usize,
        fields: sc["state"]["fields"].as_array().unwrap().iter().map(|f| snake(f.as_str().unwrap())).collect(),
        // the compressor takes a logarithm per sample, which differs in the last place now and then
        exact: !matches!(unit, Unit::Compressor(_)),
        // A last-place difference in a coefficient stays in the last places of the compressor's
        // and the limiter's state. In the distortion it is multiplied by the signal before the
        // shaper (up to 1e6 times a drive of 60), which bounds everything after it.
        tol: if matches!(unit, Unit::Distortion(_)) { 1e-7 } else { 1e-12 },
    };
    let state = load_f64(&format!("{name}_state"));
    let mut snapshots = state.chunks_exact(spec.fields.len());
    let mut same_coefs = true;
    let (state_before, inexact_before) = (stats.state, stats.state_inexact);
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
                pos += n;
            }
            other => panic!("{name}: unknown op {other}"),
        }
        if kind == "param" || kind == "reset" || i % spec.every == 0 || i == ops.len() - 1 {
            let expected = snapshots.next().unwrap_or_else(|| panic!("{name}: the state reference is too short"));
            compare_state(
                &format!("{name} state after op {i} ({kind}, sample {pos})"),
                &spec,
                &unit,
                expected,
                &mut same_coefs,
                stats,
            );
        }
    }
    assert_eq!(pos, length, "{name}: the operations must cover the whole buffer");
    assert!(snapshots.next().is_none() && snapshots.remainder().is_empty(), "{name}: the state reference is too long");
    for (c, buf) in bufs.iter().enumerate() {
        compare(&format!("{name} ch{c}"), buf, &common::load_f32(&format!("{name}_out{c}")), stats);
    }
    stats.scenarios += 1;
    if same_coefs {
        stats.same_coefs += 1;
        stats.clean_state += stats.state - state_before;
        stats.clean_state_inexact += stats.state_inexact - inexact_before;
    }
    stats.rates.insert(sr as u64);
}

/// Replay every scenario of a group (`fx_dyn_<group>.json` lists them).
fn run_group(group: &str, at_least: usize) -> Stats {
    let names = common::load_json(&format!("fx_dyn_{group}"));
    let names = names.as_array().unwrap();
    assert!(names.len() >= at_least, "{group}: {} scenarios, expected at least {at_least}", names.len());
    let mut stats = Stats::default();
    for name in names {
        run_scenario(name.as_str().unwrap(), &mut stats);
    }
    println!(
        "summary fx_dyn {group}: {} scenarios, {} samples, largest max |diff| {:.3e} ({}), relative to max(1, |ref|) {:.3e}, {} not bit-identical | internal f64: {} of {} coefficients and {} of {} state values not bit-identical (largest relative diff {:.3e}), {} scenarios with identical coefficients throughout ({} of {} state values not bit-identical in those) | rates {:?}, {} param changes while running, {} resets midway, {} empty and {} odd-sized blocks",
        stats.scenarios,
        stats.samples,
        stats.max_abs,
        if stats.worst.is_empty() { "-" } else { &stats.worst },
        stats.max_scaled,
        stats.inexact,
        stats.coefs_inexact,
        stats.coefs,
        stats.state_inexact,
        stats.state,
        stats.state_max,
        stats.same_coefs,
        stats.clean_state_inexact,
        stats.clean_state,
        stats.rates,
        stats.params,
        stats.resets_midway,
        stats.empty_blocks,
        stats.odd_blocks
    );
    stats
}

/// What every randomized group must contain (PORTING.md).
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

/// The compressor takes a logarithm and an exponential per sample, and those differ from
/// JavaScript's in the last place now and then (about 1 call in 300 and 1 in 2000), so its state
/// cannot be required to match to the bit. But the smoothing swallows nearly all of that: where
/// the coefficients are identical, about 1 recorded state value in 1000 differs. Many more means
/// the arithmetic itself differs (another formula for the level or the gain, a reordered
/// expression), even though the f32 output may still agree.
fn assert_compressor_state(stats: &Stats) {
    if stats.clean_state >= 5000 {
        assert!(
            stats.clean_state_inexact * 40 <= stats.clean_state,
            "{} of {} state values are not bit-identical: more than last-place differences in ln / exp explain",
            stats.clean_state_inexact,
            stats.clean_state
        );
    }
}

#[test]
fn distortion_default() {
    assert_default_coverage(&run_group("dist_default", 16));
}

#[test]
fn distortion_corners() {
    run_group("dist_corner", 9);
}

#[test]
fn distortion_fuzz() {
    assert_fuzz_coverage(&run_group("dist_fuzz", 20), true);
}

#[test]
fn compressor_default_mono() {
    let stats = run_group("comp_default_mono", 16);
    assert_default_coverage(&stats);
    assert_compressor_state(&stats);
}

#[test]
fn compressor_default_stereo() {
    let stats = run_group("comp_default_stereo", 16);
    assert_default_coverage(&stats);
    assert_compressor_state(&stats);
}

#[test]
fn compressor_corners() {
    run_group("comp_corner", 18);
}

#[test]
fn compressor_fuzz_mono() {
    let stats = run_group("comp_fuzz_mono", 20);
    assert_fuzz_coverage(&stats, true);
    assert_compressor_state(&stats);
}

#[test]
fn compressor_fuzz_stereo() {
    let stats = run_group("comp_fuzz_stereo", 20);
    assert_fuzz_coverage(&stats, true);
    assert_compressor_state(&stats);
}

#[test]
fn compressor_fuzz_mixed() {
    run_group("comp_fuzz_mixed", 4);
}

#[test]
fn limiter_default() {
    assert_default_coverage(&run_group("lim_default", 16));
}

#[test]
fn limiter_fuzz() {
    assert_fuzz_coverage(&run_group("lim_fuzz", 20), false);
}

#[test]
fn limiter_other_rates() {
    let stats = run_group("lim_rates", 6);
    // 600 Hz: a window of one sample, no delay at all
    assert_eq!(Limiter::new(600.0).latency(), 0);
    assert!(stats.rates.contains(&600));
}
