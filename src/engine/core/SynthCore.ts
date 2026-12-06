/**
 * SynthCore: sequencer, automation playback, mixer and effect routing, rendering stereo audio.
 *
 * Pure TypeScript (no Web Audio, DOM or Node). The same class runs inside the AudioWorklet,
 * in Node tests and in the offline WAV renderer, so an offline render is exactly what the
 * user hears.
 *
 * Usage: construct, loadSong(), then call process() repeatedly. Setters may be called between
 * process() calls; they take effect at the frame where the next process() call starts.
 * After each process() call the caller drains `positions` (pre-allocated FIFO) and
 * `takeMeters()`. Neither process() nor any event handling in it allocates.
 *
 * Rendering: each process() call is cut into internal blocks of at most BLOCK frames, and each
 * block into sub-ranges at event frames (step starts, bass and chord gate-offs, audition note-offs,
 * intra-step automation, queued param changes, insert-effect switch points). Events are handled
 * at the start of a sub-range, then all DSP units render that sub-range. Every decision that
 * changes the audio happens at an event frame and every smoother advances per sample, so the
 * output does not depend on how the caller chunks process() calls.
 *
 * Signal flow per device (bass1, bass2, drumA, drumB, chord), each mono in its own scratch buffer:
 *   device -> Distortion (own instance, if <dev>.dist) -> PatternFilter (if pcf.target)
 *   -> Compressor mono (if comp.target) -> duck (if <dev>.duck, times duck.amount; set off by duck.source: the beat
 *   or a kit's bass drum) -> fader (level, mute, solo)
 *   -> equal-power pan -> master
 *   and two post-fader mono sends -> Delay and -> Reverb (each adds stereo wet to master).
 * Master: Compressor stereo (if comp.target = master) -> master level -> Limiter -> out.
 * Solo: while any device is soloed, the faders of the others close (so their sends do too).
 * Mute wins over solo.
 */
import { realDsp } from '../../dsp';
import type {
  BassVoiceDsp,
  ChordSynthDsp,
  CompressorDsp,
  DelayDsp,
  DistortionDsp,
  DrumKitDsp,
  DspFactory,
  LimiterDsp,
  PatternFilterDsp,
  ReverbDsp,
} from '../../dsp/types';
import { smoothCoef } from '../../dsp/util';
import { CHORD_COUNT, MAX_CHORD_NOTES, chordNotes } from '../../model/chords';
import { createEmptySong } from '../../model/factory';
import {
  BASS_IDS,
  DEVICE_IDS,
  DRUM_IDS,
  KIT_A_VOICES,
  KIT_B_VOICES,
  MAX_STEPS,
  MAX_TEMPO,
  MIN_TEMPO,
  PATTERN_COUNT,
  TRACK_IDS,
  type BassSynthParam,
  type ChordSynthParam,
  type TrackId,
} from '../../model/ids';
import { PARAMS, PARAM_COUNT, PARAM_IDS, isParamId, paramIndex, type ParamId } from '../../model/params';
import { isRamped } from '../../model/automation';
import type { AnyPattern, Arrangement, AutomationEvent, PlayMode, Song, TempoPoint } from '../../model/types';
import { Ducker, duckDepthFor } from './Ducker';
import { InsertSlot } from './InsertSlot';
import { PositionQueue } from './PositionQueue';
import {
  R_BASS,
  R_CH_DIST,
  R_CH_LEVEL,
  R_CH_MUTE,
  R_CH_PAN,
  R_CH_DUCK,
  R_DUCK,
  R_CH_RSEND,
  R_CH_SEND,
  R_CH_SOLO,
  R_CHORD,
  R_COMP,
  R_COMP_TARGET,
  R_DELAY,
  R_DELAY_TIME,
  R_DIST,
  R_KIT_ACCENT,
  R_KIT_VOICE,
  R_MASTER,
  R_PCF,
  R_PCF_TARGET,
  R_REVERB,
  buildParamRoutes,
  type ParamRoutes,
} from './paramRoutes';
import {
  BASS_ACCENT,
  BASS_GATE,
  BASS_SLIDE,
  CHORD_ACCENT,
  CHORD_GATE,
  CHORD_TIE,
  KIT_VOICE_COUNT,
  SongState,
  TRACK_COUNT,
  T_CHORD,
  T_PCF,
  clampInt,
  clampParamIndex,
  trackIndex,
} from './SongState';
import { StepClock, ceilFrame } from './StepClock';

/** Largest sub-block handed to a DSP unit (one Web Audio render quantum). */
export const BLOCK = 128;
export const MODE_PATTERN = 0;
export const MODE_SONG = 1;
/** Devices in DEVICE_IDS order: the two basses, the two kits, the chord synth. */
const DEVICE_COUNT = DEVICE_IDS.length;
const D_CHORD = 4;
/** Insert target index meaning "the master bus" (devices are 0..DEVICE_COUNT - 1). */
const MASTER_TARGET = DEVICE_COUNT;
/** The gated instruments: the two basses, then the chord synth. */
const GATED = 3;
const G_CHORD = 2;
/** An auditioned chord sounds this many steps (a bass note sounds one). */
const CHORD_AUDITION_STEPS = 2;
/** Automation time tolerance in steps. */
const T_EPS = 1e-9;
/** Gain smoothing time constant. */
/** Where the bass drum sits among the voices of each kit: its hits can set off the duck. */
const BD_VOICE = [(KIT_A_VOICES as readonly string[]).indexOf('bd'), (KIT_B_VOICES as readonly string[]).indexOf('bd')];
/** duck.source = 0; 1 and 2 are the kits. */
const DUCK_ON_BEAT = 0;
const GAIN_SMOOTH_SECONDS = 0.003;
/**
 * A queued param change is applied this long before the step it waits for: five time constants,
 * so a fader has all but finished moving (-43 dB) when that step sounds. A mute then takes the
 * downbeat with it instead of letting its attack through, and an unmute has it at full level.
 */
export const QUEUE_LEAD_SECONDS = 5 * GAIN_SMOOTH_SECONDS;
/** Live: steps a knob takes to glide onto the automation of a section it enters. */
export const GLIDE_STEPS = 16;
/** Knobs glide; switches and menus change at once. */
const RAMPED = Uint8Array.from(PARAM_IDS, (id) => (isRamped(id) ? 1 : 0));
/** Insert crossfade length. */
const INSERT_RAMP_SECONDS = 0.005;
/** Meter reports per second. */
const METER_RATE = 25;
const HALF_PI = Math.PI / 2;

export class SynthCore {
  readonly sampleRate: number;

  /** Current value of every param (dense index order). */
  readonly params = new Float64Array(PARAM_COUNT);
  readonly song = new SongState();
  /** Position records; drain after process(). */
  readonly positions = new PositionQueue(64);
  /**
   * Meter levels in DEVICE_IDS order then master L, R. Valid after takeMeters() returned it.
   */
  readonly meterLevels = new Float32Array(DEVICE_COUNT + 2);

  /** Absolute frame of the next sample to render (frames rendered since construction). */
  now = 0;
  /** The tempo playing now (the tempo track's, the player's, or a glide between them). */
  tempo = 120;
  /** The song's tempo: pattern mode, and song mode without a tempo track. */
  private baseTempo = 120;
  /** Live: a tempo the player has set, which the tempo track passes by; NaN when none. */
  private tempoHand = NaN;
  /** A tempo glide (see GLIDE_STEPS): where it started, and how many steps are done (-1: none). */
  private tempoGlideFrom = 0;
  private tempoGlideDone = -1;
  shuffle = 0;
  mode = MODE_PATTERN;
  playing = false;
  /** Last step reached (EnginePosition.step semantics). */
  step = 0;
  /** Bars taken off the front of the arrangement since loadSong (shiftBack). */
  trimmed = 0;
  /** Pattern sounding per track (TRACK_IDS order), -1 = silent. */
  readonly active = new Int16Array(TRACK_COUNT);

