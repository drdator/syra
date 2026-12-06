#![cfg(feature = "chord")]
//! The chord synth: replays the scenarios written by `rust/scenarios/chord.gen.ts` (lists of
//! operations, see that file) and checks against `golden/chord.txt` the samples and, after every
//! operation, what each voice of each engine is doing: which voice a note gets is part of the
//! sound. See TESTING.md.
//!
//! The groups `default`, `ratio`, `fuzz`, `steal` and `junk` never set `mode`: they are the FM
//! sound. The others play the analog engine (`va_*`) or go from one mode to the other (`switch`,
//! `mode`).
//!
//!   npx vitest run --config rust/scenarios/vitest.config.ts chord.gen     (from the repo root)
//!   CARGO_TARGET_DIR=target/chord cargo test --no-default-features --features chord -- --nocapture

mod common;

use serde_json::Value;
use syra_engine::dsp::chord::analog_chord::chord_cutoff_hz_for;
use syra_engine::dsp::chord::saw_tables::{saw_table, SAW_MAX_HARMONICS, SAW_SIZE};
use syra_engine::dsp::chord::{
    ChordSynth, CHORD_MODES, CHORD_MODE_ANALOG, CHORD_MODE_FM, CHORD_RATIOS, CHORD_VOICES, CHORD_WAVES, MAX_CHORD_NOTES,
};
use syra_engine::{math, util};

/// The golden file of these tests.
const SUITE: &str = "chord";

/// What `process` must overwrite.
const UNWRITTEN: f32 = 7.0;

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

/// One number per voice: stage + 4 * held + 8 * (note + 1). A voice that has not played is 0.
fn voice_code(synth: &ChordSynth, mode: usize, v: usize) -> f32 {
    let (stage, held, note) = synth.voice_state(mode, v);
    (stage as i32 + 4 * held as i32 + 8 * (note as i32 + 1)) as f32
}

/// The envelope stage of a voice code: 0 idle, 1 attack, 2 sustain, 3 release.
fn stage_of(code: f32) -> i32 {
    code as i32 & 3
}

fn held(code: f32) -> bool {
    code as i32 & 4 != 0
}

fn note_of(code: f32) -> i32 {
    (code as i32 >> 3) - 1
}

/// Run a scenario on a new synth: the samples, and the voice codes after every operation.
fn replay(scenario: &Value) -> (Vec<f32>, Vec<f32>) {
    let sample_rate = scenario["sampleRate"].as_f64().expect("sampleRate");
    let ops = scenario["ops"].as_array().expect("ops");
    let total: usize = ops.iter().filter(|o| o["op"] == "process").map(|o| count(&o["n"])).sum();
    let mut synth = ChordSynth::new(sample_rate);
    let mut out = vec![UNWRITTEN; total];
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
                let before = if pos > 0 { Some(out[pos - 1]) } else { None };
                synth.process(&mut out, pos, pos + n);
                // Only [pos, pos + n) is written.
                if let Some(b) = before {
                    assert_eq!(out[pos - 1].to_bits(), b.to_bits(), "process wrote before `from` at {pos}");
                }
                if pos + n < out.len() {
                    assert_eq!(out[pos + n], UNWRITTEN, "process wrote past `to` at {}", pos + n);
                }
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
    // And all of it is written.
    if let Some(i) = out.iter().position(|&x| x == UNWRITTEN) {
        panic!("process left sample {i} of {total} as it was");
    }
    (out, voices)
}

/// What the scenarios of a group made the synth do, to show that they reach what they are meant to.
#[derive(Debug, Default)]
struct Cover {
    scenarios: usize,
    samples: usize,
    process_calls: usize,
    empty_process_calls: usize,
    params: usize,
    /// Params that set the mode.
    mode_params: usize,
    note_ons: usize,
    note_offs: usize,
    resets: usize,
    /// Notes struck on a silent voice.
    fresh: usize,
    /// Notes struck on the voice that still rang with them.
    retriggers: usize,
    /// Notes struck on a voice that rang with another note.
    steals: usize,
    /// Notes of a tied chord that were kept.
    kept: usize,
    /// Chords tied to eight held voices that kept them all: a note that is not among them has no
    /// voice to go to but voice 0.
    all_held: usize,
    most_voices: usize,
    /// Process calls that started with a voice in each stage but idle.
    attack: usize,
    sustain: usize,
    release: usize,
    /// Chords that struck or kept a note, by the engine they did it in (CHORD_MODES order).
    struck: [usize; CHORD_MODES.len()],
    /// Process calls that started with voices sounding in both engines.
    both_sounding: usize,
}

