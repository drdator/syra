/**
 * The application store (see ./types for the contract the UI relies on).
 *
 * Structure:
 *  - `state` is a Solid store. Ordinary edits update by path so only readers of the touched
 *    leaf re-run; whole-song replacements go through `reconcile` so unchanged leaves stay quiet.
 *  - Every document change is forwarded to the engine with the narrowest Engine call, always as
 *    plain cloned data (never the store proxy, never an object the store will later mutate).
 *  - History is snapshot based: before a change, a snapshot of the song is pushed, unless the
 *    change belongs to the currently open "group" (a gesture, a burst of setParam on one control,
 *    a recording pass).
 *  - Recording (playing + song mode + record armed) turns knob moves into automation and pattern
 *    selections into arrangement cells; see the "recording" section.
 */
import { batch } from 'solid-js';
import { createStore, reconcile, unwrap } from 'solid-js/store';
import { nativeHost } from '../engine/native';
import type { Engine, EnginePosition, MeterLevels } from '../engine/types';
import {
  BASS_BASE_NOTE,
  DEVICE_IDS,
  KIT_VOICES,
  PAD_COUNT,
  PAD_VOICE_PARAMS,
  MAX_SONG_BARS,
  MAX_STEPS,
  MAX_SECTION_NAME,
  MAX_TEMPO,
  MIN_TEMPO,
  PATTERN_COUNT,
  STEPS_PER_BAR,
  TRACK_IDS,
  type BassId,
  type DrumId,
  type TrackId,
} from '../model/ids';
import { CHORD_COUNT, chordRoot } from '../model/chords';
import { clampParam, isParamId, paramSpec, type ParamId } from '../model/params';
import type {
  AnyPattern,
  Arrangement,
  AutomationEvent,
  BassPattern,
  BassStep,
  ChordPattern,
  ChordStep,
  DrumHit,
  DrumPattern,
  LoopRegion,
  PcfPattern,
  PlayMode,
  SectionMode,
  Song,
  TempoPoint,
} from '../model/types';
import { createEmptySong } from '../model/factory';
import { DRUM_EXTRAS, DRUM_EXTRA_KEYS, MAX_PITCH, drumPatternFor, hasPitch, drumTable, type DrumExtra } from '../model/rolls';
import {
  chaseAt,
  ensureAnchor,
  eventsBetween,
  insertEvent,
  isRamped,
  paramPoints,
  removeParam,
  removeRange,
  replaceParamEvents,
  setAnchorValue,
  simplifyPoints,
  truncateEvents,
  valueAt,
} from '../model/automation';
import {
  clearPattern,
  clonePattern,
  isBassTrack,
  isChordTrack,
  isDrumTrack,
  randomizePattern,
  shiftPattern,
  transposeBass,
  transposeChord,
} from '../model/ops';
import { normalizePattern, songFromJson, songToJson } from '../model/serialize';
import { copySettings as settingsOf, isSettingsGroup, normalizeSettingsClip, pasteSettings as settingsInto, type SettingsClip, type SettingsGroup } from '../model/settings';
import { decodeShare, encodeShare } from '../model/share';
import { createDemoSong } from '../model/demo';
import { appendSections, blankLiveSong, dropSections, sectionAt, trimSections, type Appended, type NewSection } from '../model/live';
import { clampTempo, rampTempo, truncateTempo } from '../model/tempo';
import type { AppState, AppStore, Actions, Notice, PatternOp } from './types';
import { fallenMeters } from './meters';
import { browserSampleStore, type SampleStore } from './sampleStore';
import { songFromFile, songToFile } from '../model/file';
import {
  MAX_SAMPLE_FRAMES,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  SAMPLE_EDIT_KEYS,
  isFitSteps,
  sampleBank,
  sampleRef,
  sampleRefWith,
  type SampleData,
  type SampleEdit,
  type SampleRef,
} from '../model/samples';

export * from './types';

export interface StoreOptions {
  /** Where the song is autosaved. Defaults to window.localStorage when available. */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** URL fragment to load a shared song from. Defaults to window.location.hash when available. */
  hash?: string;
  /**
   * Where the audio of the song's samples is kept between visits (the autosaved song only names
   * them). Defaults to the browser's IndexedDB when there is autosave and it is available.
   */
  samples?: SampleStore | null;
}

/** localStorage key of the autosaved song. */
export const AUTOSAVE_KEY = 'syra.song.v1';
/**
 * localStorage key of the copied pattern, as { track, pattern }: the track it was copied from and
 * the pattern. Every window of the app reads it, so a pattern copied in one can be pasted in
 * another, and after a reload.
 */
export const CLIPBOARD_KEY = 'syra.clipboard.v1';
/** localStorage key of the copied settings (a SettingsClip), shared by the windows like the copied pattern. */
export const SETTINGS_KEY = 'syra.settings.v1';
export const AUTOSAVE_DELAY_MS = 500;
/** Where the web app lives: what a share link made inside the iOS app points to. */
export const PUBLIC_URL = 'https://dator.dev/syra/';
/** Un-gestured edits of the same control within this window are one undo step. */
export const COALESCE_MS = 500;
export const HISTORY_LIMIT = 100;
export const NOTICE_MS = 4000;
/** Recorded automation is sent to the engine at most this often (and at gesture end). */
export const AUTOMATION_PUSH_MS = 250;
/** At most one recorded event per param per this many ms (about 50 per second). */
export const RECORD_MIN_INTERVAL_MS = 20;
/** Recorded events never land exactly on t = 0, which belongs to the anchor. */
const MIN_RECORD_T = 0.01;

type Storageish = NonNullable<StoreOptions['storage']>;

const clone = <T>(x: T): T => structuredClone(unwrap(x));

function defaultStorage(): Storageish | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null; // access itself can throw (blocked cookies, sandboxed iframes)
  }
}

function zeroMeters(): MeterLevels {
  const devices = {} as MeterLevels['devices'];
  for (const d of DEVICE_IDS) devices[d] = 0;
  return { devices, master: [0, 0] };
}