  private readonly basses: BassVoiceDsp[];
  private readonly chord: ChordSynthDsp;
  private readonly kits: DrumKitDsp[];
  private readonly dists: DistortionDsp[];
  private readonly delay: DelayDsp;
  private readonly reverb: ReverbDsp;
  private readonly comp: CompressorDsp;
  private readonly pcf: PatternFilterDsp;
  private readonly limiter: LimiterDsp;

  private readonly routes: ParamRoutes;
  private readonly clock: StepClock;

  // --- transport ---------------------------------------------------------------------------
  private firstStep = true;
  private nextSongStep = 0;
  /** Clock index of the step that fired last (for intra-step automation timing). */
  private lastClockStep = 0;

  // --- gates of the basses and the chord synth (index G_CHORD) -----------------------------------
  private readonly gateOffAt = new Float64Array(GATED).fill(Infinity);
  private readonly gateOpen = new Uint8Array(GATED);
  /** The step before had gate and slide (bass) or gate and tie (chords): the next note is tied to it. */
  private readonly prevSlide = new Uint8Array(GATED);
  private readonly auditionOffAt = new Float64Array(GATED).fill(Infinity);
  /** The notes of the chord being struck. */
  private readonly chordBuf = new Uint8Array(MAX_CHORD_NOTES);

  // --- automation ----------------------------------------------------------------------------
  private autoCursor = 0;
  private readonly chaseVal = new Float64Array(PARAM_COUNT);
  private readonly chaseSet = new Uint8Array(PARAM_COUNT);
  /** Params the player has taken over (latchParam): automation passes them by. */
  private readonly latched = new Uint8Array(PARAM_COUNT);

  // --- live sections (see Engine.setLive) -------------------------------------------------------
  private live = false;
  /** Keep repeating a loop section after the next one has arrived. */
  private hold = false;
  /** Hold: leave the current section at the end of its pass. Cleared on entering another section. */
  private advance = false;
  /** Go to the next section at the next bar. Cleared on entering another section. */
  private skip = false;
  /** Knobs gliding onto their automation after entering a section: from where they were... */
  private readonly glideOn = new Uint8Array(PARAM_COUNT);
  private readonly glideFrom = new Float64Array(PARAM_COUNT);
  /** ...to where their automation has them now (it moves on while they glide)... */
  private readonly glideTo = new Float64Array(PARAM_COUNT);
  /** ...over GLIDE_STEPS steps, of which this many are done. */
  private readonly glideDone = new Uint16Array(PARAM_COUNT);
  private glideCount = 0;
  /** Scratch: the params that have automation inside the section being entered. */
  private readonly inSection = new Uint8Array(PARAM_COUNT);

  // --- queued params ---------------------------------------------------------------------------
  /** Values waiting for their track's pattern to start over (qSet marks the params that wait). */
  private readonly qVal = new Float64Array(PARAM_COUNT);
  private readonly qSet = new Uint8Array(PARAM_COUNT);
  private qCount = 0;
  private readonly queueLead: number;
  /**
   * Queued changes that have been applied, oldest first: `count` pairs of param index and value.
   * The caller reads them after process() or a setter and sets `count` back to 0.
   */
  readonly applied = { count: 0, param: new Int16Array(PARAM_COUNT), value: new Float64Array(PARAM_COUNT) };

  // --- mixer ---------------------------------------------------------------------------------
  private readonly devBuf: Float32Array[];
  private readonly dryL = new Float32Array(BLOCK);
  private readonly dryR = new Float32Array(BLOCK);
  private readonly sendBuf = new Float32Array(BLOCK);
  private readonly revBuf = new Float32Array(BLOCK);
  private readonly mixL = new Float32Array(BLOCK);
  private readonly mixR = new Float32Array(BLOCK);
  private readonly gCur = new Float64Array(DEVICE_COUNT);
  private readonly gTgt = new Float64Array(DEVICE_COUNT);
  private readonly plCur = new Float64Array(DEVICE_COUNT);
  private readonly plTgt = new Float64Array(DEVICE_COUNT);
  private readonly prCur = new Float64Array(DEVICE_COUNT);
  private readonly prTgt = new Float64Array(DEVICE_COUNT);
  private readonly sCur = new Float64Array(DEVICE_COUNT);
  private readonly sTgt = new Float64Array(DEVICE_COUNT);
  private readonly rsCur = new Float64Array(DEVICE_COUNT);
  private readonly rsTgt = new Float64Array(DEVICE_COUNT);
  /** Duck depth per device (duckDepthFor of its knob), smoothed like the gains. */
  /** Each channel's Duck knob, and the ducker's Amount that scales all of them. */
  private readonly dkKnob = new Float64Array(DEVICE_COUNT);
  private duckAmount = 1;
  private readonly dkCur = new Float64Array(DEVICE_COUNT);
  private readonly dkTgt = new Float64Array(DEVICE_COUNT);
  /** The duck envelope every ducked channel follows, and its values for the range being rendered. */
  private readonly ducker: Ducker;
  /** What sets the envelope off: DUCK_ON_BEAT, or 1 + the index of the kit whose bass drum does. */
  private duckSource = DUCK_ON_BEAT;
  private readonly duckBuf = new Float32Array(BLOCK);
  private mCur = 0;
  private mTgt = 0;
  private readonly smooth: number;
  private readonly distSlots: InsertSlot[];
  private readonly pcfSlot: InsertSlot;
  private readonly compSlot: InsertSlot;
  private lastDelaySeconds = -1;

  // --- meters --------------------------------------------------------------------------------
  private readonly devPeak = new Float32Array(DEVICE_COUNT);
  private masterPeakL = 0;
  private masterPeakR = 0;
  private meterReady = false;
  private readonly meterPeriod: number;
  private meterCountdown: number;

  constructor(sampleRate: number, dsp: DspFactory = realDsp) {
    if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new Error(`bad sample rate ${sampleRate}`);
    this.sampleRate = sampleRate;
    this.basses = [dsp.bass(sampleRate), dsp.bass(sampleRate)];
    this.kits = [dsp.kitA(sampleRate), dsp.kitB(sampleRate)];
    this.chord = dsp.chord(sampleRate);
    this.dists = DEVICE_IDS.map(() => dsp.distortion(sampleRate));
    this.delay = dsp.delay(sampleRate);
    this.reverb = dsp.reverb(sampleRate);
    this.comp = dsp.compressor(sampleRate);
    this.pcf = dsp.patternFilter(sampleRate);
    this.limiter = dsp.limiter(sampleRate);

    this.routes = buildParamRoutes();
    this.clock = new StepClock(sampleRate, this.tempo);
    this.devBuf = DEVICE_IDS.map(() => new Float32Array(BLOCK));
    this.smooth = smoothCoef(GAIN_SMOOTH_SECONDS, sampleRate);
    this.ducker = new Ducker(sampleRate);
    this.queueLead = Math.max(1, Math.round(QUEUE_LEAD_SECONDS * sampleRate));
    const ramp = Math.max(1, Math.round(INSERT_RAMP_SECONDS * sampleRate));
    this.distSlots = DEVICE_IDS.map(() => new InsertSlot(ramp));
    this.pcfSlot = new InsertSlot(ramp);
    this.compSlot = new InsertSlot(ramp);
    this.meterPeriod = Math.max(1, Math.round(sampleRate / METER_RATE));
    this.meterCountdown = this.meterPeriod;

    this.loadSong(createEmptySong());
    this.settle();
  }

  // =========================================================================================
  // Setters (mirror the Engine interface). Never throw on bad input: clamp or ignore.
  // =========================================================================================

