/**
 * The main-thread audio engine API. The app store is its only caller; the UI never touches it.
 * CONTRACT FILE: do not change without coordinating.
 *
 * Division of labour:
 *  - The store owns the Song document and pushes every change here.
 *  - The engine owns time. Sequencing, automation playback and DSP all run on the audio thread
 *    (AudioWorklet), so timing is sample-accurate and survives a throttled background tab.
 *
 * Sequencer semantics the engine implements (the store and UI rely on them):
 *
 *  - A step is a 16th note: stepSeconds = 60 / tempo / 4. A bar is 16 steps.
 *  - Shuffle delays every odd step (2nd, 4th, ... 16th of each bar) by shuffle * stepSeconds / 3.
 *  - PATTERN MODE: play() starts at step 0. Each track loops its selected pattern independently:
 *    it plays pattern step (globalStep % pattern.length). selectPattern() while playing takes
 *    effect at the next bar boundary (globalStep % 16 === 0); while stopped, immediately.
 *    Automation is ignored.
 *  - SONG MODE: play(fromBar) starts at that bar. In bar b each track plays pattern
 *    arrangement.tracks[track][b] (-1 = silent) at pattern step (stepInBar % pattern.length).
 *    When the loop is enabled and the end of bar loop.end - 1 is reached, playback jumps to
 *    loop.start. Otherwise playback stops by itself at the end of the arrangement.
 *    AUTOMATION (song mode only): on play(fromBar) and on every loop jump, each param that has
 *    automation is set to the value of its last event with t <= the new song time ("chase");
 *    params with no such event are left alone. After that, events are applied as their time is
 *    reached. The store guarantees that every automated param has an event at t = 0, so the
 *    engine needs no separate notion of a base value.
 *    setParam() always just sets the current value; during song playback it therefore overrides
 *    an automated param until that param's next event.
 *  - BASS: a step with gate=true plays midi = BASS_BASE_NOTE + note + 12 * oct. If the previous
 *    played step of that track had gate && slide, the note is tied: noteOn(..., slide=true), with
 *    no gate-off in between. A step without slide closes its gate about half a step after it
 *    starts; a step with slide keeps it open until the next step starts.
 *    FOLLOW: with `<bass>.follow` on, the bass plays over the chord track's chord instead of as
 *    written: each note becomes followChord(midi, BASS_BASE_NOTE, root, type) (model/chords.ts),
 *    which reads the line as written over C, moves it to the chord's root and gives its third,
 *    fifth and seventh the chord's. The chord is the one the chord track's pattern struck last, at
 *    or before this step; before the pattern's first chord it is that first chord. It counts
 *    whether or not the chord channel is heard (a muted chord track still leads). With no chord in
 *    the pattern, or the chord track silent in this bar, the bass plays as written.
 *  - CHORDS: a step with gate=true strikes the chord CHORD_TYPES[chord] on the root
 *    CHORD_BASE_NOTE + note + 12 * oct. Gates work as for the bass, with `tie` in the place of
 *    `slide`: a step without tie lets go about half a step after it starts, a step with tie holds
 *    until the next step starts, and a chord that follows a tied one is played legato (the notes
 *    the two share keep sounding and are not struck again).
 *  - TRANSPOSE (song mode only): in bar b every bass note and every chord is moved by
 *    arrangement.transpose[b] semitones, after a following bass has found its note (so the bass
 *    and the chord it follows move together). The drums and the filter are not affected.
 *  - DRUMS: hit 1 = trigger(voice, false), hit 2 = trigger(voice, true).
 *  - PCF: a true step retriggers the pattern filter envelope.
 *  - Edits to patterns, params, tempo etc. are heard immediately, without restarting playback.
 *  - QUEUED PARAMS: queueParam() is setParam() that waits for the end of the pattern. While
 *    playing, the value is held until the track the param belongs to (bass1.mute -> bass1) starts
 *    its sounding pattern over or gets another pattern: in pattern mode when
 *    globalStep % pattern.length === 0 or a selected pattern takes over at a bar boundary, in song
 *    mode when stepInBar % pattern.length === 0 (so at every bar at the latest). Params of no track
 *    wait for the next bar. The change is made about 15 ms before that step, so a mute has closed
 *    and an unmute has opened by the time the step sounds. While stopped it is applied at once,
 *    and stop() (or the end of the song) applies everything that still waits. setParam() on the
 *    same param and loadSong() drop a waiting value. onQueuedParam reports each applied change.
 */
