//! SynthCore: sequencer, automation playback, mixer and effect routing, rendering stereo audio.
//!
//! No platform code: the same core runs as WebAssembly inside the AudioWorklet, natively behind
//! an audio callback, in tests and in the offline WAV renderer, so an offline render is exactly
//! what the user hears.
//!
//! Usage: construct, load_song(), then call process() repeatedly. Setters may be called between
//! process() calls; they take effect at the frame where the next process() call starts.
//! After each process() call the caller drains `positions` (pre-allocated FIFO), `applied` and
//! `take_meters()`. Neither process() nor any event handling in it allocates.
//!
//! Rendering: each process() call is cut into internal blocks of at most BLOCK frames, and each
//! block into sub-ranges at event frames (step starts, bass and chord gate-offs, audition note-offs,
//! intra-step automation, queued param changes, insert-effect switch points). Events are handled
//! at the start of a sub-range, then all DSP units render that sub-range. Every decision that
//! changes the audio happens at an event frame and every smoother advances per sample, so the
//! output does not depend on how the caller chunks process() calls.
//!
//! Signal flow per device (bass1, bass2, drumA, drumB, chord), each mono in its own scratch buffer:
//!   device -> Distortion (own instance, if <dev>.dist) -> PatternFilter (if pcf.target)
//!   -> Compressor mono (if comp.target) -> channel filter (<dev>.filter: low-pass, off or
//!   high-pass) -> duck (if <dev>.duck, times duck.amount; set off by
//!   duck.source: the beat or a kit's bass drum) -> fader (level, mute, solo)
//!   -> equal-power pan -> master
//!   and two post-fader mono sends -> Delay and -> Reverb (each adds stereo wet to master).
//! Master: Compressor stereo (if comp.target = master) -> master level -> Limiter -> out.
//! Solo: while any device is soloed, the faders of the others close (so their sends do too).
//! Mute wins over solo.

use serde_json::{json, Value};

use super::channel_filter::ChannelFilter;
use super::chords::{
    arp_step, chord_notes, place_hash, ARP_OFF, ARP_RATE_DEFAULT, ARP_RATE_SIXTHS, CHORD_COUNT, STEP_SIXTHS,
};
use super::ducker::{duck_depth_for, Ducker};
use super::ids::{DEVICE_IDS, MAX_SONG_BARS, MAX_STEPS, MAX_TEMPO, MIN_TEMPO, PATTERN_COUNT, TRACK_IDS};
use super::insert_slot::InsertSlot;
use super::params::{ParamKind, Params};
use super::position_queue::PositionQueue;
use super::routes::*;
use super::scope::Scope;
use super::song_state::{
    at, clamp_int, clamp_int_f64, field, is_true, num, SongState, BASS_ACCENT, BASS_GATE, BASS_SLIDE, CHORD_ACCENT,
    CHORD_GATE, CHORD_TIE, KIT_COUNT, KIT_TRACK, KIT_VOICE_COUNT, K_SAMPLER, MAX_PITCH, TRACK_COUNT, T_CHORD, T_PCF,
};
use super::step_clock::{ceil_frame, StepClock};
use crate::dsp::bass::BassVoice;
use crate::dsp::chord::{ChordSynth, MAX_CHORD_NOTES};
use crate::dsp::drums::kit_a::KitA;
use crate::dsp::drums::kit_b::KitB;
use crate::dsp::fx::limiter::LIMITER_CEILING;
use crate::dsp::fx::{Compressor, Delay, Distortion, Limiter, PatternFilter, Reverb};
use crate::dsp::sampler::{Sampler, PADS};
use crate::math;
use crate::util::smooth_coef;

/// Largest sub-block handed to a DSP unit (one Web Audio render quantum).
pub const BLOCK: usize = 128;
pub const MODE_PATTERN: u8 = 0;
pub const MODE_SONG: u8 = 1;
/// Devices in DEVICE_IDS order: the two basses, the two kits, the chord synth, the sampler.
pub const DEVICE_COUNT: usize = DEVICE_IDS.len();
const D_CHORD: usize = 4;
const D_SAMPLER: usize = 5;
/// Insert target index meaning "the master bus" (devices are 0..DEVICE_COUNT - 1).
const MASTER_TARGET: i32 = DEVICE_COUNT as i32;
/// The gated instruments: the two basses, then the chord synth.
const GATED: usize = 3;
const G_CHORD: usize = 2;
/// An auditioned chord sounds this many steps (a bass note sounds one).
const CHORD_AUDITION_STEPS: f64 = 2.0;
/// Automation time tolerance in steps.
const T_EPS: f64 = 1e-9;
/// Where the bass drum sits among the voices of each kit: its hits can set off the duck.
/// (The sampler has none.)
const BD_VOICE: [usize; KIT_COUNT] = [0, 0, usize::MAX];
/// Room for the voices of a kit in the tables of the drum rolls.
const ROLL_VOICES: usize = 16;
/// What tells the hash of a drum hit's chance from the other uses of the same hash.
const CHANCE_SALT: i64 = 0x2545_f491;
/// The same for a hit of the sampler: its pads are counted like the voices of the first kit.
const PAD_CHANCE_SALT: i64 = 0x6b43_a9b5;
/// duck.source = 0; 1 and 2 are the kits.
const DUCK_ON_BEAT: i32 = 0;
/// Gain smoothing time constant.
const GAIN_SMOOTH_SECONDS: f64 = 0.003;
/// A queued param change is applied this long before the step it waits for: five time constants,
/// so a fader has all but finished moving (-43 dB) when that step sounds. A mute then takes the
/// downbeat with it instead of letting its attack through, and an unmute has it at full level.
pub const QUEUE_LEAD_SECONDS: f64 = 5.0 * GAIN_SMOOTH_SECONDS;
/// Live: steps a knob takes to glide onto the automation of a section it enters.
pub const GLIDE_STEPS: i32 = 16;
/// Insert crossfade length.
const INSERT_RAMP_SECONDS: f64 = 0.005;
/// Meter reports per second.
pub const METER_RATE: f64 = 25.0;
const HALF_PI: f64 = std::f64::consts::PI / 2.0;
const STEPS: i64 = MAX_STEPS as i64;

/// The tempo of a song nobody has set one for (`DEFAULT_TEMPO` in `src/model/factory.ts`).
const DEFAULT_TEMPO: f64 = 126.0;
/// The length in bars of a new song's arrangement (`DEFAULT_SONG_BARS`).
const DEFAULT_SONG_BARS: usize = 16;

/// How hard the master limiter was driven over a stretch (SynthCore::report_limiter).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LimiterLoad {
    /// The highest level that went into the limiter (1 = full scale).
    pub peak: f64,
    /// Frames on which that level was over the limiter's ceiling.
    pub over: u64,
}

/// Queued changes that have been applied, oldest first: `count` pairs of param index and value.
/// The caller reads them after process() or a setter and sets `count` back to 0.
pub struct Applied {
    pub count: usize,
    pub param: Vec<i16>,
    pub value: Vec<f64>,
}

/// A mono effect that can sit in an insert slot.
trait MonoUnit {
    fn run(&mut self, buf: &mut [f32], from: usize, to: usize);
}

impl MonoUnit for Distortion {
    #[inline]
    fn run(&mut self, buf: &mut [f32], from: usize, to: usize) {
        self.process(buf, from, to);
    }
}

impl MonoUnit for PatternFilter {
    #[inline]
    fn run(&mut self, buf: &mut [f32], from: usize, to: usize) {
        self.process(buf, from, to);
    }
}

impl MonoUnit for Compressor {
    #[inline]
    fn run(&mut self, buf: &mut [f32], from: usize, to: usize) {
        self.process(buf, from, to);
    }
}

/// The mixer's buses, smoothed gains and meters.
struct Mixer {
    dry_l: [f32; BLOCK],
    dry_r: [f32; BLOCK],
    send_buf: [f32; BLOCK],
    rev_buf: [f32; BLOCK],
    mix_l: [f32; BLOCK],
    mix_r: [f32; BLOCK],
    g_cur: [f64; DEVICE_COUNT],
    g_tgt: [f64; DEVICE_COUNT],
    pl_cur: [f64; DEVICE_COUNT],
    pl_tgt: [f64; DEVICE_COUNT],
    pr_cur: [f64; DEVICE_COUNT],
    pr_tgt: [f64; DEVICE_COUNT],
    s_cur: [f64; DEVICE_COUNT],
    s_tgt: [f64; DEVICE_COUNT],
    rs_cur: [f64; DEVICE_COUNT],
    rs_tgt: [f64; DEVICE_COUNT],
    /// Duck depth per device (duck_depth_for of its knob times the amount), smoothed like the gains.
    dk_cur: [f64; DEVICE_COUNT],
    dk_tgt: [f64; DEVICE_COUNT],
    /// The duck envelope's values for the range being rendered.
    duck_buf: [f32; BLOCK],
    m_cur: f64,
    m_tgt: f64,
    smooth: f64,
    dev_peak: [f32; DEVICE_COUNT],
    master_peak_l: f64,
    master_peak_r: f64,
}

impl Mixer {
    fn new(smooth: f64) -> Self {
        Self {
            dry_l: [0.0; BLOCK],
            dry_r: [0.0; BLOCK],
            send_buf: [0.0; BLOCK],
            rev_buf: [0.0; BLOCK],
            mix_l: [0.0; BLOCK],
            mix_r: [0.0; BLOCK],
            g_cur: [0.0; DEVICE_COUNT],
            g_tgt: [0.0; DEVICE_COUNT],
            pl_cur: [0.0; DEVICE_COUNT],
            pl_tgt: [0.0; DEVICE_COUNT],
            pr_cur: [0.0; DEVICE_COUNT],
            pr_tgt: [0.0; DEVICE_COUNT],
            s_cur: [0.0; DEVICE_COUNT],
            s_tgt: [0.0; DEVICE_COUNT],
            rs_cur: [0.0; DEVICE_COUNT],
            rs_tgt: [0.0; DEVICE_COUNT],
            dk_cur: [0.0; DEVICE_COUNT],
            dk_tgt: [0.0; DEVICE_COUNT],
            duck_buf: [0.0; BLOCK],
            m_cur: 0.0,
            m_tgt: 0.0,
            smooth,
            dev_peak: [0.0; DEVICE_COUNT],
            master_peak_l: 0.0,
            master_peak_r: 0.0,
        }
    }

    /// The beat duck of one device, in place: gain 1 - depth * envelope. It comes before the
    /// fader, so the sends duck with the channel while the tails of the effects ring on.
    /// `moving` = the envelope is not all zeros in this range.
    fn duck(&mut self, d: usize, buf: &mut [f32], a: usize, b: usize, moving: bool) {
        let env = &self.duck_buf;
        let mut k = self.dk_cur[d];
        let t = self.dk_tgt[d];
        if k == t {
            if moving {
                for j in a..b {
                    buf[j] = (buf[j] as f64 * (1.0 - k * env[j] as f64)) as f32;
                }
            }
            return;
        }
        let c = self.smooth;
        for j in a..b {
            k += (t - k) * c;
            if t - k < 1e-6 && k - t < 1e-6 {
                k = t;
            }
            buf[j] = (buf[j] as f64 * (1.0 - k * env[j] as f64)) as f32;
        }
        self.dk_cur[d] = k;
    }

