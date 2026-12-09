//! What a control is called and how its value reads: the web app's `formatParam` and
//! `paramLabel` (src/ui/format.ts), with the engine's own curves behind the readouts in real
//! units. A test holds the two together over every control (tui/data/readouts.json).

use syra_engine::dsp::bass::bass_voice::slide_tau_for;
use syra_engine::dsp::fx::reverb::rt60_for;
use syra_engine::engine::channel_filter::{filter_hz_for, filter_position_for};
use syra_engine::engine::ducker::{duck_depth_for, duck_release_beats_for};
use syra_engine::math::round_js;

use crate::data::{data, Kind};

/// The chord synth's mode for a `chord.mode` value; anything that is not a mode is the first (FM).
fn chord_mode(value: f64) -> &'static crate::data::ChordMode {
    let modes = &data().chord_modes;
    let i = round_js(value);
    if i >= 0.0 && (i as usize) < modes.len() {
        &modes[i as usize]
    } else {
        &modes[0]
    }
}

/// A number with `digits` decimals, rounding halves up as JavaScript's toFixed does.
fn fixed(x: f64, digits: usize) -> String {
    let scale = 10f64.powi(digits as i32);
    let scaled = x * scale;
    if (scaled - scaled.floor()) == 0.5 {
        return format!("{:.*}", digits, (scaled.floor() + 1.0) / scale);
    }
    format!("{x:.digits$}")
}

/// What the control is called on the panel. Two controls of the chord synth go by what they do
/// in its mode (`mode`: the value of chord.mode).
pub fn label(param: usize, mode: f64) -> &'static str {
    let p = &data().params[param];
    match p.id.as_str() {
        "chord.ratio" => &chord_mode(mode).select,
        "chord.fm" => &chord_mode(mode).bright,
        _ => &p.label,
    }
}

/// How a value reads on the panel.
pub fn readout(param: usize, value: f64, mode: f64) -> String {
    let p = &data().params[param];
    let id = p.id.as_str();
    let position = round_js(value);
    let option = |options: &'static [String]| {
        if position >= 0.0 && (position as usize) < options.len() {
            options[position as usize].clone()
        } else {
            format!("{value}")
        }
    };
    if id == "chord.ratio" {
        return option(&chord_mode(mode).options);
    }
    match p.kind {
        Kind::Select => {
            if id == "delay.steps" {
                let n = position as i64 + 1;
                return format!("{n} step{}", if n == 1 { "" } else { "s" });
            }
            return option(&p.options);
        }
        Kind::Switch => return if value >= 0.5 { "On" } else { "Off" }.into(),
        Kind::Knob => {}
    }
    if id.starts_with("sampler.p") {
        // The knobs of a pad, in what they do to its sample.
        if id.ends_with(".tune") {
            let st = round_js((value - 0.5) * 240.0) / 10.0;
            return if st == 0.0 {
                "0 st".into()
            } else {
                format!("{}{} st", if st > 0.0 { "+" } else { "−" }, st.abs())
            };
        }
        if id.ends_with(".start") {
            return format!("{}%", round_js(value * 95.0));
        }
        if id.ends_with(".decay") {
            if value >= 1.0 {
                return "Full".into();
            }
            let seconds = 0.01 * 400f64.powf(value);
            return if seconds < 0.9995 {
                format!("{} ms", round_js(seconds * 1000.0))
            } else {
                format!("{} s", fixed(seconds, 1))
            };
        }
    }
    if id == "reverb.decay" {
        let s = rt60_for(value);
        return if s < 9.95 { format!("{} s", fixed(s, 1)) } else { format!("{} s", round_js(s)) };
    }
    if id == "bass1.slide" || id == "bass2.slide" {
        return format!("{} ms", round_js(3000.0 * slide_tau_for(value)));
    }
    if id.ends_with(".duck") {
        if !(value > 0.0) {
            return "Off".into();
        }
        let db = -20.0 * (1.0 - duck_depth_for(value)).log10();
        return if db > 59.5 { "−∞ dB".into() } else { format!("−{} dB", round_js(db).max(1.0)) };
    }
    if id.ends_with(".filter") {
        let pos = filter_position_for(value);
        if pos == 0.0 {
            return "Off".into();
        }
        let hz = filter_hz_for(pos);
        let kind = if pos < 0.0 { "LP" } else { "HP" };
        return if hz < 999.5 {
            format!("{kind} {} Hz", round_js(hz))
        } else {
            format!("{kind} {} kHz", fixed(hz / 1000.0, if hz < 9950.0 { 1 } else { 0 }))
        };
    }
    if id == "duck.release" {
        let b = duck_release_beats_for(value);
        return if b < 0.995 { format!("{} beat", fixed(b, 2)) } else { format!("{} beats", fixed(b, 1)) };
    }
    if id == "duck.shape" {
        let c = round_js((value - 0.5) * 200.0);
        return if c == 0.0 {
            "Smooth".into()
        } else if c < 0.0 {
            format!("Soft {}", -c)
        } else {
            format!("Hard {c}")
        };
    }
    if p.bipolar {
        let c = round_js((value - 0.5) * 100.0);
        if id.ends_with(".pan") {
            return if c == 0.0 {
                "Center".into()
            } else if c < 0.0 {
                format!("L {}", -c)
            } else {
                format!("R {c}")
            };
        }
        return if c == 0.0 {
            "0".into()
        } else if c > 0.0 {
            format!("+{c}")
        } else {
            format!("−{}", -c)
        };
    }
    format!("{}", round_js(value * 100.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn every_control_reads_as_in_the_web_app() {
        let expected: BTreeMap<String, Vec<(f64, String, String)>> =
            serde_json::from_str(include_str!("../data/readouts.json")).unwrap();
        let d = data();
        assert_eq!(expected.len(), d.params.len());
        let mut checked = 0;
        for (id, samples) in &expected {
            let i = d.param(id);
            let chord = id.starts_with("chord.");
            for (k, (value, text, name)) in samples.iter().enumerate() {
                // The chord synth's controls are sampled in both of its modes, one after the other.
                let mode = if chord { (k % 2) as f64 } else { 0.0 };
                assert_eq!(&readout(i, *value, mode), text, "{id} at {value} (mode {mode})");
                assert_eq!(label(i, mode), name, "{id} (mode {mode})");
                checked += 1;
            }
        }
        assert!(checked > 1500, "{checked}");
    }
}