import type { BassId, DeviceId, DrumId, TrackId } from '../model/ids';
import type { ParamId } from '../model/params';
import type { AnyPattern, Arrangement, AutomationEvent, PlayMode, Song } from '../model/types';

export interface EnginePosition {
  playing: boolean;
  mode: PlayMode;
  /**
   * Index of the step that just started.
   * Pattern mode: steps since play() (0, 1, 2, ...).
   * Song mode: song time, bar * 16 + stepInBar.
   * When stopped: the last position reached (0 before the first play).
   */
  step: number;
  /** Math.floor(step / 16). */
  bar: number;
  /** Pattern index currently sounding per track; -1 if the track is silent (song mode gap). */
  active: Record<TrackId, number>;
}

export interface MeterLevels {
  /** Post-fader peak per device since the last report, linear 0..1+. */
  devices: Record<DeviceId, number>;
  /** Master output peak [left, right] after the limiter. */
  master: [number, number];
}

export interface RenderOptions {
  mode: PlayMode;
  /** Pattern mode: number of bars to render (default 4). Song mode: ignored, the whole arrangement is rendered once (loop off). */
  bars?: number;
  /** Extra seconds rendered after the last bar so delay/decay tails ring out (default 2). */
  tailSeconds?: number;
  sampleRate?: number;
  /** Called with 0..1 as rendering proceeds. */
  onProgress?: (fraction: number) => void;
}

export interface Engine {
  /**
   * Create or resume the AudioContext and load the worklet. Must be called from a user gesture
   * (browser autoplay policy). Idempotent: resolves immediately once running.
   * Calls to the setters below made before start() has resolved are ignored; the store calls
   * loadSong() and setMode() right after start() resolves.
   */
  start(): Promise<void>;
  /** True once start() has resolved. */
  readonly running: boolean;

  /** Replace all engine state (params, patterns, selection, arrangement, automation, tempo, shuffle). Keeps transport and mode. */
  loadSong(song: Song): void;
  setParam(id: ParamId, value: number): void;
  /** Set a param at the end of its track's pattern (see QUEUED PARAMS above). */
  queueParam(id: ParamId, value: number): void;
  setTempo(bpm: number): void;
  setShuffle(amount: number): void;
  /** Replace one pattern's contents. */
  setPattern(track: TrackId, index: number, pattern: AnyPattern): void;
  /** Pattern mode: choose which pattern a track plays (see semantics above). Ignored in song mode. */
  selectPattern(track: TrackId, index: number): void;
  setMode(mode: PlayMode): void;
  setArrangement(arrangement: Arrangement): void;
  /** Replace the whole automation list (must be sorted by t). */
  setAutomation(events: AutomationEvent[]): void;

  /** Start playback (restarts if already playing). `fromBar` only matters in song mode; default 0. */
  play(fromBar?: number): void;
  stop(): void;

  /** Audition a drum voice immediately, independent of the transport. */
  triggerDrum(device: DrumId, voiceIndex: number, accent: boolean): void;
  /** Audition a short bass note (about a step long) immediately, independent of the transport. */
  auditionBass(device: BassId, midiNote: number, accent: boolean): void;
  /** Audition a chord (about two steps long) immediately: MIDI note of the root, index into CHORD_TYPES. */
  auditionChord(midiRoot: number, chordType: number, accent: boolean): void;

  /**
   * Position updates: fired at every step boundary while playing, and once on start and on stop
   * (including when a song ends by itself, with playing = false). Returns an unsubscribe function.
   */
  onPosition(cb: (pos: EnginePosition) => void): () => void;
  /** Peak meters, roughly 20-30 times per second while the engine is running. */
  onMeter(cb: (levels: MeterLevels) => void): () => void;
  /** Fired when a queueParam() change has been applied, with the value it was given (clamped). */
  onQueuedParam(cb: (id: ParamId, value: number) => void): () => void;

  /**
   * Render a song offline to a 16-bit stereo WAV. Independent of the live AudioContext: works
   * before start() and while playing. Deterministic: same song + options = identical bytes.
   */
  renderWav(song: Song, options: RenderOptions): Promise<Blob>;

  dispose(): void;
}
