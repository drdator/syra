#![cfg(feature = "chord")]
//! Parity of the chord synth with the TypeScript one. Replays the scenarios that
//! `rust/parity/chord.ref.ts` wrote and compares the samples and, after every operation, what
//! each voice of each engine is doing: the voices have to be picked in the same order.
//!
//! The groups `default`, `ratio`, `fuzz`, `steal` and `junk` never set `mode`: they are the FM
//! sound. The others play the analog engine (`va_*`) or go from one mode to the other (`switch`,
//! `mode`).
//!
//! References: `npx vitest run --config rust/parity/vitest.config.ts chord.ref` (repo root).

mod common;

use serde_json::Value;
use syra_engine::dsp::chord::analog_chord::chord_cutoff_hz_for;
use syra_engine::dsp::chord::saw_tables::{saw_table, SAW_MAX_HARMONICS, SAW_SIZE};
use syra_engine::dsp::chord::{
    ChordSynth, CHORD_MODES, CHORD_MODE_ANALOG, CHORD_MODE_FM, CHORD_RATIOS, CHORD_VOICES, CHORD_WAVES, MAX_CHORD_NOTES,
};
use syra_engine::{math, util};

/// The limit of PORTING.md. What is expected is far below it; the groups print what they got.
const TOL: f64 = 1e-5;

/// At most this share of a group's samples may differ from the reference at all. A note frequency
/// that is a unit in the last place off (see `last_place_differences`), or in the analog engine a
/// filter coefficient that is, carries a sample across a rounding step of the output once in a
/// great while: a few in a million, some tens in a million for the highest notes held long. A
/// mistake in the arithmetic that stays below `TOL` (an f32 where the TypeScript has a double)
/// moves most of them.
const MAX_INEXACT: f64 = 1e-3;

/// A number of a scenario: JSON has no NaN and no infinities, those travel as their names.
fn num(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().expect("a number"),
        Value::String(s) => match s.as_str() {
            "NaN" => f64::NAN,
            "Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            other => panic!("not a number: {other:?}"),
        },
        other => panic!("not a number: {other}"),
    }
}

fn count(v: &Value) -> usize {
    v.as_u64().expect("a count") as usize
}

/// Voices in a row of the voice trace: every engine's, in CHORD_MODES order.
const ROW: usize = CHORD_MODES.len() * CHORD_VOICES;

/// One number per voice: stage + 4 * held + 8 * (note + 1), as the reference generator writes it.
fn voice_code(synth: &ChordSynth, mode: usize, v: usize) -> f32 {
    let (stage, held, note) = synth.voice_state(mode, v);
    (stage as i32 + 4 * held as i32 + 8 * (note as i32 + 1)) as f32
}

fn describe_voice(code: f32) -> String {
    let code = code as i32;
    let stage = ["idle", "attack", "sustain", "release"][(code & 3) as usize];
    let held = if code & 4 != 0 { " held" } else { "" };
    format!("{stage}{held} note {}", (code >> 3) - 1)
}

/// Run a scenario on the Rust synth: the samples, and the voice codes after every operation.
fn replay(scenario: &Value) -> (Vec<f32>, Vec<f32>) {
    let sample_rate = scenario["sampleRate"].as_f64().expect("sampleRate");
    let ops = scenario["ops"].as_array().expect("ops");
    let total: usize = ops.iter().filter(|o| o["op"] == "process").map(|o| count(&o["n"])).sum();
    let mut synth = ChordSynth::new(sample_rate);
    // Filled with something that is not silence: process has to overwrite it.
    let mut out = vec![7.0f32; total];
    let mut voices = Vec::with_capacity(ops.len() * ROW);
    let mut pos = 0;
    for o in ops {
        match o["op"].as_str().expect("op") {
            "param" => synth.set_param(o["name"].as_str().expect("name"), num(&o["value"])),
            "noteOn" => {
                let notes: Vec<f64> = o["notes"].as_array().expect("notes").iter().map(num).collect();
                let accent = o["accent"].as_bool().expect("accent");
                let legato = o["legato"].as_bool().expect("legato");
                synth.note_on(&notes, count(&o["count"]), accent, legato);
            }
            "noteOff" => synth.note_off(),
            "process" => {
                let n = count(&o["n"]);
                synth.process(&mut out, pos, pos + n);
                pos += n;
            }
            "reset" => synth.reset(),
            other => panic!("unknown operation {other:?}"),
        }
        let mut sounding = 0;
        for mode in 0..CHORD_MODES.len() {
            for v in 0..CHORD_VOICES {
                voices.push(voice_code(&synth, mode, v));
                if synth.voice_state(mode, v).0 != 0 {
                    sounding += 1;
                }
            }
        }
        assert_eq!(synth.active_voices(), sounding);
    }
    assert_eq!(pos, total);
    (out, voices)
}