impl Cover {
    /// Add a scenario: its operations, and the voice codes after each of them.
    fn add(&mut self, ops: &[Value], voices: &[f32], samples: usize) {
        assert_eq!(voices.len(), ops.len() * ROW);
        self.scenarios += 1;
        self.samples += samples;
        // Before the first operation every voice is idle.
        let idle = [0.0f32; ROW];
        for (k, o) in ops.iter().enumerate() {
            let before = if k == 0 { &idle[..] } else { &voices[(k - 1) * ROW..k * ROW] };
            let after = &voices[k * ROW..(k + 1) * ROW];
            match o["op"].as_str().expect("op") {
                "param" => {
                    self.params += 1;
                    if o["name"] == "mode" {
                        self.mode_params += 1;
                    }
                }
                "noteOn" => {
                    self.note_ons += 1;
                    let legato = o["legato"].as_bool().expect("legato");
                    for mode in 0..CHORD_MODES.len() {
                        let engine = mode * CHORD_VOICES..(mode + 1) * CHORD_VOICES;
                        self.strike(mode, legato, &before[engine.clone()], &after[engine]);
                    }
                }
                "noteOff" => self.note_offs += 1,
                "process" => {
                    self.process_calls += 1;
                    if count(&o["n"]) == 0 {
                        self.empty_process_calls += 1;
                    }
                    let any = |stage: i32| before.iter().any(|&c| stage_of(c) == stage) as usize;
                    self.attack += any(1);
                    self.sustain += any(2);
                    self.release += any(3);
                    if before.chunks(CHORD_VOICES).all(|engine| engine.iter().any(|&c| stage_of(c) != 0)) {
                        self.both_sounding += 1;
                    }
                }
                "reset" => self.resets += 1,
                other => panic!("unknown operation {other:?}"),
            }
            self.most_voices = self.most_voices.max(after.iter().filter(|&&c| stage_of(c) != 0).count());
        }
    }

    /// A chord was struck: what the voices of one engine were doing before and are doing now.
    fn strike(&mut self, mode: usize, legato: bool, before: &[f32], after: &[f32]) {
        // The engine that struck is the one that holds notes now: the others have let go.
        if !after.iter().any(|&c| held(c)) {
            return;
        }
        self.struck[mode] += 1;
        let tied = legato && before.iter().any(|&c| held(c));
        if tied && before.iter().all(|&c| held(c)) && after.iter().all(|&c| held(c)) {
            self.all_held += 1;
        }
        for (&was, &is) in before.iter().zip(after) {
            if !held(is) {
                continue;
            }
            if held(was) && tied {
                self.kept += 1;
            } else if stage_of(was) == 0 {
                self.fresh += 1;
            } else if note_of(was) == note_of(is) {
                self.retriggers += 1;
            } else {
                self.steals += 1;
            }
        }
    }
}

/// Replay every scenario of a group and check its samples and its voices; prints what the group
/// came to and returns it. `each` sees every scenario's name, sample rate and samples.
fn check_group(group: &str, mut each: impl FnMut(&str, f64, &[f32])) -> Cover {
    let index = common::load_json("chord_index");
    let names = index["groups"][group].as_array().unwrap_or_else(|| panic!("chord_index.json has no group {group}"));
    assert!(!names.is_empty(), "group {group} is empty");
    let mut cover = Cover::default();
    for name in names {
        let name = name.as_str().expect("a scenario name");
        let scenario = common::load_json(name);
        let (out, voices) = replay(&scenario);
        common::assert_golden(SUITE, name, &out);
        common::assert_golden(SUITE, &format!("{name}_voices"), &voices);
        cover.add(scenario["ops"].as_array().expect("ops"), &voices, out.len());
        each(name, scenario["sampleRate"].as_f64().expect("sampleRate"), &out);
    }
    println!("chord summary [{group}]: {cover:?}");
    cover
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0, |m, v| m.max(v.abs()))
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / x.len().max(1) as f64).sqrt()
}