  /** Replace all song state. Keeps transport (playing, position) and mode. */
  loadSong(song: Song): void {
    this.trimmed = 0;
    this.latched.fill(0);
    this.stopGlides(false);
    const s = (song ?? {}) as Partial<Song>;
    const patterns = (s.patterns ?? {}) as unknown as Record<string, unknown>;
    for (let t = 0; t < TRACK_COUNT; t++) {
      const list = patterns[trackId(t)];
      const arr = Array.isArray(list) ? list : [];
      for (let i = 0; i < PATTERN_COUNT; i++) this.song.setPattern(t, i, arr[i]);
    }
    const sel = (s.selected ?? {}) as Record<string, unknown>;
    for (let t = 0; t < TRACK_COUNT; t++) this.song.setSelected(t, clampInt(sel[trackId(t)], 0, PATTERN_COUNT - 1, 0));
    this.song.setArrangement(s.arrangement);
    this.song.setAutomation(s.automation);
    this.song.setTempoMap(s.tempoMap);
    this.setTempo(typeof s.tempo === 'number' ? s.tempo : 120);
    this.setShuffle(typeof s.shuffle === 'number' ? s.shuffle : 0);
    this.qSet.fill(0);
    this.qCount = 0;
    const params = (s.params ?? {}) as Record<string, unknown>;
    for (let i = 0; i < PARAM_COUNT; i++) {
      const v = params[PARAM_IDS[i]];
      this.applyParam(i, clampParamIndex(i, typeof v === 'number' ? v : PARAMS[i].def));
    }
    if (this.playing) {
      if (this.mode === MODE_SONG) this.repositionAutomation();
    } else {
      this.refreshIdleActive();
    }
  }

  /**
   * Set a param by id or dense index. Out-of-range values are clamped, unknown ids ignored.
   * A queued change of the same param is dropped.
   */
  setParam(id: ParamId | number, value: number): void {
    const i = resolveParam(id);
    if (i < 0 || typeof value !== 'number') return;
    this.dropQueued(i);
    this.applyParam(i, clampParamIndex(i, value));
  }

  /**
   * Like setParam, and the param stays where it is put: automation passes it by until
   * releaseLatches(), stop() or loadSong(). For playing a control by hand over its automation.
   */
  latchParam(id: ParamId | number, value: number): void {
    const i = resolveParam(id);
    if (i < 0 || typeof value !== 'number') return;
    this.latched[i] = 1;
    this.endGlide(i);
    this.setParam(i, value);
  }

  /** Hand every latched param back to its automation, from its next point on; the tempo glides back. */
  releaseLatches(): void {
    this.latched.fill(0);
    if (this.tempoHand === this.tempoHand) {
      this.tempoHand = NaN;
      if (this.playing) this.startTempoGlide();
    }
  }

  /** Live: sections loop or play once (see Engine.setLive). Off: knobs still gliding arrive at once. */
  setLive(on: boolean): void {
    this.live = on === true;
    if (!this.live) {
      this.advance = false;
      this.skip = false;
      this.stopGlides(true);
    }
  }

  setHold(on: boolean): void {
    this.hold = on === true;
  }

  setAdvance(on: boolean): void {
    this.advance = on === true;
  }

  skipSection(): void {
    this.skip = true;
  }

  /**
   * The first `bars` bars of the arrangement have been cut off: song mode goes on from the same
   * place, `bars` earlier in song time. Sent together with the shortened song (atomically), first.
   */
  shiftBack(bars: number): void {
    if (!Number.isInteger(bars) || bars < 1) return;
    this.trimmed += bars;
    if (this.mode !== MODE_SONG) return;
    const n = bars * MAX_STEPS;
    this.step = Math.max(0, this.step - n);
    this.nextSongStep = Math.max(0, this.nextSongStep - n);
  }

  /**
   * Like setParam, but while playing the change waits until the track the param belongs to
   * starts its pattern over or gets another pattern (params of no track wait for the next bar).
   * It is applied QUEUE_LEAD_SECONDS before that step. When stopped it is applied at once, and
   * stopping applies everything that still waits. Each applied change is reported in `applied`.
   */
  queueParam(id: ParamId | number, value: number): void {
    const i = resolveParam(id);
    if (i < 0 || typeof value !== 'number') return;
    const v = clampParamIndex(i, value);
    if (!this.playing) {
      this.dropQueued(i);
      this.applyQueued(i, v);
      return;
    }
    if (!this.qSet[i]) {
      this.qSet[i] = 1;
      this.qCount++;
    }
    this.qVal[i] = v;
  }

  setTempo(bpm: number): void {
    if (typeof bpm !== 'number' || !Number.isFinite(bpm)) return;
    const t = bpm < MIN_TEMPO ? MIN_TEMPO : bpm > MAX_TEMPO ? MAX_TEMPO : bpm;
    this.baseTempo = t;
    // In song mode the tempo track and the player's hand decide, at the next step.
    if (this.playing && this.mode === MODE_SONG && (this.song.tempoCount > 0 || this.tempoHand === this.tempoHand)) return;
    this.applyTempo(t);
  }

  setTempoMap(points: TempoPoint[]): void {
    this.song.setTempoMap(points);
  }

  /**
   * Live: the player sets the tempo. Playing in song mode it glides there over GLIDE_STEPS and
   * stays, whatever the tempo track says, until released (see LATCHED PARAMS in Engine).
   */
  latchTempo(bpm: number): void {
    if (typeof bpm !== 'number' || !Number.isFinite(bpm)) return;
    const t = bpm < MIN_TEMPO ? MIN_TEMPO : bpm > MAX_TEMPO ? MAX_TEMPO : bpm;
    if (!this.playing || this.mode !== MODE_SONG) {
      this.applyTempo(t);
      return;
    }
    this.tempoHand = t;
    this.startTempoGlide();
  }

  private applyTempo(t: number): void {
    if (t === this.tempo) return;
    this.tempo = t;
    this.clock.setTempo(t, this.now, this.playing);
    this.updateDelayTime();
  }

  private startTempoGlide(): void {
    this.tempoGlideFrom = this.tempo;
    this.tempoGlideDone = 0;
  }

  /** Song mode, after step `s` fired: the tempo up to the next step. */
  private stepTempo(s: number): void {
    const hand = this.tempoHand;
    const target = hand === hand ? hand : this.song.tempoCount > 0 ? this.song.tempoAt(s, this.baseTempo) : this.baseTempo;
    if (this.tempoGlideDone < 0) {
      this.applyTempo(target);
      return;
    }
    const n = ++this.tempoGlideDone;
    if (n >= GLIDE_STEPS) {
      this.tempoGlideDone = -1;
      this.applyTempo(target);
    } else {
      this.applyTempo(this.tempoGlideFrom + ((target - this.tempoGlideFrom) * n) / GLIDE_STEPS);
    }
  }

  setShuffle(amount: number): void {
    if (typeof amount !== 'number' || !Number.isFinite(amount)) return;
    this.shuffle = amount < 0 ? 0 : amount > 1 ? 1 : amount;
    this.clock.shuffle = this.shuffle;
  }

  setPattern(track: TrackId | number, index: number, pattern: AnyPattern): void {
    this.song.setPattern(trackIndex(track), index, pattern);
  }

  /** Pattern mode selection. Stored in song mode too (it is what pattern mode will play). */
  selectPattern(track: TrackId | number, index: number): void {
    const t = trackIndex(track);
    if (t < 0) return;
    this.song.setSelected(t, clampInt(index, 0, PATTERN_COUNT - 1, 0));
    if (!this.playing && this.mode === MODE_PATTERN) this.active[t] = this.song.selected[t];
  }

