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
 * block into sub-ranges at event frames (step starts, bass gate-offs, audition note-offs,
 * intra-step automation, insert-effect switch points). Events are handled at the start of a
 * sub-range, then all DSP units render that sub-range. Every decision that changes the audio
 * happens at an event frame and every smoother advances per sample, so the output does not
 * depend on how the caller chunks process() calls.
 *
 * Signal flow per device (bass1, bass2, drumA, drumB), each mono in its own scratch buffer:
 *   device -> Distortion (own instance, if <dev>.dist) -> PatternFilter (if pcf.target)
 *   -> Compressor mono (if comp.target) -> fader (level, mute) -> equal-power pan -> master
 *   and two post-fader mono sends -> Delay and -> Reverb (each adds stereo wet to master).
 * Master: Compressor stereo (if comp.target = master) -> master level -> Limiter -> out.
 * Sidechain (comp.key = a kit's kick): the keyed kit also writes its bass drum voice alone into
 * `keyBuf`, which the compressor's detector reads instead of its input. The key is pre-insert and
 * pre-fader, so the drum channel's dist, level and mute do not change the pump. All four devices
 * render a sub-range before any insert runs, so the key is always the same sub-range's kick.
 */
import { realDsp } from '../../dsp';
import type {
  BassVoiceDsp,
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
import { createEmptySong } from '../../model/factory';
import { BASS_IDS, DEVICE_IDS, DRUM_IDS, MAX_STEPS, TRACK_IDS, type DeviceId, MAX_TEMPO, MIN_TEMPO, PATTERN_COUNT, type BassSynthParam, type TrackId } from '../../model/ids';
import { PARAMS, PARAM_COUNT, PARAM_IDS, isParamId, paramIndex, type ParamId } from '../../model/params';
import type { AnyPattern, Arrangement, AutomationEvent, PlayMode, Song } from '../../model/types';
import { InsertSlot } from './InsertSlot';
import { PositionQueue } from './PositionQueue';
import {
  R_BASS,
  R_CH_DIST,
  R_CH_LEVEL,
  R_CH_MUTE,
  R_CH_PAN,
  R_CH_RSEND,
  R_CH_SEND,
  R_COMP,
  R_COMP_KEY,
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
  KIT_VOICE_COUNT,
  SongState,
  TRACK_COUNT,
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
/** Insert target index meaning "the master bus" (devices are 0..3). */
const MASTER_TARGET = 4;
const DEVICE_COUNT = 4;
/** Automation time tolerance in steps. */
const T_EPS = 1e-9;
/** Gain smoothing time constant. */
const GAIN_SMOOTH_SECONDS = 0.003;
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
  tempo = 120;
  shuffle = 0;
  mode = MODE_PATTERN;
  playing = false;
  /** Last step reached (EnginePosition.step semantics). */
  step = 0;
  /** Pattern sounding per track (TRACK_IDS order), -1 = silent. */
  readonly active = new Int16Array(TRACK_COUNT);

  private readonly basses: BassVoiceDsp[];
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

  // --- bass gates ----------------------------------------------------------------------------
  private readonly gateOffAt = new Float64Array(2).fill(Infinity);
  private readonly gateOpen = new Uint8Array(2);
  private readonly prevSlide = new Uint8Array(2);
  private readonly auditionOffAt = new Float64Array(2).fill(Infinity);

  // --- automation ----------------------------------------------------------------------------
  private autoCursor = 0;
  private readonly chaseVal = new Float64Array(PARAM_COUNT);
  private readonly chaseSet = new Uint8Array(PARAM_COUNT);

  // --- mixer ---------------------------------------------------------------------------------
  private readonly devBuf: Float32Array[];
  private readonly dryL = new Float32Array(BLOCK);
  private readonly dryR = new Float32Array(BLOCK);
  private readonly sendBuf = new Float32Array(BLOCK);
  private readonly revBuf = new Float32Array(BLOCK);
  private readonly keyBuf = new Float32Array(BLOCK);
  /** Kit whose bass drum keys the compressor (comp.key - 1), -1 = the compressor keys itself. */
  private keyKit = -1;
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
    this.dists = [0, 1, 2, 3].map(() => dsp.distortion(sampleRate));
    this.delay = dsp.delay(sampleRate);
    this.reverb = dsp.reverb(sampleRate);
    this.comp = dsp.compressor(sampleRate);
    this.pcf = dsp.patternFilter(sampleRate);
    this.limiter = dsp.limiter(sampleRate);

    this.routes = buildParamRoutes();
    this.clock = new StepClock(sampleRate, this.tempo);
    this.devBuf = [0, 1, 2, 3].map(() => new Float32Array(BLOCK));
    this.smooth = smoothCoef(GAIN_SMOOTH_SECONDS, sampleRate);
    const ramp = Math.max(1, Math.round(INSERT_RAMP_SECONDS * sampleRate));
    this.distSlots = [0, 1, 2, 3].map(() => new InsertSlot(ramp));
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
    this.setTempo(typeof s.tempo === 'number' ? s.tempo : 120);
    this.setShuffle(typeof s.shuffle === 'number' ? s.shuffle : 0);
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

  /** Set a param by id or dense index. Out-of-range values are clamped, unknown ids ignored. */
  setParam(id: ParamId | number, value: number): void {
    let i: number;
    if (typeof id === 'number') {
      if (!Number.isInteger(id) || id < 0 || id >= PARAM_COUNT) return;
      i = id;
    } else {
      if (!isParamId(id)) return;
      i = paramIndex(id);
    }
    if (typeof value !== 'number') return;
    this.applyParam(i, clampParamIndex(i, value));
  }

  setTempo(bpm: number): void {
    if (typeof bpm !== 'number' || !Number.isFinite(bpm)) return;
    const t = bpm < MIN_TEMPO ? MIN_TEMPO : bpm > MAX_TEMPO ? MAX_TEMPO : bpm;
    this.tempo = t;
    this.clock.setTempo(t, this.now, this.playing);
    this.updateDelayTime();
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
    }
  }

  /** Stop the clock and close the bass gates; DSP units keep ringing. Always reports a position. */
  stop(): void {
    this.halt();
    this.emitPosition();
  }

  triggerDrum(device: 'drumA' | 'drumB' | number, voiceIndex: number, accent: boolean): void {
    const k = typeof device === 'number' ? device : (DRUM_IDS as readonly string[]).indexOf(device);
    if (k !== 0 && k !== 1) return;
    if (!Number.isInteger(voiceIndex) || voiceIndex < 0 || voiceIndex >= KIT_VOICE_COUNT[k]) return;
    this.kits[k].trigger(voiceIndex, accent === true);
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

  /** Snap all smoothers and insert crossfades to their targets (fresh renders start settled). */
  settle(): void {
    for (let d = 0; d < DEVICE_COUNT; d++) {
      this.gCur[d] = this.gTgt[d];
      this.plCur[d] = this.plTgt[d];
      this.prCur[d] = this.prTgt[d];
      this.sCur[d] = this.sTgt[d];
      this.rsCur[d] = this.rsTgt[d];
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
      for (let b = 0; b < 2; b++) {
        if (this.gateOffAt[b] <= now) {
          this.gateOffAt[b] = Infinity;
          this.gateOpen[b] = 0;
          this.basses[b].noteOff();
          any = true;
        }
        if (this.auditionOffAt[b] <= now) {
          this.auditionOffAt[b] = Infinity;
          this.basses[b].noteOff();
          any = true;
        }
      }
      if (this.playing && this.mode === MODE_SONG && this.runIntraStepAutomation(now)) any = true;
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
    for (let b = 0; b < 2; b++) {
      if (this.gateOffAt[b] < next) next = this.gateOffAt[b];
      if (this.auditionOffAt[b] < next) next = this.auditionOffAt[b];
    }
    if (this.playing && this.mode === MODE_SONG) {
      const f = this.intraStepAutomationFrame();
      if (f < next) next = f;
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
    const key = this.keyKit >= 0 && this.compSlot.cur >= 0 ? this.keyBuf : undefined;
    for (let d = 0; d < DEVICE_COUNT; d++) {
      if (d < 2) this.basses[d].process(this.devBuf[d], a, b);
      else this.kits[d - 2].process(this.devBuf[d], a, b, d - 2 === this.keyKit ? key : undefined);
    }
    for (let d = 0; d < DEVICE_COUNT; d++) {
      const buf = this.devBuf[d];
      this.insertMono(this.dists[d], this.distSlots[d], buf, a, b);
      if (this.pcfSlot.cur === d) this.insertMono(this.pcf, this.pcfSlot, buf, a, b);
      if (this.compSlot.cur === d) this.insertMono(this.comp, this.compSlot, buf, a, b, key);
      this.mixChannel(d, buf, a, b);
    }
    this.delay.process(this.sendBuf, this.mixL, this.mixR, a, b);
    this.reverb.process(this.revBuf, this.mixL, this.mixR, a, b);
    if (this.compSlot.cur === MASTER_TARGET) this.insertStereo(a, b, key);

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

  /** Run a mono insert effect in place, crossfading while its slot ramps. `key` goes to the unit. */
  private insertMono(
    unit: { process(buf: Float32Array, from: number, to: number, key?: Float32Array): void },
    slot: InsertSlot,
    buf: Float32Array,
    a: number,
    b: number,
    key?: Float32Array,
  ): void {
    if (slot.cur < 0) return;
    if (slot.steady()) {
      unit.process(buf, a, b, key);
      return;
    }
    const dry = this.dryL;
    for (let j = a; j < b; j++) dry[j] = buf[j];
    unit.process(buf, a, b, key);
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
  private insertStereo(a: number, b: number, key: Float32Array | undefined): void {
    const slot = this.compSlot;
    const L = this.mixL;
    const R = this.mixR;
    if (slot.steady()) {
      this.comp.processStereo(L, R, a, b, key);
      return;
    }
    const dl = this.dryL;
    const dr = this.dryR;
    for (let j = a; j < b; j++) {
      dl[j] = L[j];
      dr[j] = R[j];
    }
    this.comp.processStereo(L, R, a, b, key);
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
      s = this.nextSongStep;
      if (!this.firstStep && song.loopEnabled && s === song.loopEnd * MAX_STEPS) {
        s = song.loopStart * MAX_STEPS;
        this.chase(s);
      }
      if (s < 0 || s >= song.arrLength * MAX_STEPS) {
        this.endOfSong();
        return;
      }
      this.applyAutomationUpTo(s);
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
    }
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
    this.closeGates();
    if (this.mode === MODE_PATTERN) for (let t = 0; t < TRACK_COUNT; t++) this.active[t] = this.song.selected[t];
  }

  private closeGates(): void {
    for (let b = 0; b < 2; b++) {
      if (this.gateOpen[b] || this.gateOffAt[b] !== Infinity) this.basses[b].noteOff();
      this.gateOpen[b] = 0;
      this.gateOffAt[b] = Infinity;
      this.prevSlide[b] = 0;
    }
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
    for (let t = 0; t < TRACK_COUNT; t++) slot.active[t] = this.active[t];
  }

  // =========================================================================================
  // Automation (song mode only)
  // =========================================================================================

  /** Set every automated param to its last value at or before `time`; move the cursor past it. */
  private chase(time: number): void {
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
    for (let p = 0; p < PARAM_COUNT; p++) if (this.chaseSet[p]) this.applyParam(p, this.chaseVal[p]);
  }

  private applyAutomationUpTo(time: number): void {
    const song = this.song;
    const n = song.autoCount;
    let i = this.autoCursor;
    while (i < n && song.autoT[i] <= time + T_EPS) {
      this.applyParam(song.autoP[i], song.autoV[i]);
      i++;
    }
    this.autoCursor = i;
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
      this.applyParam(this.song.autoP[i], this.song.autoV[i]);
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
        this.comp.setParam(r.name[i] as 'ratio' | 'threshold' | 'release', v);
        break;
      case R_COMP_KEY:
        // 0 = self, 1.. = DRUM_IDS order
        this.keyKit = v - 1;
        this.comp.setParam('key', v);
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

  private updateChannelGain(d: number): void {
    const level = this.params[this.levelIndex[d]];
    const mute = this.params[this.muteIndex[d]];
    const x = level / 0.75;
    this.gTgt[d] = mute >= 0.5 ? 0 : x * x;
  }

  private readonly levelIndex = [0, 1, 2, 3].map((d) => paramIndex(`${deviceId(d)}.level` as ParamId));
  private readonly muteIndex = [0, 1, 2, 3].map((d) => paramIndex(`${deviceId(d)}.mute` as ParamId));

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

function deviceId(d: number): DeviceId {
  return DEVICE_IDS[d];
}