/// Ordinary playing that ends with a chord let go: it is heard, and it has rung out, the end is
/// exactly silent.
fn assert_rings_out(name: &str, sample_rate: f64, out: &[f32]) {
    assert!(peak(out) > 0.3, "{name}: peak {}", peak(out));
    let tail = &out[out.len() - (0.2 * sample_rate).round() as usize..];
    assert_eq!(peak(tail), 0.0, "{name}: still sounding at the end");
}

fn assert_heard(name: &str, out: &[f32]) {
    assert!(rms(out) > 0.05, "{name}: RMS {}", rms(out));
}

/// Only this engine struck a chord.
fn assert_only(cover: &Cover, mode: usize) {
    for (m, &struck) in cover.struck.iter().enumerate() {
        if m == mode {
            assert!(struck > 0, "no chord in the {} engine", CHORD_MODES[m]);
        } else {
            assert_eq!(struck, 0, "chords in the {} engine", CHORD_MODES[m]);
        }
    }
}

/// The groups of the FM sound never set the mode.
fn assert_fm(cover: &Cover) {
    assert_only(cover, CHORD_MODE_FM);
    assert_eq!(cover.mode_params, 0);
}

/// Random playing of at least a second each, most of it heard; it reaches resets, empty process
/// calls, every way a note gets its voice and every stage of the envelope.
fn check_randomized(group: &str) -> Cover {
    let mut sounding = 0;
    let c = check_group(group, |name, sample_rate, out| {
        assert!(out.len() as f64 >= sample_rate, "{name}: {} samples", out.len());
        if rms(out) > 0.02 {
            sounding += 1;
        }
    });
    assert!(c.scenarios >= 20, "group {group}: {} scenarios; write the scenarios again", c.scenarios);
    assert!(sounding >= 20, "group {group}: only {sounding} scenarios are heard");
    assert!(c.resets >= 8);
    assert!(c.empty_process_calls > 0);
    for n in [c.fresh, c.retriggers, c.steals, c.kept, c.attack, c.sustain, c.release] {
        assert!(n > 0, "group {group}: {c:?}");
    }
    c
}

/// Chords in quick succession from more notes than there are voices: every voice is in use, and
/// notes go to the voice that still rings with them or take over another.
fn check_stealing(group: &str) -> Cover {
    let c = check_group(group, |name, _, out| assert_heard(name, out));
    assert_eq!(c.most_voices, CHORD_VOICES);
    assert!(c.steals > 100, "group {group}: {} steals", c.steals);
    assert!(c.retriggers > 100, "group {group}: {} retriggers", c.retriggers);
    c
}

#[test]
fn default_use() {
    let c = check_group("default", assert_rings_out);
    assert_fm(&c);
    assert!(c.retriggers > 0);
    assert!(c.kept > 0);
}

#[test]
fn every_ratio() {
    let c = check_group("ratio", |name, _, out| assert_heard(name, out));
    assert_eq!(c.scenarios, CHORD_RATIOS.len());
    assert_fm(&c);
}

#[test]
fn randomized() {
    assert_fm(&check_randomized("fuzz"));
}

#[test]
fn voice_stealing() {
    assert_fm(&check_stealing("steal"));
}

#[test]
fn junk() {
    let c = check_group("junk", |_, _, _| {});
    assert_fm(&c);
    assert!(c.all_held > 0);
}

#[test]
fn analog_default_use() {
    let c = check_group("va_default", assert_rings_out);
    assert_only(&c, CHORD_MODE_ANALOG);
    assert!(c.retriggers > 0);
    assert!(c.kept > 0);
}

#[test]
fn analog_every_wave() {
    let c = check_group("va_wave", |name, _, out| assert_heard(name, out));
    assert_eq!(c.scenarios, CHORD_WAVES.len());
    assert_only(&c, CHORD_MODE_ANALOG);
}

#[test]
fn mode_switches() {
    let c = check_group("switch", assert_rings_out);
    // Chords of one engine ring out under those of the other.
    assert!(c.both_sounding > 0);
    assert!(c.struck.iter().all(|&struck| struck > 0), "{:?}", c.struck);
    assert!(c.retriggers > 0);
}

