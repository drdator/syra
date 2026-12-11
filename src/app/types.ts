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
import type { SampleData, SampleEdit } from '../model/samples';
import type { SettingsGroup, SettingsKind } from '../model/settings';
import type { Appended, NewSection } from '../model/live';
import type { ParamId } from '../model/params';
import type { AnyPattern, BassStep, ChordStep, DrumHit, LoopRegion, PlayMode, SectionMode, Song } from '../model/types';

export type AudioStatus = 'off' | 'starting' | 'on' | 'error';

export interface TransportState {
  playing: boolean;
  mode: PlayMode;
  /**
   * Record arm. Only has an effect while playing in song mode: knob moves are then written as
   * automation, and the patterns the user selects are written into the arrangement bar by bar.
   */
  recording: boolean;
  /**
   * Live: while playing in song mode (and not recording), a knob that has automation is taken
   * from it when the user moves it, and stays where it was put until playback stops or Live is
   * turned off. The song is not changed: it is a performance over the arrangement.
   */
  live: boolean;
  /**
   * Live sections (Engine.setLive): playback goes on into the next section when one has arrived,
   * and starts the current one over until then. Hold keeps a loop section repeating anyway,
   * until Next (advance) lets it go at the end of its pass.
   */
  hold: boolean;
  advance: boolean;
  /**
   * A rolling live set: while it plays live (and not recording), the sections that have played
   * are cut off the front of the song as playback enters the next one, so a set can go on for
   * as long as it is played. What is cut is kept in memory (Actions.playedSections) to be played
   * again; undo does not reach back past a cut.
   */
  rolling: boolean;
  /** Sections cut off a rolling set so far: section i of the song is number played + i of the set. */
  played: number;
  /**
   * The tempo playing (bpm). Equals song.tempo, except in song mode while the tempo track or the
   * player's live tempo moves it.
   */
  tempo: number;
  /** Index of the step that last started (see EnginePosition.step). 0 when never played. */
  step: number;
  /** Math.floor(step / 16). */
  bar: number;
  /** Song mode: the bar playback starts from. */
  startBar: number;
  /** Song mode, playing: the bar playback goes to when the bar that plays ends, while that waits. */
  jumpBar: number | null;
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
  /** The levels the meters show: up at once to each peak the engine reports, then falling at a steady rate (meters.ts). */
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
  /**
   * Which document the song is: a number that changes when a whole other song takes its place
   * (New, a demo, Open, a share link) and comes back when that is undone. Edits keep it. It is
   * what a file on disk is remembered for (see ui/songFile.ts), so that Save never writes one
   * song over the file of another.
   */
  doc: number;
  /**
   * Goes up whenever audio of the song's samples arrives (a sample put on a pad, a file opened,
   * the audio of the autosaved song read back): what shows whether a pad has its audio
   * (sampleBank in model/samples.ts) reads this to know when to look again.
   */
  sampleRev: number;
  /**
   * Which kind of pattern is on the clipboard, if any. Bass patterns paste into either bass, drum
   * patterns into either kit. The windows of the app share the clipboard: copying in one sets it
   * in all of them.
   */
  clipboard: 'bass' | 'drum' | 'pcf' | 'chord' | null;
  /** The name of the sample of the pad copied last (copyPad), if any: what a paste puts on a pad. */
  padClip: string | null;
  /**
   * Where in its recording each pad of the sampler plays, as the engine last reported it: a
   * frame, or -1 for a pad that does not sound (MeterLevels.pads).
   */
  padAt: number[];
  /**
   * Which kind of settings were copied last, if any (see model/settings.ts): the sound of an
   * instrument, a mixer channel, the filter or an effect. Shared by the windows of the app, like
   * the pattern clipboard, and apart from it: copying one leaves the other.
   */
  settingsClip: SettingsKind | null;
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
  setLive(on: boolean): void;
  setHold(on: boolean): void;
  /** Hold: leave the current section at the end of its pass. */
  nextSection(): void;
  /** Live: go to the next section at the next bar line. */
  skipSection(): void;
  /**
   * Add sections after the end of the song (one undo step), for live playback to stream into;
   * with `replaceFrom`, in place of that section and every one after it (which have not played).
   * Throws an Error that says what is wrong; nothing changes then.
   */
  appendSections(list: NewSection[], replaceFrom?: number): Appended;
  /** Take away the sections after the one playing (or from `index` on, if given). */
  dropPendingSections(index?: number): void;
  /** Rename a section, or make it loop or play once. */
  updateSection(index: number, patch: { name?: string; mode?: SectionMode }): void;
  /** Replace the song with a blank one to grow a rolling live set from, in song mode with Live on. */
  startLiveSet(name: string, tempo: number): void;
  /** Make the set rolling or not (see TransportState.rolling). */
  setRolling(on: boolean): void;
  /** The sections cut off a rolling set, oldest first, with their numbers in the set. */
  playedSections(): readonly { number: number; section: NewSection }[];
  /**
   * Patterns an agent has named in this set ("track/name" -> pattern), kept in memory like
   * playedSections so a name stays good after the sections that played it are cut.
   */
  namedPatterns(): ReadonlyMap<string, AnyPattern>;
  /** Remember patterns by name ("track/name"); a name given again means its new pattern. */
  namePatterns(entries: Iterable<[string, AnyPattern]>): void;
  /**
   * Song mode: set the bar playback starts from. While playing, playback goes there when the bar
   * that plays ends, so it stays in time; with `now`, at once.
   */
  locate(bar: number, now?: boolean): void;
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
  /**
   * A Mute or Solo switch (`<device>.mute`, `<device>.solo`) worked the way an Option-click works
   * it in Logic Pro, across all instruments at once:
   *  - the switch is off: turn it on, and the same switch off on every other instrument
   *    (solo or mute this one only);
   *  - the switch is on: turn that switch off on all instruments (clear every solo, or every mute).
   * The whole thing is one undo step. With `queue` each change waits for the end of its own
   * instrument's pattern, like queueParam, and the switch counts as on if it is heading there.
   * Any other id is ignored.
   */
  exclusiveSwitch(id: ParamId, queue?: boolean): void;
  /**
   * Set several controls at once, as one undo step (a preset of the chord synth). Each value is
   * clamped like setParam. A control that has its value already is left alone (while recording,
   * setParam would write it into the automation); ids that are no params are ignored.
   */
  setParams(values: Partial<Record<ParamId, number>>): void;
  /** Back to the registry default. */
  resetParam(id: ParamId): void;
  /**
   * Bracket a continuous drag of one control: begin on pointer down, end on pointer up, with
   * setParam calls in between. The store makes the whole drag one undo step and, while recording,
   * one automation pass. setParam without a surrounding gesture is also valid (wheel, double click).
   *
   * A drag of an automated control while the song plays and nothing is recorded sets that
   * control's automation aside instead: from the first setParam until endGesture the control
   * stays where the hand puts it, and the song is not changed (no edit, no undo step). At
   * endGesture the automation takes over again, from where it is by then. With Live on
   * (TransportState.live) the control stays where it was put after endGesture too.
   */
  beginGesture(id: ParamId): void;
  endGesture(id: ParamId): void;
  /** Remove recorded automation for one param, or for all params when omitted. */
  clearAutomation(id?: ParamId): void;
  /**
   * Replace the automation of one param with these points (as the automation lane edits it).
   * Times are in steps from the start of the song (points outside the song are dropped, and for
   * equal times the last one wins); values are clamped like setParam. The point at t = 0 is the
   * value the song starts with (song.params); without one, the song's start value is kept. No
   * points at all removes the param's automation. Calls between beginGesture and endGesture of
   * the same param are one undo step; others to the same param in quick succession merge too.
   */
  setAutomationCurve(id: ParamId, points: readonly { t: number; v: number }[]): void;