    /// Fader, pan and sends of one device into the master, delay-send and reverb-send buses.
    fn mix_channel(&mut self, d: usize, buf: &[f32], a: usize, b: usize) {
        let l = &mut self.mix_l;
        let r = &mut self.mix_r;
        let s_bus = &mut self.send_buf;
        let rs_bus = &mut self.rev_buf;
        let mut g = self.g_cur[d];
        let mut pl = self.pl_cur[d];
        let mut pr = self.pr_cur[d];
        let mut s = self.s_cur[d];
        let mut rs = self.rs_cur[d];
        let tg = self.g_tgt[d];
        let tpl = self.pl_tgt[d];
        let tpr = self.pr_tgt[d];
        let ts = self.s_tgt[d];
        let trs = self.rs_tgt[d];
        let mut peak = self.dev_peak[d] as f64;
        if g == tg && pl == tpl && pr == tpr && s == ts && rs == trs {
            for j in a..b {
                let mut x = buf[j] as f64 * g;
                if !x.is_finite() {
                    x = 0.0;
                }
                l[j] = (l[j] as f64 + x * pl) as f32;
                r[j] = (r[j] as f64 + x * pr) as f32;
                s_bus[j] = (s_bus[j] as f64 + x * s) as f32;
                rs_bus[j] = (rs_bus[j] as f64 + x * rs) as f32;
                let ax = if x < 0.0 { -x } else { x };
                if ax > peak {
                    peak = ax;
                }
            }
        } else {
            let c = self.smooth;
            for j in a..b {
                g += (tg - g) * c;
                if tg - g < 1e-6 && g - tg < 1e-6 {
                    g = tg;
                }
                pl += (tpl - pl) * c;
                if tpl - pl < 1e-6 && pl - tpl < 1e-6 {
                    pl = tpl;
                }
                pr += (tpr - pr) * c;
                if tpr - pr < 1e-6 && pr - tpr < 1e-6 {
                    pr = tpr;
                }
                s += (ts - s) * c;
                if ts - s < 1e-6 && s - ts < 1e-6 {
                    s = ts;
                }
                rs += (trs - rs) * c;
                if trs - rs < 1e-6 && rs - trs < 1e-6 {
                    rs = trs;
                }
                let mut x = buf[j] as f64 * g;
                if !x.is_finite() {
                    x = 0.0;
                }
                l[j] = (l[j] as f64 + x * pl) as f32;
                r[j] = (r[j] as f64 + x * pr) as f32;
                s_bus[j] = (s_bus[j] as f64 + x * s) as f32;
                rs_bus[j] = (rs_bus[j] as f64 + x * rs) as f32;
                let ax = if x < 0.0 { -x } else { x };
                if ax > peak {
                    peak = ax;
                }
            }
            self.g_cur[d] = g;
            self.pl_cur[d] = pl;
            self.pr_cur[d] = pr;
            self.s_cur[d] = s;
            self.rs_cur[d] = rs;
        }
        self.dev_peak[d] = peak as f32;
    }
}

/// Run a mono insert effect in place, crossfading while its slot ramps.
fn insert_mono<U: MonoUnit>(
    unit: &mut U,
    slot: &mut InsertSlot,
    dry: &mut [f32; BLOCK],
    buf: &mut [f32],
    a: usize,
    b: usize,
) {
    if slot.cur < 0 {
        return;
    }
    if slot.steady() {
        unit.run(buf, a, b);
        return;
    }
    dry[a..b].copy_from_slice(&buf[a..b]);
    unit.run(buf, a, b);
    let mut pos = slot.pos;
    let len = slot.len;
    let inv = slot.inv_len;
    let up = slot.cur == slot.want;
    for j in a..b {
        let d = dry[j] as f64;
        buf[j] = (d + pos * inv * (buf[j] as f64 - d)) as f32;
        if up {
            if pos < len {
                pos += 1.0;
            }
        } else if pos > 0.0 {
            pos -= 1.0;
        }
    }
    slot.pos = pos;
}

/// How long the drum kits and the pads of the sampler take to fade out when playback is stopped
/// by hand.
pub const HUSH_SECONDS: f64 = 0.05;
/// How quickly a kit that fades out after a stop comes back up when it is hit.
const UNHUSH_SECONDS: f64 = 0.002;

/// The gain of a drum kit's output, which a stop by hand takes down to silence (see
/// [`SynthCore::stop_by_hand`]). Once down, the kit's voices are silenced and the gain is back
/// at 1; a hit while it falls brings it back up at once.
#[derive(Clone, Copy)]
struct KitHush {
    gain: f64,
    step: f64,
    /// Frames left of the ramp; 0 when there is none.
    n: u32,
    /// Falling to silence (and not coming back up).
    down: bool,
}

impl KitHush {
    const IDLE: Self = Self { gain: 1.0, step: 0.0, n: 0, down: false };

    fn down(&mut self, frames: u32) {
        if self.down || frames == 0 {
            return;
        }
        self.down = true;
        self.n = frames;
        self.step = -self.gain / frames as f64;
    }

    fn up(&mut self, frames: u32) {
        if !self.down {
            return;
        }
        self.down = false;
        self.n = frames.max(1);
        self.step = (1.0 - self.gain) / self.n as f64;
    }

    /// Scale buf[from..to) by the gain as it ramps. True when it has just come down to silence.
    fn apply(&mut self, buf: &mut [f32], from: usize, to: usize) -> bool {
        if self.n == 0 {
            return false;
        }
        for x in &mut buf[from..to] {
            if self.n > 0 {
                self.n -= 1;
                self.gain = if self.n > 0 {
                    self.gain + self.step
                } else if self.down {
                    0.0
                } else {
                    1.0
                };
            }
            *x *= self.gain as f32;
        }
        if self.down && self.n == 0 {
            *self = Self::IDLE;
            return true;
        }
        false
    }
}

pub struct SynthCore {
    pub sample_rate: f64,

    /// The parameter registry (ids, kinds, defaults).
    pub table: Params,
    /// Current value of every param (dense index order).
    pub params: Vec<f64>,
    pub song: SongState,
    /// Position records; drain after process().
    pub positions: PositionQueue,
    /// Meter levels in DEVICE_IDS order then master L, R. Valid after take_meters() returned it.
    pub meter_levels: [f32; DEVICE_COUNT + 2],
    /// The last samples of every channel, for a host that draws them; `None` unless asked for.
    scope: Option<Box<Scope>>,

    /// Absolute frame of the next sample to render (frames rendered since construction).
    pub now: f64,
    /// The tempo playing now (the tempo track's, the player's, or a glide between them).
    pub tempo: f64,
    /// The song's tempo: pattern mode, and song mode without a tempo track.
    base_tempo: f64,
    /// Live: a tempo the player has set, which the tempo track passes by; NaN when none.
    tempo_hand: f64,
    /// A tempo glide (see GLIDE_STEPS): where it started, and how many steps are done (-1: none).
    tempo_glide_from: f64,
    tempo_glide_done: i32,
    pub shuffle: f64,
    pub mode: u8,
    pub playing: bool,
    /// Last step reached (EnginePosition.step semantics).
    pub step: i64,
    /// Bars taken off the front of the arrangement since load_song (shift_back).
    pub trimmed: i64,
    /// Pattern sounding per track (TRACK_IDS order), -1 = silent.
    pub active: [i16; TRACK_COUNT],

    basses: [BassVoice; 2],
    chord: ChordSynth,
    kit_a: KitA,
    kit_b: KitB,
    kit_hush: [KitHush; 2],
    sampler: Sampler,
    /// What tells the recording of each pad from any other (the app's name for it): a song that
    /// names the one a pad has does not have to bring it again.
    sample_ids: [String; PADS],
    dists: Vec<Distortion>,
    delay: Delay,
    reverb: Reverb,
    comp: Compressor,
    pcf: PatternFilter,
    limiter: Limiter,

    routes: ParamRoutes,
    clock: StepClock,

    // --- transport -------------------------------------------------------------------------
    first_step: bool,
    next_song_step: i64,
    /// Clock index of the step that fired last (for intra-step automation timing).
    last_clock_step: i64,

    // --- gates of the basses and the chord synth (index G_CHORD) ---------------------------
    gate_off_at: [f64; GATED],
    gate_open: [bool; GATED],
    /// The step before had gate and slide (bass) or gate and tie (chords): the next note is tied to it.
    prev_slide: [bool; GATED],
    audition_off_at: [f64; GATED],
    /// The notes of the chord being struck.
    chord_buf: [f64; MAX_CHORD_NOTES],
    /// The arpeggiator of the chord track (chord.arp: an index into CHORD_ARPS, 0 = off).
    chord_arp: usize,
    /// The time from one of its notes to the next, in sixths of a step (chord.arpRate).
    arp_every: usize,
    /// A note it is still to strike inside the step that fired last: how far into the step, in
    /// sixths (0: none), and the note, with the accent and the tie of the step.
    arp_due: u8,
    arp_due_note: f64,
    arp_due_accent: bool,
    arp_due_tie: bool,
    /// Drum rolls: the hits a voice is still to play inside the step that fired last. A voice
    /// rolled into `roll_of` hits has played `roll_done` of them; `rolling` counts the voices
    /// with hits left (0: nothing to look for). Indexed [kit * ROLL_VOICES + voice].
    roll_of: [u8; KIT_COUNT * ROLL_VOICES],
    roll_done: [u8; KIT_COUNT * ROLL_VOICES],
    roll_accent: [bool; KIT_COUNT * ROLL_VOICES],
    /// The pitch of a rolled hit of the sampler, for the hits of its roll still to play.
    roll_pitch: [i8; KIT_COUNT * ROLL_VOICES],
    rolling: usize,

    // --- automation ------------------------------------------------------------------------
    auto_cursor: usize,
    chase_val: Vec<f64>,
    chase_set: Vec<bool>,
    /// Params the player has taken over (latch_param): automation passes them by.
    latched: Vec<bool>,
    /// Knobs glide; switches and menus change at once.
    ramped: Vec<bool>,

    // --- live sections (see Engine.setLive) ------------------------------------------------
    live: bool,
    /// Keep repeating a loop section after the next one has arrived.
    hold: bool,
    /// Hold: leave the current section at the end of its pass. Cleared on entering another section.
    advance: bool,
    /// Go to the next section at the next bar. Cleared on entering another section.
    skip: bool,
    /// Song mode: the bar playback goes to at the next bar line (see Engine.locate); -1 when none waits.
    jump: i64,
    /// Knobs gliding onto their automation after entering a section: from where they were...
    glide_on: Vec<bool>,
    glide_from: Vec<f64>,
    /// ...to where their automation has them now (it moves on while they glide)...
    glide_to: Vec<f64>,
    /// ...over GLIDE_STEPS steps, of which this many are done.
    glide_done: Vec<u16>,
    glide_count: usize,
    /// Scratch: the params that have automation inside the section being entered.
    in_section: Vec<bool>,

