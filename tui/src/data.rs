//! What the terminal app takes from the web app's model: the names, kinds and defaults of every
//! control, the presets, the chord types, the drum voices and the demo songs. It is written by
//! `npm run tui:data` (tui/data/build.ts) into tui/data/*.json and built into the program.

use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

use serde::Deserialize;

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Knob,
    Switch,
    Select,
}

#[derive(Deserialize)]
pub struct ParamInfo {
    pub id: String,
    pub label: String,
    pub kind: Kind,
    pub def: f64,
    #[serde(default)]
    pub options: Vec<String>,
    /// A knob with a meaningful centre (pan, tune).
    #[serde(default)]
    pub bipolar: bool,
}

impl ParamInfo {
    /// The largest legal value: 1 for knobs and switches, the last option's index for selects.
    pub fn max(&self) -> f64 {
        if self.kind == Kind::Select {
            self.options.len().max(1) as f64 - 1.0
        } else {
            1.0
        }
    }
}

#[derive(Deserialize)]
pub struct ChordType {
    /// What is printed on a step, three characters at most.
    pub short: String,
}

#[derive(Deserialize)]
pub struct ChordMode {
    /// What the selector (chord.ratio) is called in this mode, and what its positions read.
    pub select: String,
    pub options: Vec<String>,
    /// What the brightness knob (chord.fm) is called in this mode.
    pub bright: String,
}

#[derive(Deserialize)]
pub struct Voice {
    pub id: String,
    pub name: String,
    pub params: Vec<String>,
}

#[derive(Deserialize)]
struct PresetIn {
    name: String,
    values: BTreeMap<String, f64>,
}

#[derive(Deserialize)]
pub struct DemoInfo {
    pub id: String,
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    params: Vec<ParamInfo>,
    chord_types: Vec<ChordType>,
    chord_modes: Vec<ChordMode>,
    kits: BTreeMap<String, Vec<Voice>>,
    presets: BTreeMap<String, Vec<PresetIn>>,
    demos: Vec<DemoInfo>,
}

pub struct Preset {
    pub name: String,
    /// Param index and value of every control it sets.
    pub values: Vec<(usize, f64)>,
}

/// Mixer channels, in the order saved in songs.
pub const DEVICES: [&str; 6] = ["bass1", "bass2", "drumA", "drumB", "chord", "sampler"];
pub const DEVICE_NAMES: [&str; 6] = ["Bass 1", "Bass 2", "Drum A", "Drum B", "Chords", "Sampler"];
/// Everything that owns patterns, in the order saved in songs.
pub const TRACKS: [&str; 7] = ["bass1", "bass2", "drumA", "drumB", "pcf", "chord", "sampler"];
pub const TRACK_NAMES: [&str; 7] = ["Bass 1", "Bass 2", "Drum A", "Drum B", "Filter", "Chords", "Sampler"];
/// The kits: the two drum machines, and the sampler, whose voices are its pads.
pub const KITS: [&str; 3] = ["drumA", "drumB", "sampler"];

pub struct Data {
    pub params: Vec<ParamInfo>,
    index: HashMap<String, usize>,
    pub chord_types: Vec<ChordType>,
    pub chord_modes: Vec<ChordMode>,
    /// Kit A, kit B.
    pub kits: [Vec<Voice>; 3],
    /// By device, in DEVICES order.
    pub presets: [Vec<Preset>; 6],
    pub demos: Vec<DemoInfo>,
}

impl Data {
    /// Index of a param id, if there is such a param.
    pub fn find(&self, id: &str) -> Option<usize> {
        self.index.get(id).copied()
    }

    /// Index of a param that is known to exist.
    pub fn param(&self, id: &str) -> usize {
        self.find(id).unwrap_or_else(|| panic!("no param {id}"))
    }

    /// Clamp a value to the param's range: a knob to 0..1, a switch or select to a whole position.
    pub fn clamp(&self, i: usize, v: f64) -> f64 {
        let p = &self.params[i];
        if !v.is_finite() {
            return p.def;
        }
        if p.kind == Kind::Knob {
            return v.clamp(0.0, 1.0);
        }
        syra_engine::math::round_js(v).clamp(0.0, p.max())
    }
}

const MODEL: &str = include_str!("../data/model.json");
const DEMOS: [(&str, &str); 5] = [
    ("night-shift", include_str!("../data/demo-night-shift.json")),
    ("voltage", include_str!("../data/demo-voltage.json")),
    ("blue-hour", include_str!("../data/demo-blue-hour.json")),
    ("low-orbit", include_str!("../data/demo-low-orbit.json")),
    ("technoupplevelse", include_str!("../data/demo-technoupplevelse.json")),
];

/// The song file of a demo.
pub fn demo_json(id: &str) -> Option<&'static str> {
    DEMOS.iter().find(|d| d.0 == id).map(|d| d.1)
}

pub fn data() -> &'static Data {
    static DATA: OnceLock<Data> = OnceLock::new();
    DATA.get_or_init(|| {
        let mut m: Model = serde_json::from_str(MODEL).expect("tui/data/model.json");
        let index: HashMap<String, usize> = m.params.iter().enumerate().map(|(i, p)| (p.id.clone(), i)).collect();
        let presets = DEVICES.map(|d| {
            m.presets
                .remove(d)
                .unwrap_or_default()
                .into_iter()
                .map(|p| Preset {
                    name: p.name,
                    values: p.values.iter().map(|(k, v)| (index[&format!("{d}.{k}")], *v)).collect(),
                })
                .collect()
        });
        let kits = KITS.map(|k| m.kits.remove(k).expect("a kit"));
        Data {
            params: m.params,
            index,
            chord_types: m.chord_types,
            chord_modes: m.chord_modes,
            kits,
            presets,
            demos: m.demos,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_params_are_the_engines() {
        let engine = syra_engine::engine::params::Params::new();
        let d = data();
        assert_eq!(d.params.len(), engine.len());
        for (i, spec) in engine.specs.iter().enumerate() {
            assert_eq!(d.params[i].id, spec.id);
            assert_eq!(d.params[i].def, spec.def, "{}", spec.id);
            assert_eq!(d.params[i].max(), spec.max, "{}", spec.id);
            for v in [-1.0, 0.0, 0.3, 0.5, 1.0, 1.4, 2.5, 99.0, f64::NAN] {
                let (a, b) = (d.clamp(i, v), engine.clamp(i, v));
                assert!(a == b, "{} at {v}: {a} / {b}", spec.id);
            }
        }
    }

    #[test]
    fn every_demo_is_built_in() {
        let d = data();
        assert_eq!(d.demos.len(), DEMOS.len());
        for demo in &d.demos {
            assert!(demo_json(&demo.id).is_some(), "{}", demo.id);
        }
    }

    #[test]
    fn the_tracks_and_devices_are_the_engines() {
        assert_eq!(TRACKS, syra_engine::engine::ids::TRACK_IDS);
        assert_eq!(DEVICES, syra_engine::engine::ids::DEVICE_IDS);
        for (k, kit) in data().kits.iter().enumerate() {
            assert_eq!(kit.len(), syra_engine::engine::song_state::KIT_VOICE_COUNT[k]);
        }
    }
}