#[test]
fn randomized_with_mode() {
    let c = check_randomized("mode");
    assert!(c.both_sounding > 1000, "{} process calls with both engines sounding", c.both_sounding);
    assert!(c.struck.iter().all(|&struck| struck > 100), "{:?}", c.struck);
}

#[test]
fn analog_randomized() {
    assert_only(&check_randomized("va_fuzz"), CHORD_MODE_ANALOG);
}

#[test]
fn analog_voice_stealing() {
    assert_only(&check_stealing("va_steal"), CHORD_MODE_ANALOG);
}

#[test]
fn analog_junk() {
    let c = check_group("va_junk", |name, _, out| {
        // The ends of the keyboard are heard too.
        if name.starts_with("chord_va_range") {
            assert!(rms(out) > 0.02, "{name}: RMS {}", rms(out));
        }
    });
    assert!(c.all_held > 0);
    assert!(c.struck.iter().all(|&struck| struck > 0), "{:?}", c.struck);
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

    // Every table there is, in the order of their numbers of harmonics.
    let mut tables: Vec<&'static [f32]> = Vec::new();
    for h in 1..=SAW_MAX_HARMONICS {
        let table = saw_table(h as f64);
        assert_eq!(table.len(), len, "the table for {h} harmonics");
        if !tables.iter().any(|&t| std::ptr::eq(t, table)) {
            tables.push(table);
        }
    }
    assert!(tables.len() > 40, "{} tables", tables.len());
    common::assert_golden(SUITE, "chord_saw_tables", &tables.concat());

    // Which of them each number of harmonics gets; silence is -1.
    let asked = listing["asked"].as_array().expect("asked");
    let mut read = vec![false; tables.len()];
    let mut which = Vec::with_capacity(asked.len());
    for h in asked {
        let h = num(h);
        let table = saw_table(h);
        assert_eq!(table.len(), len, "the table for {h} harmonics");
        match tables.iter().position(|&t| std::ptr::eq(t, table)) {
            Some(t) => {
                assert!(h >= 1.0, "{h} harmonics: silence expected, not table {t}");
                read[t] = true;
                which.push(t as f32);
            }
            None => {
                assert!(h.is_nan() || h < 1.0, "{h} harmonics: a table expected");
                assert!(table.iter().all(|&x| x == 0.0), "{h} harmonics: silence expected");
                which.push(-1.0);
            }
        }
    }
    assert!(read.iter().all(|&r| r), "not every table was asked for");
    common::assert_golden(SUITE, "chord_saw_asked", &which);
    println!(
        "chord summary [saw tables]: {} tables of {len} entries, {} numbers of harmonics asked",
        tables.len(),
        asked.len()
    );
}

/// What the synth gets from `sin`, `pow`, `log2` and `tan`, computed here the way it computes it:
/// the sine table, the frequency of every note with its key scaling (FM) and its key tracking
/// (analog), the analog filter's coefficient over the range of its cutoff, and the cutoff over the
/// range of its knob. When a render changes and one of these does too, it is the function that
/// changed, not the synth.
#[test]
fn math() {
    let pi = std::f64::consts::PI;
    let sine: Vec<f64> = (0..2048 + 2).map(|i| math::sin((pi * 2.0 * i as f64) / 2048.0)).collect();
    let hz: Vec<f64> = (0..128).map(|note| util::midi_to_hz(note as f64)).collect();
    let key: Vec<f64> = hz.iter().map(|&hz| math::pow(261.63 / hz, 0.3)).collect();
    let track: Vec<f64> = hz.iter().map(|&hz| 0.5 * math::log2(hz / 261.63)).collect();
    common::assert_golden64(SUITE, "chord_math_sine", &sine);
    common::assert_golden64(SUITE, "chord_math_hz", &hz);
    common::assert_golden64(SUITE, "chord_math_key", &key);
    common::assert_golden64(SUITE, "chord_math_track", &track);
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
        common::assert_golden64(SUITE, &format!("chord_math_coef_{sample_rate}"), &coef);
    }
    let cutoff: Vec<f64> = (0..65).map(|j| chord_cutoff_hz_for(j as f64 / 64.0)).collect();
    common::assert_golden64(SUITE, "chord_math_cutoff", &cutoff);
}