    // --- queued params ---------------------------------------------------------------------
    /// Values waiting for their track's pattern to start over (q_set marks the params that wait).
    q_val: Vec<f64>,
    q_set: Vec<bool>,
    q_count: usize,
    queue_lead: f64,
    pub applied: Applied,

    // --- mixer -----------------------------------------------------------------------------
    dev_buf: Vec<[f32; BLOCK]>,
    mix: Mixer,
    /// Each channel's Duck knob, and the ducker's Amount that scales all of them.
    dk_knob: [f64; DEVICE_COUNT],
    duck_amount: f64,
    /// The duck envelope every ducked channel follows.
    ducker: Ducker,
    /// What sets the envelope off: DUCK_ON_BEAT, or 1 + the index of the kit whose bass drum does.
    duck_source: i32,
    /// Each channel's filter.
    filters: Vec<ChannelFilter>,
    dist_slots: Vec<InsertSlot>,
    pcf_slot: InsertSlot,
    comp_slot: InsertSlot,
    last_delay_seconds: f64,
    level_index: [usize; DEVICE_COUNT],
    mute_index: [usize; DEVICE_COUNT],
    solo_index: [usize; DEVICE_COUNT],

    // --- meters ----------------------------------------------------------------------------
    meter_ready: bool,

    // --- how hard the master limiter is driven (see report_limiter) ----------------------------
    /// Since the last report: the highest level that went into the limiter, and how many frames
    /// were over its ceiling.
    lim_peak: f64,
    lim_over: u64,
    /// A report that waits to be taken.
    lim_report: Option<LimiterLoad>,
    meter_period: i64,
    meter_countdown: i64,
}

impl SynthCore {
    /// `None` if the sample rate is not a positive finite number.
    pub fn new(sample_rate: f64) -> Option<Self> {
        if !(sample_rate > 0.0) || !sample_rate.is_finite() {
            return None;
        }
        let table = Params::new();
        let n = table.len();
        let routes = build_param_routes(&table);
        let tempo = 120.0;
        let ramp = math::max_js(1.0, math::round_js(INSERT_RAMP_SECONDS * sample_rate));
        let meter_period = math::max_js(1.0, math::round_js(sample_rate / METER_RATE)) as i64;
        let index_of = |suffix: &str| -> [usize; DEVICE_COUNT] {
            let mut out = [0usize; DEVICE_COUNT];
            for (d, id) in DEVICE_IDS.iter().enumerate() {
                out[d] = table.index(&format!("{id}.{suffix}")).expect("channel param");
            }
            out
        };
        let level_index = index_of("level");
        let mute_index = index_of("mute");
        let solo_index = index_of("solo");
        let ramped: Vec<bool> = table.specs.iter().map(|spec| spec.kind == ParamKind::Knob).collect();
        let mut core = Self {
            sample_rate,
            params: vec![0.0; n],
            song: SongState::new(),
            positions: PositionQueue::new(64),
            meter_levels: [0.0; DEVICE_COUNT + 2],
            scope: None,
            now: 0.0,
            tempo,
            base_tempo: tempo,
            tempo_hand: f64::NAN,
            tempo_glide_from: 0.0,
            tempo_glide_done: -1,
            shuffle: 0.0,
            mode: MODE_PATTERN,
            playing: false,
            step: 0,
            trimmed: 0,
            active: [0; TRACK_COUNT],
            basses: [BassVoice::new(sample_rate), BassVoice::new(sample_rate)],
            chord: ChordSynth::new(sample_rate),
            kit_a: KitA::new(sample_rate),
            kit_b: KitB::new(sample_rate),
            kit_hush: [KitHush::IDLE; 2],
            sampler: Sampler::new(sample_rate),
            sample_ids: Default::default(),
            dists: (0..DEVICE_COUNT).map(|_| Distortion::new(sample_rate)).collect(),
            delay: Delay::new(sample_rate),
            reverb: Reverb::new(sample_rate),
            comp: Compressor::new(sample_rate),
            pcf: PatternFilter::new(sample_rate),
            limiter: Limiter::new(sample_rate),
            routes,
            clock: StepClock::new(sample_rate, tempo),
            first_step: true,
            next_song_step: 0,
            last_clock_step: 0,
            gate_off_at: [f64::INFINITY; GATED],
            gate_open: [false; GATED],
            prev_slide: [false; GATED],
            audition_off_at: [f64::INFINITY; GATED],
            chord_buf: [0.0; MAX_CHORD_NOTES],
            chord_arp: ARP_OFF,
            arp_every: ARP_RATE_SIXTHS[ARP_RATE_DEFAULT],
            arp_due: 0,
            arp_due_note: 0.0,
            arp_due_accent: false,
            arp_due_tie: false,
            roll_of: [0; KIT_COUNT * ROLL_VOICES],
            roll_done: [0; KIT_COUNT * ROLL_VOICES],
            roll_accent: [false; KIT_COUNT * ROLL_VOICES],
            roll_pitch: [0; KIT_COUNT * ROLL_VOICES],
            rolling: 0,
            auto_cursor: 0,
            chase_val: vec![0.0; n],
            chase_set: vec![false; n],
            latched: vec![false; n],
            ramped,
            live: false,
            hold: false,
            advance: false,
            skip: false,
            jump: -1,
            glide_on: vec![false; n],
            glide_from: vec![0.0; n],
            glide_to: vec![0.0; n],
            glide_done: vec![0; n],
            glide_count: 0,
            in_section: vec![false; n],
            q_val: vec![0.0; n],
            q_set: vec![false; n],
            q_count: 0,
            queue_lead: math::max_js(1.0, math::round_js(QUEUE_LEAD_SECONDS * sample_rate)),
            applied: Applied { count: 0, param: vec![0; n], value: vec![0.0; n] },
            dev_buf: vec![[0.0; BLOCK]; DEVICE_COUNT],
            mix: Mixer::new(smooth_coef(GAIN_SMOOTH_SECONDS, sample_rate)),
            dk_knob: [0.0; DEVICE_COUNT],
            duck_amount: 1.0,
            ducker: Ducker::new(sample_rate),
            duck_source: DUCK_ON_BEAT,
            filters: (0..DEVICE_COUNT).map(|_| ChannelFilter::new(sample_rate)).collect(),
            dist_slots: (0..DEVICE_COUNT).map(|_| InsertSlot::new(ramp)).collect(),
            pcf_slot: InsertSlot::new(ramp),
            comp_slot: InsertSlot::new(ramp),
            last_delay_seconds: -1.0,
            level_index,
            mute_index,
            solo_index,
            meter_ready: false,
            lim_peak: 0.0,
            lim_over: 0,
            lim_report: None,
            meter_period,
            meter_countdown: meter_period,
            table,
        };
        core.load_song(Some(&empty_song()));
        core.settle();
        Some(core)
    }

    // =======================================================================================
    // Setters (mirror the Engine interface). Never fail on bad input: clamp or ignore.
    // =======================================================================================

    /// Replace all song state. Keeps transport (playing, position) and mode.
    pub fn load_song(&mut self, song: Option<&Value>) {
        self.trimmed = 0;
        self.latched.fill(false);
        self.stop_glides(false);
        let patterns = field(song, "patterns");
        for t in 0..TRACK_COUNT {
            let list = field(patterns, TRACK_IDS[t]);
            for i in 0..PATTERN_COUNT {
                self.song.set_pattern(t as i32, i as f64, at(list, i));
            }
        }
        let sel = field(song, "selected");
        for t in 0..TRACK_COUNT {
            let index = clamp_int(field(sel, TRACK_IDS[t]), 0, PATTERN_COUNT as i64 - 1, 0);
            self.song.set_selected(t as i32, index as f64);
        }
        let samples = field(song, "samples");
        for pad in 0..PADS {
            self.set_sample(pad as f64, at(samples, pad));
        }
        self.song.set_arrangement(field(song, "arrangement"));
        self.song.set_automation(field(song, "automation"), &self.table);
        self.song.set_tempo_map(field(song, "tempoMap"));
        self.set_tempo(num(field(song, "tempo")).unwrap_or(120.0));
        self.set_shuffle(num(field(song, "shuffle")).unwrap_or(0.0));
        self.q_set.fill(false);
        self.q_count = 0;
        let params = field(song, "params");
        for i in 0..self.table.len() {
            let spec = &self.table.specs[i];
            let v = num(field(params, &spec.id)).unwrap_or(spec.def);
            let v = self.table.clamp(i, v);
            self.apply_param(i, v);
        }
        if self.playing {
            if self.mode == MODE_SONG {
                self.reposition_automation();
            }
        } else {
            self.refresh_idle_active();
        }
    }

    /// Give a pad of the sampler its recording, or take it away. `sample` is what a song says of
    /// it: `{ id, rate, data, fit, in, out, reverse, fadeIn, fadeOut }`, where `data` is the
    /// recording as base64 of 16-bit little-endian frames at `rate` frames a second, and the rest
    /// (each if there) how the pad plays it (see dsp/sampler.rs). Without `data` the pad keeps what it has if that is the recording
    /// `id` names, and is left empty otherwise; anything that is not such an object leaves it
    /// empty.
    pub fn set_sample(&mut self, pad: f64, sample: Option<&Value>) {
        if !(pad == pad.trunc()) || pad < 0.0 || pad >= PADS as f64 {
            return;
        }
        let pad = pad as usize;
        self.sampler.set_fit(pad, num(field(sample, "fit")).unwrap_or(0.0));
        let frames = |key: &str| num(field(sample, key)).unwrap_or(0.0);
        self.sampler.set_play(
            pad,
            frames("in"),
            frames("out"),
            is_true(field(sample, "reverse")),
            frames("fadeIn"),
            frames("fadeOut"),
        );
        let id = field(sample, "id").and_then(Value::as_str).unwrap_or("");
        let data = field(sample, "data").and_then(Value::as_str);
        if !id.is_empty() && data.is_none() && self.sample_ids[pad] == id {
            return;
        }
        match data {
            Some(text) if !id.is_empty() => {
                let rate = num(field(sample, "rate")).unwrap_or(f64::NAN);
                self.sampler.set_sample(pad, rate, crate::dsp::sampler::decode_pcm(text));
                self.sample_ids[pad] = id.to_string();
            }
            _ => {
                if self.sampler.frames(pad) > 0 {
                    self.sampler.set_sample(pad, f64::NAN, Vec::new());
                }
                self.sample_ids[pad].clear();
            }
        }
    }

    /// Dense index of a param id, or `None` if unknown.
    pub fn param_index(&self, id: &str) -> Option<usize> {
        self.table.index(id)
    }

    /// Set a param by dense index. Out-of-range values are clamped, unknown indices ignored.
    /// A queued change of the same param is dropped.
    pub fn set_param(&mut self, i: usize, value: f64) {
        if i >= self.table.len() {
            return;
        }
        self.drop_queued(i);
        let v = self.table.clamp(i, value);
        self.apply_param(i, v);
    }

