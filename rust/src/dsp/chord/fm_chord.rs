//! FmChord: the FM engine of the chord synth. (Port of `src/dsp/chord/FmChord.ts`.)
//!
//! A voice is two identical FM stacks tuned a few cents apart (Detune), which is what makes a
//! held chord shimmer. A stack is a sine (the carrier, at the note) whose phase is pushed back and
//! forth by a second sine (the modulator, at Ratio times the note). How far it is pushed, the
//! index, decides how bright the tone is: no push is a pure sine, a lot is a buzz. A note starts
//! at the full index (FM) and falls towards a fifth of it (Decay), so it has a bright strike and
//! a mellow body, like an electric piano. Loudness is the gate envelope of ChordEngine.
//!
//! ```text
//!   out = amp(t) * 1/2 * sum over the two stacks of sin(2 pi (c + index(t) * sin(2 pi ratio c)))
//! ```
//!
//! with c the stack's carrier phase in cycles. The modulator has no phase of its own: it is read
//! off the carrier's, so the two can never drift apart (a drifting pair hums at 0 Hz when the
//! ratio is 1). Every ratio is a multiple of 1/2, hence the carrier phase is kept over two cycles.
//!
//! A voice that is struck again while it rings keeps its phase and rises from the level it is at.
//!
//! What keeps it clean: the index follows its target through a short slew (strikes, the FM knob
//! and accents never step it), a change of Ratio waits per voice until the index has been pulled
//! down to nothing, and the index is capped per note so that the sidebands stay below Nyquist.

use super::chord_engine::{
    chord_decay_seconds_for, chord_detune_cents_for, finite01, ChordEngine, ChordEngineBase, ATTACK, CHORD_VOICES,
    IDLE, LN20, RELEASE, SILENCE, SUSTAIN,
};
use super::CHORD_RATIOS;
use crate::math;
use crate::util::{clamp01, smooth_coef};

/// Index (radians of phase deviation) at FM = 1; the knob is squared, so half way is a quarter of it.
const INDEX_MAX: f64 = 8.0;
/// Where the index settles while a note is held, as a share of where it started.
const INDEX_FLOOR: f64 = 0.2;
/// Low notes are pushed a little further and high notes less, so a chord is evenly bright.
const KEY_REF_HZ: f64 = 261.63;
const KEY_SCALE: f64 = 0.3;
const KEY_SCALE_MAX: f64 = 1.6;
const INDEX_SLEW_SECONDS: f64 = 0.0015;
/// Below this index (in cycles) a voice may change its ratio: the modulator then has no say.
const RATIO_SWITCH_INDEX: f64 = 2e-4;
/// Sidebands reach about carrier + (index + 1) * modulator; keep that under this share of the sample rate.
const BAND_LIMIT: f64 = 0.45;

/// An accented chord at Accent = 1 is pushed this much further (as a factor - 1).
const ACCENT_INDEX: f64 = 0.6;

const TWO_PI: f64 = std::f64::consts::PI * 2.0;

const TABLE_SIZE: usize = 2048;

/// One cycle of a sine, with two guard entries so that interpolating at the very end stays inside.
fn sine_table() -> Vec<f64> {
    let mut table = vec![0.0; TABLE_SIZE + 2];
    for (i, entry) in table.iter_mut().enumerate() {
        *entry = math::sin((TWO_PI * i as f64) / TABLE_SIZE as f64);
    }
    table
}

/// FM knob (0..1) to the index a note starts at, in radians (before key scaling and accent).
pub fn chord_index_for(knob: f64) -> f64 {
    let k = clamp01(knob);
    INDEX_MAX * k * k
}

pub struct FmChord {
    base: ChordEngineBase,

    // --- params ----------------------------------------------------------------------------------
    ratio: f64,
    /// Index at the strike, in cycles.
    index: f64,
    decay_mul: f64,
    detune: f64,
    index_slew: f64,