function automatedRecord(events: readonly AutomationEvent[]): Partial<Record<ParamId, boolean>> {
  const out: Partial<Record<ParamId, boolean>> = {};
  for (const e of events) out[e.p] = true;
  return out;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createAppStore(engine: Engine, options: StoreOptions = {}): AppStore {
  const storage: Storageish | null = 'storage' in options ? (options.storage ?? null) : defaultStorage();
  const hash = options.hash ?? (typeof window !== 'undefined' ? window.location.hash : '');
  const sampleStore: SampleStore | null = 'samples' in options ? (options.samples ?? null) : storage && !('storage' in options) ? browserSampleStore() : null;

  // --- initial song ----------------------------------------------------------------------------
  function loadAutosave(): Song | null {
    if (!storage) return null;
    try {
      const text = storage.getItem(AUTOSAVE_KEY);
      return text ? songFromJson(text) : null;
    } catch {
      return null; // unreadable storage or a corrupt save: fall back to the demo
    }
  }
  const initial = loadAutosave() ?? createDemoSong();

  const [state, setState] = createStore<AppState>({
    song: initial,
    live: { ...initial.params },
    transport: { playing: false, mode: 'pattern', recording: false, live: false, hold: false, advance: false, rolling: false, played: 0, tempo: initial.tempo, step: 0, bar: 0, startBar: 0, jumpBar: null },
    audio: 'off',
    audioError: null,
    active: { ...initial.selected },
    meters: zeroMeters(),
    automated: automatedRecord(initial.automation),
    queued: {},
    canUndo: false,
    canRedo: false,
    doc: 0,
    sampleRev: 0,
    clipboard: null,
    padClip: null,
    padAt: new Array<number>(PAD_COUNT).fill(-1),
    settingsClip: null,
    exportProgress: null,
    notice: null,
  });

  /** Plain deep copy of the current song (for the engine, history, saving). */
  const snapshot = (): Song => clone(state.song);
  /** The automation list as plain data (model helpers never see the proxy). */
  const rawEvents = (): AutomationEvent[] => unwrap(state.song.automation);

  let disposed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  function later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  }
  function cancel(id: ReturnType<typeof setTimeout> | null) {
    if (id !== null) {
      clearTimeout(id);
      timers.delete(id);
    }
  }

  // --- notices -----------------------------------------------------------------------------------
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  function notify(kind: Notice['kind'], text: string) {
    cancel(noticeTimer);
    setState('notice', { kind, text });
    noticeTimer = later(() => {
      noticeTimer = null;
      setState('notice', null);
    }, NOTICE_MS);
  }

  // --- autosave --------------------------------------------------------------------------------
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  function saveNow() {
    cancel(saveTimer);
    saveTimer = null;
    if (!storage) return;
    try {
      storage.setItem(AUTOSAVE_KEY, songToJson(snapshot()));
    } catch {
      // Quota exceeded or storage disabled: autosave is best effort.
    }
    saveSamples();
  }
  /** The audio of the samples the song names, kept beside the autosaved song (and no other audio). */
  function saveSamples() {
    if (!sampleStore) return;
    const ids = (unwrap(state.song).samples ?? []).flatMap((s) => (s ? [s.id] : []));
    const audio = new Map<string, SampleData>();
    for (const id of ids) {
      const data = sampleBank.get(id);
      if (data) audio.set(id, data);
    }
    void sampleStore.keep(ids, audio).catch(() => {
      // Best effort, like the song itself.
    });
  }
  function scheduleSave() {
    if (!storage || disposed) return;
    cancel(saveTimer);
    saveTimer = later(saveNow, AUTOSAVE_DELAY_MS);
  }

  // --- history -----------------------------------------------------------------------------------
  const past: Song[] = [];
  const future: Song[] = [];
  /** The document each undo step was a part of (see AppState.doc), and the last number given out. */
  const docOf = new WeakMap<Song, number>();
  let lastDoc = 0;
  /** The song as it is, for the history: it remembers which document it is. */
  function step(): Song {
    const song = snapshot();
    docOf.set(song, state.doc);
    return song;
  }
  /** The open undo group: further changes with the same key do not push a new step. */
  let group: { key: string; time: number; sticky: boolean } | null = null;
  let editCounter = 0;

  function updateHistoryFlags() {
    setState({ canUndo: past.length > 0, canRedo: future.length > 0 });
  }

  /**
   * Call BEFORE changing the song. Pushes an undo step unless `key` names the open group
   * (sticky groups stay open until closed explicitly; others expire after COALESCE_MS).
   * Every change schedules an autosave.
   */
  function checkpoint(key: string = `edit:${++editCounter}`, sticky = false) {
    const now = Date.now();
    if (group && group.key === key && (group.sticky || now - group.time <= COALESCE_MS)) {
      group.time = now;
    } else {
      past.push(step());
      if (past.length > HISTORY_LIMIT) past.shift();
      future.length = 0;
      group = { key, time: now, sticky };
      updateHistoryFlags();
    }
    scheduleSave();
  }

  function closeGroup(key?: string) {
    if (!group) return;
    if (key === undefined || group.key === key) group = null;
  }

  // --- transport helpers -------------------------------------------------------------------------
  const recordingActive = () =>
    state.transport.playing && state.transport.mode === 'song' && state.transport.recording;
  const liveActive = () =>
    state.transport.playing && state.transport.mode === 'song' && state.transport.live && !state.transport.recording;

  /** Automated params the user has taken over in Live (the engine has them latched). */
  const latched = new Set<ParamId>();
  function releaseLatches() {
    if (latched.size === 0) return;
    latched.clear();
    engine.releaseLatches();
  }

  /** Last position from the engine and when it arrived (wall clock), for fractional song time. */
  let lastPos: { step: number; wall: number } = { step: 0, wall: 0 };
  /** Rolling sets: bars cut off the front since the engine last loaded the song (its count matches once it has them). */
  let trimmed = 0;
  /** The sections cut off so far, oldest first. */
  let played: { number: number; section: NewSection }[] = [];
  /** Patterns an agent named in this set (Actions.namedPatterns). */
  let named = new Map<string, AnyPattern>();
  /** Forces a chase on the next position update (mode change, whole-song load). */
  let needChase = true;

  /** Current song time in steps, interpolated between position updates. */
  function songTimeNow(): number {
    if (!state.transport.playing) return state.transport.startBar * STEPS_PER_BAR;
    const stepSeconds = 60 / state.song.tempo / 4;
    const frac = Math.min(0.99, Math.max(0, (Date.now() - lastPos.wall) / 1000 / stepSeconds));
    return Math.round((lastPos.step + frac) * 1000) / 1000;
  }

  /**
   * Display: every automated param shows its value at song time t (on a ramp, the point on it),
   * except a knob a hand is on (one held while recording, or one whose automation the hand has
   * set aside), which shows the hand.
   */
  function chaseLive(t: number) {
    const values = chaseAt(rawEvents(), t);
    const holding = recordingActive();
    batch(() => {
      for (const [p, v] of values) {
        if (held.has(p) || latched.has(p) || (holding && gestures.has(p))) continue;
        if (state.live[p] !== v) setState('live', p, v);
      }
    });
  }

  /** live := song.params; the engine gets back the values automation had moved away. */
  function restoreLive() {
    batch(() => {
      for (const p of Object.keys(state.automated) as ParamId[]) {
        const v = state.song.params[p];
        if (state.live[p] !== v) {
          setState('live', p, v);
          engine.setParam(p, v);
        }
      }
      setState('live', reconcile({ ...unwrap(state.song.params) }));
    });
  }

  // --- automation push (debounced) ----------------------------------------------------------------
  let automationTimer: ReturnType<typeof setTimeout> | null = null;
  function pushAutomationNow() {
    cancel(automationTimer);
    automationTimer = null;
    flushPendingRecords();
    let events = clone(state.song.automation);
    // A knob held while recording follows the hand: the old curve ahead of it would pull it back
    // (until the next push) along its ramps.
    if (recordingActive()) {
      for (const [p, g] of gestures) {
        const from = g.prevT;
        if (from !== null) events = events.filter((e) => e.p !== p || e.t <= from);
      }
    }
    // A control a hand has taken from its automation: the engine plays on without its curve.
    if (held.size > 0) events = events.filter((e) => !held.has(e.p));
    engine.setAutomation(events);
  }
  function scheduleAutomationPush() {
    if (automationTimer === null) automationTimer = later(pushAutomationNow, AUTOMATION_PUSH_MS);
  }

  function setAutomation(events: AutomationEvent[]) {
    setState('song', 'automation', events);
    // Keep `automated` in sync (remove keys that disappeared, add new ones).
    const next = automatedRecord(events);
    batch(() => {
      for (const p of Object.keys(state.automated) as ParamId[]) if (!next[p]) setState('automated', p, undefined);
      for (const p of Object.keys(next) as ParamId[]) if (!state.automated[p]) setState('automated', p, true);
    });
    // A held control whose automation is gone has nothing left to be held against.
    for (const p of held) if (!next[p]) held.delete(p);
  }

  // --- recording ---------------------------------------------------------------------------------
  /** State of the current recording pass (null when not recording). */
  let pass: {
    /** Tracks whose pattern the user chose during this pass, and the pattern. */
    touched: Map<TrackId, number>;
  } | null = null;
  /** Per param: last recorded value/time and a thinned-out value waiting to be written. */
  const recLast = new Map<ParamId, { v: number; wall: number; pending: AutomationEvent | null }>();
  /** Open gestures; while recording, startT/prevT track the region being overwritten. */
  const gestures = new Map<ParamId, { startT: number | null; prevT: number | null; base: AutomationEvent[] | null }>();
  /**
   * Automated controls that a hand has taken from their automation: the hand moved them while the
   * song played and nothing was recorded. Until it lets go, such a control stays where the hand
   * puts it (the engine gets the automation without its curve, the display does not follow the
   * curve), and none of that is written into the song. Then its automation takes over again.
   * With Live on it is not held but latched (see `latched`): it stays after the hand lets go.
   */
  const held = new Set<ParamId>();

  /** Whether a hand moving this control now takes it from its automation (see `held`). */
  const handTakesOver = (id: ParamId) =>
    gestures.has(id) &&
    state.automated[id] === true &&
    state.transport.playing &&
    state.transport.mode === 'song' &&
    !state.transport.recording &&
    !state.transport.live;

  /** The song stopped, or left song mode, under a held control: the engine gets its curve back. */
  function dropHeld() {
    if (held.size === 0) return;
    held.clear();
    pushAutomationNow();
  }

  function ensurePass() {
    if (!pass) pass = { touched: new Map() };
    return pass;
  }

  function flushPendingRecords() {
    let events = rawEvents();
    let changed = false;
    for (const [p, rec] of recLast) {
      if (rec.pending) {
        events = insertEvent(events, rec.pending);
        rec.v = rec.pending.v;
        rec.pending = null;
        changed = true;
      }
    }
    if (changed) setAutomation(events);
  }

  /** How far (in knob range) thinning a recording may move its curve. */
  const RECORD_SIMPLIFY = 0.004;

  function endPass() {
    if (!pass && recLast.size === 0) return;
    const hadWrites = recLast.size > 0;
    if (hadWrites) {
      // A knob recorded a value every few milliseconds: keep the points its curve needs.
      flushPendingRecords();
      let events = rawEvents();
      for (const p of recLast.keys()) {
        if (!isRamped(p)) continue;
        const before = paramPoints(events, p);
        const after = simplifyPoints(before, RECORD_SIMPLIFY);
        if (after.length < before.length) events = replaceParamEvents(events, p, after);
      }
      setAutomation(events);
    }
    if (hadWrites || automationTimer !== null) pushAutomationNow();
    recLast.clear();
    for (const g of gestures.values()) {
      g.startT = null;
      g.prevT = null;
      g.base = null;
    }
    pass = null;
    closeGroup('record');
  }

  function recordParam(id: ParamId, v: number) {
    const loop = state.song.arrangement.loop;
    const songEnd = state.song.arrangement.length * STEPS_PER_BAR;
    const t = Math.min(songEnd - 0.001, Math.max(MIN_RECORD_T, songTimeNow()));
    ensurePass();
    checkpoint('record', true);

    // The anchor carries the pre-recording value (song.params is not changed while recording).
    let events = ensureAnchor(rawEvents(), id, state.song.params[id]);

    // A knob glides between points: where the hand takes over, the curve jumps from where it was.
    const g = gestures.get(id);
    const takeover = isRamped(id) && (!g || g.prevT === null);
    const wasAt = valueAt(events, id, t, state.song.params[id]);
    if (takeover && g) g.base = events;

    // Inside a gesture, wipe the old curve over the stretch this pass has covered so far.
    if (g) {
      if (g.startT === null) g.startT = t;
      let from: number;
      if (g.prevT === null) from = g.startT - 1e-9;
      else if (t < g.prevT) from = loop.enabled ? loop.start * STEPS_PER_BAR : t - 1e-9; // wrapped
      else from = g.prevT;
      events = removeRange(events, id, from, t);
      g.prevT = t;
    }

    // Thinning: no event for an unchanged value, at most one per RECORD_MIN_INTERVAL_MS.
    const now = Date.now();
    const rec = recLast.get(id);
    if (takeover) {
      if (wasAt !== v) events = insertEvent(events, { t, p: id, v: wasAt });
      events = insertEvent(events, { t, p: id, v });
      recLast.set(id, { v, wall: now, pending: null });
    } else if (rec && rec.pending === null && rec.v === v) {
      // unchanged: nothing to write
    } else if (rec && now - rec.wall < RECORD_MIN_INTERVAL_MS) {
      rec.pending = { t, p: id, v };
    } else {
      events = insertEvent(events, { t, p: id, v });
      recLast.set(id, { v, wall: now, pending: null });
    }
    setAutomation(events);
    setState('live', id, v);
    engine.setParam(id, v);
    scheduleAutomationPush();
  }

  /** The bar that plays after `bar` (honours the loop), or -1 at the end of the song. */
  function nextBar(bar: number): number {
    const { length, loop } = state.song.arrangement;
    if (loop.enabled && bar + 1 === loop.end) return loop.start;
    return bar + 1 < length ? bar + 1 : -1;
  }

  /** Recording: write the touched tracks' patterns into `bar`. */
  function paintBar(bar: number) {
    if (!pass || pass.touched.size === 0 || bar < 0 || bar >= state.song.arrangement.length) return;
    const changes: [TrackId, number][] = [];
    for (const [track, pattern] of pass.touched) {
      if (state.song.arrangement.tracks[track][bar] !== pattern) changes.push([track, pattern]);
    }
    if (!changes.length) return;
    checkpoint('record', true);
    batch(() => {
      for (const [track, pattern] of changes) setState('song', 'arrangement', 'tracks', track, bar, pattern);
    });
    engine.setArrangement(clone(state.song.arrangement));
  }

  /**
   * While stopped, the position readout and the arrangement playhead show where Play will start
   * from (there is no pause/resume): the start bar in song mode, the top in pattern mode. Without
   * this a stopped transport keeps showing the step it happened to stop on, which after a mode
   * switch belongs to the other mode's time line.
   */
  function showHome() {
    if (state.transport.playing) return;
    const bar = state.transport.mode === 'song' ? state.transport.startBar : 0;
    setState('transport', { step: bar * STEPS_PER_BAR, bar });
  }

  // --- engine subscriptions ---------------------------------------------------------------------
  const unsubPosition = engine.onPosition((report: EnginePosition) => {
    if (disposed) return;
    // Reported before the engine had the latest cut: in song time from before it.
    const behind = (trimmed - report.trimmed) * STEPS_PER_BAR;
    const pos = behind > 0 && report.mode === 'song' ? { ...report, step: Math.max(0, report.step - behind), bar: Math.max(0, report.bar - behind / STEPS_PER_BAR) } : report;
    const wasPlaying = state.transport.playing;
    const prevStep = lastPos.step;
    lastPos = { step: pos.step, wall: Date.now() };
    batch(() => {
      setState('transport', { playing: pos.playing, step: pos.step, bar: pos.bar, tempo: pos.playing ? pos.tempo : state.song.tempo });
      // A waiting jump is over once playback is at the top of its bar, or has stopped.
      const jump = state.transport.jumpBar;
      if (jump !== null && (!pos.playing || (pos.bar === jump && pos.step % STEPS_PER_BAR === 0))) {
        setState('transport', 'jumpBar', null);
      }
      if (!pos.playing) {
        showHome();
        for (const t of TRACK_IDS) setState('active', t, state.song.selected[t]);
        // Stopping makes the waiting changes at once. The engine reports each of them as well;
        // whichever arrives first counts.
        for (const id of Object.keys(state.queued) as ParamId[]) {
          const v = state.queued[id];
          setState('queued', id, undefined);
          if (v !== undefined) changeParam(id, v, 'changed');
        }
        if (wasPlaying) {
          latched.clear(); // the engine lets go of them when it stops
          setState('transport', 'advance', false);
          dropHeld();
          endPass();
          if (pos.mode === 'song' || state.transport.mode === 'song') restoreLive();
        }
        return;
      }
      for (const t of TRACK_IDS) setState('active', t, pos.active[t]);
      if (state.transport.mode !== 'song' || pos.mode !== 'song') return;
      // The engine forgets an advance once playback is in another section.
      const arr = state.song.arrangement;
      if (state.transport.advance && sectionAt(arr, pos.bar) !== sectionAt(arr, Math.floor(prevStep / STEPS_PER_BAR))) {
        setState('transport', 'advance', false);
      }

      // Automation display: chase on start/jump, otherwise apply the events just reached.
      const jumped = !wasPlaying || needChase || pos.step !== prevStep + 1;
      needChase = false;
      void prevStep;
      // Every step, so knobs follow their ramps (not only the points).
      chaseLive(pos.step);
      if (jumped || pos.step % STEPS_PER_BAR === 0) {
        if (recordingActive()) {
          paintBar(pos.bar);
          paintBar(nextBar(pos.bar));
        }
        // Follow: the editors show what the arrangement plays (not an undo step, no autosave).
        const bar = pos.bar;
        if (bar >= 0 && bar < state.song.arrangement.length) {
          for (const t of TRACK_IDS) {
            const p = state.song.arrangement.tracks[t][bar];
            if (p >= 0) setState('song', 'selected', t, p);
          }
        }
      }
      // Last: from here on the song and its time are the shortened ones.
      if (rollingActive()) {
        const cur = sectionAt(arr, pos.bar);
        if (cur >= 0 && arr.sections[cur].start > 0) cutPlayed(cur);
      }
    });
  });

  // The meters go up at once and fall at a steady rate: by as much as the time since the last
  // report allows (a quarter of a second at most, should the reports have paused).
  let meterAt = 0;
  const unsubMeter = engine.onMeter((levels) => {
    if (disposed) return;
    const now = performance.now();
    const seconds = Math.min(0.25, Math.max(0, (now - meterAt) / 1000));
    meterAt = now;
    setState('meters', reconcile(fallenMeters(unwrap(state.meters), levels, seconds)));
    // Where the pads play: changed only where it moved, so a view of a silent pad is left alone.
    for (let i = 0; i < PAD_COUNT; i++) {
      const at = levels.pads?.[i];
      const v = typeof at === 'number' && Number.isFinite(at) ? at : -1;
      if (state.padAt[i] !== v) setState('padAt', i, v);
    }
  });

  const unsubQueued = engine.onQueuedParam((id, v) => {
    // A change that was taken back or replaced in the meantime is not ours any more.
    if (disposed || state.queued[id] !== v) return;
    setState('queued', id, undefined);
    changeParam(id, v, 'never');
  });

  // --- audio -------------------------------------------------------------------------------------
  let starting: Promise<void> | null = null;
  function startAudio(): Promise<void> {
    if (state.audio === 'on') return Promise.resolve();
    if (starting) return starting;
    setState({ audio: 'starting', audioError: null });
    starting = (async () => {
      try {
        await engine.start();
        if (disposed) return;
        setState('audio', 'on');
        trimmed = 0;
        engine.loadSong(snapshot());
        engine.setMode(state.transport.mode);
        engine.setLive(state.transport.live);
        engine.setHold(state.transport.hold);
      } catch (err) {
        setState({ audio: 'error', audioError: errorText(err) || 'Audio could not be started.' });
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  /** Run `fn` with audio on, starting it first if needed (fn is skipped if starting fails). */
  function withAudio(fn: () => void) {
    if (state.audio === 'on') fn();
    else
      void startAudio().then(() => {
        if (state.audio === 'on' && !disposed) fn();
      });
  }

  function play() {
    withAudio(() => {
      needChase = true;
      setState('transport', 'jumpBar', null); // starting over drops a jump that waits
      if (state.transport.mode === 'song') engine.play(state.transport.startBar);
      else engine.play();
    });
  }

  function stop() {
    engine.stop();
  }

  function setMode(mode: PlayMode) {
    if (mode !== 'pattern' && mode !== 'song') return;
    if (state.transport.mode === mode) return;
    const wasSong = state.transport.mode === 'song';
    setState('transport', { mode, jumpBar: null });
    engine.setMode(mode);
    latched.clear(); // a mode change stops the engine, which lets go of them
    needChase = true;
    showHome();
    if (wasSong) {
      dropHeld();
      endPass();
      restoreLive();
    }
  }

  function setRecording(on: boolean) {
    if (state.transport.recording === on) return;
    setState('transport', 'recording', on);
    if (on) releaseLatches();
    else endPass();
  }

  function setLive(on: boolean) {
    if (state.transport.live === on) return;
    setState('transport', 'live', on);
    engine.setLive(on);
    if (!on) {
      releaseLatches();
      setState('transport', 'advance', false);
    }
  }

  function setHold(on: boolean) {
    if (state.transport.hold === on) return;
    setState('transport', 'hold', on);
    engine.setHold(on);
  }

  function nextSection() {
    if (state.transport.advance) return;
    setState('transport', 'advance', true);
    engine.setAdvance(true);
  }

  function skipSection() {
    engine.skipSection();
  }

  // --- rolling live sets -------------------------------------------------------------------------
  const rollingActive = () => state.transport.rolling && liveActive();

  /** Cut the bars before section `upTo` off the song, which plays on from the same place. */
  function cutPlayed(upTo: number) {
    const tempo = state.song.tempo;
    const r = trimSections(snapshot(), upTo);
    const first = state.transport.played;
    played = played.concat(r.cut.map((section, k) => ({ number: first + k, section })));
    trimmed += r.bars;
    lastPos = { ...lastPos, step: Math.max(0, lastPos.step - r.bars * STEPS_PER_BAR) };
    // Every undo step is a song from before the cut, which no longer fits where playback is.
    past.length = 0;
    future.length = 0;
    group = null;
    updateHistoryFlags();
    const song = r.song;
    batch(() => {
      setState('song', reconcile(song));
      setState('automated', reconcile(automatedRecord(song.automation)));
      const step = Math.max(0, state.transport.step - r.bars * STEPS_PER_BAR);
      setState('transport', {
        played: first + r.cut.length,
        step,
        bar: Math.floor(step / STEPS_PER_BAR),
        startBar: Math.max(0, state.transport.startBar - r.bars),
        // A jump that waits was for a bar of the song as it was (the engine moves its own the same way).
        jumpBar: state.transport.jumpBar === null ? null : Math.max(0, state.transport.jumpBar - r.bars),
      });
    });
    cancel(automationTimer);
    automationTimer = null;
    engine.atomically(() => {
      engine.shiftBack(r.bars);
      if (song.tempo !== tempo) engine.setTempo(song.tempo);
      engine.setTempoMap(clone(song.tempoMap));
      for (const f of r.freed) engine.setPattern(f.track, f.index, clone(song.patterns[f.track][f.index]));
      engine.setArrangement(clone(song.arrangement));
      engine.setAutomation(clone(song.automation));
    });
    scheduleSave();
  }

  function setRolling(on: boolean) {
    setState('transport', 'rolling', on);
  }

  /** Write a new arrangement and automation (and patterns) in one undo step and one engine update. */
  function installArrangement(
    patterns: Appended['patterns'],
    arrangement: Arrangement,
    events: AutomationEvent[],
    tempoMap: TempoPoint[],
    params: Appended['params'] = {},
    tempo = state.song.tempo,
  ) {
    checkpoint();
    closeGroup();
    const starts = Object.entries(params) as [ParamId, number][];
    batch(() => {
      setState('song', 'tempo', tempo);
      setState('song', 'tempoMap', reconcile(tempoMap));
      if (!state.transport.playing) setState('transport', 'tempo', tempo);
      for (const [p, v] of starts) {
        setState('song', 'params', p, v);
        setState('live', p, v);
      }
      for (const w of patterns) setState('song', 'patterns', w.track, w.index, reconcile(w.pattern) as never);
      setState('song', 'arrangement', reconcile(arrangement));
      setState('song', 'automation', reconcile(events));
      setState('automated', reconcile(automatedRecord(events)));
      keepBarsInside(arrangement.length);
    });
    cancel(automationTimer);
    automationTimer = null;
    engine.atomically(() => {
      engine.setTempo(tempo);
      engine.setTempoMap(clone(tempoMap));
      for (const [p, v] of starts) engine.setParam(p, v);
      for (const w of patterns) engine.setPattern(w.track, w.index, clone(w.pattern));
      engine.setArrangement(clone(arrangement));
      engine.setAutomation(clone(events));
    });
    scheduleSave();
  }

  /** The section playing (or where Play starts): what live changes must leave alone. */
  const playingSection = () =>
    sectionAt(state.song.arrangement, state.transport.playing ? state.transport.bar : state.transport.startBar);

  function appendSectionsAction(list: NewSection[], replaceFrom?: number): Appended {
    let base = snapshot();
    if (replaceFrom !== undefined) {
      if (!Number.isInteger(replaceFrom) || replaceFrom <= playingSection() || replaceFrom >= base.arrangement.sections.length) {
        throw new Error(`section ${replaceFrom} is not one that is still to come`);
      }
      base = { ...base, ...dropSections(base, replaceFrom) };
    }
    const r = appendSections(base, list);
    installArrangement(r.patterns, r.arrangement, r.automation, r.tempoMap, r.params, r.tempo);
    return r;
  }

  function dropPendingSections(index?: number) {
    const arr = state.song.arrangement;
    const playing = playingSection();
    const from = index ?? playing + 1;
    if (from <= playing || from >= arr.sections.length) return;
    const r = dropSections(snapshot(), from);
    installArrangement([], r.arrangement, r.automation, r.tempoMap);
  }

  function updateSection(index: number, patch: { name?: string; mode?: SectionMode }) {
    const sec = state.song.arrangement.sections[index];
    if (!sec) return;
    const name = typeof patch.name === 'string' ? patch.name.slice(0, MAX_SECTION_NAME) : sec.name;
    const mode = patch.mode === 'loop' || patch.mode === 'once' ? patch.mode : sec.mode;
    if (name === sec.name && mode === sec.mode) return;
    checkpoint();
    closeGroup();
    setState('song', 'arrangement', 'sections', index, { name, mode });
    engine.setArrangement(clone(state.song.arrangement));
    scheduleSave();
  }

  function startLiveSet(name: string, tempo: number) {
    replaceSong(blankLiveSong(name, tempo));
    setMode('song');
    setLive(true);
    setRolling(true);
  }

  function locate(bar: number, now = false) {
    if (!Number.isFinite(bar)) return;
    const b = Math.max(0, Math.min(state.song.arrangement.length - 1, Math.round(bar)));
    setState('transport', 'startBar', b);
    showHome();
    if (!state.transport.playing || state.transport.mode !== 'song') return;
    if (now === true) {
      setState('transport', 'jumpBar', null);
      needChase = true;
      engine.play(b);
    } else {
      // In time: the engine goes there when the bar that plays ends.
      setState('transport', 'jumpBar', b);
      engine.locate(b);
    }
  }

  /** The bars that mark where playback starts and where it goes next stay inside a song of `length` bars. */
  function keepBarsInside(length: number) {
    if (state.transport.startBar >= length) setState('transport', 'startBar', length - 1);
    if (state.transport.jumpBar !== null && state.transport.jumpBar >= length) setState('transport', 'jumpBar', length - 1);
  }

  /**
   * Live: the player's tempo, which the engine glides to and holds (the song is not changed).
   * Recording: a ramp to it over a bar from where playback is, written into the tempo track.
   * Otherwise the song's tempo (and the start of its tempo track).
   */
  function setTempo(bpm: number) {
    if (!Number.isFinite(bpm)) return;
    const v = clampTempo(bpm);
    if (liveActive()) {
      setState('transport', 'tempo', v);
      engine.latchTempo(v);
      return;
    }
    if (recordingActive()) {
      const from = state.transport.step;
      const end = state.song.arrangement.length * STEPS_PER_BAR;
      const to = Math.min(from + STEPS_PER_BAR, end - 0.25);
      if (to <= from) return;
      checkpoint('record', true);
      const map = rampTempo(unwrap(state.song.tempoMap), state.song.tempo, from, to, v);
      setState('song', 'tempoMap', reconcile(map));
      engine.setTempoMap(clone(map));
      scheduleSave();
      return;
    }
    if (v === state.song.tempo) return;
    checkpoint('tempo');
    batch(() => {
      setState('song', 'tempo', v);
      if (state.song.tempoMap.length) setState('song', 'tempoMap', 0, 'bpm', v);
      if (!state.transport.playing || state.transport.mode !== 'song') setState('transport', 'tempo', v);
    });
    if (state.song.tempoMap.length === 0) engine.setTempo(v);
    else
      engine.atomically(() => {
        engine.setTempo(v);
        engine.setTempoMap(clone(state.song.tempoMap));
      });
  }

  function setShuffle(amount: number) {
    if (!Number.isFinite(amount)) return;
    const v = Math.max(0, Math.min(1, amount));
    if (v === state.song.shuffle) return;
    checkpoint('shuffle');
    setState('song', 'shuffle', v);
    engine.setShuffle(v);
  }

  // --- params ------------------------------------------------------------------------------------
  function setParam(id: ParamId, value: number) {
    if (!isParamId(id)) return;
    const v = clampParam(id, value);
    // Setting a control by hand takes back a change that waits for the end of the pattern; the
    // engine has to hear of it even when the value stays the same, to drop its waiting change.
    const waiting = state.queued[id] !== undefined;
    if (waiting) setState('queued', id, undefined);
    if (handTakesOver(id)) holdParam(id, v, waiting);
    else changeParam(id, v, waiting ? 'always' : 'changed');
  }

  /**
   * A hand moves an automated control while the song plays and nothing is recorded: the control
   * goes where the hand puts it, and its automation is set aside until the hand lets go (see
   * `held`). The song is not changed: this is no edit and no undo step.
   */
  function holdParam(id: ParamId, v: number, always: boolean) {
    if (!held.has(id)) {
      held.add(id);
      pushAutomationNow();
    }
    const changed = v !== state.live[id];
    if (changed) setState('live', id, v);
    if (changed || always) engine.setParam(id, v);
  }

  /**
   * Give a control the (clamped) value `v`. The engine is told when that changes the value, or
   * regardless with 'always'; 'never' is for a value the engine already has.
   */
  function changeParam(id: ParamId, v: number, tell: 'changed' | 'always' | 'never') {
    if (recordingActive()) {
      recordParam(id, v);
      return;
    }
    if (state.automated[id] && liveActive()) {
      latched.add(id);
      if (v !== state.live[id]) setState('live', id, v);
      engine.latchParam(id, v);
      return;
    }
    const changed = v !== state.song.params[id] || v !== state.live[id];
    if (v !== state.song.params[id]) {
      if (paramBatch !== null) checkpoint(paramBatch);
      else checkpoint(gestures.has(id) ? `gesture:${id}` : `param:${id}`, gestures.has(id));
      setState('song', 'params', id, v);
      if (state.automated[id]) {
        setAutomation(setAnchorValue(rawEvents(), id, v));
        scheduleAutomationPush();
      }
    }
    if (changed) setState('live', id, v);
    if (tell === 'always' || (changed && tell === 'changed')) engine.setParam(id, v);
  }

  /** While set, every param change belongs to this one undo step (see exclusiveSwitch and setParams). */
  let paramBatch: string | null = null;

  function exclusiveSwitch(id: ParamId, queue = false) {
    if (!isParamId(id)) return;
    const dot = id.indexOf('.');
    const device = id.slice(0, dot);
    const name = id.slice(dot + 1);
    if (!(DEVICE_IDS as readonly string[]).includes(device) || (name !== 'mute' && name !== 'solo')) return;
    const waiting = queue === true && state.transport.playing;
    // Where the clicked switch is, or is heading when the changes are to wait.
    const now = waiting ? (state.queued[id] ?? state.live[id]) : state.live[id];
    const turnOn = Math.round(now) !== 1;
    const key = `switches:${++editCounter}`;
    paramBatch = key;
    try {
      batch(() => {
        for (const d of DEVICE_IDS) {
          const p = `${d}.${name}` as ParamId;
          const v = turnOn && p === id ? 1 : 0;
          if (waiting) queueParam(p, v);
          // A switch that is in place already is left alone (while recording, setParam would
          // write it into the automation), unless a change waits on it that has to be taken back.
          else if (state.live[p] !== v || state.queued[p] !== undefined) setParam(p, v);
        }
      });
    } finally {
      paramBatch = null;
      closeGroup(key);
    }
  }

  function setParams(values: Partial<Record<ParamId, number>>) {
    if (!values || typeof values !== 'object') return;
    const key = `params:${++editCounter}`;
    paramBatch = key;
    try {
      batch(() => {
        for (const id of Object.keys(values) as ParamId[]) {
          const v = values[id];
          if (!isParamId(id) || typeof v !== 'number') continue;
          // One that is in place already is left alone, unless a change waits on it that has to be taken back.
          if (state.live[id] !== clampParam(id, v) || state.queued[id] !== undefined) setParam(id, v);
        }
      });
    } finally {
      paramBatch = null;
      closeGroup(key);
    }
  }

  function queueParam(id: ParamId, value: number) {
    if (!isParamId(id)) return;
    const v = clampParam(id, value);
    if (!state.transport.playing) {
      setParam(id, v);
      return;
    }
    if (v === state.live[id]) {
      // The control is already there: take a waiting change back (setParam makes the engine drop it).
      if (state.queued[id] !== undefined) {
        setState('queued', id, undefined);
        engine.setParam(id, v);
      }
      return;
    }
    setState('queued', id, v);
    engine.queueParam(id, v);
  }

  function beginGesture(id: ParamId) {
    if (!isParamId(id)) return;
    gestures.set(id, { startT: recordingActive() ? songTimeNow() : null, prevT: null, base: null });
  }

  function endGesture(id: ParamId) {
    const g = gestures.get(id);
    gestures.delete(id);
    const wasHeld = held.delete(id);
    if (g && g.prevT !== null && g.base && isRamped(id) && recordingActive()) {
      // Let go: from here the old curve goes on, so jump back to it (if it has more to say).
      flushPendingRecords();
      const end = g.prevT;
      const later = g.base.some((e) => e.p === id && e.t > end);
      if (later) {
        const hand = state.live[id];
        const old = valueAt(g.base, id, end, state.song.params[id]);
        let events = removeRange(rawEvents(), id, end - 1e-9, end);
        events = insertEvent(events, { t: end, p: id, v: hand });
        if (old !== hand) events = insertEvent(events, { t: end, p: id, v: old });
        setAutomation(events);
        setState('live', id, old);
        engine.setParam(id, old);
      }
    }
    closeGroup(`gesture:${id}`);
    // Recorded during this gesture, or held against its automation: the engine gets the curve.
    if (wasHeld || (g && g.startT !== null)) pushAutomationNow();
    // (Live was turned on under the hand, and the hand moved on: the control is latched, and stays.)
    if (wasHeld && !recordingActive() && !latched.has(id)) {
      // Let go: the control is back where its automation has it by now.
      const home = state.song.params[id];
      const playing = state.transport.playing && state.transport.mode === 'song';
      const v = playing ? valueAt(rawEvents(), id, songTimeNow(), home) : home;
      if (state.live[id] !== v) setState('live', id, v);
      engine.setParam(id, v);
    }
  }

  function clearAutomation(id?: ParamId) {
    const events = rawEvents();
    const next = id === undefined ? [] : removeParam(events, id);
    if (next.length === events.length) return;
    const cleared = id === undefined ? (Object.keys(state.automated) as ParamId[]) : [id];
    checkpoint();
    for (const p of cleared) recLast.delete(p);
    cancel(automationTimer);
    automationTimer = null;
    setAutomation(next);
    batch(() => {
      for (const p of cleared) {
        const v = state.song.params[p];
        if (state.live[p] !== v) {
          setState('live', p, v);
          engine.setParam(p, v);
        }
      }
    });
    engine.setAutomation(clone(state.song.automation));
  }

  function setAutomationCurve(id: ParamId, points: readonly { t: number; v: number }[]) {
    if (!isParamId(id) || !Array.isArray(points)) return;
    const end = state.song.arrangement.length * STEPS_PER_BAR;
    const clean: { t: number; v: number }[] = [];
    for (const pt of points) {
      if (!pt || typeof pt.t !== 'number' || !Number.isFinite(pt.t) || !Number.isFinite(pt.v)) continue;
      const t = Math.round(pt.t * 1000) / 1000;
      if (t < 0 || t >= end) continue;
      clean.push({ t, v: clampParam(id, pt.v) });
    }
    const events = rawEvents();
    let start = state.song.params[id];
    let next: AutomationEvent[];
    if (clean.length === 0) next = removeParam(events, id);
    else {
      let last0: number | undefined;
      for (const pt of clean) if (pt.t === 0) last0 = pt.v;
      if (last0 !== undefined) start = last0;
      else clean.unshift({ t: 0, v: start });
      next = replaceParamEvents(events, id, clean);
    }
    const before = paramPoints(events, id);
    const after = paramPoints(next, id);
    if (before.length === after.length && before.every((e, i) => e.t === after[i].t && e.v === after[i].v)) return;

    checkpoint(gestures.has(id) ? `gesture:${id}` : `lane:${id}`, gestures.has(id));
    recLast.delete(id);
    batch(() => {
      setAutomation(next);
      if (start !== state.song.params[id]) setState('song', 'params', id, start);
      // What the control is at now: where the playing song is, or where the song starts.
      const now = state.transport.playing && state.transport.mode === 'song' ? valueAt(next, id, state.transport.step, start) : start;
      if (state.live[id] !== now) {
        setState('live', id, now);
        engine.setParam(id, now);
      }
    });
    scheduleAutomationPush();
  }

  // --- patterns ----------------------------------------------------------------------------------
  const validTrack = (t: TrackId) => (TRACK_IDS as readonly string[]).includes(t);
  const validStep = (s: number) => Number.isInteger(s) && s >= 0 && s < MAX_STEPS;

  function selectPattern(track: TrackId, index: number) {
    if (!validTrack(track) || !Number.isFinite(index)) return;
    const p = Math.max(0, Math.min(PATTERN_COUNT - 1, Math.round(index)));
    if (recordingActive()) {
      // Written into the arrangement from the next bar boundary on, for the rest of the pass.
      ensurePass().touched.set(track, p);
      setState('song', 'selected', track, p);
      paintBar(nextBar(state.transport.bar));
      return;
    }
    if (state.song.selected[track] !== p) {
      setState('song', 'selected', track, p);
      scheduleSave();
    }
    engine.selectPattern(track, p);
    if (!state.transport.playing) setState('active', track, p);
  }

  /** Forward the selected pattern of `track` to the engine. */
  function pushPattern(track: TrackId, index: number) {
    engine.setPattern(track, index, clone(state.song.patterns[track][index]) as AnyPattern);
  }

  /** The open stroke (see beginStroke): the step edits made while it is open are one undo step. */
  let stroke: string | null = null;
  const stepCheckpoint = () => (stroke === null ? checkpoint() : checkpoint(stroke, true));

  function beginStroke() {
    // A key of its own: the edits of no other stroke, before or after, are in its undo step.
    stroke = `stroke:${++editCounter}`;
  }

  function endStroke() {
    if (stroke === null) return;
    closeGroup(stroke);
    stroke = null;
  }

  function setBassStep(device: BassId, step: number, patch: Partial<BassStep>) {
    if (!isBassTrack(device) || !validStep(step) || !patch) return;
    const idx = state.song.selected[device];
    const cur = state.song.patterns[device][idx].steps[step];
    const next: Partial<BassStep> = {};
    if (typeof patch.note === 'number' && Number.isFinite(patch.note)) next.note = Math.max(0, Math.min(12, Math.round(patch.note)));
    if (typeof patch.oct === 'number' && Number.isFinite(patch.oct)) next.oct = Math.max(-1, Math.min(1, Math.round(patch.oct))) as BassStep['oct'];
    for (const k of ['gate', 'accent', 'slide'] as const) if (typeof patch[k] === 'boolean') next[k] = patch[k];
    const keys = (Object.keys(next) as (keyof BassStep)[]).filter((k) => next[k] !== cur[k]);
    if (!keys.length) return;
    stepCheckpoint();
    batch(() => {
      for (const k of keys) setState('song', 'patterns', device, idx, 'steps', step, k, next[k] as never);
    });
    pushPattern(device, idx);
  }

  function setChordStep(step: number, patch: Partial<ChordStep>) {
    if (!validStep(step) || !patch) return;
    const idx = state.song.selected.chord;
    const cur = state.song.patterns.chord[idx].steps[step];
    const next: Partial<ChordStep> = {};
    if (typeof patch.note === 'number' && Number.isFinite(patch.note)) next.note = Math.max(0, Math.min(12, Math.round(patch.note)));
    if (typeof patch.oct === 'number' && Number.isFinite(patch.oct)) next.oct = Math.max(-1, Math.min(1, Math.round(patch.oct))) as ChordStep['oct'];
    if (typeof patch.chord === 'number' && Number.isFinite(patch.chord)) next.chord = Math.max(0, Math.min(CHORD_COUNT - 1, Math.round(patch.chord)));
    for (const k of ['gate', 'accent', 'tie'] as const) if (typeof patch[k] === 'boolean') next[k] = patch[k];
    const keys = (Object.keys(next) as (keyof ChordStep)[]).filter((k) => next[k] !== cur[k]);
    if (!keys.length) return;
    stepCheckpoint();
    batch(() => {
      for (const k of keys) setState('song', 'patterns', 'chord', idx, 'steps', step, k, next[k] as never);
    });
    pushPattern('chord', idx);
  }

  function setDrumHit(device: DrumId, voiceIndex: number, step: number, hit: DrumHit) {
    if (!isDrumTrack(device) || !validStep(step)) return;
    if (!Number.isInteger(voiceIndex) || voiceIndex < 0 || voiceIndex >= KIT_VOICES[device].length) return;
    const h = (hit === 2 ? 2 : hit === 1 ? 1 : 0) as DrumHit;
    const idx = state.song.selected[device];
    if (state.song.patterns[device][idx].rows[voiceIndex][step] === h) return;
    checkpoint();
    batch(() => {
      setState('song', 'patterns', device, idx, 'rows', voiceIndex, step, h);
      // A roll, a chance and a pitch belong to the hit: they go with it.
      if (h === 0) for (const key of DRUM_EXTRA_KEYS) writeDrumExtra(device, idx, key, voiceIndex, step, DRUM_EXTRAS[key].plain);
    });
    pushPattern(device, idx);
  }

  /** Write one value of a pattern's rolls, chances or pitches; a table that says nothing any more is taken away. */
  function writeDrumExtra(device: DrumId, idx: number, key: DrumExtra, voiceIndex: number, step: number, value: number) {
    const { plain } = DRUM_EXTRAS[key];
    const had = unwrap(state.song.patterns[device][idx])[key];
    if ((had?.[voiceIndex]?.[step] ?? plain) === value) return;
    const table = had ? had.map((r) => r.slice()) : drumTable(KIT_VOICES[device].length, plain);
    table[voiceIndex][step] = value;
    const says = table.some((r) => r.some((x) => x !== plain));
    setState('song', 'patterns', device, idx, key, (says ? reconcile(table) : undefined) as never);
  }

  function setDrumExtra(key: DrumExtra, device: DrumId, voiceIndex: number, step: number, value: number) {
    if (!isDrumTrack(device) || !validStep(step) || !Number.isFinite(value)) return;
    if (!Number.isInteger(voiceIndex) || voiceIndex < 0 || voiceIndex >= KIT_VOICES[device].length) return;
    if (key === 'pitch' && !hasPitch(device)) return;
    const { lo, hi, plain } = DRUM_EXTRAS[key];
    const v = Math.max(lo, Math.min(hi, Math.round(value)));
    const idx = state.song.selected[device];
    const p = state.song.patterns[device][idx];
    if (!p.rows[voiceIndex][step]) return; // it belongs to a hit
    if ((p[key]?.[voiceIndex]?.[step] ?? plain) === v) return;
    // A pitch dragged up or down a hit is one undo step.
    checkpoint(key === 'pitch' ? `pitch:${device}:${idx}:${voiceIndex}:${step}` : undefined);
    writeDrumExtra(device, idx, key, voiceIndex, step, v);
    pushPattern(device, idx);
  }

  function setPcfStep(step: number, on: boolean) {
    if (!validStep(step)) return;
    const idx = state.song.selected.pcf;
    if (state.song.patterns.pcf[idx].steps[step] === !!on) return;
    checkpoint();
    setState('song', 'patterns', 'pcf', idx, 'steps', step, !!on);
    pushPattern('pcf', idx);
  }

  function setPatternLength(track: TrackId, length: number) {
    if (!validTrack(track) || !Number.isFinite(length)) return;
    const len = Math.max(1, Math.min(MAX_STEPS, Math.round(length)));
    const idx = state.song.selected[track];
    if (state.song.patterns[track][idx].length === len) return;
    checkpoint();
    setState('song', 'patterns', track, idx, 'length', len);
    pushPattern(track, idx);
  }

  /** Replace a whole pattern (diffed into the store so only changed steps notify). */
  function replacePattern(track: TrackId, idx: number, pattern: AnyPattern) {
    if (JSON.stringify(pattern) === JSON.stringify(unwrap(state.song.patterns[track][idx]))) return;
    checkpoint();
    setState('song', 'patterns', track, idx, reconcile(pattern) as never);
    pushPattern(track, idx);
  }

  function patternOp(track: TrackId, op: PatternOp) {
    if (!validTrack(track)) return;
    const idx = state.song.selected[track];
    const cur = clone(state.song.patterns[track][idx]) as AnyPattern;
    let next: AnyPattern;
    switch (op) {
      case 'clear':
        next = clearPattern(track, cur);
        break;
      case 'shiftLeft':
        next = shiftPattern(cur, -1);
        break;
      case 'shiftRight':
        next = shiftPattern(cur, 1);
        break;
      case 'transposeUp':
      case 'transposeDown':
        if (isBassTrack(track)) next = transposeBass(cur as BassPattern, op === 'transposeUp' ? 1 : -1);
        else if (isChordTrack(track)) next = transposeChord(cur as ChordPattern, op === 'transposeUp' ? 1 : -1);
        else return;
        break;
      case 'randomize':
        next = randomizePattern(track, cur, Math.random);
        break;
      default:
        return;
    }
    replacePattern(track, idx, next);
  }

  type Clip =
    | { kind: 'bass'; pattern: BassPattern }
    | { kind: 'drum'; pattern: DrumPattern }
    | { kind: 'pcf'; pattern: PcfPattern }
    | { kind: 'chord'; pattern: ChordPattern };

  const clipOf = (track: TrackId, p: AnyPattern): Clip =>
    isBassTrack(track)
      ? { kind: 'bass', pattern: p as BassPattern }
      : isDrumTrack(track)
        ? { kind: 'drum', pattern: p as DrumPattern }
        : isChordTrack(track)
          ? { kind: 'chord', pattern: p as ChordPattern }
          : { kind: 'pcf', pattern: p as PcfPattern };

  /** The pattern the windows of the app share (CLIPBOARD_KEY), if there is a readable one. */
  function sharedClip(): Clip | null {
    if (!storage) return null;
    try {
      const o: unknown = JSON.parse(storage.getItem(CLIPBOARD_KEY) ?? 'null');
      if (typeof o !== 'object' || o === null) return null;
      const { track, pattern } = o as { track?: unknown; pattern?: unknown };
      if (typeof track !== 'string' || !validTrack(track as TrackId)) return null;
      return clipOf(track as TrackId, normalizePattern(track as TrackId, pattern));
    } catch {
      return null; // not JSON, or storage that cannot be read
    }
  }

  let clip: Clip | null = sharedClip();
  if (clip) setState('clipboard', clip.kind);

  /** The settings the windows of the app share (SETTINGS_KEY), if there are readable ones. */
  function sharedSettings(): SettingsClip | null {
    if (!storage) return null;
    try {
      return normalizeSettingsClip(JSON.parse(storage.getItem(SETTINGS_KEY) ?? 'null'));
    } catch {
      return null;
    }
  }

  let settingsClip: SettingsClip | null = sharedSettings();
  if (settingsClip) setState('settingsClip', settingsClip.kind);

  // Another window copied something (or the browser's storage was cleared): this one follows.
  const onStorage = (e: StorageEvent) => {
    if (disposed) return;
    if (e.key === CLIPBOARD_KEY || e.key === null) {
      clip = sharedClip();
      setState('clipboard', clip ? clip.kind : null);
    }
    if (e.key === SETTINGS_KEY || e.key === null) {
      settingsClip = sharedSettings();
      setState('settingsClip', settingsClip ? settingsClip.kind : null);
    }
  };
  const listensToStorage = !!storage && typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (listensToStorage) window.addEventListener('storage', onStorage);

  function copySettings(group: SettingsGroup) {
    if (!isSettingsGroup(group)) return;
    settingsClip = settingsOf(group, unwrap(state.live));
    setState('settingsClip', settingsClip.kind);
    if (!storage) return;
    try {
      storage.setItem(SETTINGS_KEY, JSON.stringify(settingsClip));
    } catch {
      // Quota exceeded or storage disabled: the settings can still be pasted in this window.
    }
  }

  function pasteSettings(group: SettingsGroup) {
    if (!settingsClip || !isSettingsGroup(group)) return;
    const values = settingsInto(group, settingsClip);
    if (values) setParams(values);
  }

  function copyPattern(track: TrackId) {
    if (!validTrack(track)) return;
    const p = clone(state.song.patterns[track][state.song.selected[track]]) as AnyPattern;
    clip = clipOf(track, p);
    setState('clipboard', clip.kind);
    if (!storage) return;
    try {
      storage.setItem(CLIPBOARD_KEY, JSON.stringify({ track, pattern: p }));
    } catch {
      // Quota exceeded or storage disabled: the pattern can still be pasted in this window.
    }
  }

  function pastePattern(track: TrackId) {
    if (!clip || !validTrack(track)) return;
    const idx = state.song.selected[track];
    let next: AnyPattern;
    if (clip.kind === 'bass' && isBassTrack(track)) next = clonePattern(clip.pattern);
    else if (clip.kind === 'pcf' && track === 'pcf') next = clonePattern(clip.pattern);
    else if (clip.kind === 'chord' && isChordTrack(track)) next = clonePattern(clip.pattern);
    else if (clip.kind === 'drum' && isDrumTrack(track)) {
      // Rows map by voice index; voices the source lacks stay empty.
      next = drumPatternFor(track, clip.pattern);
    } else return;
    replacePattern(track, idx, next);
  }

  function auditionDrum(device: DrumId, voiceIndex: number, pitch = 0) {
    if (!isDrumTrack(device) || !Number.isInteger(voiceIndex) || voiceIndex < 0 || voiceIndex >= KIT_VOICES[device].length) return;
    const semitones = hasPitch(device) && Number.isFinite(pitch) ? Math.max(-MAX_PITCH, Math.min(MAX_PITCH, Math.round(pitch))) : 0;
    withAudio(() => engine.triggerDrum(device, voiceIndex, false, semitones));
  }

  function auditionBass(device: BassId, step: number) {
    if (!isBassTrack(device) || !validStep(step)) return;
    const s = state.song.patterns[device][state.song.selected[device]].steps[step];
    const midi = BASS_BASE_NOTE + s.note + 12 * s.oct;
    const accent = s.accent;
    withAudio(() => engine.auditionBass(device, midi, accent));
  }

  /** Hear a note of the bass roll's keyboard: row 0..12 above the bass's base C. */
  function auditionBassNote(device: BassId, note: number) {
    if (!isBassTrack(device) || !Number.isInteger(note) || note < 0 || note > 12) return;
    withAudio(() => engine.auditionBass(device, BASS_BASE_NOTE + note, false));
  }

  /** Hear a chord of this type on a key of the chord roll's keyboard (row 0..12). */
  function auditionChordNote(note: number, type: number) {
    if (!Number.isInteger(note) || note < 0 || note > 12) return;
    const t = Number.isInteger(type) && type >= 0 && type < CHORD_COUNT ? type : 0;
    withAudio(() => engine.auditionChord(chordRoot({ note, oct: 0 }), t, false));
  }

  function auditionChord(step: number) {
    if (!validStep(step)) return;
    const s = state.song.patterns.chord[state.song.selected.chord].steps[step];
    const root = chordRoot(s);
    const type = s.chord;
    const accent = s.accent;
    withAudio(() => engine.auditionChord(root, type, accent));
  }

  // --- arrangement -------------------------------------------------------------------------------
  function setArrangementCell(track: TrackId, bar: number, pattern: number) {
    if (!validTrack(track) || !Number.isInteger(bar) || bar < 0 || bar >= state.song.arrangement.length) return;
    if (!Number.isFinite(pattern)) return;
    const p = Math.max(-1, Math.min(PATTERN_COUNT - 1, Math.round(pattern)));
    if (state.song.arrangement.tracks[track][bar] === p) return;
    checkpoint();
    setState('song', 'arrangement', 'tracks', track, bar, p);
    engine.setArrangement(clone(state.song.arrangement));
  }

  /** Several cells at once (a selection): one undo step, one engine update. */
  function setArrangementCells(cells: { track: TrackId; bar: number; pattern: number }[]) {
    const len = state.song.arrangement.length;
    const changes = cells
      .filter((c) => validTrack(c.track) && Number.isInteger(c.bar) && c.bar >= 0 && c.bar < len && Number.isFinite(c.pattern))
      .map((c) => ({ ...c, pattern: Math.max(-1, Math.min(PATTERN_COUNT - 1, Math.round(c.pattern))) }))
      .filter((c) => state.song.arrangement.tracks[c.track][c.bar] !== c.pattern);
    if (changes.length === 0) return;
    checkpoint();
    batch(() => {
      for (const c of changes) setState('song', 'arrangement', 'tracks', c.track, c.bar, c.pattern);
    });
    engine.setArrangement(clone(state.song.arrangement));
  }

  /**
   * Clamp a loop region so that 0 <= start < end <= length. When both ends were given and are
   * reversed they are swapped; when only one end moved past the other, the other one follows.
   */
  function normLoop(loop: LoopRegion, length: number, patch: Partial<LoopRegion> = {}): LoopRegion {
    let start = Number.isFinite(loop.start) ? Math.round(loop.start) : 0;
    let end = Number.isFinite(loop.end) ? Math.round(loop.end) : length;
    if ('start' in patch && 'end' in patch && end < start) [start, end] = [end, start];
    start = Math.max(0, Math.min(length - 1, start));
    end = Math.max(1, Math.min(length, end));
    if (end <= start) {
      if ('end' in patch && !('start' in patch)) start = end - 1;
      else end = start + 1;
    }
    return { enabled: !!loop.enabled, start, end };
  }

  function setSongLength(bars: number) {
    if (!Number.isFinite(bars)) return;
    const len = Math.max(1, Math.min(MAX_SONG_BARS, Math.round(bars)));
    const arr = state.song.arrangement;
    if (len === arr.length) return;
    checkpoint();
    const tracks = {} as Record<TrackId, number[]>;
    for (const t of TRACK_IDS) {
      const cells = arr.tracks[t].slice(0, len);
      const last = arr.tracks[t][arr.length - 1];
      while (cells.length < len) cells.push(last);
      tracks[t] = cells;
    }
    // Shrinking keeps a loop that was "the whole song" whole; growing keeps the region as is.
    const loopIn = { ...arr.loop };
    if (!loopIn.enabled && loopIn.start === 0 && loopIn.end === arr.length) loopIn.end = len;
    const loop = normLoop(loopIn, len);
    const sections = arr.sections.filter((s) => s.start < len).map((s) => ({ ...s }));
    batch(() => {
      setState('song', 'arrangement', reconcile({ length: len, tracks, loop, sections }));
      const events = truncateEvents(rawEvents(), len * STEPS_PER_BAR);
      if (events.length !== state.song.automation.length) {
        setAutomation(events);
        engine.setAutomation(clone(events));
      }
      const map = truncateTempo(unwrap(state.song.tempoMap), len * STEPS_PER_BAR);
      if (map.length !== state.song.tempoMap.length) {
        setState('song', 'tempoMap', reconcile(map));
        engine.setTempoMap(clone(map));
      }
      keepBarsInside(len);
    });
    engine.setArrangement(clone(state.song.arrangement));
  }

  function setLoop(patch: Partial<LoopRegion>) {
    if (!patch) return;
    const cur = state.song.arrangement.loop;
    const next = normLoop({ ...unwrap(cur), ...patch }, state.song.arrangement.length, patch);
    if (next.enabled === cur.enabled && next.start === cur.start && next.end === cur.end) return;
    checkpoint();
    setState('song', 'arrangement', 'loop', next);
    engine.setArrangement(clone(state.song.arrangement));
  }

  // --- document ----------------------------------------------------------------------------------
  /** Install a whole song (new / demo / import / share / undo / redo) and push it to the engine. */
  function installSong(song: Song) {
    gestures.clear();
    latched.clear(); // loadSong makes the engine let go of them
    held.clear();
    endPass();
    batch(() => {
      setState('song', reconcile(song));
      setState('live', reconcile({ ...song.params }));
      setState('automated', reconcile(automatedRecord(song.automation)));
      setState('queued', reconcile({})); // loadSong makes the engine drop its waiting changes too
      if (!state.transport.playing) {
        for (const t of TRACK_IDS) setState('active', t, song.selected[t]);
        setState('transport', 'tempo', song.tempo);
      }
      keepBarsInside(song.arrangement.length);
      showHome();
      if (state.transport.playing && state.transport.mode === 'song') chaseLive(state.transport.step);
    });
    cancel(automationTimer);
    automationTimer = null;
    trimmed = 0;
    engine.loadSong(snapshot());
    scheduleSave();
    void fetchSamples();
  }

  // --- samples -----------------------------------------------------------------------------------
  /** The pads whose recording the song names but whose audio is not here. */
  const silentPads = (): number[] =>
    (unwrap(state.song).samples ?? []).flatMap((s, pad) => (s && !sampleBank.has(s.id) ? [pad] : []));

  /**
   * Look for the audio the song names and this page has not met, where it is kept between visits.
   * What is found is given to the engine. Resolves to the number of pads still without audio.
   */
  async function fetchSamples(): Promise<number> {
    const missing = silentPads();
    if (missing.length === 0 || !sampleStore) return missing.length;
    const refs = unwrap(state.song).samples ?? [];
    let found: Map<string, SampleData>;
    try {
      found = await sampleStore.load(missing.map((pad) => refs[pad]!.id));
    } catch {
      return missing.length;
    }
    if (disposed) return 0;
    for (const data of found.values()) sampleBank.add(data);
    let got = false;
    (unwrap(state.song).samples ?? []).forEach((s, pad) => {
      if (!s || !missing.includes(pad) || !sampleBank.has(s.id)) return;
      got = true;
      engine.setSample(pad, { ...s });
    });
    if (got) setState('sampleRev', (n) => n + 1);
    return silentPads().length;
  }

  /** Put a recording on a pad of the sampler, or (null) take the pad's recording away. One undo step. */
  function setSample(pad: number, sample: { name: string; data: SampleData } | null) {
    if (!Number.isInteger(pad) || pad < 0 || pad >= PAD_COUNT) return;
    const had = unwrap(state.song).samples;
    let ref: SampleRef | null = null;
    if (sample) {
      const { rate, pcm } = sample.data ?? {};
      if (!(pcm instanceof Int16Array) || pcm.length < 2 || pcm.length > MAX_SAMPLE_FRAMES) return;
      if (!Number.isInteger(rate) || rate < MIN_SAMPLE_RATE || rate > MAX_SAMPLE_RATE) return;
      ref = sampleRef(sampleBank.add(sample.data), String(sample.name ?? ''), sample.data);
      // Another recording on a fitted pad is fitted the same.
      const fit = had?.[pad]?.fit;
      if (fit) ref.fit = fit;
    } else if (!had?.[pad]) return;
    checkpoint();
    closeGroup();
    const next = Array.from({ length: PAD_COUNT }, (_, i) => (i === pad ? ref : had?.[i] ? { ...had[i]! } : null));
    // A song without samples says nothing of them.
    setState('song', 'samples', next.some((s) => s !== null) ? next : undefined);
    setState('sampleRev', (n) => n + 1);
    engine.setSample(pad, ref);
  }

  /** Fit the recording on a pad to a number of steps, or (null) let Tune set its speed. One undo step. */
  function setSampleFit(pad: number, steps: number | null) {
    if (steps !== null && !isFitSteps(steps)) return;
    editSample(pad, { fit: steps });
  }

  /** Put new SampleRefs on pads (by pad), as one change of the song's list, and tell the engine. */
  function putSamples(refs: Map<number, SampleRef | null>) {
    const list = unwrap(state.song).samples;
    // A new list: the store would merge a new object into the old one, and keep what was let go.
    const next = Array.from({ length: PAD_COUNT }, (_, i) => (refs.has(i) ? refs.get(i)! : list?.[i] ? { ...list[i]! } : null));
    setState('song', 'samples', next.some((s) => s !== null) ? next : undefined);
    for (const [pad, ref] of refs) engine.setSample(pad, ref);
  }

  /**
   * Change how a pad plays its recording: each field given is set, null puts it back as it is
   * plainly. What makes no sense for the recording is brought inside it (sampleRefWith). Changes
   * of the same marks or fades of a pad in a quick run (a drag) are one undo step; a change of
   * the fit or the direction is a step of its own.
   */
  function editSample(pad: number, change: { [K in keyof SampleEdit]?: SampleEdit[K] | null }) {
    if (!Number.isInteger(pad) || pad < 0 || pad >= PAD_COUNT) return;
    const had = unwrap(state.song).samples?.[pad];
    if (!had || !change || typeof change !== 'object') return;
    const merged: Record<string, unknown> = { ...had };
    for (const [k, v] of Object.entries(change)) {
      if (!SAMPLE_EDIT_KEYS.includes(k as keyof SampleEdit)) continue;
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    const ref = sampleRefWith(had, merged);
    if (JSON.stringify(ref) === JSON.stringify(had)) return;
    // A mark or a fade is dragged: one step for the drag. A fit or the direction is picked: a
    // step of its own each time.
    const picked = 'fit' in change || 'reverse' in change;
    if (picked) closeGroup();
    checkpoint(picked ? undefined : `sample:${pad}:${Object.keys(change).sort().join()}`);
    if (picked) closeGroup();
    putSamples(new Map([[pad, ref]]));
  }

  /**
   * A pad copied with copyPad: its recording, how it plays it and its knobs. Kept in this window
   * only (the audio of a recording is too much for the storage the windows share).
   */
  let padClip: { ref: SampleRef; data: SampleData; knobs: Partial<Record<string, number>> } | null = null;

  /** The knobs of a pad, by their name and their control. */
  const padKnobs = (pad: number) => PAD_VOICE_PARAMS.p1.map((name) => [name, `sampler.p${pad + 1}.${name}` as ParamId] as const);

  /** Copy a pad: its recording, how it plays it (marks, fit, direction, fades) and its knobs. */
  function copyPad(pad: number) {
    if (!Number.isInteger(pad) || pad < 0 || pad >= PAD_COUNT) return;
    const ref = unwrap(state.song).samples?.[pad];
    const data = ref ? sampleBank.get(ref.id) : undefined;
    if (!ref || !data) return;
    const knobs: Partial<Record<string, number>> = {};
    for (const [name, id] of padKnobs(pad)) knobs[name] = state.live[id];
    padClip = { ref: { ...ref }, data, knobs };
    setState('padClip', ref.name || 'Sample');
  }

  /** Put the copied pad on a pad, in place of what is there: as one undo step. */
  function pastePad(pad: number) {
    if (!padClip || !Number.isInteger(pad) || pad < 0 || pad >= PAD_COUNT) return;
    const key = `paste-pad:${++editCounter}`;
    checkpoint(key);
    sampleBank.add(padClip.data);
    putSamples(new Map([[pad, { ...padClip.ref }]]));
    setState('sampleRev', (n) => n + 1);
    // The knobs join the same undo step.
    paramBatch = key;
    try {
      batch(() => {
        for (const [name, id] of padKnobs(pad)) {
          const v = padClip!.knobs[name];
          if (typeof v === 'number' && state.live[id] !== clampParam(id, v)) setParam(id, v);
        }
      });
    } finally {
      paramBatch = null;
      closeGroup(key);
    }
  }

  /** The song and the audio of its samples, as the bytes of a song file (model/file.ts). */
  function exportSongFile(): Uint8Array {
    return songToFile(snapshot(), sampleBank.get);
  }

  /** Open a song file: one with samples, or the JSON of the files before them. */
  function importSongFile(bytes: Uint8Array): boolean {
    let song: Song;
    try {
      const opened = songFromFile(bytes);
      for (const data of opened.audio.values()) sampleBank.add(data);
      song = opened.song;
    } catch (err) {
      notify('error', `Could not load song: ${errorText(err)}`);
      return false;
    }
    replaceSong(song);
    setState('sampleRev', (n) => n + 1);
    return true;
  }

  function replaceSong(song: Song) {
    checkpoint();
    closeGroup();
    installSong(song);
    // Another song altogether: a new document (undo goes back to the one it replaced).
    setState('doc', ++lastDoc);
    played = [];
    named = new Map();
    setState('transport', { rolling: false, played: 0 });
  }

  function setSongName(name: string) {
    if (typeof name !== 'string') return;
    const n = name.slice(0, 100);
    if (n === state.song.name) return;
    checkpoint('name');
    setState('song', 'name', n);
  }

  function importSongText(text: string): boolean {
    let song: Song;
    try {
      song = songFromJson(text);
    } catch (err) {
      notify('error', `Could not load song: ${errorText(err)}`);
      return false;
    }
    replaceSong(song);
    return true;
  }

  async function shareUrl(): Promise<string> {
    const encoded = await encodeShare(snapshot());
    let base = '';
    if (nativeHost()) {
      // The iOS app's own address means nothing to anyone else: link to the web app.
      base = PUBLIC_URL;
    } else if (typeof window !== 'undefined' && window.location) {
      const { origin, pathname, search } = window.location;
      base = (origin && origin !== 'null' ? origin : '') + pathname + search;
    }
    return `${base}#s=${encoded}`;
  }

  async function exportWav(bars?: number): Promise<Blob> {
    setState('exportProgress', 0);
    try {
      return await engine.renderWav(snapshot(), {
        mode: state.transport.mode,
        bars,
        onProgress: (f) => {
          if (Number.isFinite(f)) setState('exportProgress', Math.max(0, Math.min(1, f)));
        },
      });
    } finally {
      setState('exportProgress', null);
    }
  }

  function undo() {
    const prev = past.pop();
    if (!prev) return;
    future.push(step());
    group = null;
    installSong(prev);
    setState('doc', docOf.get(prev) ?? state.doc);
    updateHistoryFlags();
  }

  function redo() {
    const next = future.pop();
    if (!next) return;
    past.push(step());
    group = null;
    installSong(next);
    setState('doc', docOf.get(next) ?? state.doc);
    updateHistoryFlags();
  }

  // --- shared song from the URL ------------------------------------------------------------------
  /** The fragment being decoded right now, so the same link is never loaded twice. */
  let openingShare: string | null = null;
  function openShared(fragment: string | undefined) {
    const shareMatch = /^#?s=(.+)$/.exec(fragment ?? '');
    if (!shareMatch || fragment === openingShare) return;
    openingShare = fragment ?? null;
    const clearFragment = () => {
      try {
        if (typeof window !== 'undefined' && window.history && window.location.hash === fragment) {
          window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
        }
      } catch {
        // ignore (sandboxed frames)
      }
    };
    decodeShare(shareMatch[1]).then(
      (song) => {
        openingShare = null;
        if (disposed) return;
        replaceSong(song);
        clearFragment();
        notify('info', `Loaded shared song "${song.name}".`);
        // A link names the samples of its song and cannot hold their audio.
        void fetchSamples().then((silent) => {
          if (silent > 0 && !disposed) notify('info', `Loaded shared song "${song.name}". A link does not carry samples: ${silent === 1 ? 'one pad of the sampler is' : `${silent} pads of the sampler are`} silent.`);
        });
      },
      (err) => {
        openingShare = null;
        if (disposed) return;
        clearFragment();
        notify('error', `Could not open the shared song: ${errorText(err)}`);
      },
    );
  }
  openShared(hash);
  // The autosaved song names its samples: their audio is kept elsewhere.
  void fetchSamples();
  // A share link opened in a tab that already shows the app only changes the fragment: the page
  // is not reloaded, so the link has to be picked up here. (Loading is undoable, like any load.)
  const onHashChange = () => openShared(window.location.hash);
  const listensToHash = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (listensToHash) window.addEventListener('hashchange', onHashChange);

  const actions: Actions = {
    startAudio,
    play,
    stop,
    togglePlay: () => (state.transport.playing ? stop() : play()),
    setMode,
    setRecording,
    setLive,
    setHold,
    nextSection,
    skipSection,
    appendSections: appendSectionsAction,
    dropPendingSections,
    updateSection,
    startLiveSet,
    setRolling,
    playedSections: () => played,
    namedPatterns: () => named,
    namePatterns: (entries) => {
      for (const [key, p] of entries) named.set(key, clone(p));
    },
    locate,
    setTempo,
    setShuffle,
    setParam,
    queueParam,
    exclusiveSwitch,
    setParams,
    resetParam: (id) => {
      if (!isParamId(id)) return;
      closeGroup(`param:${id}`); // a reset is its own undo step
      setParam(id, paramSpec(id).def);
    },
    beginGesture,
    endGesture,
    clearAutomation,
    setAutomationCurve,
    selectPattern,
    setBassStep,
    setChordStep,
    beginStroke,
    endStroke,
    setDrumHit,
    setDrumRoll: (device, voiceIndex, step, roll) => setDrumExtra('rolls', device, voiceIndex, step, roll),
    setDrumChance: (device, voiceIndex, step, percent) => setDrumExtra('chance', device, voiceIndex, step, percent),
    setDrumPitch: (device, voiceIndex, step, semitones) => setDrumExtra('pitch', device, voiceIndex, step, semitones),
    setPcfStep,
    setPatternLength,
    patternOp,
    copyPattern,
    pastePattern,
    copySettings,
    pasteSettings,
    auditionDrum,
    auditionBass,
    auditionChord,
    auditionBassNote,
    auditionChordNote,
    setArrangementCell,
    setArrangementCells,
    setSongLength,
    setLoop,
    setSongName,
    newSong: () => replaceSong(createEmptySong()),
    loadDemo: (id?: string) => replaceSong(createDemoSong(typeof id === 'string' ? id : undefined)),
    exportSongText: () => songToJson(snapshot(), true),
    importSongText,
    exportSongFile,
    importSongFile,
    setSample,
    setSampleFit,
    editSample,
    copyPad,
    pastePad,
    shareUrl,
    exportWav,
    undo,
    redo,
    notify,
  };

  function dispose() {
    if (disposed) return;
    endPass();
    const hadSave = saveTimer !== null;
    disposed = true;
    unsubPosition();
    unsubMeter();
    unsubQueued();
    if (listensToHash) window.removeEventListener('hashchange', onHashChange);
    if (listensToStorage) window.removeEventListener('storage', onStorage);
    if (hadSave) saveNow();
    for (const id of timers) clearTimeout(id);
    timers.clear();
    engine.stop();
  }

  return { state, actions, dispose };
}