  /** Switching mode while playing stops playback (a position message reports it). */
  setMode(mode: PlayMode | number): void {
    const m = mode === 'song' || mode === MODE_SONG ? MODE_SONG : mode === 'pattern' || mode === MODE_PATTERN ? MODE_PATTERN : -1;
    if (m < 0 || m === this.mode) return;
    const wasPlaying = this.playing;
    if (wasPlaying) this.halt();
    this.mode = m;
    this.refreshIdleActive();
    if (wasPlaying) this.emitPosition();
  }

  setArrangement(arrangement: Arrangement): void {
    this.song.setArrangement(arrangement);
    if (!this.playing) this.refreshIdleActive();
  }

  setAutomation(events: AutomationEvent[]): void {
    this.song.setAutomation(events);
    if (this.playing && this.mode === MODE_SONG) this.repositionAutomation();
    else this.autoCursor = 0;
  }

  /** Start (or restart) playback at the current frame. */
  play(fromBar = 0): void {
    this.closeGates();
    this.playing = true;
    this.firstStep = true;
    this.clock.start(this.now);
    this.lastClockStep = 0;
    if (this.mode === MODE_SONG) {
      const bar = clampInt(fromBar, 0, this.song.arrLength - 1, 0);
      this.nextSongStep = bar * MAX_STEPS;
      this.step = this.nextSongStep;
      this.chase(this.nextSongStep);
    } else {
      this.step = 0;
      this.applyTempo(this.baseTempo);
    }
  }

  /** Stop the clock and close the bass and chord gates; DSP units keep ringing. Always reports a position. */
  stop(): void {
    this.halt();
    this.emitPosition();
  }

  triggerDrum(device: 'drumA' | 'drumB' | number, voiceIndex: number, accent: boolean): void {
    const k = typeof device === 'number' ? device : (DRUM_IDS as readonly string[]).indexOf(device);
    if (k !== 0 && k !== 1) return;
    if (!Number.isInteger(voiceIndex) || voiceIndex < 0 || voiceIndex >= KIT_VOICE_COUNT[k]) return;
    this.kits[k].trigger(voiceIndex, accent === true);
    // A bass drum played by hand ducks like one from the pattern.
    if (voiceIndex === BD_VOICE[k] && this.duckSource === k + 1) this.ducker.trigger(4 * this.clock.stepSamples);
  }

  /** Play a note about one step long on a bass voice, independent of the transport. */
  auditionBass(device: 'bass1' | 'bass2' | number, midiNote: number, accent: boolean): void {
    const b = typeof device === 'number' ? device : (BASS_IDS as readonly string[]).indexOf(device);
    if (b !== 0 && b !== 1) return;
    const note = clampInt(midiNote, 0, 127, -1);
    if (note < 0) return;
    this.basses[b].noteOn(note, accent === true, false);
    this.auditionOffAt[b] = this.now + Math.max(1, Math.round(this.clock.stepSamples));
  }

  /** Play a chord a couple of steps long on the chord synth, independent of the transport. */
  auditionChord(midiRoot: number, chordType: number, accent: boolean): void {
    const root = clampInt(midiRoot, 0, 127, -1);
    const type = clampInt(chordType, 0, CHORD_COUNT - 1, -1);
    if (root < 0 || type < 0) return;
    this.chord.noteOn(this.chordBuf, chordNotes(root, type, this.chordBuf), accent === true, false);
    this.auditionOffAt[G_CHORD] = this.now + Math.max(1, Math.round(CHORD_AUDITION_STEPS * this.clock.stepSamples));
  }

  /** Snap all smoothers and insert crossfades to their targets (fresh renders start settled). */
  settle(): void {
    for (let d = 0; d < DEVICE_COUNT; d++) {
      this.gCur[d] = this.gTgt[d];
      this.plCur[d] = this.plTgt[d];
      this.prCur[d] = this.prTgt[d];
      this.sCur[d] = this.sTgt[d];
      this.rsCur[d] = this.rsTgt[d];
      this.dkCur[d] = this.dkTgt[d];
      if (this.distSlots[d].settle()) this.dists[d].reset();
    }
    this.mCur = this.mTgt;
    if (this.pcfSlot.settle()) this.pcf.reset();
    if (this.compSlot.settle()) this.comp.reset();
  }

  /** Meter levels since the last call, or null if no report is due yet. */
  takeMeters(): Float32Array | null {
    if (!this.meterReady) return null;
    this.meterReady = false;
    return this.meterLevels;
  }

  get bar(): number {
    return Math.floor(this.step / MAX_STEPS);
  }

  get stepSamples(): number {
    return this.clock.stepSamples;
  }

  // =========================================================================================
  // Rendering
  // =========================================================================================

  process(outL: Float32Array, outR: Float32Array, frames: number): void {
    let total = frames | 0;
    if (total > outL.length) total = outL.length;
    if (total > outR.length) total = outR.length;
    let off = 0;
    while (off < total) {
      const n = total - off < BLOCK ? total - off : BLOCK;
      this.renderBlock(n);
      const L = this.mixL;
      const R = this.mixR;
      for (let j = 0; j < n; j++) {
        outL[off + j] = L[j];
        outR[off + j] = R[j];
      }
      off += n;
    }
  }

  private renderBlock(n: number): void {
    const start = this.now;
    let i = 0;
    while (i < n) {
      this.now = start + i;
      this.runEvents();
      let end = this.nextEventFrame() - start;
      if (end > n) end = n;
      if (end <= i) end = i + 1; // always make progress
      this.renderRange(i, end);
      i = end;
    }
    this.now = start + n;

    this.meterCountdown -= n;
    if (this.meterCountdown <= 0) {
      this.meterCountdown += this.meterPeriod;
      const m = this.meterLevels;
      const merge = this.meterReady; // previous report not taken yet: keep its peaks too
      for (let d = 0; d < DEVICE_COUNT; d++) {
        const p = this.devPeak[d];
        m[d] = merge && m[d] > p ? m[d] : p;
        this.devPeak[d] = 0;
      }
      m[DEVICE_COUNT] = merge && m[DEVICE_COUNT] > this.masterPeakL ? m[DEVICE_COUNT] : this.masterPeakL;
      m[DEVICE_COUNT + 1] = merge && m[DEVICE_COUNT + 1] > this.masterPeakR ? m[DEVICE_COUNT + 1] : this.masterPeakR;
      this.masterPeakL = 0;
      this.masterPeakR = 0;
      this.meterReady = true;
    }
  }

  /** Handle everything due at `this.now`. Loops because one event can make another due. */
  private runEvents(): void {
    const now = this.now;
    for (let guard = 0; guard < 8; guard++) {
      let any = false;
      for (let g = 0; g < GATED; g++) {
        if (this.gateOffAt[g] <= now) {
          this.gateOffAt[g] = Infinity;
          this.gateOpen[g] = 0;
          this.gateOff(g);
          any = true;
        }
        if (this.auditionOffAt[g] <= now) {
          this.auditionOffAt[g] = Infinity;
          this.gateOff(g);
          any = true;
        }
      }
      if (this.playing && this.mode === MODE_SONG && this.runIntraStepAutomation(now)) any = true;
      if (this.playing && this.qCount > 0 && this.clock.nextFireFrame(now) - this.queueLead <= now && this.runQueued(false)) any = true;
      if (this.playing && this.clock.nextFireFrame(now) <= now) {
        this.fireStep();
        any = true;
      }
      // Insert switches last, so a target change made by automation at this frame applies now.
      for (let d = 0; d < DEVICE_COUNT; d++) if (this.distSlots[d].transition()) this.dists[d].reset();
      if (this.pcfSlot.transition()) this.pcf.reset();
      if (this.compSlot.transition()) this.comp.reset();
      if (!any) break;
    }
  }