/// The voices must be doing the same after every operation.
fn assert_same_voices(name: &str, scenario: &Value, actual: &[f32], expected: &[f32]) {
    assert_eq!(actual.len(), expected.len(), "{name}: voice traces differ in length");
    if let Some(i) = (0..actual.len()).find(|&i| actual[i] != expected[i]) {
        let op = i / ROW;
        let mode = (i % ROW) / CHORD_VOICES;
        let row = op * ROW + mode * CHORD_VOICES..op * ROW + (mode + 1) * CHORD_VOICES;
        let show = |codes: &[f32]| codes.iter().map(|&c| describe_voice(c)).collect::<Vec<_>>().join(" | ");
        panic!(
            "{name}: voices differ after operation {op} ({}), first at voice {} of the {} engine\n  rust      {}\n  reference {}",
            scenario["ops"][op],
            i % CHORD_VOICES,
            CHORD_MODES[mode],
            show(&actual[row.clone()]),
            show(&expected[row])
        );
    }
}

/// Replay every scenario of a group and print what the group came to. Returns how many there were.
fn check_group(group: &str) -> usize {
    let index = common::load_json("chord_index");
    let names = index["groups"][group].as_array().unwrap_or_else(|| panic!("chord_index.json has no group {group}"));
    assert!(!names.is_empty(), "group {group} is empty");
    let mut samples = 0;
    let mut worst = 0.0f64;
    let mut inexact = 0;
    for name in names {
        let name = name.as_str().expect("a scenario name");
        let scenario = common::load_json(name);
        let (out, voices) = replay(&scenario);
        let d = common::assert_close(name, &out, &common::load_f32(name), TOL);
        assert_same_voices(name, &scenario, &voices, &common::load_f32(&format!("{name}_voices")));
        samples += d.len;
        worst = worst.max(d.max_abs);
        inexact += d.inexact;
    }
    println!(
        "parity chord group {group}: {} scenarios, {samples} samples, largest max |diff| {worst:.3e}, \
         {inexact} not bit-identical, voices the same after every operation",
        names.len()
    );
    assert!(
        inexact as f64 <= MAX_INEXACT * samples as f64,
        "group {group}: {inexact} of {samples} samples are not bit-identical, more than last-place differences explain"
    );
    names.len()
}

#[test]
fn default_use() {
    check_group("default");
}

#[test]
fn every_ratio() {
    assert_eq!(check_group("ratio"), CHORD_RATIOS.len());
}

#[test]
fn randomized() {
    assert!(check_group("fuzz") >= 20);
}

#[test]
fn voice_stealing() {
    check_group("steal");
}

#[test]
fn junk() {
    check_group("junk");
}

#[test]
fn analog_default_use() {
    check_group("va_default");
}

#[test]
fn analog_every_wave() {
    assert_eq!(check_group("va_wave"), CHORD_WAVES.len());
}

#[test]
fn mode_switches() {
    check_group("switch");
}

#[test]
fn randomized_with_mode() {
    assert!(check_group("mode") >= 20);
}

#[test]
fn analog_randomized() {
    assert!(check_group("va_fuzz") >= 20);
}

#[test]
fn analog_voice_stealing() {
    check_group("va_steal");
}

#[test]
fn analog_junk() {
    check_group("va_junk");
}

#[test]
fn constants() {
    let index = common::load_json("chord_index");
    let ratios: Vec<f64> = index["ratios"].as_array().expect("ratios").iter().map(num).collect();
    assert_eq!(ratios, CHORD_RATIOS);
    let names = |what: &str| -> Vec<String> {
        index[what].as_array().expect(what).iter().map(|v| v.as_str().expect("a name").to_string()).collect()
    };
    assert_eq!(names("waves"), CHORD_WAVES);
    assert_eq!(names("modes"), CHORD_MODES);
    assert_eq!(count(&index["modeFm"]), CHORD_MODE_FM);
    assert_eq!(count(&index["modeAnalog"]), CHORD_MODE_ANALOG);
    assert_eq!(count(&index["maxChordNotes"]), MAX_CHORD_NOTES);
    assert_eq!(count(&index["voices"]), CHORD_VOICES);
}