    /// Like set_param, and the param stays where it is put: automation passes it by until
    /// release_latches(), stop() or load_song(). For playing a control by hand over its automation.
    pub fn latch_param(&mut self, i: usize, value: f64) {
        if i >= self.table.len() {
            return;
        }
        self.latched[i] = true;
        self.end_glide(i);
        self.set_param(i, value);
    }

    /// Hand every latched param back to its automation, from its next point on; the tempo glides back.
    pub fn release_latches(&mut self) {
        self.latched.fill(false);
        if !self.tempo_hand.is_nan() {
            self.tempo_hand = f64::NAN;
            if self.playing {
                self.start_tempo_glide();
            }
        }
    }

    /// Live: sections loop or play once (see Engine.setLive). Off: knobs still gliding arrive at once.
    pub fn set_live(&mut self, on: bool) {
        self.live = on;
        if !self.live {
            self.advance = false;
            self.skip = false;
            self.stop_glides(true);
        }
    }

    pub fn set_hold(&mut self, on: bool) {
        self.hold = on;
    }

    pub fn set_advance(&mut self, on: bool) {
        self.advance = on;
    }

    pub fn skip_section(&mut self) {
        self.skip = true;
    }

    /// The first `bars` bars of the arrangement have been cut off (see TRIMMING in
    /// src/engine/types.ts): song mode goes on from the same place, `bars` earlier in song time.
    /// Sent together with the shortened song, in one batch, before it.
    pub fn shift_back(&mut self, bars: f64) {
        if !(bars.is_finite() && bars == bars.trunc() && bars >= 1.0 && bars < MAX_SONG_BARS as f64) {
            return;
        }
        let bars = bars as i64;
        self.trimmed += bars;
        if self.mode != MODE_SONG {
            return;
        }
        let n = bars * STEPS;
        self.step = (self.step - n).max(0);
        self.next_song_step = (self.next_song_step - n).max(0);
        // A locate that waits was for a bar of the song as it was.
        if self.jump >= 0 {
            self.jump = (self.jump - bars).max(0);
        }
    }

    /// Song mode, playing: playback goes to the start of bar `bar` at the next bar line (see
    /// Engine.locate). A later call replaces one that waits. Otherwise nothing happens.
    pub fn locate(&mut self, bar: f64) {
        if !self.playing || self.mode != MODE_SONG || !bar.is_finite() {
            return;
        }
        self.jump = clamp_int_f64(bar, 0, self.song.arr_length - 1, 0);
    }

    /// Like set_param, but while playing the change waits until the track the param belongs to
    /// starts its pattern over or gets another pattern (params of no track wait for the next bar).
    /// It is applied QUEUE_LEAD_SECONDS before that step. When stopped it is applied at once, and
    /// stopping applies everything that still waits. Each applied change is reported in `applied`.
    pub fn queue_param(&mut self, i: usize, value: f64) {
        if i >= self.table.len() {
            return;
        }
        let v = self.table.clamp(i, value);
        if !self.playing {
            self.drop_queued(i);
            self.apply_queued(i, v);
            return;
        }
        if !self.q_set[i] {
            self.q_set[i] = true;
            self.q_count += 1;
        }
        self.q_val[i] = v;
    }

    pub fn set_tempo(&mut self, bpm: f64) {
        if !bpm.is_finite() {
            return;
        }
        let t = if bpm < MIN_TEMPO {
            MIN_TEMPO
        } else if bpm > MAX_TEMPO {
            MAX_TEMPO
        } else {
            bpm
        };
        self.base_tempo = t;
        // In song mode the tempo track and the player's hand decide, at the next step.
        if self.playing && self.mode == MODE_SONG && (self.song.tempo_count > 0 || !self.tempo_hand.is_nan()) {
            return;
        }
        self.apply_tempo(t);
    }

    pub fn set_tempo_map(&mut self, points: Option<&Value>) {
        self.song.set_tempo_map(points);
    }

    /// Live: the player sets the tempo. Playing in song mode it glides there over GLIDE_STEPS and
    /// stays, whatever the tempo track says, until released (see LATCHED PARAMS in Engine).
    pub fn latch_tempo(&mut self, bpm: f64) {
        if !bpm.is_finite() {
            return;
        }
        let t = if bpm < MIN_TEMPO {
            MIN_TEMPO
        } else if bpm > MAX_TEMPO {
            MAX_TEMPO
        } else {
            bpm
        };
        if !self.playing || self.mode != MODE_SONG {
            self.apply_tempo(t);
            return;
        }
        self.tempo_hand = t;
        self.start_tempo_glide();
    }

    fn apply_tempo(&mut self, t: f64) {
        if t == self.tempo {
            return;
        }
        self.tempo = t;
        self.clock.set_tempo(t, self.now, self.playing);
        self.update_delay_time();
    }

    fn start_tempo_glide(&mut self) {
        self.tempo_glide_from = self.tempo;
        self.tempo_glide_done = 0;
    }

    /// Song mode, after step `s` fired: the tempo up to the next step.
    fn step_tempo(&mut self, s: i64) {
        let hand = self.tempo_hand;
        let target = if !hand.is_nan() {
            hand
        } else if self.song.tempo_count > 0 {
            self.song.tempo_at(s as f64, self.base_tempo)
        } else {
            self.base_tempo
        };
        if self.tempo_glide_done < 0 {
            self.apply_tempo(target);
            return;
        }
        self.tempo_glide_done += 1;
        let n = self.tempo_glide_done;
        if n >= GLIDE_STEPS {
            self.tempo_glide_done = -1;
            self.apply_tempo(target);
        } else {
            self.apply_tempo(
                self.tempo_glide_from + ((target - self.tempo_glide_from) * n as f64) / GLIDE_STEPS as f64,
            );
        }
    }

    pub fn set_shuffle(&mut self, amount: f64) {
        if !amount.is_finite() {
            return;
        }
        self.shuffle = if amount < 0.0 {
            0.0
        } else if amount > 1.0 {
            1.0
        } else {
            amount
        };
        self.clock.shuffle = self.shuffle;
    }

    /// Replace one pattern (`track` = index in TRACK_IDS, -1 = invalid).
    pub fn set_pattern(&mut self, track: i32, index: f64, pattern: Option<&Value>) {
        self.song.set_pattern(track, index, pattern);
    }

    /// Pattern mode selection. Stored in song mode too (it is what pattern mode will play).
    pub fn select_pattern(&mut self, track: i32, index: f64) {
        if track < 0 || track >= TRACK_COUNT as i32 {
            return;
        }
        self.song.set_selected(track, index);
        let t = track as usize;
        if !self.playing && self.mode == MODE_PATTERN {
            self.active[t] = self.song.selected[t] as i16;
        }
    }

    /// Switching mode while playing stops playback (a position record reports it).
    pub fn set_mode(&mut self, mode: u8) {
        if (mode != MODE_SONG && mode != MODE_PATTERN) || mode == self.mode {
            return;
        }
        let was_playing = self.playing;
        if was_playing {
            self.halt();
        }
        self.mode = mode;
        self.refresh_idle_active();
        if was_playing {
            self.emit_position();
        }
    }

    pub fn set_arrangement(&mut self, arrangement: Option<&Value>) {
        self.song.set_arrangement(arrangement);
        if !self.playing {
            self.refresh_idle_active();
        }
    }

    pub fn set_automation(&mut self, events: Option<&Value>) {
        self.song.set_automation(events, &self.table);
        if self.playing && self.mode == MODE_SONG {
            self.reposition_automation();
        } else {
            self.auto_cursor = 0;
        }
    }

    /// Start (or restart) playback at the current frame.
    pub fn play(&mut self, from_bar: f64) {
        self.close_gates();
        self.playing = true;
        self.first_step = true;
        self.jump = -1;
        self.clock.start(self.now);
        self.last_clock_step = 0;
        if self.mode == MODE_SONG {
            let bar = clamp_int_f64(from_bar, 0, self.song.arr_length - 1, 0);
            self.next_song_step = bar * STEPS;
            self.step = self.next_song_step;
            self.chase(self.next_song_step as f64);
        } else {
            self.step = 0;
            self.apply_tempo(self.base_tempo);
        }
    }

    /// Stop the clock and close the bass and chord gates; DSP units keep ringing. Always reports a position.
    pub fn stop(&mut self) {
        self.halt();
        self.emit_position();
    }

    /// Stop, as the stop button does: as [`Self::stop`], and the drum kits and the pads of the
    /// sampler fade out over [`HUSH_SECONDS`] instead of ringing on.
    pub fn stop_by_hand(&mut self) {
        self.stop();
        let frames = math::round_js(HUSH_SECONDS * self.sample_rate) as u32;
        for h in self.kit_hush.iter_mut() {
            h.down(frames);
        }
        self.sampler.hush(frames);
    }

    /// Audition a drum voice (`kit` 0 or 1), or a pad of the sampler (`kit` 2), at once,
    /// independent of the transport.
    /// Hear a drum voice by hand; a pad of the sampler `pitch` semitones higher (-12..12, as a
    /// pitched hit; anything else plays it as it is).
    pub fn trigger_drum(&mut self, kit: i32, voice_index: f64, accent: bool, pitch: f64) {
        if kit < 0 || kit >= KIT_COUNT as i32 {
            return;
        }
        let k = kit as usize;
        if !(voice_index == voice_index.trunc()) || voice_index < 0.0 || voice_index >= KIT_VOICE_COUNT[k] as f64 {
            return;
        }
        let v = voice_index as usize;
        let pitch =
            if k == K_SAMPLER && pitch == pitch.trunc() && pitch.abs() <= MAX_PITCH as f64 { pitch as i8 } else { 0 };
        self.kit_trigger(k, v, accent, pitch);
        // A bass drum played by hand ducks like one from the pattern.
        if v == BD_VOICE[k] && self.duck_source == kit + 1 {
            self.ducker.trigger(4.0 * self.clock.step_samples);
        }
    }

    /// Play a note about one step long on a bass voice (0 or 1), independent of the transport.
    pub fn audition_bass(&mut self, bass: i32, midi_note: f64, accent: bool) {
        if bass != 0 && bass != 1 {
            return;
        }
        let b = bass as usize;
        let note = clamp_int_f64(midi_note, 0, 127, -1);
        if note < 0 {
            return;
        }
        self.basses[b].note_on(note as f64, accent, false);
        self.audition_off_at[b] = self.now + math::max_js(1.0, math::round_js(self.clock.step_samples));
    }

    /// Play a chord a couple of steps long on the chord synth, independent of the transport.
    pub fn audition_chord(&mut self, midi_root: f64, chord_type: f64, accent: bool) {
        let root = clamp_int_f64(midi_root, 0, 127, -1);
        let ty = clamp_int_f64(chord_type, 0, CHORD_COUNT as i64 - 1, -1);
        if root < 0 || ty < 0 {
            return;
        }
        let count = chord_notes(root as f64, ty as usize, &mut self.chord_buf);
        self.chord.note_on(&self.chord_buf, count, accent, false);
        self.audition_off_at[G_CHORD] =
            self.now + math::max_js(1.0, math::round_js(CHORD_AUDITION_STEPS * self.clock.step_samples));
    }