  /** Earliest future event frame (Infinity if none). */
  private nextEventFrame(): number {
    const now = this.now;
    let next = Infinity;
    if (this.playing) next = this.clock.nextFireFrame(now);
    for (let g = 0; g < GATED; g++) {
      if (this.gateOffAt[g] < next) next = this.gateOffAt[g];
      if (this.auditionOffAt[g] < next) next = this.auditionOffAt[g];
    }
    if (this.playing && this.mode === MODE_SONG) {
      const f = this.intraStepAutomationFrame();
      if (f < next) next = f;
    }
    if (this.playing && this.qCount > 0) {
      // Not when the lead point has passed: runEvents has then applied all that was due.
      const f = this.clock.nextFireFrame(now) - this.queueLead;
      if (f > now && f < next && this.queuedDueNextStep()) next = f;
    }
    for (let d = 0; d < DEVICE_COUNT; d++) {
      const f = now + this.distSlots[d].framesToSwitch();
      if (f < next) next = f;
    }
    let f = now + this.pcfSlot.framesToSwitch();
    if (f < next) next = f;
    f = now + this.compSlot.framesToSwitch();
    if (f < next) next = f;
    return next;
  }

  private renderRange(a: number, b: number): void {
    this.mixL.fill(0, a, b);
    this.mixR.fill(0, a, b);
    this.sendBuf.fill(0, a, b);
    this.revBuf.fill(0, a, b);
    // The beat envelope moves on whether or not a channel listens to it.
    let ducking = false;
    for (let d = 0; d < DEVICE_COUNT; d++) if (this.dkCur[d] !== 0 || this.dkTgt[d] !== 0) ducking = true;
    const ducked = ducking ? this.ducker.render(this.duckBuf, a, b) : (this.ducker.skip(b - a), false);
    for (let d = 0; d < DEVICE_COUNT; d++) {
      const buf = this.devBuf[d];
      if (d < 2) this.basses[d].process(buf, a, b);
      else if (d < D_CHORD) this.kits[d - 2].process(buf, a, b);
      else this.chord.process(buf, a, b);
      this.insertMono(this.dists[d], this.distSlots[d], buf, a, b);
      if (this.pcfSlot.cur === d) this.insertMono(this.pcf, this.pcfSlot, buf, a, b);
      if (this.compSlot.cur === d) this.insertMono(this.comp, this.compSlot, buf, a, b);
      if (this.dkCur[d] !== 0 || this.dkTgt[d] !== 0) this.duck(d, buf, a, b, ducked);
      this.mixChannel(d, buf, a, b);
    }
    this.delay.process(this.sendBuf, this.mixL, this.mixR, a, b);
    this.reverb.process(this.revBuf, this.mixL, this.mixR, a, b);
    if (this.compSlot.cur === MASTER_TARGET) this.insertStereo(a, b);

    const L = this.mixL;
    const R = this.mixR;
    let mg = this.mCur;
    const mt = this.mTgt;
    const c = this.smooth;
    for (let j = a; j < b; j++) {
      if (mg !== mt) {
        mg += (mt - mg) * c;
        if (mt - mg < 1e-6 && mg - mt < 1e-6) mg = mt;
      }
      let l = L[j] * mg;
      let r = R[j] * mg;
      if (l - l !== 0) l = 0; // NaN / Inf guard: never let garbage reach the limiter
      if (r - r !== 0) r = 0;
      L[j] = l;
      R[j] = r;
    }
    this.mCur = mg;
    this.limiter.processStereo(L, R, a, b);
    let pl = this.masterPeakL;
    let pr = this.masterPeakR;
    for (let j = a; j < b; j++) {
      let l = L[j];
      let r = R[j];
      if (l - l !== 0) L[j] = l = 0;
      if (r - r !== 0) R[j] = r = 0;
      if (l < 0) l = -l;
      if (r < 0) r = -r;
      if (l > pl) pl = l;
      if (r > pr) pr = r;
    }
    this.masterPeakL = pl;
    this.masterPeakR = pr;
  }

  /** Run a mono insert effect in place, crossfading while its slot ramps. */
  private insertMono(
    unit: { process(buf: Float32Array, from: number, to: number): void },
    slot: InsertSlot,
    buf: Float32Array,
    a: number,
    b: number,
  ): void {
    if (slot.cur < 0) return;
    if (slot.steady()) {
      unit.process(buf, a, b);
      return;
    }
    const dry = this.dryL;
    for (let j = a; j < b; j++) dry[j] = buf[j];
    unit.process(buf, a, b);
    let pos = slot.pos;
    const len = slot.len;
    const inv = slot.invLen;
    const up = slot.cur === slot.want;
    for (let j = a; j < b; j++) {
      const d = dry[j];
      buf[j] = d + pos * inv * (buf[j] - d);
      if (up) {
        if (pos < len) pos++;
      } else if (pos > 0) pos--;
    }
    slot.pos = pos;
  }

  /** The compressor on the master bus (stereo, linked), crossfading while its slot ramps. */
  private insertStereo(a: number, b: number): void {
    const slot = this.compSlot;
    const L = this.mixL;
    const R = this.mixR;
    if (slot.steady()) {
      this.comp.processStereo(L, R, a, b);
      return;
    }
    const dl = this.dryL;
    const dr = this.dryR;
    for (let j = a; j < b; j++) {
      dl[j] = L[j];
      dr[j] = R[j];
    }
    this.comp.processStereo(L, R, a, b);
    let pos = slot.pos;
    const len = slot.len;
    const inv = slot.invLen;
    const up = slot.cur === slot.want;
    for (let j = a; j < b; j++) {
      const m = pos * inv;
      L[j] = dl[j] + m * (L[j] - dl[j]);
      R[j] = dr[j] + m * (R[j] - dr[j]);
      if (up) {
        if (pos < len) pos++;
      } else if (pos > 0) pos--;
    }
    slot.pos = pos;
  }

  /**
   * The beat duck of one device, in place: gain 1 - depth * envelope. It comes before the fader, so
   * the sends duck with the channel while the tails of the effects ring on. `moving` = the
   * envelope is not all zeros in this range.
   */
  private duck(d: number, buf: Float32Array, a: number, b: number, moving: boolean): void {
    const env = this.duckBuf;
    let k = this.dkCur[d];
    const t = this.dkTgt[d];
    if (k === t) {
      if (moving) for (let j = a; j < b; j++) buf[j] *= 1 - k * env[j];
      return;
    }
    const c = this.smooth;
    for (let j = a; j < b; j++) {
      k += (t - k) * c;
      if (t - k < 1e-6 && k - t < 1e-6) k = t;
      buf[j] *= 1 - k * env[j];
    }
    this.dkCur[d] = k;
  }