    // --- voices ----------------------------------------------------------------------------------
    /// Carrier phase of each stack in cycles, kept in [0, 2).
    phase_a: [f64; CHORD_VOICES],
    phase_b: [f64; CHORD_VOICES],
    inc_a: [f64; CHORD_VOICES],
    inc_b: [f64; CHORD_VOICES],
    /// The ratio a voice is playing; follows `ratio` when its index allows.
    voice_ratio: [f64; CHORD_VOICES],
    /// Key scaling times accent: what a voice multiplies the index by.
    push: [f64; CHORD_VOICES],
    /// Highest index (cycles) that keeps a voice's sidebands in band.
    cap: [f64; CHORD_VOICES],
    /// The falling part of the index envelope, 1 at the strike towards 0.
    fall: [f64; CHORD_VOICES],
    /// The index in use (cycles), slewed.
    cur: [f64; CHORD_VOICES],

    /// The sine table (`sine_table`), `TABLE_SIZE + 2` entries.
    sine: Vec<f64>,
}

impl FmChord {
    pub fn new(sample_rate: f64) -> Self {
        let mut engine = Self {
            base: ChordEngineBase::new(sample_rate),
            ratio: CHORD_RATIOS[1],
            index: 0.0,
            decay_mul: 0.0,
            detune: 1.0,
            index_slew: smooth_coef(INDEX_SLEW_SECONDS, sample_rate),
            phase_a: [0.0; CHORD_VOICES],
            phase_b: [0.0; CHORD_VOICES],
            inc_a: [0.0; CHORD_VOICES],
            inc_b: [0.0; CHORD_VOICES],
            voice_ratio: [CHORD_RATIOS[1]; CHORD_VOICES],
            push: [0.0; CHORD_VOICES],
            cap: [0.0; CHORD_VOICES],
            fall: [0.0; CHORD_VOICES],
            cur: [0.0; CHORD_VOICES],
            sine: sine_table(),
        };
        engine.set_param("fm", 0.35);
        engine.set_param("decay", 0.45);
        engine.set_param("attack", 0.1);
        engine.set_param("release", 0.45);
        engine.set_param("detune", 0.3);
        engine
    }
}

impl ChordEngine for FmChord {
    fn base(&self) -> &ChordEngineBase {
        &self.base
    }

    fn base_mut(&mut self) -> &mut ChordEngineBase {
        &mut self.base
    }

    fn set_param(&mut self, name: &str, value: f64) {
        match name {
            "ratio" => {
                if !value.is_finite() {
                    return;
                }
                let i = math::round_js(value);
                self.ratio = CHORD_RATIOS[if i < 0.0 {
                    0
                } else if i >= CHORD_RATIOS.len() as f64 {
                    CHORD_RATIOS.len() - 1
                } else {
                    i as usize
                }];
            }
            "fm" => {
                self.index = chord_index_for(finite01(value, 0.0)) / TWO_PI;
            }
            "decay" => {
                self.decay_mul = math::exp(-LN20 / (chord_decay_seconds_for(finite01(value, 0.5)) * self.base.sr));
            }
            "detune" => {
                self.detune = math::pow(2.0, chord_detune_cents_for(finite01(value, 0.0)) / 1200.0);
                for v in 0..CHORD_VOICES {
                    if self.base.stage[v] != IDLE {
                        self.tune(v);
                    }
                }
            }
            _ => self.base.set_envelope(name, value),
        }
    }

