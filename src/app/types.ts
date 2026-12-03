/**
 * The application store: the single source of truth the UI renders from and acts through.
 * CONTRACT FILE: do not change without coordinating. The UI depends on exactly this shape.
 *
 * `state` is a SolidJS store (solid-js/store `createStore`): a deeply reactive, read-only proxy.
 * UI components read it inside JSX/effects and never mutate it; every change goes through
 * `actions`. The store forwards changes to the audio Engine and persists the song.
 *
 * Reactivity granularity the UI may rely on: changing one param, one step or one arrangement
 * cell only notifies readers of that leaf (the store updates paths, it does not replace the
 * whole `song` object on ordinary edits).
 */
import type { MeterLevels } from '../engine/types';
import type { BassId, DrumId, TrackId } from '../model/ids';
import type { ParamId } from '../model/params';
import type { BassStep, ChordStep, DrumHit, LoopRegion, PlayMode, Song } from '../model/types';

export type AudioStatus = 'off' | 'starting' | 'on' | 'error';

export interface TransportState {
  playing: boolean;
  mode: PlayMode;
  /**
   * Record arm. Only has an effect while playing in song mode: knob moves are then written as
   * automation, and the patterns the user selects are written into the arrangement bar by bar.
   */
  recording: boolean;
  /** Index of the step that last started (see EnginePosition.step). 0 when never played. */
  step: number;
  /** Math.floor(step / 16). */
  bar: number;
  /** Song mode: the bar playback starts from. */
  startBar: number;
}

export interface Notice {
  kind: 'info' | 'error';
  text: string;
}

export type PatternOp = 'clear' | 'shiftLeft' | 'shiftRight' | 'transposeUp' | 'transposeDown' | 'randomize';

export interface AppState {
  /** The document. Persisted, shared, undoable. */
  song: Song;
  /**
   * The value every control currently has: this is what knobs and switches display.
   * Equals song.params, except while song-mode automation is moving controls.
   */
  live: Record<ParamId, number>;
  transport: TransportState;
  audio: AudioStatus;
  audioError: string | null;
  /**
   * Pattern index actually sounding per track (-1 = silent). In pattern mode this lags
   * song.selected until the next bar boundary: selected !== active means "queued".
   * When stopped it equals song.selected.
   */
  active: Record<TrackId, number>;
  meters: MeterLevels;
  /** Params that have at least one automation event (for a marker on the control). */
  automated: Partial<Record<ParamId, boolean>>;
  /**
   * Controls with a change waiting for the end of their instrument's pattern (queueParam), and
   * the value they will get. `live` keeps the current value until the change is made.
   */
  queued: Partial<Record<ParamId, number>>;
  canUndo: boolean;
  canRedo: boolean;
  /** Which kind of pattern is on the clipboard, if any. Bass patterns paste into either bass, drum patterns into either kit. */
  clipboard: 'bass' | 'drum' | 'pcf' | 'chord' | null;
  /** WAV export progress 0..1, or null when not exporting. */
  exportProgress: number | null;
  /** Transient message for the user (the store clears it after a few seconds). */
  notice: Notice | null;
}

export interface Actions {
  // --- audio & transport -------------------------------------------------------------------
  /** Start the audio engine. Must be called from a user gesture. Safe to call repeatedly. */
  startAudio(): Promise<void>;
  /** Starts audio first if needed, so it must also be called from a user gesture. */
  play(): void;
  stop(): void;
  togglePlay(): void;
  setMode(mode: PlayMode): void;
  setRecording(on: boolean): void;
  /** Song mode: set the bar playback starts from; if playing, jump there. */
  locate(bar: number): void;
  setTempo(bpm: number): void;
  setShuffle(amount: number): void;

  // --- params ---------------------------------------------------------------------------------
  /** Set a control. Value is clamped/rounded per the param registry. */
  setParam(id: ParamId, value: number): void;
  /**
   * Set a control when its instrument's pattern ends (see Engine.queueParam); state.queued shows
   * the wait. When stopped it is setParam. Asking for the value the control already has takes a
   * waiting change back, and so does setParam.
   */
  queueParam(id: ParamId, value: number): void;
  /** Back to the registry default. */
  resetParam(id: ParamId): void;
  /**
   * Bracket a continuous drag of one control: begin on pointer down, end on pointer up, with
   * setParam calls in between. The store makes the whole drag one undo step and, while recording,
   * one automation pass. setParam without a surrounding gesture is also valid (wheel, double click).
   */
  beginGesture(id: ParamId): void;
  endGesture(id: ParamId): void;
  /** Remove recorded automation for one param, or for all params when omitted. */
  clearAutomation(id?: ParamId): void;

  // --- patterns -------------------------------------------------------------------------------
  /** Choose the pattern a track plays and edits. */
  selectPattern(track: TrackId, index: number): void;
  /** Edit a step of the track's selected pattern. */
  setBassStep(device: BassId, step: number, patch: Partial<BassStep>): void;
  /** Edit a step of the chord track's selected pattern. */
  setChordStep(step: number, patch: Partial<ChordStep>): void;
  setDrumHit(device: DrumId, voiceIndex: number, step: number, hit: DrumHit): void;
  setPcfStep(step: number, on: boolean): void;
  /** Set the selected pattern's length, 1..MAX_STEPS. */
  setPatternLength(track: TrackId, length: number): void;
  /** Transform the selected pattern. Transpose only applies to the bass and chord tracks (no-op elsewhere). */
  patternOp(track: TrackId, op: PatternOp): void;
  copyPattern(track: TrackId): void;
  /** Paste over the selected pattern if the clipboard kind fits the track; otherwise a no-op. */
  pastePattern(track: TrackId): void;
  /** Hear a sound without the transport (starts audio if needed). */
  auditionDrum(device: DrumId, voiceIndex: number): void;
  auditionBass(device: BassId, step: number): void;
  /** Hear the chord on a step of the chord track's selected pattern. */
  auditionChord(step: number): void;

  // --- arrangement (song mode) ----------------------------------------------------------------
  /** pattern = 0..PATTERN_COUNT-1, or -1 for silence. */
  setArrangementCell(track: TrackId, bar: number, pattern: number): void;
  /** Grow (new bars repeat the last bar) or shrink the song. */
  setSongLength(bars: number): void;
  setLoop(patch: Partial<LoopRegion>): void;

  // --- document -------------------------------------------------------------------------------
  setSongName(name: string): void;
  /** Replace the document with an empty song / the built-in demo song. Undoable. */
  newSong(): void;
  /** Replace the song with a built-in demo: the one with this id (see DEMO_SONGS), or the default one. */
  loadDemo(id?: string): void;
  /** The document as pretty-printed JSON text, for saving to a file. */
  exportSongText(): string;
  /** Load a document from JSON text. On invalid input: leaves the song untouched, sets an error notice and returns false. */
  importSongText(text: string): boolean;
  /** A URL of the current page that contains the whole song in its fragment. */
  shareUrl(): Promise<string>;
  /** Render to WAV: the whole arrangement in song mode, `bars` bars of the selected patterns in pattern mode. Updates state.exportProgress. */
  exportWav(bars?: number): Promise<Blob>;
  undo(): void;
  redo(): void;
  /** Show a transient message (the UI uses this for things like "Link copied"). */
  notify(kind: Notice['kind'], text: string): void;
}

export interface AppStore {
  state: AppState;
  actions: Actions;
  /** Stop audio, timers and subscriptions. */
  dispose(): void;
}
