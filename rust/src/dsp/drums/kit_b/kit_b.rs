//! SYRA drum Kit B: the punchy kit (909 family of sounds), fully
//! synthesized.
//!
//! Voice files: kick, snare, tom (lt/mt/ht), rim, clap, cymbals (cr/rd), hats (oh/ch pair with
//! choke). Each voice ADDS its samples into the buffer and is skipped entirely while idle, so
//! an untriggered kit costs one `fill` and outputs exact zeros.
//!
//! When parameter changes take effect:
//!  - level: immediately, smoothed over ~5 ms.
//!  - decay (bd, toms, cp, cr, rd, oh, ch): immediately (it only changes the envelope's rate, so it cannot
//!    click).
//!  - tune, attack, tone, snappy: at the next trigger (a drum's pitch and spectrum are set by the
//!    strike; changing them mid-hit would sound like a pitch-bend effect, not a knob).
//!  - accent amount: at the next trigger (it is latched with the hit).
//!
//! Level conventions: at default knobs (level 0.8) every voice peaks around 0.5..0.7; accented
//! hits are up to 1.5x louder at accent amount 1 (1.3x at the default 0.6).

use super::clap::Clap;
use super::cymbals::{Crash, Ride};
use super::dsp::knob;
use super::hats::Hats;
use super::kick::Kick;
use super::rim::Rim;
use super::snare::Snare;
use super::tom::{Tom, TOM_HIGH, TOM_LOW, TOM_MID};
use super::KIT_B_VOICES;

pub struct KitB {
    pub sample_rate: f64,

    kick: Kick,
    snare: Snare,
    lt: Tom,
    mt: Tom,
    ht: Tom,
    rim: Rim,
    clap: Clap,
    crash: Crash,
    ride: Ride,
    hats: Hats,
    accent: f64,
}

impl KitB {
    pub fn new(sample_rate: f64) -> Self {
        let mut kit = Self {
            sample_rate,
            kick: Kick::new(sample_rate),
            snare: Snare::new(sample_rate),
            lt: Tom::new(sample_rate, TOM_LOW),
            mt: Tom::new(sample_rate, TOM_MID),
            ht: Tom::new(sample_rate, TOM_HIGH),
            rim: Rim::new(sample_rate),
            clap: Clap::new(sample_rate),
            crash: Crash::new(sample_rate),
            ride: Ride::new(sample_rate),
            hats: Hats::new(sample_rate),
            accent: 0.6,
        };
        // Level at its registry default, 0.8. Every other knob starts at 0.5 (the clap's decay at
        // 0.7 and the cymbals' at 0.75, their own defaults).
        for v in KIT_B_VOICES {
            kit.set_voice_param(v, "level", 0.8);
        }
        kit
    }

    /// Voice ids in trigger-index order.
    pub fn voices(&self) -> &'static [&'static str] {
        &KIT_B_VOICES
    }

    pub fn set_voice_param(&mut self, voice: &str, name: &str, value: f64) {
        match voice {
            "bd" => self.kick.set_param(name, value),
            "sd" => self.snare.set_param(name, value),
            "lt" => self.lt.set_param(name, value),
            "mt" => self.mt.set_param(name, value),
            "ht" => self.ht.set_param(name, value),
            "rs" => self.rim.set_param(name, value),
            "cp" => self.clap.set_param(name, value),
            "cr" => self.crash.set_param(name, value),
            "rd" => self.ride.set_param(name, value),
            "oh" => self.hats.set_param(false, name, value),
            "ch" => self.hats.set_param(true, name, value),
            _ => {}
        }
    }

    pub fn set_accent(&mut self, value: f64) {
        self.accent = knob(value);
    }

    pub fn trigger(&mut self, voice_index: usize, accent: bool) {
        let a = self.accent;
        match voice_index {
            0 => self.kick.trigger(accent, a),
            1 => self.snare.trigger(accent, a),
            2 => self.lt.trigger(accent, a),
            3 => self.mt.trigger(accent, a),
            4 => self.ht.trigger(accent, a),
            5 => self.rim.trigger(accent, a),
            6 => self.clap.trigger(accent, a),
            7 => self.crash.trigger(accent, a),
            8 => self.ride.trigger(accent, a),
            9 => self.hats.trigger_open(accent, a),
            10 => self.hats.trigger_closed(accent, a),
            _ => {}
        }
    }

    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize) {
        if to <= from {
            return;
        }
        out[from..to].fill(0.0);
        if self.kick.active {
            self.kick.render(out, from, to);
        }
        if self.snare.active {
            self.snare.render(out, from, to);
        }
        if self.lt.active {
            self.lt.render(out, from, to);
        }
        if self.mt.active {
            self.mt.render(out, from, to);
        }
        if self.ht.active {
            self.ht.render(out, from, to);
        }
        if self.rim.active {
            self.rim.render(out, from, to);
        }
        if self.clap.active {
            self.clap.render(out, from, to);
        }
        if self.crash.active {
            self.crash.render(out, from, to);
        }
        if self.ride.active {
            self.ride.render(out, from, to);
        }
        if self.hats.active() {
            self.hats.render(out, from, to);
        }
    }

    pub fn reset(&mut self) {
        self.kick.reset();
        self.snare.reset();
        self.lt.reset();
        self.mt.reset();
        self.ht.reset();
        self.rim.reset();
        self.clap.reset();
        self.crash.reset();
        self.ride.reset();
        self.hats.reset();
    }
}
