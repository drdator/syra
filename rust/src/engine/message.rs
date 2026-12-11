//! The message protocol a host drives the core with: the same small JSON objects, tagged by
//! `t`, that the web app's main thread sends to its AudioWorklet (`src/engine/protocol.ts`).
//!
//! ```text
//!   load    {song}                  whole song
//!   p       {i, v}                  one param by dense index (or id) -- the hot path
//!   pq      {i, v}                  one param that waits for the end of its track's pattern
//!   pl      {i, v}                  one param taken over by hand: automation passes it by
//!   unlatch                         hand every latched param back to its automation
//!   live {on}  hold {on}  adv {on}  skip      live sections
//!   shift   {bars}                  the first bars of the arrangement were cut off: go on from the
//!                                   same place, that many bars earlier in song time
//!   tm      {p}                     the tempo track
//!   lt      {v}                     the player's tempo, live
//!   batch   {ms}                    several of these, handled together between two audio blocks
//!   tempo   {v}        shuffle {v}
//!   pat     {track, index, pattern}
//!   sel     {track, index}
//!   mode    {mode}                  "pattern" | "song"
//!   arr     {arrangement}
//!   auto    {events}
//!   play    {bar}                   (bar only matters in song mode)
//!   stop
//!   settle                          every gliding value jumps to where it is going: a render or a
//!                                   measurement begins with the song as it is, not on its way there
//!   lim                             report how hard the master limiter was driven since the last
//!                                   time this was asked (a measurement, when its stretch is over)
//!   drum    {device, voice, accent} audition a drum voice
//!   bass    {device, note, accent}  audition a bass note
//!   chord   {note, type, accent}    audition a chord (MIDI root, chord type)
//!   sample  {pad, sample}           give a pad of the sampler its recording: {id, rate, data, fit,
//!                                   in, out, reverse, fadeIn, fadeOut} (data: base64 of 16-bit
//!                                   little-endian frames; the rest how the pad plays it), or none
//! ```
//!
//! A bad message is ignored (unknown tags, wrong types): nothing here can fail.

use serde_json::Value;

use super::ids::{BASS_IDS, DRUM_IDS};
use super::song_state::{is_true, num, track_index};
use super::synth_core::{SynthCore, MODE_PATTERN, MODE_SONG};

/// Param id or dense index -> dense index, or `None` if unknown.
fn resolve_param(core: &SynthCore, id: Option<&Value>) -> Option<usize> {
    match id {
        Some(Value::Number(n)) => {
            let x = n.as_f64()?;
            if x == x.trunc() && x >= 0.0 && x < core.table.len() as f64 {
                Some(x as usize)
            } else {
                None
            }
        }
        Some(Value::String(s)) => core.param_index(s),
        _ => None,
    }
}

/// A device given by its index or its id in `ids` -> index, or -1.
fn device_index(v: Option<&Value>, ids: &[&str]) -> i32 {
    match v {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(x) if x == x.trunc() && x >= 0.0 && x < ids.len() as f64 => x as i32,
            _ => -1,
        },
        Some(Value::String(s)) => ids.iter().position(|d| d == s).map_or(-1, |i| i as i32),
        _ => -1,
    }
}

/// Apply one message to the core.
pub fn handle(core: &mut SynthCore, m: &Value) {
    let m = match m.as_object() {
        Some(m) => m,
        None => return,
    };
    let tag = match m.get("t").and_then(Value::as_str) {
        Some(t) => t,
        None => return,
    };
    match tag {
        "p" => {
            if let (Some(i), Some(v)) = (resolve_param(core, m.get("i")), num(m.get("v"))) {
                core.set_param(i, v);
            }
        }
        "pq" => {
            if let (Some(i), Some(v)) = (resolve_param(core, m.get("i")), num(m.get("v"))) {
                core.queue_param(i, v);
            }
        }
        "pl" => {
            if let (Some(i), Some(v)) = (resolve_param(core, m.get("i")), num(m.get("v"))) {
                core.latch_param(i, v);
            }
        }
        "unlatch" => core.release_latches(),
        "live" => core.set_live(is_true(m.get("on"))),
        "hold" => core.set_hold(is_true(m.get("on"))),
        "adv" => core.set_advance(is_true(m.get("on"))),
        "skip" => core.skip_section(),
        "shift" => {
            if let Some(bars) = num(m.get("bars")) {
                core.shift_back(bars);
            }
        }
        "loc" => {
            if let Some(bar) = num(m.get("bar")) {
                core.locate(bar);
            }
        }
        "tm" => core.set_tempo_map(m.get("p")),
        "lt" => {
            if let Some(v) = num(m.get("v")) {
                core.latch_tempo(v);
            }
        }
        "batch" => {
            if let Some(list) = m.get("ms").and_then(Value::as_array) {
                for x in list {
                    handle(core, x);
                }
            }
        }
        "load" => core.load_song(m.get("song")),
        "tempo" => {
            if let Some(v) = num(m.get("v")) {
                core.set_tempo(v);
            }
        }
        "shuffle" => {
            if let Some(v) = num(m.get("v")) {
                core.set_shuffle(v);
            }
        }
        "pat" => {
            if let Some(index) = num(m.get("index")) {
                core.set_pattern(track_index(m.get("track")), index, m.get("pattern"));
            }
        }
        "sel" => core.select_pattern(track_index(m.get("track")), num(m.get("index")).unwrap_or(f64::NAN)),
        "mode" => match m.get("mode") {
            Some(Value::String(s)) if s == "song" => core.set_mode(MODE_SONG),
            Some(Value::String(s)) if s == "pattern" => core.set_mode(MODE_PATTERN),
            Some(Value::Number(n)) if n.as_f64() == Some(1.0) => core.set_mode(MODE_SONG),
            Some(Value::Number(n)) if n.as_f64() == Some(0.0) => core.set_mode(MODE_PATTERN),
            _ => {}
        },
        "arr" => core.set_arrangement(m.get("arrangement")),
        "auto" => core.set_automation(m.get("events")),
        // No bar given: from the start. Anything that is not a number: bar 0.
        "play" => core.play(num(m.get("bar")).unwrap_or(f64::NAN)),
        "stop" => core.stop_by_hand(),
        "settle" => core.settle(),
        "lim" => core.report_limiter(),
        "drum" => {
            if let Some(voice) = num(m.get("voice")) {
                core.trigger_drum(
                    device_index(m.get("device"), &DRUM_IDS),
                    voice,
                    is_true(m.get("accent")),
                    num(m.get("pitch")).unwrap_or(0.0),
                );
            }
        }
        "sample" => {
            if let Some(pad) = num(m.get("pad")) {
                core.set_sample(pad, m.get("sample"));
            }
        }
        "bass" => {
            if let Some(note) = num(m.get("note")) {
                core.audition_bass(device_index(m.get("device"), &BASS_IDS), note, is_true(m.get("accent")));
            }
        }
        "chord" => {
            if let (Some(note), Some(ty)) = (num(m.get("note")), num(m.get("type"))) {
                core.audition_chord(note, ty, is_true(m.get("accent")));
            }
        }
        _ => {}
    }
}

/// Parse one message (JSON text) and apply it. Returns false if it is not valid JSON.
pub fn handle_json(core: &mut SynthCore, bytes: &[u8]) -> bool {
    match serde_json::from_slice::<Value>(bytes) {
        Ok(m) => {
            handle(core, &m);
            true
        }
        Err(_) => false,
    }
}