  // --- patterns -------------------------------------------------------------------------------
  /** Choose the pattern a track plays and edits. */
  selectPattern(track: TrackId, index: number): void;
  /** Edit a step of the track's selected pattern. */
  setBassStep(device: BassId, step: number, patch: Partial<BassStep>): void;
  /** Edit a step of the chord track's selected pattern. */
  setChordStep(step: number, patch: Partial<ChordStep>): void;
  /** Set a hit of the device's selected pattern. Taking a hit away (0) takes its roll, its chance and its pitch with it. */
  setDrumHit(device: DrumId, voiceIndex: number, step: number, hit: DrumHit): void;
  /** How many times a hit plays inside its step, 1 (once) to 4. Nothing happens where there is no hit. */
  setDrumRoll(device: DrumId, voiceIndex: number, step: number, roll: number): void;
  /** The chance that a hit plays, in percent, 1 to 100 (always). Nothing happens where there is no hit. */
  setDrumChance(device: DrumId, voiceIndex: number, step: number, percent: number): void;
  /**
   * Play a hit of the sampler that many semitones higher, -12 to 12 (0: as it is). Nothing
   * happens where there is no hit, or on a drum kit. Changes of the same hit in a quick run (a
   * drag) are one undo step.
   */
  setDrumPitch(device: DrumId, voiceIndex: number, step: number, semitones: number): void;
  setPcfStep(step: number, on: boolean): void;
  /**
   * Around a drag across the steps of a bass or chord pattern: the setBassStep and setChordStep
   * calls from beginStroke until endStroke are one undo step.
   */
  beginStroke(): void;
  endStroke(): void;
  /** Set the selected pattern's length, 1..MAX_STEPS. */
  setPatternLength(track: TrackId, length: number): void;
  /** Transform the selected pattern. Transpose only applies to the bass and chord tracks (no-op elsewhere). */
  patternOp(track: TrackId, op: PatternOp): void;
  copyPattern(track: TrackId): void;
  /** Paste over the selected pattern if the clipboard kind fits the track; otherwise a no-op. */
  pastePattern(track: TrackId): void;
  /** Copy the settings of a group: the sound of an instrument, a mixer channel, the filter or an effect. */
  copySettings(group: SettingsGroup): void;
  /** Set a group to the copied settings, as one undo step, if they are of its kind; otherwise a no-op. */
  pasteSettings(group: SettingsGroup): void;
  /** Hear a sound without the transport (starts audio if needed). */
  /** Hear a drum voice; a pad of the sampler `pitch` semitones higher (-12..12), as a pitched hit plays it. */
  auditionDrum(device: DrumId, voiceIndex: number, pitch?: number): void;
  auditionBass(device: BassId, step: number): void;
  /** Hear the chord on a step of the chord track's selected pattern. */
  auditionChord(step: number): void;
  /** Hear a key of the bass roll's keyboard (0..12 above its base C). */
  auditionBassNote(device: BassId, note: number): void;
  /** Hear a chord of this type on a key of the chord roll's keyboard (0..12). */
  auditionChordNote(note: number, chordType: number): void;