  /** Fader, pan and sends of one device into the master, delay-send and reverb-send buses. */
  private mixChannel(d: number, buf: Float32Array, a: number, b: number): void {
    const L = this.mixL;
    const R = this.mixR;
    const S = this.sendBuf;
    const RS = this.revBuf;
    let g = this.gCur[d];
    let pl = this.plCur[d];
    let pr = this.prCur[d];
    let s = this.sCur[d];
    let rs = this.rsCur[d];
    const tg = this.gTgt[d];
    const tpl = this.plTgt[d];
    const tpr = this.prTgt[d];
    const ts = this.sTgt[d];
    const trs = this.rsTgt[d];
    let peak = this.devPeak[d];
    if (g === tg && pl === tpl && pr === tpr && s === ts && rs === trs) {
      for (let j = a; j < b; j++) {
        let x = buf[j] * g;
        if (x - x !== 0) x = 0;
        L[j] += x * pl;
        R[j] += x * pr;
        S[j] += x * s;
        RS[j] += x * rs;
        const ax = x < 0 ? -x : x;
        if (ax > peak) peak = ax;
      }
    } else {
      const c = this.smooth;
      for (let j = a; j < b; j++) {
        g += (tg - g) * c;
        if (tg - g < 1e-6 && g - tg < 1e-6) g = tg;
        pl += (tpl - pl) * c;
        if (tpl - pl < 1e-6 && pl - tpl < 1e-6) pl = tpl;
        pr += (tpr - pr) * c;
        if (tpr - pr < 1e-6 && pr - tpr < 1e-6) pr = tpr;
        s += (ts - s) * c;
        if (ts - s < 1e-6 && s - ts < 1e-6) s = ts;
        rs += (trs - rs) * c;
        if (trs - rs < 1e-6 && rs - trs < 1e-6) rs = trs;
        let x = buf[j] * g;
        if (x - x !== 0) x = 0;
        L[j] += x * pl;
        R[j] += x * pr;
        S[j] += x * s;
        RS[j] += x * rs;
        const ax = x < 0 ? -x : x;
        if (ax > peak) peak = ax;
      }
      this.gCur[d] = g;
      this.plCur[d] = pl;
      this.prCur[d] = pr;
      this.sCur[d] = s;
      this.rsCur[d] = rs;
    }
    this.devPeak[d] = peak;
  }

  // =========================================================================================
  // Sequencer
  // =========================================================================================

  private fireStep(): void {
    const song = this.song;
    const clockStep = this.clock.next;
    let s: number;
    let posInBar: number;
    if (this.mode === MODE_SONG) {
      s = this.songTarget(this.nextSongStep);
      if (!this.firstStep) {
        if (this.live) {
          const from = song.sectionOf(this.step >> 4);
          const to = song.sectionOf(s >> 4);
          if (s !== this.nextSongStep || to !== from) this.enterSection(s, to !== from);
        } else if (s !== this.nextSongStep) this.chase(s);
      }
      if (s < 0 || s >= song.arrLength * MAX_STEPS) {
        this.endOfSong();
        return;
      }
      this.applyAutomationUpTo(s);
      if (this.glideCount > 0) this.stepGlides();
      const bar = s >> 4;
      for (let t = 0; t < TRACK_COUNT; t++) this.active[t] = song.arrAt(t, bar);
      posInBar = s & 15;
    } else {
      s = clockStep;
      if (s % MAX_STEPS === 0) for (let t = 0; t < TRACK_COUNT; t++) this.active[t] = song.selected[t];
      posInBar = -1;
    }
    this.step = s;
    this.lastClockStep = clockStep;
    this.clock.advance();
    if (this.mode === MODE_SONG) this.stepTempo(s);
    this.nextSongStep = s + 1;
    this.firstStep = false;

    const now = this.now;
    // Bass voices.
    for (let b = 0; b < 2; b++) {
      if (this.gateOffAt[b] !== Infinity) {
        // A gate-off still pending (only possible after a sudden tempo jump): close it now.
        this.gateOffAt[b] = Infinity;
        this.gateOpen[b] = 0;
        this.basses[b].noteOff();
      }
      const p = this.active[b];
      let flags = 0;
      let note = 0;
      if (p >= 0) {
        const i = this.patternStep(b, p, s, posInBar);
        const idx = (b * PATTERN_COUNT + p) * MAX_STEPS + i;
        flags = song.bassFlags[idx];
        note = song.bassNote[idx];
      }
      if (flags & BASS_GATE) {
        const tie = this.prevSlide[b] === 1;
        this.auditionOffAt[b] = Infinity;
        this.basses[b].noteOn(note, (flags & BASS_ACCENT) !== 0, tie);
        this.gateOpen[b] = 1;
        if (flags & BASS_SLIDE) {
          this.prevSlide[b] = 1;
        } else {
          this.prevSlide[b] = 0;
          this.gateOffAt[b] = now + Math.max(1, Math.round(this.clock.stepSamples / 2));
        }
      } else {
        if (this.gateOpen[b]) {
          this.gateOpen[b] = 0;
          this.basses[b].noteOff();
        }
        this.prevSlide[b] = 0;
      }
    }
    // Chord synth: the bass rules, with a chord for the note and tie for slide.
    {
      if (this.gateOffAt[G_CHORD] !== Infinity) {
        this.gateOffAt[G_CHORD] = Infinity;
        this.gateOpen[G_CHORD] = 0;
        this.chord.noteOff();
      }
      const p = this.active[T_CHORD];
      let flags = 0;
      let idx = 0;
      if (p >= 0) {
        idx = p * MAX_STEPS + this.patternStep(T_CHORD, p, s, posInBar);
        flags = song.chordFlags[idx];
      }
      if (flags & CHORD_GATE) {
        const tie = this.prevSlide[G_CHORD] === 1;
        this.auditionOffAt[G_CHORD] = Infinity;
        const count = chordNotes(song.chordRoot[idx], song.chordType[idx], this.chordBuf);
        this.chord.noteOn(this.chordBuf, count, (flags & CHORD_ACCENT) !== 0, tie);
        this.gateOpen[G_CHORD] = 1;
        if (flags & CHORD_TIE) {
          this.prevSlide[G_CHORD] = 1;
        } else {
          this.prevSlide[G_CHORD] = 0;
          this.gateOffAt[G_CHORD] = now + Math.max(1, Math.round(this.clock.stepSamples / 2));
        }
      } else {
        if (this.gateOpen[G_CHORD]) {
          this.gateOpen[G_CHORD] = 0;
          this.chord.noteOff();
        }
        this.prevSlide[G_CHORD] = 0;
      }
    }
    // Drum kits.
    for (let k = 0; k < 2; k++) {
      const t = 2 + k;
      const p = this.active[t];
      if (p < 0) continue;
      const i = this.patternStep(t, p, s, posInBar);
      const voices = KIT_VOICE_COUNT[k];
      const hits = song.drumHits[k];
      const base = p * voices * MAX_STEPS + i;
      for (let v = 0; v < voices; v++) {
        const h = hits[base + v * MAX_STEPS];
        if (h !== 0) this.kits[k].trigger(v, h === 2);
      }
      // The duck, when it follows this kit's bass drum: on every hit of it, soft or accented,
      // and whether or not the kit is heard (a muted kit still pumps the others).
      if (this.duckSource === k + 1 && hits[base + BD_VOICE[k] * MAX_STEPS] !== 0) this.ducker.trigger(4 * this.clock.stepSamples);
    }
    // The duck, when it follows the beat: every fourth step, whatever the patterns' lengths.
    if (this.duckSource === DUCK_ON_BEAT && (s & 3) === 0) this.ducker.trigger(4 * this.clock.stepSamples);
    // Pattern filter envelope (fires whether or not the filter is in the signal path).
    const pp = this.active[T_PCF];
    if (pp >= 0 && song.pcfSteps[pp * MAX_STEPS + this.patternStep(T_PCF, pp, s, posInBar)] !== 0) this.pcf.trigger();

    this.emitPosition();
  }

  /** Pattern step to play: pattern mode globalStep % length, song mode stepInBar % length. */
  private patternStep(track: number, pattern: number, s: number, posInBar: number): number {
    const len = this.song.length(track, pattern);
    return (posInBar < 0 ? s : posInBar) % len;
  }

  private endOfSong(): void {
    this.halt();
    this.emitPosition();
  }

  /** Stop the transport without reporting. */
  private halt(): void {
    this.playing = false;
    this.latched.fill(0);
    this.tempoHand = NaN;
    this.tempoGlideDone = -1;
    this.applyTempo(this.baseTempo);
    this.advance = false;
    this.skip = false;
    this.stopGlides(false);
    this.closeGates();
    if (this.mode === MODE_PATTERN) for (let t = 0; t < TRACK_COUNT; t++) this.active[t] = this.song.selected[t];
    if (this.qCount > 0) this.runQueued(true);
  }

