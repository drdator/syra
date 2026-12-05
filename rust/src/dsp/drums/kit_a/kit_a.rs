//! Port of `src/dsp/drums/kitA/KitA.ts`.
//!
//! Kit A: the warm analog-style kit. Every sound is synthesized (see the voice files for each
//! voice's design).
//!
//! Parameter timing:
//!  - level: immediate, 5 ms linear ramp (VoiceBase).
//!  - decay (bd, cy, oh): immediate. They set an exponential envelope's per-sample multiplier,
//!    which changes the slope of the decay but never jumps the signal.
//!  - tone (bd, sd, cy), snappy (sd), tune (toms): latched at the next trigger, like a sample-and-
//!    hold on the trigger. Changing them mid-hit would retune a ringing resonator or jump a
//!    balance; the sequencer sets parameters at step boundaries anyway.
//!  - kit accent: latched at trigger.
//!
//! Cost: `process` touches only active voices; the shared metal oscillator bank and the hat and
//! cymbal filters run only while a metal voice is active. With nothing sounding it is a single fill(0).

use super::clap::Clap;
use super::cowbell::Cowbell;
use super::dsp::Voice;
use super::kick::Kick;
use super::metal::{ClosedHat, Cymbal, CymbalPath, HatPath, MetalBank, OpenHat, CHUNK_MAX};
use super::rim::Rim;
use super::snare::Snare;
use super::tom::{Tom, TOM_SPECS};
use super::KIT_A_VOICES;
use crate::util::clamp01;

/// Internal processing chunk (scratch buffer length). `process` may be called with any range.
const CHUNK: usize = CHUNK_MAX;

const CY: usize = 8;
const OH: usize = 9;
const CH: usize = 10;

pub struct KitA {
    pub sample_rate: f64,
    bd: Kick,
    sd: Snare,
    lt: Tom,
    mt: Tom,
    ht: Tom,
    rs: Rim,
    cp: Clap,
    cb: Cowbell,
    cy: Cymbal,
    oh: OpenHat,
    ch: ClosedHat,
    bank: MetalBank,
    hat_path: HatPath,
    cy_path: CymbalPath,
    metal_buf: [f32; CHUNK],
    hat_buf: [f32; CHUNK],
    accent: f64,
}

impl KitA {
    pub fn new(sample_rate: f64) -> Self {
        let sr = sample_rate;
        Self {
            sample_rate,
            bd: Kick::new(sr),
            sd: Snare::new(sr),
            lt: Tom::new(sr, TOM_SPECS.lt),
            mt: Tom::new(sr, TOM_SPECS.mt),
            ht: Tom::new(sr, TOM_SPECS.ht),
            rs: Rim::new(sr),
            cp: Clap::new(sr),
            cb: Cowbell::new(sr),
            cy: Cymbal::new(sr),
            oh: OpenHat::new(sr),
            ch: ClosedHat::new(sr),
            bank: MetalBank::new(sr),
            hat_path: HatPath::new(sr),
            cy_path: CymbalPath::new(sr),
            metal_buf: [0.0; CHUNK],
            hat_buf: [0.0; CHUNK],
            accent: 0.6,
        }
    }

    /// Voice ids in trigger-index order.
    pub fn voices(&self) -> &'static [&'static str] {
        &KIT_A_VOICES
    }

    /// The voice at a trigger index, `None` when out of range.
    fn v(&mut self, voice_index: usize) -> Option<&mut dyn Voice> {
        let v: &mut dyn Voice = match voice_index {
            0 => &mut self.bd,
            1 => &mut self.sd,
            2 => &mut self.lt,
            3 => &mut self.mt,
            4 => &mut self.ht,
            5 => &mut self.rs,
            6 => &mut self.cp,
            7 => &mut self.cb,
            CY => &mut self.cy,
            OH => &mut self.oh,
            CH => &mut self.ch,
            _ => return None,
        };
        Some(v)
    }

    /// e.g. `set_voice_param("bd", "decay", 0.7)`.
    pub fn set_voice_param(&mut self, voice: &str, name: &str, value: f64) {
        let Some(i) = KIT_A_VOICES.iter().position(|&id| id == voice) else { return };
        if value.is_nan() {
            return;
        }
        let v = clamp01(value);
        let Some(target) = self.v(i) else { return };
        if name == "level" {
            target.set_level(v);
        } else {
            target.set_param(name, v);
        }
    }

    /// Accent amount 0..1: how much louder (and, where it suits the voice, brighter) accented hits are.
    pub fn set_accent(&mut self, value: f64) {
        if value.is_nan() {
            return;
        }
        self.accent = clamp01(value);
    }

    /// Fire a voice by index. A closed hat chokes a ringing open hat.
    pub fn trigger(&mut self, voice_index: usize, accent: bool) {
        if voice_index >= KIT_A_VOICES.len() {
            return;
        }
        if voice_index >= CY {
            // Restart the shared metal stages from rest when no metal voice is sounding (see metal.rs).
            if !self.cy.active() && !self.oh.active() && !self.ch.active() {
                self.bank.reset();
                self.hat_path.reset();
                self.cy_path.reset();
            }
            if voice_index == CH {
                self.oh.choke();
            }
        }
        let amount = self.accent;
        if let Some(v) = self.v(voice_index) {
            v.trigger(accent, amount);
        }
    }

    /// Write (overwrite) the mono sum of all voices into out[from..to).
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize) {
        if to <= from {
            return;
        }
        out[from..to].fill(0.0);
        let mut s = from;
        while s < to {
            let e = to.min(s + CHUNK);
            let n = e - s;
            let cy_on = self.cy.active();
            if cy_on || self.oh.active() || self.ch.active() {
                // All shared metal stages run together, so none of them sees its input jump when a voice
                // starts while another metal voice is already sounding.
                self.bank.render(&mut self.metal_buf, n);
                self.hat_path.render(&self.metal_buf, &mut self.hat_buf, n);
                self.cy_path.render(&self.metal_buf, n);
            }
            if self.bd.active() {
                self.bd.render(out, s, e);
            }
            if self.sd.active() {
                self.sd.render(out, s, e);
            }
            if self.lt.active() {
                self.lt.render(out, s, e);
            }
            if self.mt.active() {
                self.mt.render(out, s, e);
            }
            if self.ht.active() {
                self.ht.render(out, s, e);
            }
            if self.rs.active() {
                self.rs.render(out, s, e);
            }
            if self.cp.active() {
                self.cp.render(out, s, e);
            }
            if self.cb.active() {
                self.cb.render(out, s, e);
            }
            if cy_on {
                self.cy.render(out, s, e, &self.cy_path, s);
            }
            if self.oh.active() {
                self.oh.render(out, s, e, &self.hat_buf, s);
            }
            if self.ch.active() {
                self.ch.render(out, s, e, &self.hat_buf, s);
            }
            s += CHUNK;
        }
    }

    pub fn reset(&mut self) {
        for i in 0..KIT_A_VOICES.len() {
            if let Some(v) = self.v(i) {
                v.reset();
            }
        }
        self.bank.reset();
        self.hat_path.reset();
        self.cy_path.reset();
    }
}