  // --- arrangement (song mode) ----------------------------------------------------------------
  /** pattern = 0..PATTERN_COUNT-1, or -1 for silence. */
  setArrangementCell(track: TrackId, bar: number, pattern: number): void;
  /** Several cells at once, as one undo step. */
  setArrangementCells(cells: { track: TrackId; bar: number; pattern: number }[]): void;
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
  /** The document and the audio of its samples, as the bytes of a song file (model/file.ts). */
  exportSongFile(): Uint8Array;
  /** Load a song file: one with samples, or the JSON of the files from before them. Fails as importSongText does. */
  importSongFile(bytes: Uint8Array): boolean;
  /**
   * Put a recording on a pad of the sampler (0..PAD_COUNT-1), or (null) take the pad's recording
   * away. One undo step. The audio is as sampleFromAudio (model/samples.ts) makes it.
   */
  setSample(pad: number, sample: { name: string; data: SampleData } | null): void;
  /**
   * Fit the recording on a pad to `steps` steps (1..MAX_FIT_STEPS: the pad plays all of it in
   * that many, at the song's tempo), or (null) play it at the speed its Tune knob says. One undo
   * step; a pad without a recording is left as it is.
   */
  setSampleFit(pad: number, steps: number | null): void;
  /**
   * Change how a pad plays its recording: its In and Out marks (frames), its direction and its
   * fades (frames, in the order it plays), and its fit. Each field given is set; null puts it
   * back as it is plainly. Changes of the same fields of a pad in a quick run (a drag) are one
   * undo step; a pad without a recording is left as it is.
   */
  editSample(pad: number, change: { [K in keyof SampleEdit]?: SampleEdit[K] | null }): void;
  /**
   * Copy a pad: its recording, how it plays it (marks, fit, direction, fades) and its knobs.
   * Nothing happens on a pad without a recording that is here. In this window only.
   */
  copyPad(pad: number): void;
  /** Put the copied pad on a pad, in place of its recording and its knobs: one undo step. */
  pastePad(pad: number): void;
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