  private closeGates(): void {
    for (let g = 0; g < GATED; g++) {
      if (this.gateOpen[g] || this.gateOffAt[g] !== Infinity) this.gateOff(g);
      this.gateOpen[g] = 0;
      this.gateOffAt[g] = Infinity;
      this.prevSlide[g] = 0;
    }
  }

  /** Gate off on a gated instrument: a bass, or the chord synth. */
  private gateOff(g: number): void {
    if (g === G_CHORD) this.chord.noteOff();
    else this.basses[g].noteOff();
  }

  private refreshIdleActive(): void {
    if (this.mode === MODE_PATTERN) {
      for (let t = 0; t < TRACK_COUNT; t++) this.active[t] = this.song.selected[t];
    } else {
      const bar = this.bar;
      for (let t = 0; t < TRACK_COUNT; t++) this.active[t] = this.song.arrAt(t, bar);
    }
  }

  private emitPosition(): void {
    const slot = this.positions.push();
    slot.frame = this.now;
    slot.playing = this.playing;
    slot.mode = this.mode;
    slot.step = this.step;
    slot.tempo = this.tempo;
    slot.trimmed = this.trimmed;
    for (let t = 0; t < TRACK_COUNT; t++) slot.active[t] = this.active[t];
  }

  // =========================================================================================
  // Queued params
  // =========================================================================================

  /**
   * Whether the step that fires next starts `track`'s pattern over or gives the track another
   * pattern (track < 0: whether it starts a bar). Mirrors what fireStep will decide.
   */
  private nextStepStartsPattern(track: number): boolean {
    const song = this.song;
    if (this.mode === MODE_SONG) {
      const s = this.songTarget(this.nextSongStep);
      // The end of the song ends every pattern (playback stops there).
      if (s < 0 || s >= song.arrLength * MAX_STEPS) return true;
      const pos = s & 15;
      if (pos === 0 || track < 0) return pos === 0; // every bar starts its patterns from the top
      const p = song.arrAt(track, s >> 4);
      return p >= 0 && pos % song.length(track, p) === 0;
    }
    const s = this.clock.next;
    const bar = s % MAX_STEPS === 0;
    if (track < 0) return bar;
    const p = bar ? song.selected[track] : this.active[track];
    if (p !== this.active[track]) return true;
    return p < 0 ? bar : s % song.length(track, p) === 0;
  }

  private queuedDueNextStep(): boolean {
    const track = this.routes.track;
    for (let i = 0; i < PARAM_COUNT; i++) if (this.qSet[i] && this.nextStepStartsPattern(track[i])) return true;
    return false;
  }

  /** Apply the waiting changes that are due at the step that fires next, or all of them. */
  private runQueued(all: boolean): boolean {
    const track = this.routes.track;
    let any = false;
    for (let i = 0; i < PARAM_COUNT && this.qCount > 0; i++) {
      if (!this.qSet[i] || !(all || this.nextStepStartsPattern(track[i]))) continue;
      this.qSet[i] = 0;
      this.qCount--;
      this.applyQueued(i, this.qVal[i]);
      any = true;
    }
    return any;
  }

  private applyQueued(i: number, v: number): void {
    this.applyParam(i, v);
    const a = this.applied;
    if (a.count >= a.param.length) return; // nobody is reading: the value itself is still applied
    a.param[a.count] = i;
    a.value[a.count] = v;
    a.count++;
  }

  private dropQueued(i: number): void {
    if (!this.qSet[i]) return;
    this.qSet[i] = 0;
    this.qCount--;
  }

  // =========================================================================================
  // Automation (song mode only)
  // =========================================================================================

  /** Set every automated param to its last value at or before `time`; move the cursor past it. */
  private chase(time: number): void {
    this.chaseValues(time);
    for (let p = 0; p < PARAM_COUNT; p++) if (this.chaseSet[p]) this.automate(p, this.chaseVal[p]);
  }

  /** Every automated param's value at `time` into chaseVal/chaseSet; the cursor moves past it. */
  private chaseValues(time: number): void {
    const song = this.song;
    const n = song.autoCount;
    const T = song.autoT;
    const P = song.autoP;
    const V = song.autoV;
    this.chaseSet.fill(0);
    let i = 0;
    for (; i < n && T[i] <= time + T_EPS; i++) {
      this.chaseVal[P[i]] = V[i];
      this.chaseSet[P[i]] = 1;
    }
    this.autoCursor = i;
  }

  /** An automation value for `p`: passed by when latched, the glide's destination while gliding. */
  private automate(p: number, v: number): void {
    if (this.latched[p]) return;
    if (this.glideOn[p]) this.glideTo[p] = v;
    else this.applyParam(p, v);
  }

  private applyAutomationUpTo(time: number): void {
    const song = this.song;
    const n = song.autoCount;
    let i = this.autoCursor;
    while (i < n && song.autoT[i] <= time + T_EPS) {
      this.automate(song.autoP[i], song.autoV[i]);
      i++;
    }
    this.autoCursor = i;
  }

  // =========================================================================================
  // Live sections
  // =========================================================================================

  /**
   * Song mode: the step playback goes to when `s` is next in line. Normally `s` itself; at the
   * end of the loop region the loop's start. Live: at the end of the current section its start
   * again when nothing comes after it, or when it loops and is held; and at a bar line, the next
   * section's start when a skip waits.
   */
  private songTarget(s: number): number {
    const song = this.song;
    if (this.firstStep) return s;
    if (!this.live) return song.loopEnabled && s === song.loopEnd * MAX_STEPS ? song.loopStart * MAX_STEPS : s;
    const cur = song.sectionOf(this.step >> 4);
    const end = song.sectionEnd(cur) * MAX_STEPS;
    const hasNext = end < song.arrLength * MAX_STEPS;
    if (this.skip && hasNext && s % MAX_STEPS === 0) return end;
    if (s < end) return s;
    if (!hasNext) return song.sectionStart(cur) * MAX_STEPS;
    const stay = song.sectionLoops(cur) && this.hold && !this.advance;
    return stay ? song.sectionStart(cur) * MAX_STEPS : s;
  }

  /**
   * Playback goes to step `target`: the start of the section it is in again (`other` false), or
   * into another section. The knobs that section's automation moves glide onto it from where they
   * are; switches and menus change at once. Knobs the player holds stay with the player while the
   * section repeats, and go back to their automation in another section, if it has any for them.
   */
  private enterSection(target: number, other: boolean): void {
    const song = this.song;
    if (other) {
      this.advance = false;
      this.skip = false;
    }
    const sec = song.sectionOf(target >> 4);
    const a = song.sectionStart(sec) * MAX_STEPS;
    const b = song.sectionEnd(sec) * MAX_STEPS;
    // The tempo, like a held knob: the player's stays while the section repeats, and gives way to
    // a section that has tempo points of its own. Whatever the tempo heads for, it glides there.
    if (this.tempoHand === this.tempoHand) {
      if (other && song.tempoPointIn(a, b)) {
        this.tempoHand = NaN;
        this.startTempoGlide();
      }
    } else this.startTempoGlide();
    this.inSection.fill(0);
    for (let i = 0; i < song.autoCount; i++) {
      const t = song.autoT[i];
      if (t >= a && t < b) this.inSection[song.autoP[i]] = 1;
    }
    this.chaseValues(target);
    for (let p = 0; p < PARAM_COUNT; p++) {
      if (!this.chaseSet[p]) continue;
      if (this.latched[p]) {
        if (!other) continue;
        this.latched[p] = 0;
        if (!this.inSection[p]) continue;
      }
      const v = this.chaseVal[p];
      if (RAMPED[p] && this.params[p] !== v) {
        if (!this.glideOn[p]) {
          this.glideOn[p] = 1;
          this.glideCount++;
        }
        this.glideFrom[p] = this.params[p];
        this.glideTo[p] = v;
        this.glideDone[p] = 0;
      } else {
        this.endGlide(p);
        this.applyParam(p, v);
      }
    }
  }