/// The sawtooth tables of the analog engine, entry for entry: every table there is, and which of
/// them (or silence) is read for a number of harmonics.
#[test]
fn saw_tables() {
    let listing = common::load_json("chord_saw");
    assert_eq!(count(&listing["size"]), SAW_SIZE);
    assert_eq!(count(&listing["maxHarmonics"]), SAW_MAX_HARMONICS);
    let len = SAW_SIZE + 2;
    let reference = common::load_f32("chord_saw_tables");
    let tables = listing["harmonics"].as_array().expect("harmonics").len();
    assert_eq!(reference.len(), tables * len);
    let asked = listing["asked"].as_array().expect("asked");
    let which = listing["table"].as_array().expect("table");
    assert_eq!(asked.len(), which.len());

    let mut read = vec![false; tables];
    let mut entries = 0;
    let mut inexact = 0;
    let mut worst = 0.0f64;
    for (h, t) in asked.iter().zip(which) {
        let h = num(h);
        let table = saw_table(h);
        assert_eq!(table.len(), len, "the table for {h} harmonics");
        let t = t.as_i64().expect("a table");
        if t < 0 {
            assert!(table.iter().all(|&x| x == 0.0), "{h} harmonics: silence expected");
            continue;
        }
        let t = t as usize;
        let expected = &reference[t * len..(t + 1) * len];
        // The same table as the reference, and no other: the tables differ from one another by far more.
        let far = table.iter().zip(expected).map(|(&a, &e)| (a as f64 - e as f64).abs()).fold(0.0, f64::max);
        assert!(far < 1e-6, "{h} harmonics: not table {t} of the reference, {far:e} apart");
        if !read[t] {
            read[t] = true;
            entries += len;
            inexact += table.iter().zip(expected).filter(|(a, e)| a.to_bits() != e.to_bits()).count();
            worst = worst.max(far);
        }
    }
    assert!(read.iter().all(|&r| r), "not every table was asked for");
    println!(
        "parity chord saw tables: {tables} tables, {entries} entries, largest |diff| {worst:.3e}, \
         {inexact} not bit-identical"
    );
    assert_eq!(inexact, 0, "the sawtooth tables are not bit-identical");
}

/// What the synth gets from `sin`, `pow`, `log2` and `tan`, computed here the way it computes it,
/// against what JavaScript got, bit for bit: the sine table, the frequency of every note with its
/// key scaling (FM) and its key tracking (analog), and the analog filter's coefficient over the
/// range of its cutoff. The two may be a unit in the last place apart (PORTING.md, "Tolerance");
/// this prints how many are. A note whose frequency is that unit off drifts in phase by as much
/// per sample, and that is what carries one sample in a great many across a rounding step of the
/// output.
#[test]
fn last_place_differences() {
    let reference = common::load_json("chord_math");
    let compare_to = |what: &str, expected: &Value, actual: &[f64]| {
        let expected = expected.as_array().unwrap_or_else(|| panic!("chord_math.json has no {what}"));
        assert_eq!(actual.len(), expected.len(), "{what}");
        let mut different = 0;
        let mut worst = 0.0f64;
        for (&a, bits) in actual.iter().zip(expected) {
            let e = f64::from_bits(u64::from_str_radix(bits.as_str().expect("hex"), 16).expect("hex"));
            if a.to_bits() != e.to_bits() {
                different += 1;
            }
            worst = worst.max((a - e).abs() / e.abs().max(1.0));
        }
        println!(
            "parity chord {what}: {different} of {} not bit-identical, largest difference {worst:.3e}",
            actual.len()
        );
        assert!(worst < 1e-15, "{what}: more than the last place apart, {worst:e}");
    };
    let compare = |what: &str, actual: &[f64]| compare_to(what, &reference[what], actual);
    let pi = std::f64::consts::PI;
    let sine: Vec<f64> = (0..2048 + 2).map(|i| math::sin((pi * 2.0 * i as f64) / 2048.0)).collect();
    let hz: Vec<f64> = (0..128).map(|note| util::midi_to_hz(note as f64)).collect();
    let key: Vec<f64> = hz.iter().map(|&hz| math::pow(261.63 / hz, 0.3)).collect();
    let track: Vec<f64> = hz.iter().map(|&hz| 0.5 * math::log2(hz / 261.63)).collect();
    compare("sine", &sine);
    compare("hz", &hz);
    compare("key", &key);
    compare("track", &track);
    // The cutoff in steps of 1/32 octave from 16 Hz to 32 kHz, at each sample rate.
    for sample_rate in [44100.0, 48000.0, 96000.0f64] {
        let top = math::min_js(20000.0, 0.45 * sample_rate);
        let coef: Vec<f64> = (0..11 * 32 + 1)
            .map(|j| {
                let f = math::pow(2.0, 4.0 + j as f64 / 32.0);
                let f = if f.is_nan() || f <= 20.0 { 20.0 } else { f.min(top) };
                let t = math::tan((pi * f) / sample_rate);
                t / (1.0 + t)
            })
            .collect();
        let what = format!("coef at {sample_rate}");
        compare_to(&what, &reference["coef"][format!("{sample_rate}")], &coef);
    }
    let cutoff: Vec<f64> = (0..65).map(|j| chord_cutoff_hz_for(j as f64 / 64.0)).collect();
    compare("cutoff", &cutoff);
}