    /// Snap all smoothers and insert crossfades to their targets (fresh renders start settled).
    pub fn settle(&mut self) {
        let m = &mut self.mix;
        for d in 0..DEVICE_COUNT {
            m.g_cur[d] = m.g_tgt[d];
            m.pl_cur[d] = m.pl_tgt[d];
            m.pr_cur[d] = m.pr_tgt[d];
            m.s_cur[d] = m.s_tgt[d];
            m.rs_cur[d] = m.rs_tgt[d];
            m.dk_cur[d] = m.dk_tgt[d];
            self.filters[d].settle();
            if self.dist_slots[d].settle() {
                self.dists[d].reset();
            }
        }
        m.m_cur = m.m_tgt;
        if self.pcf_slot.settle() {
            self.pcf.reset();
        }
        if self.comp_slot.settle() {
            self.comp.reset();
        }
    }

    /// Report how hard the master limiter has been driven since the last report (or since the
    /// core was made): what a measurement asks for when its stretch is over. The limiter keeps
    /// its output under the ceiling whatever goes in, so the output cannot tell.
    pub fn report_limiter(&mut self) {
        self.lim_report = Some(LimiterLoad { peak: self.lim_peak, over: self.lim_over });
        self.lim_peak = 0.0;
        self.lim_over = 0;
    }

    /// The report report_limiter() made, once.
    pub fn take_limiter_report(&mut self) -> Option<LimiterLoad> {
        self.lim_report.take()
    }

    /// Keep the last samples of every channel from now on (see `scope`). Allocates: call it
    /// before the core is rendered in real time.
    pub fn enable_scope(&mut self) {
        if self.scope.is_none() {
            self.scope = Some(Box::new(Scope::new()));
        }
    }

    pub fn scope(&self) -> Option<&Scope> {
        self.scope.as_deref()
    }

    /// Where in its recording each pad of the sampler is playing (see [`Sampler::playing_at`]).
    pub fn pads_playing_at(&self) -> [i32; crate::dsp::sampler::PADS] {
        self.sampler.playing_at()
    }

    /// Meter levels since the last call, or `None` if no report is due yet.
    pub fn take_meters(&mut self) -> Option<[f32; DEVICE_COUNT + 2]> {
        if !self.meter_ready {
            return None;
        }
        self.meter_ready = false;
        Some(self.meter_levels)
    }

    pub fn bar(&self) -> i64 {
        self.step.div_euclid(STEPS)
    }

    pub fn step_samples(&self) -> f64 {
        self.clock.step_samples
    }

    // =======================================================================================
    // Rendering
    // =======================================================================================

    /// Render `frames` frames (at most the length of the shorter buffer) into `out_l` / `out_r`.
    pub fn process(&mut self, out_l: &mut [f32], out_r: &mut [f32], frames: usize) {
        let mut total = frames;
        if total > out_l.len() {
            total = out_l.len();
        }
        if total > out_r.len() {
            total = out_r.len();
        }
        let mut off = 0;
        while off < total {
            let n = if total - off < BLOCK { total - off } else { BLOCK };
            self.render_block(n);
            out_l[off..off + n].copy_from_slice(&self.mix.mix_l[..n]);
            out_r[off..off + n].copy_from_slice(&self.mix.mix_r[..n]);
            off += n;
        }
    }

    fn render_block(&mut self, n: usize) {
        let start = self.now;
        let mut i = 0usize;
        while i < n {
            self.now = start + i as f64;
            self.run_events();
            let next = self.next_event_frame() - start;
            // Always make progress.
            let end = if !(next > i as f64) {
                i + 1
            } else if next > n as f64 {
                n
            } else {
                next as usize
            };
            self.render_range(i, end);
            i = end;
        }
        self.now = start + n as f64;

        self.meter_countdown -= n as i64;
        if self.meter_countdown <= 0 {
            self.meter_countdown += self.meter_period;
            let merge = self.meter_ready; // previous report not taken yet: keep its peaks too
            let m = &mut self.meter_levels;
            let mix = &mut self.mix;
            for d in 0..DEVICE_COUNT {
                let p = mix.dev_peak[d];
                m[d] = if merge && m[d] > p { m[d] } else { p };
                mix.dev_peak[d] = 0.0;
            }
            m[DEVICE_COUNT] = if merge && m[DEVICE_COUNT] as f64 > mix.master_peak_l {
                m[DEVICE_COUNT]
            } else {
                mix.master_peak_l as f32
            };
            m[DEVICE_COUNT + 1] = if merge && m[DEVICE_COUNT + 1] as f64 > mix.master_peak_r {
                m[DEVICE_COUNT + 1]
            } else {
                mix.master_peak_r as f32
            };
            mix.master_peak_l = 0.0;
            mix.master_peak_r = 0.0;
            self.meter_ready = true;
        }
    }

    /// Handle everything due at `self.now`. Loops because one event can make another due.
    fn run_events(&mut self) {
        let now = self.now;
        for _guard in 0..8 {
            let mut any = false;
            for g in 0..GATED {
                if self.gate_off_at[g] <= now {
                    self.gate_off_at[g] = f64::INFINITY;
                    self.gate_open[g] = false;
                    self.gate_off(g);
                    any = true;
                }
                if self.audition_off_at[g] <= now {
                    self.audition_off_at[g] = f64::INFINITY;
                    self.gate_off(g);
                    any = true;
                }
            }
            if self.playing && self.mode == MODE_SONG && self.run_intra_step_automation(now) {
                any = true;
            }
            if self.playing
                && self.q_count > 0
                && self.clock.next_fire_frame(now) - self.queue_lead <= now
                && self.run_queued(false)
            {
                any = true;
            }
            if self.playing && self.arp_due != 0 && self.arp_due_frame() <= now {
                self.arp_due = 0;
                self.arp_strike(self.arp_due_note, self.arp_due_accent, self.arp_due_tie);
                any = true;
            }
            if self.playing && self.rolling > 0 && self.run_rolls(now) {
                any = true;
            }
            if self.playing && self.clock.next_fire_frame(now) <= now {
                self.fire_step();
                any = true;
            }
            // Insert switches last, so a target change made by automation at this frame applies now.
            for d in 0..DEVICE_COUNT {
                if self.dist_slots[d].transition() {
                    self.dists[d].reset();
                }
            }
            if self.pcf_slot.transition() {
                self.pcf.reset();
            }
            if self.comp_slot.transition() {
                self.comp.reset();
            }
            if !any {
                break;
            }
        }
    }

    /// Earliest future event frame (infinity if none).
    fn next_event_frame(&self) -> f64 {
        let now = self.now;
        let mut next = f64::INFINITY;
        if self.playing {
            next = self.clock.next_fire_frame(now);
        }
        for g in 0..GATED {
            if self.gate_off_at[g] < next {
                next = self.gate_off_at[g];
            }
            if self.audition_off_at[g] < next {
                next = self.audition_off_at[g];
            }
        }
        if self.playing && self.mode == MODE_SONG {
            let f = self.intra_step_automation_frame();
            if f < next {
                next = f;
            }
        }
        if self.playing && self.arp_due != 0 {
            let f = self.arp_due_frame();
            if f < next {
                next = f;
            }
        }
        if self.playing && self.rolling > 0 {
            for i in 0..KIT_COUNT * ROLL_VOICES {
                if self.roll_done[i] < self.roll_of[i] {
                    let f = self.roll_frame(i);
                    if f < next {
                        next = f;
                    }
                }
            }
        }
        if self.playing && self.q_count > 0 {
            // Not when the lead point has passed: run_events has then applied all that was due.
            let f = self.clock.next_fire_frame(now) - self.queue_lead;
            if f > now && f < next && self.queued_due_next_step() {
                next = f;
            }
        }
        for d in 0..DEVICE_COUNT {
            let f = now + self.dist_slots[d].frames_to_switch();
            if f < next {
                next = f;
            }
        }
        let f = now + self.pcf_slot.frames_to_switch();
        if f < next {
            next = f;
        }
        let f = now + self.comp_slot.frames_to_switch();
        if f < next {
            next = f;
        }
        next
    }

    fn render_range(&mut self, a: usize, b: usize) {
        let m = &mut self.mix;
        m.mix_l[a..b].fill(0.0);
        m.mix_r[a..b].fill(0.0);
        m.send_buf[a..b].fill(0.0);
        m.rev_buf[a..b].fill(0.0);
        // The beat envelope moves on whether or not a channel listens to it.
        let mut ducking = false;
        for d in 0..DEVICE_COUNT {
            if m.dk_cur[d] != 0.0 || m.dk_tgt[d] != 0.0 {
                ducking = true;
            }
        }
        let ducked = if ducking {
            self.ducker.render(&mut m.duck_buf, a, b)
        } else {
            self.ducker.skip((b - a) as f64);
            false
        };
        for d in 0..DEVICE_COUNT {
            let buf = &mut self.dev_buf[d];
            if d < 2 {
                self.basses[d].process(buf, a, b);
            } else if d < D_CHORD {
                if d == 2 {
                    self.kit_a.process(buf, a, b);
                    if self.kit_hush[0].apply(buf, a, b) {
                        self.kit_a.reset();
                    }
                } else {
                    self.kit_b.process(buf, a, b);
                    if self.kit_hush[1].apply(buf, a, b) {
                        self.kit_b.reset();
                    }
                }
            } else if d == D_CHORD {
                self.chord.process(buf, a, b);
            } else if d == D_SAMPLER {
                self.sampler.process(buf, a, b);
            }
            insert_mono(&mut self.dists[d], &mut self.dist_slots[d], &mut m.dry_l, buf, a, b);
            if self.pcf_slot.cur == d as i32 {
                insert_mono(&mut self.pcf, &mut self.pcf_slot, &mut m.dry_l, buf, a, b);
            }
            if self.comp_slot.cur == d as i32 {
                insert_mono(&mut self.comp, &mut self.comp_slot, &mut m.dry_l, buf, a, b);
            }
            self.filters[d].process(buf, a, b);
            if m.dk_cur[d] != 0.0 || m.dk_tgt[d] != 0.0 {
                m.duck(d, buf, a, b, ducked);
            }
            m.mix_channel(d, buf, a, b);
            if let Some(scope) = &mut self.scope {
                // After the fader, as it went into the mix (with the gain this range ended on).
                scope.write(d, &buf[a..b], m.g_cur[d] as f32);
            }
        }
        self.delay.process(&m.send_buf, &mut m.mix_l, &mut m.mix_r, a, b);
        self.reverb.process(&m.rev_buf, &mut m.mix_l, &mut m.mix_r, a, b);
        if self.comp_slot.cur == MASTER_TARGET {
            // The compressor on the master bus (stereo, linked), crossfading while its slot ramps.
            let slot = &mut self.comp_slot;
            if slot.steady() {
                self.comp.process_stereo(&mut m.mix_l, &mut m.mix_r, a, b);
            } else {
                m.dry_l[a..b].copy_from_slice(&m.mix_l[a..b]);
                m.dry_r[a..b].copy_from_slice(&m.mix_r[a..b]);
                self.comp.process_stereo(&mut m.mix_l, &mut m.mix_r, a, b);
                let mut pos = slot.pos;
                let len = slot.len;
                let inv = slot.inv_len;
                let up = slot.cur == slot.want;
                for j in a..b {
                    let w = pos * inv;
                    let dl = m.dry_l[j] as f64;
                    let dr = m.dry_r[j] as f64;
                    m.mix_l[j] = (dl + w * (m.mix_l[j] as f64 - dl)) as f32;
                    m.mix_r[j] = (dr + w * (m.mix_r[j] as f64 - dr)) as f32;
                    if up {
                        if pos < len {
                            pos += 1.0;
                        }
                    } else if pos > 0.0 {
                        pos -= 1.0;
                    }
                }
                slot.pos = pos;
            }
        }

        let mut mg = m.m_cur;
        let mt = m.m_tgt;
        let c = m.smooth;
        let mut lim_peak = self.lim_peak;
        let mut lim_over = self.lim_over;
        for j in a..b {
            if mg != mt {
                mg += (mt - mg) * c;
                if mt - mg < 1e-6 && mg - mt < 1e-6 {
                    mg = mt;
                }
            }
            let mut l = m.mix_l[j] as f64 * mg;
            let mut r = m.mix_r[j] as f64 * mg;
            // NaN / Inf guard: never let garbage reach the limiter
            if !l.is_finite() {
                l = 0.0;
            }
            if !r.is_finite() {
                r = 0.0;
            }
            m.mix_l[j] = l as f32;
            m.mix_r[j] = r as f32;
            // What the limiter is about to see.
            let pa = m.mix_l[j].abs();
            let pb = m.mix_r[j].abs();
            let p = (if pa > pb { pa } else { pb }) as f64;
            if p > lim_peak {
                lim_peak = p;
            }
            if p > LIMITER_CEILING {
                lim_over += 1;
            }
        }
        self.lim_peak = lim_peak;
        self.lim_over = lim_over;
        m.m_cur = mg;
        self.limiter.process_stereo(&mut m.mix_l, &mut m.mix_r, a, b);
        let mut pl = m.master_peak_l;
        let mut pr = m.master_peak_r;
        for j in a..b {
            let mut l = m.mix_l[j] as f64;
            let mut r = m.mix_r[j] as f64;
            if !l.is_finite() {
                m.mix_l[j] = 0.0;
                l = 0.0;
            }
            if !r.is_finite() {
                m.mix_r[j] = 0.0;
                r = 0.0;
            }
            if l < 0.0 {
                l = -l;
            }
            if r < 0.0 {
                r = -r;
            }
            if l > pl {
                pl = l;
            }
            if r > pr {
                pr = r;
            }
        }
        m.master_peak_l = pl;
        m.master_peak_r = pr;
        if let Some(scope) = &mut self.scope {
            scope.write_master(&m.mix_l[a..b], &m.mix_r[a..b]);
            scope.advance(b - a);
        }
    }