  /** One step further along every glide. */
  private stepGlides(): void {
    for (let p = 0; p < PARAM_COUNT; p++) {
      if (!this.glideOn[p]) continue;
      const n = ++this.glideDone[p];
      if (n >= GLIDE_STEPS) {
        this.glideOn[p] = 0;
        this.glideCount--;
        this.applyParam(p, this.glideTo[p]);
      } else {
        this.applyParam(p, this.glideFrom[p] + ((this.glideTo[p] - this.glideFrom[p]) * n) / GLIDE_STEPS);
      }
    }
  }

  private endGlide(p: number): void {
    if (!this.glideOn[p]) return;
    this.glideOn[p] = 0;
    this.glideCount--;
  }

  /** End every glide; `arrive`: the knobs jump to where they were heading. */
  private stopGlides(arrive: boolean): void {
    if (this.glideCount === 0) return;
    for (let p = 0; p < PARAM_COUNT; p++) {
      if (!this.glideOn[p]) continue;
      this.glideOn[p] = 0;
      if (arrive) this.applyParam(p, this.glideTo[p]);
    }
    this.glideCount = 0;
  }

  /** Frame of the next automation event inside the current step, or Infinity. */
  private intraStepAutomationFrame(): number {
    const song = this.song;
    if (this.autoCursor >= song.autoCount) return Infinity;
    const t = song.autoT[this.autoCursor];
    if (t >= this.step + 1 - T_EPS) return Infinity; // applied when its step fires
    const f = ceilFrame(this.clock.grid(this.lastClockStep) + (t - this.step) * this.clock.stepSamples);
    return f < this.now ? this.now : f;
  }

  private runIntraStepAutomation(now: number): boolean {
    let any = false;
    while (this.intraStepAutomationFrame() <= now) {
      const i = this.autoCursor++;
      this.automate(this.song.autoP[i], this.song.autoV[i]);
      any = true;
    }
    return any;
  }

  /** After the automation list changed during song playback: continue after the current step. */
  private repositionAutomation(): void {
    const song = this.song;
    let i = 0;
    while (i < song.autoCount && song.autoT[i] <= this.step + T_EPS) i++;
    this.autoCursor = i;
  }

  // =========================================================================================
  // Params
  // =========================================================================================

  /** Store and route an already clamped value. */
  private applyParam(i: number, v: number): void {
    this.params[i] = v;
    const r = this.routes;
    const dev = r.dev[i];
    switch (r.kind[i]) {
      case R_BASS:
        this.basses[dev].setParam(r.name[i] as BassSynthParam, v);
        break;
      case R_CHORD:
        this.chord.setParam(r.name[i] as ChordSynthParam, v);
        break;
      case R_KIT_ACCENT:
        this.kits[dev].setAccent(v);
        break;
      case R_KIT_VOICE:
        this.kits[dev].setVoiceParam(r.voice[i], r.name[i], v);
        break;
      case R_CH_LEVEL:
      case R_CH_MUTE:
        this.updateChannelGain(dev);
        break;
      case R_CH_SOLO:
        for (let d = 0; d < DEVICE_COUNT; d++) this.updateChannelGain(d);
        break;
      case R_CH_PAN:
        this.plTgt[dev] = Math.cos(v * HALF_PI);
        this.prTgt[dev] = Math.sin(v * HALF_PI);
        break;
      case R_CH_SEND:
        this.sTgt[dev] = v * v;
        break;
      case R_CH_RSEND:
        this.rsTgt[dev] = v * v;
        break;
      case R_CH_DUCK:
        this.dkKnob[dev] = v;
        this.dkTgt[dev] = duckDepthFor(v * this.duckAmount);
        break;
      case R_DUCK:
        if (r.name[i] === 'source') this.duckSource = v;
        else if (r.name[i] === 'amount') {
          // Turns every channel's Duck knob down by the same part (smoothed like the knobs).
          this.duckAmount = v;
          for (let d = 0; d < DEVICE_COUNT; d++) this.dkTgt[d] = duckDepthFor(this.dkKnob[d] * v);
        }
        else if (r.name[i] === 'release') this.ducker.setRelease(v);
        else this.ducker.setShape(v);
        break;
      case R_CH_DIST:
        this.distSlots[dev].want = v >= 0.5 ? dev : -1;
        break;
      case R_DIST:
        for (let d = 0; d < DEVICE_COUNT; d++) this.dists[d].setParam(r.name[i] as 'amount' | 'shape', v);
        break;
      case R_DELAY:
        this.delay.setParam(r.name[i] as 'feedback' | 'pan' | 'level', v);
        break;
      case R_REVERB:
        this.reverb.setParam(r.name[i] as 'size' | 'decay' | 'damp' | 'level', v);
        break;
      case R_DELAY_TIME:
        this.updateDelayTime();
        break;
      case R_COMP:
        this.comp.setParam(r.name[i] as 'ratio' | 'threshold', v);
        break;
      case R_COMP_TARGET:
        // 0 = off, 1 = master, 2.. = DEVICE_IDS order
        this.compSlot.want = v === 0 ? -1 : v === 1 ? MASTER_TARGET : v - 2;
        break;
      case R_PCF:
        this.pcf.setParam(r.name[i] as 'mode' | 'freq' | 'q' | 'amount' | 'decay', v);
        break;
      case R_PCF_TARGET:
        // 0 = off, 1.. = DEVICE_IDS order
        this.pcfSlot.want = v - 1;
        break;
      case R_MASTER: {
        const x = v / 0.75;
        this.mTgt = 0.7 * x * x;
        break;
      }
    }
  }

  /** Fader target: closed when muted, or when another device is soloed and this one is not. */
  private updateChannelGain(d: number): void {
    const p = this.params;
    let silent = p[this.muteIndex[d]] >= 0.5;
    if (!silent && p[this.soloIndex[d]] < 0.5) {
      for (let o = 0; o < DEVICE_COUNT; o++) if (p[this.soloIndex[o]] >= 0.5) silent = true;
    }
    const x = p[this.levelIndex[d]] / 0.75;
    this.gTgt[d] = silent ? 0 : x * x;
  }

  private readonly levelIndex = DEVICE_IDS.map((d) => paramIndex(`${d}.level`));
  private readonly muteIndex = DEVICE_IDS.map((d) => paramIndex(`${d}.mute`));
  private readonly soloIndex = DEVICE_IDS.map((d) => paramIndex(`${d}.solo`));

  /** delay.steps index i = i + 1 steps; delay.triplet makes the unit 4/3 of a 16th. */
  private updateDelayTime(): void {
    const steps = this.params[this.routes.delaySteps] + 1;
    const unit = this.params[this.routes.delayTriplet] >= 0.5 ? 4 / 3 : 1;
    const seconds = (steps * unit * 60) / this.tempo / 4;
    if (seconds !== this.lastDelaySeconds) {
      this.lastDelaySeconds = seconds;
      this.delay.setTime(seconds);
    }
  }
}

function trackId(t: number): TrackId {
  return TRACK_IDS[t];
}

/** Param id or dense index -> dense index, or -1 if unknown. */
function resolveParam(id: ParamId | number): number {
  if (typeof id === 'number') return Number.isInteger(id) && id >= 0 && id < PARAM_COUNT ? id : -1;
  return isParamId(id) ? paramIndex(id) : -1;
}
