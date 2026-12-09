//! Param routing, derived once from the registry ids so that applying a param on the audio
//! thread is a table lookup and a match.

use super::ids::{
    BASS_SYNTH_PARAMS, CHORD_ARP_PARAM, CHORD_ARP_RATE_PARAM, CHORD_ID, CHORD_SYNTH_PARAMS, DEVICE_IDS, DRUM_IDS,
    TRACK_IDS,
};
use super::params::Params;

pub const R_NONE: u8 = 0;
/// dev = bass index, name = synth param
pub const R_BASS: u8 = 1;
/// dev = kit index (DRUM_IDS order: 2 is the sampler)
pub const R_KIT_ACCENT: u8 = 2;
/// dev = kit index, voice (a pad of the sampler), name
pub const R_KIT_VOICE: u8 = 3;
/// dev = device index (DEVICE_IDS order)
pub const R_CH_LEVEL: u8 = 4;
pub const R_CH_PAN: u8 = 5;
pub const R_CH_SEND: u8 = 6;
pub const R_CH_DIST: u8 = 7;
pub const R_CH_MUTE: u8 = 8;
/// name = "amount" | "shape", sent to every device's distortion
pub const R_DIST: u8 = 9;
/// name = "feedback" | "pan" | "level"
pub const R_DELAY: u8 = 10;
/// delay.steps / delay.triplet: recompute delay time
pub const R_DELAY_TIME: u8 = 11;
/// name = "ratio" | "threshold"
pub const R_COMP: u8 = 12;
pub const R_COMP_TARGET: u8 = 13;
/// name = "mode" | "freq" | "q" | "amount" | "decay"
pub const R_PCF: u8 = 14;
pub const R_PCF_TARGET: u8 = 15;
pub const R_MASTER: u8 = 16;
/// dev = device index: post-fader reverb send
pub const R_CH_RSEND: u8 = 17;
/// name = "size" | "decay" | "damp" | "level"
pub const R_REVERB: u8 = 18;
/// dev = device index: changes the gain of every channel, not only its own
pub const R_CH_SOLO: u8 = 19;
/// name = chord synth param
pub const R_CHORD: u8 = 20;
/// dev = device index: how far the channel dips when the duck is set off
pub const R_CH_DUCK: u8 = 21;
/// name = "source" | "amount" | "release" | "shape": the ducker shared by all channels
pub const R_DUCK: u8 = 22;
/// dev = device index: the channel's filter (low-pass, off, high-pass)
pub const R_CH_FILTER: u8 = 23;
/// chord.arp: the arpeggiator of the chord track. The sequencer plays it, not the synth.
pub const R_CHORD_ARP: u8 = 24;
/// chord.arpRate: how often the arpeggiator strikes a note.
pub const R_CHORD_ARP_RATE: u8 = 25;

pub struct ParamRoutes {
    pub kind: Vec<u8>,
    pub dev: Vec<i8>,
    pub name: Vec<String>,
    pub voice: Vec<String>,
    /// Index in TRACK_IDS of the track the param belongs to (whose pattern a queued change waits
    /// for), -1 = none.
    pub track: Vec<i8>,
    /// Dense indices of a few params the core reads directly.
    pub delay_steps: usize,
    pub delay_triplet: usize,
}

fn index_of(list: &[&str], s: &str) -> i8 {
    list.iter().position(|x| *x == s).map_or(-1, |i| i as i8)
}

pub fn build_param_routes(params: &Params) -> ParamRoutes {
    let n = params.len();
    let mut kind = vec![R_NONE; n];
    let mut dev = vec![-1i8; n];
    let mut name = vec![String::new(); n];
    let mut voice = vec![String::new(); n];
    let mut track = vec![-1i8; n];
    let mut delay_steps: Option<usize> = None;
    let mut delay_triplet: Option<usize> = None;

    for i in 0..n {
        let id = params.specs[i].id.as_str();
        let parts: Vec<&str> = id.split('.').collect();
        let head = parts[0];
        let last = parts[parts.len() - 1];
        name[i] = last.to_string();
        track[i] = index_of(&TRACK_IDS, head);
        let dev_idx = index_of(&DEVICE_IDS, head);
        if dev_idx >= 0 && parts.len() == 2 {
            // Channel params first: every device has level/pan/delaySend/reverbSend/dist/mute/solo/duck/filter.
            let k = match last {
                "level" => R_CH_LEVEL,
                "pan" => R_CH_PAN,
                "delaySend" => R_CH_SEND,
                "reverbSend" => R_CH_RSEND,
                "dist" => R_CH_DIST,
                "mute" => R_CH_MUTE,
                "solo" => R_CH_SOLO,
                "duck" => R_CH_DUCK,
                "filter" => R_CH_FILTER,
                _ => R_NONE,
            };
            if k != R_NONE {
                kind[i] = k;
                dev[i] = dev_idx;
                continue;
            }
        }
        if (head == "bass1" || head == "bass2") && parts.len() == 2 {
            if BASS_SYNTH_PARAMS.contains(&last) {
                kind[i] = R_BASS;
                dev[i] = if head == "bass1" { 0 } else { 1 };
            }
            continue;
        }
        if head == CHORD_ID {
            if parts.len() == 2 && CHORD_SYNTH_PARAMS.contains(&last) {
                kind[i] = R_CHORD;
            } else if parts.len() == 2 && last == CHORD_ARP_PARAM {
                kind[i] = R_CHORD_ARP;
            } else if parts.len() == 2 && last == CHORD_ARP_RATE_PARAM {
                kind[i] = R_CHORD_ARP_RATE;
            }
            continue;
        }
        let kit_idx = index_of(&DRUM_IDS, head);
        if kit_idx >= 0 {
            dev[i] = kit_idx;
            if parts.len() == 2 && last == "accent" {
                kind[i] = R_KIT_ACCENT;
            } else if parts.len() == 3 {
                kind[i] = R_KIT_VOICE;
                voice[i] = parts[1].to_string();
            }
            continue;
        }
        match head {
            "dist" => kind[i] = R_DIST,
            "delay" => {
                if last == "steps" || last == "triplet" {
                    kind[i] = R_DELAY_TIME;
                    if last == "steps" {
                        delay_steps = Some(i);
                    } else {
                        delay_triplet = Some(i);
                    }
                } else {
                    kind[i] = R_DELAY;
                }
            }
            "reverb" => kind[i] = R_REVERB,
            "comp" => kind[i] = if last == "target" { R_COMP_TARGET } else { R_COMP },
            "pcf" => kind[i] = if last == "target" { R_PCF_TARGET } else { R_PCF },
            "master" => kind[i] = R_MASTER,
            "duck" => kind[i] = R_DUCK,
            _ => {}
        }
    }
    ParamRoutes {
        kind,
        dev,
        name,
        voice,
        track,
        delay_steps: delay_steps.expect("param registry lacks delay.steps"),
        delay_triplet: delay_triplet.expect("param registry lacks delay.triplet"),
    }
}