    // =======================================================================================
    // Sequencer
    // =======================================================================================

    fn fire_step(&mut self) {
        let clock_step = self.clock.next;
        let s: i64;
        let pos_in_bar: i64;
        if self.mode == MODE_SONG {
            let st = self.song_target(self.next_song_step);
            if !self.first_step {
                if self.live {
                    let from = self.song.section_of(self.step >> 4);
                    let to = self.song.section_of(st >> 4);
                    if st != self.next_song_step || to != from {
                        self.enter_section(st, to != from);
                    }
                } else if st != self.next_song_step {
                    self.chase(st as f64);
                }
                // A waiting locate was for this bar line: it is taken now.
                if self.next_song_step % STEPS == 0 {
                    self.jump = -1;
                }
            }
            if st < 0 || st >= self.song.arr_length * STEPS {
                self.end_of_song();
                return;
            }
            self.apply_automation_up_to(st as f64);
            if self.glide_count > 0 {
                self.step_glides();
            }
            let bar = st >> 4;
            for t in 0..TRACK_COUNT {
                self.active[t] = self.song.arr_at(t, bar);
            }
            s = st;
            pos_in_bar = st & 15;
        } else {
            s = clock_step;
            if s % STEPS == 0 {
                for t in 0..TRACK_COUNT {
                    self.active[t] = self.song.selected[t] as i16;
                }
            }
            pos_in_bar = -1;
        }
        self.step = s;
        self.last_clock_step = clock_step;
        self.clock.advance();
        if self.mode == MODE_SONG {
            self.step_tempo(s);
        }
        self.next_song_step = s + 1;
        self.first_step = false;

        let now = self.now;
        let half_step = math::max_js(1.0, math::round_js(self.clock.step_samples / 2.0));
        // Bass voices.
        for b in 0..2 {
            if self.gate_off_at[b] != f64::INFINITY {
                // A gate-off still pending (only possible after a sudden tempo jump): close it now.
                self.gate_off_at[b] = f64::INFINITY;
                self.gate_open[b] = false;
                self.basses[b].note_off();
            }
            let p = self.active[b];
            let mut flags = 0u8;
            let mut note = 0u8;
            if p >= 0 {
                let i = self.pattern_step(b, p as usize, s, pos_in_bar);
                let idx = (b * PATTERN_COUNT + p as usize) * MAX_STEPS + i;
                flags = self.song.bass_flags[idx];
                note = self.song.bass_note[idx];
            }
            if flags & BASS_GATE != 0 {
                let tie = self.prev_slide[b];
                self.audition_off_at[b] = f64::INFINITY;
                self.basses[b].note_on(note as f64, (flags & BASS_ACCENT) != 0, tie);
                self.gate_open[b] = true;
                if flags & BASS_SLIDE != 0 {
                    self.prev_slide[b] = true;
                } else {
                    self.prev_slide[b] = false;
                    self.gate_off_at[b] = now + half_step;
                }
            } else {
                if self.gate_open[b] {
                    self.gate_open[b] = false;
                    self.basses[b].note_off();
                }
                self.prev_slide[b] = false;
            }
        }
        // Chord synth: the bass rules, with a chord for the note and tie for slide.
        {
            let arp = self.chord_arp != ARP_OFF;
            // A note of the arpeggiator the step before did not get to (a sudden tempo jump) is not played late.
            self.arp_due = 0;
            if !arp && self.gate_off_at[G_CHORD] != f64::INFINITY {
                self.gate_off_at[G_CHORD] = f64::INFINITY;
                self.gate_open[G_CHORD] = false;
                self.chord.note_off();
            }
            let p = self.active[T_CHORD];
            let mut flags = 0u8;
            let mut i = 0usize;
            let mut idx = 0usize;
            if p >= 0 {
                i = self.pattern_step(T_CHORD, p as usize, s, pos_in_bar);
                idx = p as usize * MAX_STEPS + i;
                flags = self.song.chord_flags[idx];
            }
            let accent = (flags & CHORD_ACCENT) != 0;
            if flags & CHORD_GATE != 0 && arp {
                // The arpeggiator: the step strikes notes of its chord one at a time, as often as
                // the rate says: on the step, inside it, or not at all (a slow rate; what sounds
                // goes on). Accent and tie go on as they do for a chord: a tied note is held until
                // the next one, which takes over from it, or until a rest.
                let count = chord_notes(
                    self.song.chord_root[idx] as f64,
                    self.song.chord_type[idx] as usize,
                    &mut self.chord_buf,
                );
                let row = self.song.chord_run(p as usize, i);
                let notes = arp_step(self.chord_arp, self.arp_every, count, row, i, s);
                let tie = (flags & CHORD_TIE) != 0;
                for k in 0..notes.count {
                    let note = self.chord_buf[notes.note[k] as usize];
                    if notes.at[k] == 0 {
                        self.arp_strike(note, accent, tie);
                    } else {
                        self.arp_due = notes.at[k];
                        self.arp_due_note = note;
                        self.arp_due_accent = accent;
                        self.arp_due_tie = tie;
                    }
                }
            } else if flags & CHORD_GATE != 0 {
                let tie = self.prev_slide[G_CHORD];
                self.audition_off_at[G_CHORD] = f64::INFINITY;
                let count = chord_notes(
                    self.song.chord_root[idx] as f64,
                    self.song.chord_type[idx] as usize,
                    &mut self.chord_buf,
                );
                self.chord.note_on(&self.chord_buf, count, accent, tie);
                self.gate_open[G_CHORD] = true;
                if flags & CHORD_TIE != 0 {
                    self.prev_slide[G_CHORD] = true;
                } else {
                    self.prev_slide[G_CHORD] = false;
                    self.gate_off_at[G_CHORD] = now + half_step;
                }
            } else {
                // A rest. A note of the arpeggiator with a length of its own rings it out.
                if self.gate_open[G_CHORD] && self.gate_off_at[G_CHORD] == f64::INFINITY {
                    self.gate_open[G_CHORD] = false;
                    self.chord.note_off();
                }
                self.prev_slide[G_CHORD] = false;
            }
        }
        // Drum kits. What a roll of the step before had left to play is not played: with a sudden
        // change of tempo the step can be over before its hits.
        self.end_rolls();
        for k in 0..KIT_COUNT {
            let t = KIT_TRACK[k];
            let p = self.active[t];
            if p < 0 {
                continue;
            }
            let i = self.pattern_step(t, p as usize, s, pos_in_bar);
            let voices = KIT_VOICE_COUNT[k];
            let base = p as usize * voices * MAX_STEPS + i;
            let mut bass_drum = false;
            for v in 0..voices {
                let at = base + v * MAX_STEPS;
                let h = self.song.drum_hits[k][at];
                if h == 0 {
                    continue;
                }
                // A hit with a chance plays or not by the place it has in what has been played
                // since the start: another answer every time round a loop, and the same answer
                // every time the same thing is played from the start (a song exported twice).
                let chance = self.song.drum_chance[k][at];
                if chance < 100 {
                    let place = if k == K_SAMPLER {
                        (clock_step * 32 + v as i64) ^ PAD_CHANCE_SALT
                    } else {
                        (clock_step * 32 + (k * ROLL_VOICES + v) as i64) ^ CHANCE_SALT
                    };
                    if place_hash(place) % 100 >= chance as u32 {
                        continue;
                    }
                }
                let pitch = if k == K_SAMPLER { self.song.pad_pitch[at] } else { 0 };
                self.kit_trigger(k, v, h == 2, pitch);
                bass_drum |= v == BD_VOICE[k];
                // A roll: this was the first of its hits; the others are due inside the step.
                let roll = self.song.drum_rolls[k][at];
                if roll > 1 {
                    let r = k * ROLL_VOICES + v;
                    self.roll_of[r] = roll;
                    self.roll_done[r] = 1;
                    self.roll_accent[r] = h == 2;
                    self.roll_pitch[r] = pitch;
                    self.rolling += 1;
                }
            }
            // The duck, when it follows this kit's bass drum: on every hit of it that plays, soft
            // or accented, and whether or not the kit is heard (a muted kit still pumps the
            // others). A roll ducks once, with its first hit.
            if self.duck_source == k as i32 + 1 && bass_drum {
                self.ducker.trigger(4.0 * self.clock.step_samples);
            }
        }
        // The duck, when it follows the beat: every fourth step, whatever the patterns' lengths.
        if self.duck_source == DUCK_ON_BEAT && (s & 3) == 0 {
            self.ducker.trigger(4.0 * self.clock.step_samples);
        }
        // Pattern filter envelope (fires whether or not the filter is in the signal path).
        let pp = self.active[T_PCF];
        if pp >= 0
            && self.song.pcf_steps[pp as usize * MAX_STEPS + self.pattern_step(T_PCF, pp as usize, s, pos_in_bar)] != 0
        {
            self.pcf.trigger();
        }

        self.emit_position();
    }