    #[allow(clippy::needless_range_loop)]
    fn render(&mut self, out: &mut [f32], from: usize, to: usize) {
        let t: &[f64] = &self.sine;
        let n = TABLE_SIZE as f64;
        let slew = self.index_slew;
        let want = self.ratio;
        let decay = self.decay_mul;
        let attack = self.base.attack_coef;
        let rel = self.base.release_mul;
        for v in 0..CHORD_VOICES {
            let mut stage = self.base.stage[v];
            if stage == IDLE {
                continue;
            }
            let mut amp = self.base.amp[v];
            let level = self.base.level[v];
            let mut pa = self.phase_a[v];
            let mut pb = self.phase_b[v];
            let da = self.inc_a[v];
            let db = self.inc_b[v];
            let mut ratio = self.voice_ratio[v];
            let mut fall = self.fall[v];
            let mut cur = self.cur[v];
            let mut cap = self.cap[v];
            let top = self.index * self.push[v];
            for i in from..to {
                if stage == ATTACK {
                    amp += (level - amp) * attack;
                    let gap = level - amp;
                    if gap < 1e-3 * level && gap > -1e-3 * level {
                        amp = level;
                        stage = SUSTAIN;
                    }
                } else if stage == RELEASE {
                    amp *= rel;
                    if amp < SILENCE {
                        amp = 0.0;
                        stage = IDLE;
                        break;
                    }
                }

                fall *= decay;
                if fall < 1e-9 {
                    fall = 0.0;
                }
                let mut target = top * (INDEX_FLOOR + (1.0 - INDEX_FLOOR) * fall);
                if ratio != want {
                    // Pull the modulator out, swap its ratio while it has no say, let it back in.
                    target = 0.0;
                    if cur < RATIO_SWITCH_INDEX {
                        ratio = want;
                        cap = self.cap_for(self.base.hz[v], ratio);
                    }
                }
                if target > cap {
                    target = cap;
                }
                cur += (target - cur) * slew;

                let mut x = ratio * pa;
                x = (x - x.trunc()) * n;
                let mut k = x as usize;
                let mut m = t[k] + (x - k as f64) * (t[k + 1] - t[k]);
                x = pa + cur * m;
                x = (x - x.floor()) * n;
                k = x as usize;
                let mut s = t[k] + (x - k as f64) * (t[k + 1] - t[k]);

                x = ratio * pb;
                x = (x - x.trunc()) * n;
                k = x as usize;
                m = t[k] + (x - k as f64) * (t[k + 1] - t[k]);
                x = pb + cur * m;
                x = (x - x.floor()) * n;
                k = x as usize;
                s += t[k] + (x - k as f64) * (t[k + 1] - t[k]);

                out[i] = (out[i] as f64 + amp * 0.5 * s) as f32;

                pa += da;
                if pa >= 2.0 {
                    pa -= 2.0;
                }
                pb += db;
                if pb >= 2.0 {
                    pb -= 2.0;
                }
            }
            self.base.stage[v] = stage;
            self.base.amp[v] = amp;
            self.phase_a[v] = pa;
            self.phase_b[v] = pb;
            self.voice_ratio[v] = ratio;
            self.fall[v] = fall;
            self.cur[v] = cur;
            self.cap[v] = cap;
            if stage == IDLE {
                self.base.note[v] = -1;
            }
        }
    }

    fn struck(&mut self, v: usize, fresh: bool, accent: bool) {
        self.fall[v] = 1.0;
        let key = math::pow(KEY_REF_HZ / self.base.hz[v], KEY_SCALE);
        self.push[v] = (if key > KEY_SCALE_MAX { KEY_SCALE_MAX } else { key })
            * (if accent { 1.0 + ACCENT_INDEX * self.base.accent } else { 1.0 });
        if fresh {
            // From silence: start both stacks at zero, on the current ratio, with the index already up.
            self.phase_a[v] = 0.0;
            self.phase_b[v] = 0.0;
            self.voice_ratio[v] = self.ratio;
        }
        self.tune(v);
        if fresh {
            let top = self.index * self.push[v];
            self.cur[v] = if top > self.cap[v] { self.cap[v] } else { top };
        }
    }

    fn cleared(&mut self) {
        self.cur.fill(0.0);
        self.fall.fill(0.0);
        self.phase_a.fill(0.0);
        self.phase_b.fill(0.0);
    }
}

impl FmChord {
    /// Phase increments and index cap of a voice, from its note, the detune and its ratio.
    fn tune(&mut self, v: usize) {
        let cycles = self.base.hz[v] / self.base.sr;
        self.inc_a[v] = cycles * self.detune;
        self.inc_b[v] = cycles / self.detune;
        self.cap[v] = self.cap_for(self.base.hz[v], self.voice_ratio[v]);
    }

    fn cap_for(&self, hz: f64, ratio: f64) -> f64 {
        let radians = (BAND_LIMIT * self.base.sr - hz) / (hz * ratio * self.detune) - 1.0;
        if radians > 0.0 {
            radians / TWO_PI
        } else {
            0.0
        }
    }
}
