//! The parameter registry: every automatable control in the instrument (port of
//! `src/model/params.ts`, the parts the engine needs).
//!
//! Values are plain numbers:
//!   - `Knob`   : normalized 0..1 (DSP units map this to physical units internally)
//!   - `Switch` : 0 or 1
//!   - `Select` : integer index into its options
//!
//! The index in the list is the param's dense numeric index. It must stay the same as in the
//! TypeScript registry (a test compares the two): messages address params by it.

use std::collections::HashMap;

use super::chords::{ARP_RATE_DEFAULT, CHORD_ARPS, CHORD_ARP_RATES};
use super::ids::{BASS_IDS, CHORD_ID, DEVICE_IDS, DRUM_IDS, KIT_A_VOICE_PARAMS, KIT_B_VOICE_PARAMS, SAMPLER_ID};
use crate::dsp::sampler::PAD_IDS;
use crate::math;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ParamKind {
    Knob,
    Switch,
    Select,
}

#[derive(Clone, Debug)]
pub struct ParamSpec {
    pub id: String,
    pub kind: ParamKind,
    /// Default value.
    pub def: f64,
    /// Largest legal value (1 for knobs and switches, the last option's index for selects).
    pub max: f64,
}

/// Default of a knob by its name (the last part of its id), where the registry gives none.
fn knob_default(name: &str) -> f64 {
    match name {
        "tune" => 0.5,
        "cutoff" => 0.4,
        "reso" => 0.6,
        "envmod" => 0.5,
        "decay" => 0.4,
        "accent" => 0.6,
        // Centre = the classic fixed slide time, so songs saved before the knob existed sound the same.
        "slide" => 0.5,
        "level" => 0.75,
        "pan" => 0.5,
        "delaySend" => 0.0,
        "reverbSend" => 0.0,
        "duck" => 0.0,
        "tone" => 0.5,
        "snappy" => 0.5,
        "attack" => 0.5,
        _ => 0.5,
    }
}