    /// Pattern step to play: pattern mode global_step % length, song mode step_in_bar % length.
    fn pattern_step(&self, track: usize, pattern: usize, s: i64, pos_in_bar: i64) -> usize {
        let len = self.song.length(track, pattern);
        ((if pos_in_bar < 0 { s } else { pos_in_bar }) % len) as usize
    }

    /// The arpeggiator strikes a note. It is as long as half the time to the next one, or, tied,
    /// held until the next one (which takes over from it) or a rest.
    fn arp_strike(&mut self, note: f64, accent: bool, tie: bool) {
        if self.gate_off_at[G_CHORD] != f64::INFINITY {
            // The note before it has not run out (shuffle, a sudden tempo jump): it ends here.
            self.gate_off_at[G_CHORD] = f64::INFINITY;
            self.gate_open[G_CHORD] = false;
            self.chord.note_off();
        }
        let tied = self.prev_slide[G_CHORD];
        self.audition_off_at[G_CHORD] = f64::INFINITY;
        // Not through chord_buf: the step may have another note of the chord in it to strike.
        self.chord.note_on(&[note], 1, accent, tied);
        self.gate_open[G_CHORD] = true;
        self.prev_slide[G_CHORD] = tie;
        if !tie {
            // At a note a step this is the half step of a chord.
            let half = self.clock.step_samples * (self.arp_every as f64 / (2 * STEP_SIXTHS) as f64);
            self.gate_off_at[G_CHORD] = self.now + math::max_js(1.0, math::round_js(half));
        }
    }

    /// Frame of the note the arpeggiator is to strike inside the step that fired last: that far
    /// from the time of the step to the time of the next one (shuffle makes steps long and short).
    fn arp_due_frame(&self) -> f64 {
        let from = self.clock.fire_time(self.last_clock_step);
        let to = self.clock.fire_time(self.last_clock_step + 1);
        let f = ceil_frame(from + (to - from) * (self.arp_due as f64 / STEP_SIXTHS as f64));
        if f < self.now {
            self.now
        } else {
            f
        }
    }

    /// Frame of the next hit of the roll in slot `i` (kit * ROLL_VOICES + voice): its hits are
    /// evenly apart from the time of the step that fired last to the time of the next one.
    fn roll_frame(&self, i: usize) -> f64 {
        let from = self.clock.fire_time(self.last_clock_step);
        let to = self.clock.fire_time(self.last_clock_step + 1);
        let f = ceil_frame(from + (to - from) * self.roll_done[i] as f64 / self.roll_of[i] as f64);
        if f < self.now {
            self.now
        } else {
            f
        }
    }

    /// Play the hits of the rolls that are due at `now`. Returns true if any was.
    fn run_rolls(&mut self, now: f64) -> bool {
        let mut any = false;
        for i in 0..KIT_COUNT * ROLL_VOICES {
            if self.roll_done[i] < self.roll_of[i] && self.roll_frame(i) <= now {
                self.kit_trigger(i / ROLL_VOICES, i % ROLL_VOICES, self.roll_accent[i], self.roll_pitch[i]);
                self.roll_done[i] += 1;
                if self.roll_done[i] >= self.roll_of[i] {
                    self.roll_of[i] = 0;
                    self.rolling -= 1;
                }
                any = true;
            }
        }
        any
    }

    /// Drop what the drum rolls have left to play.
    fn end_rolls(&mut self) {
        if self.rolling > 0 {
            self.roll_of.fill(0);
            self.rolling = 0;
        }
    }

    /// Strike a drum voice; a pad of the sampler `pitch` semitones higher (the kits have none).
    fn kit_trigger(&mut self, k: usize, voice: usize, accent: bool, pitch: i8) {
        if k < 2 {
            self.kit_hush[k].up(math::round_js(UNHUSH_SECONDS * self.sample_rate) as u32);
        }
        match k {
            0 => self.kit_a.trigger(voice, accent),
            1 => self.kit_b.trigger(voice, accent),
            _ => self.sampler.trigger(voice, accent, self.clock.step_samples, pitch),
        }
    }

    fn end_of_song(&mut self) {
        self.halt();
        self.emit_position();
    }

    /// Stop the transport without reporting.
    fn halt(&mut self) {
        self.playing = false;
        self.latched.fill(false);
        self.tempo_hand = f64::NAN;
        self.tempo_glide_done = -1;
        self.apply_tempo(self.base_tempo);
        self.advance = false;
        self.skip = false;
        self.jump = -1;
        self.stop_glides(false);
        self.close_gates();
        if self.mode == MODE_PATTERN {
            for t in 0..TRACK_COUNT {
                self.active[t] = self.song.selected[t] as i16;
            }
        }
        if self.q_count > 0 {
            self.run_queued(true);
        }
    }

    fn close_gates(&mut self) {
        for g in 0..GATED {
            if self.gate_open[g] || self.gate_off_at[g] != f64::INFINITY {
                self.gate_off(g);
            }
            self.gate_open[g] = false;
            self.gate_off_at[g] = f64::INFINITY;
            self.prev_slide[g] = false;
        }
        self.arp_due = 0;
        self.end_rolls();
    }

    /// Gate off on a gated instrument: a bass, or the chord synth.
    fn gate_off(&mut self, g: usize) {
        if g == G_CHORD {
            self.chord.note_off();
        } else {
            self.basses[g].note_off();
        }
    }

    fn refresh_idle_active(&mut self) {
        if self.mode == MODE_PATTERN {
            for t in 0..TRACK_COUNT {
                self.active[t] = self.song.selected[t] as i16;
            }
        } else {
            let bar = self.bar();
            for t in 0..TRACK_COUNT {
                self.active[t] = self.song.arr_at(t, bar);
            }
        }
    }

    fn emit_position(&mut self) {
        let slot = self.positions.push();
        slot.frame = self.now;
        slot.playing = self.playing;
        slot.mode = self.mode;
        slot.step = self.step;
        slot.tempo = self.tempo;
        slot.trimmed = self.trimmed;
        slot.active = self.active;
    }

    // =======================================================================================
    // Queued params
    // =======================================================================================

    /// Whether the step that fires next starts `track`'s pattern over or gives the track another
    /// pattern (track < 0: whether it starts a bar). Mirrors what fire_step will decide.
    fn next_step_starts_pattern(&self, track: i8) -> bool {
        let song = &self.song;
        if self.mode == MODE_SONG {
            let s = self.song_target(self.next_song_step);
            // The end of the song ends every pattern (playback stops there).
            if s < 0 || s >= song.arr_length * STEPS {
                return true;
            }
            let pos = s & 15;
            if pos == 0 || track < 0 {
                return pos == 0; // every bar starts its patterns from the top
            }
            let p = song.arr_at(track as usize, s >> 4);
            return p >= 0 && pos % song.length(track as usize, p as usize) == 0;
        }
        let s = self.clock.next;
        let bar = s % STEPS == 0;
        if track < 0 {
            return bar;
        }
        let t = track as usize;
        let p = if bar { song.selected[t] as i16 } else { self.active[t] };
        if p != self.active[t] {
            return true;
        }
        if p < 0 {
            bar
        } else {
            s % song.length(t, p as usize) == 0
        }
    }

    fn queued_due_next_step(&self) -> bool {
        for i in 0..self.q_set.len() {
            if self.q_set[i] && self.next_step_starts_pattern(self.routes.track[i]) {
                return true;
            }
        }
        false
    }

    /// Apply the waiting changes that are due at the step that fires next, or all of them.
    fn run_queued(&mut self, all: bool) -> bool {
        let mut any = false;
        let n = self.q_set.len();
        let mut i = 0;
        while i < n && self.q_count > 0 {
            if self.q_set[i] && (all || self.next_step_starts_pattern(self.routes.track[i])) {
                self.q_set[i] = false;
                self.q_count -= 1;
                let v = self.q_val[i];
                self.apply_queued(i, v);
                any = true;
            }
            i += 1;
        }
        any
    }

    fn apply_queued(&mut self, i: usize, v: f64) {
        self.apply_param(i, v);
        let a = &mut self.applied;
        if a.count >= a.param.len() {
            return; // nobody is reading: the value itself is still applied
        }
        a.param[a.count] = i as i16;
        a.value[a.count] = v;
        a.count += 1;
    }

    fn drop_queued(&mut self, i: usize) {
        if !self.q_set[i] {
            return;
        }
        self.q_set[i] = false;
        self.q_count -= 1;
    }

    // =======================================================================================
    // Automation (song mode only)
    // =======================================================================================

    /// Set every automated param to its last value at or before `time`; move the cursor past it.
    fn chase(&mut self, time: f64) {
        self.chase_values(time);
        for p in 0..self.chase_set.len() {
            if self.chase_set[p] {
                let v = self.chase_val[p];
                self.automate(p, v);
            }
        }
    }

    /// Every automated param's value at `time` into chase_val/chase_set; the cursor moves past it.
    fn chase_values(&mut self, time: f64) {
        let n = self.song.auto_count;
        self.chase_set.fill(false);
        let mut i = 0;
        while i < n && self.song.auto_t[i] <= time + T_EPS {
            let p = self.song.auto_p[i];
            self.chase_val[p] = self.song.auto_v[i];
            self.chase_set[p] = true;
            i += 1;
        }
        self.auto_cursor = i;
    }

    /// An automation value for `p`: passed by when latched, the glide's destination while gliding.
    fn automate(&mut self, p: usize, v: f64) {
        if self.latched[p] {
            return;
        }
        if self.glide_on[p] {
            self.glide_to[p] = v;
        } else {
            self.apply_param(p, v);
        }
    }

    fn apply_automation_up_to(&mut self, time: f64) {
        let n = self.song.auto_count;
        let mut i = self.auto_cursor;
        while i < n && self.song.auto_t[i] <= time + T_EPS {
            let (p, v) = (self.song.auto_p[i], self.song.auto_v[i]);
            self.automate(p, v);
            i += 1;
        }
        self.auto_cursor = i;
    }

    // =======================================================================================
    // Live sections
    // =======================================================================================