fn build_params() -> Vec<ParamSpec> {
    let mut list: Vec<ParamSpec> = Vec::new();
    fn add(list: &mut Vec<ParamSpec>, id: String, kind: ParamKind, def: f64, options: usize) {
        let max = if kind == ParamKind::Select { options as f64 - 1.0 } else { 1.0 };
        list.push(ParamSpec { id, kind, def, max });
    }
    fn knob(list: &mut Vec<ParamSpec>, id: String, def: Option<f64>) {
        let name = &id[id.rfind('.').map_or(0, |i| i + 1)..];
        let def = def.unwrap_or_else(|| knob_default(name));
        add(list, id, ParamKind::Knob, def, 0);
    }

    for b in BASS_IDS {
        add(&mut list, format!("{b}.wave"), ParamKind::Select, 0.0, 2);
        knob(&mut list, format!("{b}.tune"), Some(0.5));
        knob(&mut list, format!("{b}.cutoff"), None);
        knob(&mut list, format!("{b}.reso"), None);
        knob(&mut list, format!("{b}.envmod"), None);
        // 0.5 s, the default from before the knob's range was widened.
        knob(&mut list, format!("{b}.decay"), Some(0.7));
        knob(&mut list, format!("{b}.accent"), None);
        knob(&mut list, format!("{b}.slide"), None);
    }

    for (k, d) in DRUM_IDS.iter().enumerate() {
        if *d == SAMPLER_ID {
            // The sampler's own controls come after the chord synth's: it was added later.
            continue;
        }
        knob(&mut list, format!("{d}.accent"), None);
        let voices: &[(&str, &[&str])] = if k == 0 { &KIT_A_VOICE_PARAMS } else { &KIT_B_VOICE_PARAMS };
        for (v, params) in voices {
            for p in params.iter() {
                // Knobs added to voices that had a fixed sound, which is what they give at this
                // value: songs saved before then sound the same. (The other knobs added that way
                // have it at their name's default.)
                let def = match (*v, *p) {
                    (_, "level") => Some(0.8),
                    ("cp", "decay") => Some(0.7),
                    ("cr" | "rd", "decay") => Some(0.75),
                    _ => None,
                };
                knob(&mut list, format!("{d}.{v}.{p}"), def);
            }
        }
    }

    // The chord synth.
    add(&mut list, format!("{CHORD_ID}.ratio"), ParamKind::Select, 1.0, 8);
    // A push of about one radian: a clear second harmonic over a solid fundamental.
    knob(&mut list, format!("{CHORD_ID}.fm"), Some(0.35));
    knob(&mut list, format!("{CHORD_ID}.decay"), Some(0.45));
    knob(&mut list, format!("{CHORD_ID}.attack"), Some(0.1));
    knob(&mut list, format!("{CHORD_ID}.release"), Some(0.45));
    knob(&mut list, format!("{CHORD_ID}.detune"), Some(0.3));
    knob(&mut list, format!("{CHORD_ID}.accent"), None);
    // `chord.mode`: FM, VA. FM first: it is what a song from before the choice existed was made with.
    add(&mut list, format!("{CHORD_ID}.mode"), ParamKind::Select, 0.0, 2);
    // `chord.arp`: Off, Up, Down, Up-Down, Random (CHORD_ARPS). Off first: it is what a song
    // from before the arpeggiator existed was made with.
    add(&mut list, format!("{CHORD_ID}.arp"), ParamKind::Select, 0.0, CHORD_ARPS.len());
    // `chord.arpRate`: 1/4, 3/16, 1/8, 1/12, 1/16, 1/24, 1/32 (CHORD_ARP_RATES). 1/16, a note a step, is
    // what a song from before there were rates was made with.
    add(&mut list, format!("{CHORD_ID}.arpRate"), ParamKind::Select, ARP_RATE_DEFAULT as f64, CHORD_ARP_RATES.len());

    // The sampler: the accent of the machine, then the knobs of each pad. At these values a pad
    // plays its recording as it is: all of it, at its own pitch.
    knob(&mut list, format!("{SAMPLER_ID}.accent"), None);
    for pad in PAD_IDS {
        knob(&mut list, format!("{SAMPLER_ID}.{pad}.level"), Some(0.8));
        knob(&mut list, format!("{SAMPLER_ID}.{pad}.tune"), Some(0.5));
        knob(&mut list, format!("{SAMPLER_ID}.{pad}.start"), Some(0.0));
        knob(&mut list, format!("{SAMPLER_ID}.{pad}.decay"), Some(1.0));
    }

    for d in DEVICE_IDS {
        knob(&mut list, format!("{d}.level"), None);
        knob(&mut list, format!("{d}.pan"), Some(0.5));
        knob(&mut list, format!("{d}.delaySend"), None);
        knob(&mut list, format!("{d}.reverbSend"), None);
        add(&mut list, format!("{d}.dist"), ParamKind::Switch, 0.0, 0);
        add(&mut list, format!("{d}.mute"), ParamKind::Switch, 0.0, 0);
        add(&mut list, format!("{d}.solo"), ParamKind::Switch, 0.0, 0);
        // How far the channel dips on every beat (a fake side chain). 0 = not at all.
        knob(&mut list, format!("{d}.duck"), None);
        // The channel's filter: a low-pass to the left, a high-pass to the right, off in the middle.
        knob(&mut list, format!("{d}.filter"), Some(0.5));
    }

    // `delay.steps`: value index i means a delay of (i + 1) steps.
    add(&mut list, "delay.steps".into(), ParamKind::Select, 2.0, 16);
    add(&mut list, "delay.triplet".into(), ParamKind::Switch, 0.0, 0);
    knob(&mut list, "delay.feedback".into(), Some(0.4));
    knob(&mut list, "delay.pan".into(), Some(0.5));
    knob(&mut list, "delay.level".into(), Some(0.7));

    knob(&mut list, "reverb.size".into(), Some(0.5));
    knob(&mut list, "reverb.decay".into(), Some(0.4));
    knob(&mut list, "reverb.damp".into(), Some(0.5));
    knob(&mut list, "reverb.level".into(), Some(0.7));

    knob(&mut list, "dist.amount".into(), Some(0.5));
    knob(&mut list, "dist.shape".into(), Some(0.5));

    // `comp.target`: 0 = off, 1 = master bus, 2.. = DEVICE_IDS order.
    add(&mut list, "comp.target".into(), ParamKind::Select, 0.0, 2 + DEVICE_IDS.len());
    knob(&mut list, "comp.ratio".into(), Some(0.5));
    knob(&mut list, "comp.threshold".into(), Some(0.5));

    // `pcf.target`: 0 = off, 1.. = DEVICE_IDS order. `pcf.mode`: lp, bp.
    add(&mut list, "pcf.target".into(), ParamKind::Select, 0.0, 1 + DEVICE_IDS.len());
    add(&mut list, "pcf.mode".into(), ParamKind::Select, 0.0, 2);
    knob(&mut list, "pcf.freq".into(), Some(0.5));
    knob(&mut list, "pcf.q".into(), Some(0.5));
    knob(&mut list, "pcf.amount".into(), Some(0.6));
    knob(&mut list, "pcf.decay".into(), Some(0.4));

    // `duck.source`: beat, drumA, drumB. The beat first: it is what a song from before the
    // choice existed was made with.
    add(&mut list, "duck.source".into(), ParamKind::Select, 0.0, 3);
    // How much of every channel's Duck knob is used: all of it by default.
    knob(&mut list, "duck.amount".into(), Some(1.0));
    // How long the duck takes to come back up, as a part of the beat (centre: 0.7 of a beat), and
    // the curve it comes back along (centre: a smoothstep).
    knob(&mut list, "duck.release".into(), Some(0.5));
    knob(&mut list, "duck.shape".into(), Some(0.5));

    knob(&mut list, "master.level".into(), Some(0.75));

    list
}

/// All parameters in canonical order, with lookup by id.
pub struct Params {
    pub specs: Vec<ParamSpec>,
    by_id: HashMap<String, usize>,
}

impl Default for Params {
    fn default() -> Self {
        Self::new()
    }
}

impl Params {
    pub fn new() -> Self {
        let specs = build_params();
        let by_id = specs.iter().enumerate().map(|(i, s)| (s.id.clone(), i)).collect();
        Self { specs, by_id }
    }

    pub fn len(&self) -> usize {
        self.specs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.specs.is_empty()
    }

    /// Dense index of a param id, or `None` if there is no such param.
    pub fn index(&self, id: &str) -> Option<usize> {
        self.by_id.get(id).copied()
    }

    /// Clamp a raw value to the param's legal range (knob 0..1, switch/select rounded).
    pub fn clamp(&self, i: usize, v: f64) -> f64 {
        let spec = &self.specs[i];
        if !v.is_finite() {
            return spec.def;
        }
        if spec.kind == ParamKind::Knob {
            return if v < 0.0 {
                0.0
            } else if v > 1.0 {
                1.0
            } else {
                v
            };
        }
        let max = spec.max;
        let r = math::round_js(v);
        if r < 0.0 {
            0.0
        } else if r > max {
            max
        } else {
            r
        }
    }
}