    /// Song mode: the step playback goes to when `s` is next in line. Normally `s` itself; at the
    /// end of the loop region the loop's start. Live: at the end of the current section its start
    /// again when nothing comes after it, or when it loops and is held; and at a bar line, the next
    /// section's start when a skip waits. Before all of that, at a bar line: the bar a locate
    /// waits for.
    fn song_target(&self, s: i64) -> i64 {
        let song = &self.song;
        if self.first_step {
            return s;
        }
        if self.jump >= 0 && s % STEPS == 0 {
            // The arrangement may have become shorter since.
            return self.jump.min(song.arr_length - 1).max(0) * STEPS;
        }
        if !self.live {
            return if song.loop_enabled && s == song.loop_end * STEPS { song.loop_start * STEPS } else { s };
        }
        let cur = song.section_of(self.step >> 4);
        let end = song.section_end(cur) * STEPS;
        let has_next = end < song.arr_length * STEPS;
        if self.skip && has_next && s % STEPS == 0 {
            return end;
        }
        if s < end {
            return s;
        }
        if !has_next {
            return song.section_start(cur) * STEPS;
        }
        let stay = song.section_loops(cur) && self.hold && !self.advance;
        if stay {
            song.section_start(cur) * STEPS
        } else {
            s
        }
    }

    /// Playback goes to step `target`: the start of the section it is in again (`other` false), or
    /// into another section. The knobs that section's automation moves glide onto it from where they
    /// are; switches and menus change at once. Knobs the player holds stay with the player while the
    /// section repeats, and go back to their automation in another section, if it has any for them.
    fn enter_section(&mut self, target: i64, other: bool) {
        if other {
            self.advance = false;
            self.skip = false;
        }
        let sec = self.song.section_of(target >> 4);
        let a = (self.song.section_start(sec) * STEPS) as f64;
        let b = (self.song.section_end(sec) * STEPS) as f64;
        // The tempo, like a held knob: the player's stays while the section repeats, and gives way to
        // a section that has tempo points of its own. Whatever the tempo heads for, it glides there.
        if !self.tempo_hand.is_nan() {
            if other && self.song.tempo_point_in(a, b) {
                self.tempo_hand = f64::NAN;
                self.start_tempo_glide();
            }
        } else {
            self.start_tempo_glide();
        }
        self.in_section.fill(false);
        for i in 0..self.song.auto_count {
            let t = self.song.auto_t[i];
            if t >= a && t < b {
                self.in_section[self.song.auto_p[i]] = true;
            }
        }
        self.chase_values(target as f64);
        for p in 0..self.chase_set.len() {
            if !self.chase_set[p] {
                continue;
            }
            if self.latched[p] {
                if !other {
                    continue;
                }
                self.latched[p] = false;
                if !self.in_section[p] {
                    continue;
                }
            }
            let v = self.chase_val[p];
            if self.ramped[p] && self.params[p] != v {
                if !self.glide_on[p] {
                    self.glide_on[p] = true;
                    self.glide_count += 1;
                }
                self.glide_from[p] = self.params[p];
                self.glide_to[p] = v;
                self.glide_done[p] = 0;
            } else {
                self.end_glide(p);
                self.apply_param(p, v);
            }
        }
    }

    /// One step further along every glide.
    fn step_glides(&mut self) {
        for p in 0..self.glide_on.len() {
            if !self.glide_on[p] {
                continue;
            }
            self.glide_done[p] = self.glide_done[p].wrapping_add(1);
            let n = self.glide_done[p] as i32;
            if n >= GLIDE_STEPS {
                self.glide_on[p] = false;
                self.glide_count -= 1;
                let v = self.glide_to[p];
                self.apply_param(p, v);
            } else {
                let v = self.glide_from[p] + ((self.glide_to[p] - self.glide_from[p]) * n as f64) / GLIDE_STEPS as f64;
                self.apply_param(p, v);
            }
        }
    }

    fn end_glide(&mut self, p: usize) {
        if !self.glide_on[p] {
            return;
        }
        self.glide_on[p] = false;
        self.glide_count -= 1;
    }

    /// End every glide; `arrive`: the knobs jump to where they were heading.
    fn stop_glides(&mut self, arrive: bool) {
        if self.glide_count == 0 {
            return;
        }
        for p in 0..self.glide_on.len() {
            if !self.glide_on[p] {
                continue;
            }
            self.glide_on[p] = false;
            if arrive {
                let v = self.glide_to[p];
                self.apply_param(p, v);
            }
        }
        self.glide_count = 0;
    }

    /// Frame of the next automation event inside the current step, or infinity.
    fn intra_step_automation_frame(&self) -> f64 {
        let song = &self.song;
        if self.auto_cursor >= song.auto_count {
            return f64::INFINITY;
        }
        let t = song.auto_t[self.auto_cursor];
        let step = self.step as f64;
        if t >= step + 1.0 - T_EPS {
            return f64::INFINITY; // applied when its step fires
        }
        let f = ceil_frame(self.clock.grid(self.last_clock_step) + (t - step) * self.clock.step_samples);
        if f < self.now {
            self.now
        } else {
            f
        }
    }

    fn run_intra_step_automation(&mut self, now: f64) -> bool {
        let mut any = false;
        while self.intra_step_automation_frame() <= now {
            let i = self.auto_cursor;
            self.auto_cursor += 1;
            let (p, v) = (self.song.auto_p[i], self.song.auto_v[i]);
            self.automate(p, v);
            any = true;
        }
        any
    }

    /// After the automation list changed during song playback: continue after the current step.
    fn reposition_automation(&mut self) {
        let song = &self.song;
        let mut i = 0;
        while i < song.auto_count && song.auto_t[i] <= self.step as f64 + T_EPS {
            i += 1;
        }
        self.auto_cursor = i;
    }

    // =======================================================================================
    // Params
    // =======================================================================================

    /// Store and route an already clamped value.
    fn apply_param(&mut self, i: usize, v: f64) {
        self.params[i] = v;
        let dev = self.routes.dev[i];
        let d = if dev < 0 { 0 } else { dev as usize };
        match self.routes.kind[i] {
            R_BASS => self.basses[d].set_param(&self.routes.name[i], v),
            R_CHORD => self.chord.set_param(&self.routes.name[i], v),
            R_CHORD_ARP => {
                self.chord_arp = v as usize;
                if self.chord_arp == ARP_OFF {
                    self.arp_due = 0;
                }
            }
            R_CHORD_ARP_RATE => {
                self.arp_every = ARP_RATE_SIXTHS.get(v as usize).copied().unwrap_or(ARP_RATE_SIXTHS[ARP_RATE_DEFAULT]);
            }
            R_KIT_ACCENT => match d {
                0 => self.kit_a.set_accent(v),
                1 => self.kit_b.set_accent(v),
                _ => self.sampler.set_accent(v),
            },
            R_KIT_VOICE => match d {
                0 => self.kit_a.set_voice_param(&self.routes.voice[i], &self.routes.name[i], v),
                1 => self.kit_b.set_voice_param(&self.routes.voice[i], &self.routes.name[i], v),
                _ => self.sampler.set_pad_param(&self.routes.voice[i], &self.routes.name[i], v),
            },
            R_CH_LEVEL | R_CH_MUTE => self.update_channel_gain(d),
            R_CH_SOLO => {
                for o in 0..DEVICE_COUNT {
                    self.update_channel_gain(o);
                }
            }
            R_CH_PAN => {
                self.mix.pl_tgt[d] = math::cos(v * HALF_PI);
                self.mix.pr_tgt[d] = math::sin(v * HALF_PI);
            }
            R_CH_SEND => self.mix.s_tgt[d] = v * v,
            R_CH_RSEND => self.mix.rs_tgt[d] = v * v,
            R_CH_DUCK => {
                self.dk_knob[d] = v;
                self.mix.dk_tgt[d] = duck_depth_for(v * self.duck_amount);
            }
            R_CH_FILTER => self.filters[d].set(v),
            R_DUCK => match self.routes.name[i].as_str() {
                "source" => self.duck_source = v as i32,
                "amount" => {
                    // Turns every channel's Duck knob down by the same part (smoothed like the knobs).
                    self.duck_amount = v;
                    for o in 0..DEVICE_COUNT {
                        self.mix.dk_tgt[o] = duck_depth_for(self.dk_knob[o] * v);
                    }
                }
                "release" => self.ducker.set_release(v),
                _ => self.ducker.set_shape(v),
            },
            R_CH_DIST => self.dist_slots[d].want = if v >= 0.5 { d as i32 } else { -1 },
            R_DIST => {
                for o in 0..DEVICE_COUNT {
                    self.dists[o].set_param(&self.routes.name[i], v);
                }
            }
            R_DELAY => self.delay.set_param(&self.routes.name[i], v),
            R_REVERB => self.reverb.set_param(&self.routes.name[i], v),
            R_DELAY_TIME => self.update_delay_time(),
            R_COMP => self.comp.set_param(&self.routes.name[i], v),
            R_COMP_TARGET => {
                // 0 = off, 1 = master, 2.. = DEVICE_IDS order
                self.comp_slot.want = if v == 0.0 {
                    -1
                } else if v == 1.0 {
                    MASTER_TARGET
                } else {
                    v as i32 - 2
                };
            }
            R_PCF => self.pcf.set_param(&self.routes.name[i], v),
            R_PCF_TARGET => {
                // 0 = off, 1.. = DEVICE_IDS order
                self.pcf_slot.want = v as i32 - 1;
            }
            R_MASTER => {
                let x = v / 0.75;
                self.mix.m_tgt = 0.7 * x * x;
            }
            _ => {}
        }
    }

    /// Fader target: closed when muted, or when another device is soloed and this one is not.
    fn update_channel_gain(&mut self, d: usize) {
        let p = &self.params;
        let mut silent = p[self.mute_index[d]] >= 0.5;
        if !silent && p[self.solo_index[d]] < 0.5 {
            for o in 0..DEVICE_COUNT {
                if p[self.solo_index[o]] >= 0.5 {
                    silent = true;
                }
            }
        }
        let x = p[self.level_index[d]] / 0.75;
        self.mix.g_tgt[d] = if silent { 0.0 } else { x * x };
    }

    /// delay.steps index i = i + 1 steps; delay.triplet makes the unit 4/3 of a 16th.
    fn update_delay_time(&mut self) {
        let steps = self.params[self.routes.delay_steps] + 1.0;
        let unit = if self.params[self.routes.delay_triplet] >= 0.5 { 4.0 / 3.0 } else { 1.0 };
        let seconds = (steps * unit * 60.0) / self.tempo / 4.0;
        if seconds != self.last_delay_seconds {
            self.last_delay_seconds = seconds;
            self.delay.set_time(seconds);
        }
    }
}

/// A silent song as the core needs it (`createEmptySong` in `src/model/factory.ts`): what it
/// leaves out (params, patterns, selection, automation) falls back to the same defaults.
fn empty_song() -> Value {
    let bars = vec![0; DEFAULT_SONG_BARS];
    let mut tracks = serde_json::Map::new();
    for t in TRACK_IDS {
        tracks.insert(t.to_string(), json!(bars));
    }
    json!({
        "tempo": DEFAULT_TEMPO,
        "shuffle": 0,
        "arrangement": {
            "length": DEFAULT_SONG_BARS,
            "tracks": tracks,
            "loop": { "enabled": false, "start": 0, "end": DEFAULT_SONG_BARS },
        },
    })
}
