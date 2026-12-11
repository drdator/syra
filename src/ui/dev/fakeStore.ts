/**
 * An in-memory AppStore for previewing and testing the UI without the real store or engine.
 * Actions mutate state plausibly; a timer advances the transport while "playing" and meters move.
 * It makes no sound.
 */
import { batch } from 'solid-js';
import { createStore, produce, reconcile, unwrap } from 'solid-js/store';
import type { Actions, AppState, AppStore, PatternOp } from '../../app/types';
import { createEmptySong, emptyPattern } from '../../model/factory';
import {
  DEVICE_IDS,
  MAX_SONG_BARS,
  MAX_STEPS,
  MAX_TEMPO,
  MIN_TEMPO,
  PATTERN_COUNT,
  STEPS_PER_BAR,
  TRACK_IDS,
  type TrackId,
} from '../../model/ids';
import { appendSections, blankLiveSong, dropSections, sectionAt } from '../../model/live';
import { randomChordPattern } from '../../model/ops';
import { DRUM_EXTRAS, drumTable, type DrumExtra } from '../../model/rolls';
import { PAD_COUNT, type DrumId } from '../../model/ids';
import { songFromFile, songToFile } from '../../model/file';
import { sampleBank, sampleRef, sampleRefWith, type SampleRef } from '../../model/samples';
import { PARAMS, clampParam, paramSpec, type ParamId } from '../../model/params';
import { copySettings, pasteSettings, type SettingsClip } from '../../model/settings';
import type { BassPattern, ChordPattern, DrumHit, DrumPattern, PcfPattern, Song } from '../../model/types';
import { demoSong } from './demoSong';

export interface FakeStoreOptions {
  /** Start from this song (default: the demo song). */
  song?: Song;
  /** Run the transport and meter timers (default true). Tests pass false and drive state by hand. */
  timers?: boolean;
  /** Simulate an audio start failure. */
  audioFails?: boolean;
}

export interface FakeStore extends AppStore {
  /** Direct state setter, for tests and the dev harness. */
  setState: ReturnType<typeof createStore<AppState>>[1];
}

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

function perTrack<T>(make: (t: TrackId) => T): Record<TrackId, T> {
  const out = {} as Record<TrackId, T>;
  for (const t of TRACK_IDS) out[t] = make(t);
  return out;
}

export function createFakeStore(options: FakeStoreOptions = {}): FakeStore {
  const timers = options.timers ?? true;
  const song = clone(options.song ?? demoSong());
  const [state, setState] = createStore<AppState>({
    song,
    live: { ...song.params },
    transport: { playing: false, mode: 'pattern', recording: false, live: false, hold: false, advance: false, rolling: false, played: 0, tempo: song.tempo, step: 0, bar: 0, startBar: 0, jumpBar: null },
    audio: 'off',
    audioError: null,
    active: { ...song.selected },
    meters: { devices: { bass1: 0, bass2: 0, drumA: 0, drumB: 0, chord: 0, sampler: 0 }, master: [0, 0] },
    automated: { 'bass1.cutoff': true, 'pcf.freq': true, 'drumB.ch.decay': true },
    queued: {},
    canUndo: false,
    canRedo: false,
    doc: 0,
    sampleRev: 0,
    clipboard: null,
    padClip: null,
    padAt: [-1, -1, -1, -1, -1, -1, -1, -1],
    settingsClip: null,
    exportProgress: null,
    notice: null,
  });

  // ---------------------------------------------------------------- history
  const undoStack: Song[] = [];
  const redoStack: Song[] = [];
  let gestureDepth = 0;
  /** A drag across the steps of a roll: open until its first edit, which is its one undo step. */
  let stroke: 'open' | 'taken' | null = null;
  const stepSnapshot = () => {
    if (stroke !== 'taken') snapshot();
    if (stroke === 'open') stroke = 'taken';
  };
  /** As in the real store: which document each undo step was a part of. */
  const docOf = new WeakMap<Song, number>();
  let lastDoc = 0;
  const step = () => {
    const song = clone(unwrap(state.song));
    docOf.set(song, state.doc);
    return song;
  };
  /** Another song altogether takes the place of this one. */
  const replace = (s: Song) => {
    snapshot();
    restore(s);
    setState('doc', ++lastDoc);
  };
  const snapshot = () => {
    if (gestureDepth > 1) return;
    undoStack.push(step());
    if (undoStack.length > 100) undoStack.shift();
    redoStack.length = 0;
    setState({ canUndo: true, canRedo: false });
  };
  const restore = (s: Song) => {
    batch(() => {
      setState('song', reconcile(s));
      setState('live', reconcile({ ...s.params }));
      if (!state.transport.playing) setState('active', { ...s.selected });
      setState({ canUndo: undoStack.length > 0, canRedo: redoStack.length > 0 });
    });
  };

  // ---------------------------------------------------------------- notices
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const notify: Actions['notify'] = (kind, text) => {
    setState('notice', { kind, text });
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => setState('notice', null), 3500);
  };

  // ---------------------------------------------------------------- transport clock
  let clock: ReturnType<typeof setTimeout> | undefined;
  let meterClock: ReturnType<typeof setInterval> | undefined;
  let phase = 0;

  const enterBar = (bar: number) => {
    if (state.transport.mode === 'pattern') {
      setState('active', { ...unwrap(state.song.selected) });
    } else {
      if (state.transport.recording) {
        // Write the user's current picks into the arrangement as it plays.
        for (const t of TRACK_IDS) setState('song', 'arrangement', 'tracks', t, bar, state.song.selected[t]);
      }
      setState('active', perTrack((t) => state.song.arrangement.tracks[t][bar] ?? -1));
    }
  };

  /** Make the queued changes whose track starts its pattern over at `step` (all of them without a step). */
  const runQueued = (step?: number) => {
    for (const id of Object.keys(state.queued) as ParamId[]) {
      const v = state.queued[id];
      if (v === undefined) continue;
      if (step !== undefined) {
        const t = id.split('.')[0] as TrackId;
        const idx = TRACK_IDS.includes(t) ? state.active[t] : -1;
        const pos = state.transport.mode === 'song' ? step % STEPS_PER_BAR : step;
        if (pos % (idx < 0 ? STEPS_PER_BAR : state.song.patterns[t][idx].length) !== 0) continue;
      }
      setState('queued', id, undefined);
      actions.setParam(id, v);
    }
  };

  const hitAt = (t: TrackId, step: number): number => {
    const idx = state.active[t];
    if (idx < 0) return 0;
    const p = state.song.patterns[t][idx];
    const s = (state.transport.mode === 'song' ? step % STEPS_PER_BAR : step) % p.length;
    if (t === 'bass1' || t === 'bass2' || t === 'chord') {
      const st = (p as BassPattern | ChordPattern).steps[s];
      return st.gate ? (st.accent ? 1 : 0.7) : 0;
    }
    if (t === 'drumA' || t === 'drumB' || t === 'sampler') {
      return Math.max(...(p as DrumPattern).rows.map((r) => r[s])) / 2;
    }
    return 0;
  };

  const tick = () => {
    const t = state.transport;
    let step = t.step + 1;
    if (t.mode === 'song') {
      const loop = state.song.arrangement.loop;
      const len = state.song.arrangement.length;
      if (loop.enabled && step === loop.end * STEPS_PER_BAR) step = loop.start * STEPS_PER_BAR;
      if (step >= len * STEPS_PER_BAR) {
        stop();
        return;
      }
    }
    batch(() => {
      if (step % STEPS_PER_BAR === 0) enterBar(Math.floor(step / STEPS_PER_BAR));
      setState('transport', { step, bar: Math.floor(step / STEPS_PER_BAR) });
      runQueued(step);
      const anySolo = DEVICE_IDS.some((d) => state.live[`${d}.solo`]);
      for (const d of DEVICE_IDS) {
        const h = hitAt(d, step);
        if (h > 0 && !state.live[`${d}.mute`] && (!anySolo || state.live[`${d}.solo`])) {
          setState('meters', 'devices', d, Math.max(state.meters.devices[d], h * (0.5 + state.live[`${d}.level`] * 0.6)));
        }
      }
    });
    schedule();
  };

  const schedule = () => {
    const ms = (60_000 / state.song.tempo / 4) * (state.transport.step % 2 === 0 ? 1 + state.song.shuffle / 3 : 1 - state.song.shuffle / 3);
    clock = setTimeout(tick, ms);
  };

  const meterTick = () => {
    phase += 0.04;
    batch(() => {
      let peak = 0;
      for (const d of DEVICE_IDS) {
        const v = state.meters.devices[d] * 0.82;
        setState('meters', 'devices', d, v < 0.002 ? 0 : v);
        peak = Math.max(peak, v);
      }
      const m = peak * (0.6 + state.live['master.level'] * 0.6);
      setState('meters', 'master', [m * (0.95 + Math.random() * 0.05), m * (0.9 + Math.random() * 0.1)]);
      // Automation playback: wobble automated knobs in song mode.
      if (state.transport.playing && state.transport.mode === 'song') {
        for (const id of Object.keys(state.automated) as ParamId[]) {
          if (!state.automated[id] || paramSpec(id).kind !== 'knob') continue;
          const base = state.song.params[id];
          setState('live', id, Math.min(1, Math.max(0, base + 0.25 * Math.sin(phase * 2 + id.length))));
        }
      }
    });
  };

  const startAudio = async () => {
    if (state.audio === 'on') return;
    setState({ audio: 'starting', audioError: null });
    await new Promise((r) => setTimeout(r, timers ? 350 : 0));
    if (options.audioFails) {
      setState({ audio: 'error', audioError: 'AudioContext could not be created (simulated failure).' });
      return;
    }
    setState('audio', 'on');
    if (timers && !meterClock) meterClock = setInterval(meterTick, 40);
  };

  const play = () => {
    if (state.audio !== 'on') void startAudio();
    clearTimeout(clock);
    const t = state.transport;
    const step = t.mode === 'song' ? t.startBar * STEPS_PER_BAR : 0;
    batch(() => {
      setState('transport', { playing: true, step, bar: Math.floor(step / STEPS_PER_BAR) });
      enterBar(Math.floor(step / STEPS_PER_BAR));
    });
    if (timers) schedule();
  };
  function stop() {
    clearTimeout(clock);
    batch(() => {
      setState('transport', 'playing', false);
      runQueued();
      setState('active', { ...unwrap(state.song.selected) });
      for (const id of PARAMS) setState('live', id.id, state.song.params[id.id]);
    });
  }

  // ---------------------------------------------------------------- pattern helpers
  /** The pad copied last: its recording's ref and its four knobs. */
  let padClip: { ref: SampleRef; knobs: number[] } | null = null;
  const selIdx = (t: TrackId) => state.song.selected[t];
  /** One value of a drum pattern's rolls, chances or pitches; a table that says nothing any more is taken away. */
  const setDrumExtra = (key: DrumExtra, device: DrumId, voice: number, step: number, value: number) => {
    const plain = DRUM_EXTRAS[key].plain;
    const pat = unwrap(state.song.patterns[device][selIdx(device)]);
    const table = pat[key] ? pat[key]!.map((r) => r.slice()) : drumTable(pat.rows.length, plain);
    table[voice][step] = value;
    const says = table.some((r) => r.some((x) => x !== plain));
    setState('song', 'patterns', device, selIdx(device), key, (says ? table : undefined) as never);
  };
  const editPattern = (t: TrackId, fn: (p: any) => void) => {
    snapshot();
    setState('song', 'patterns', t, selIdx(t), produce(fn));
  };
  const rotate = <T,>(arr: T[], len: number, dir: 1 | -1) => {
    const head = arr.slice(0, len);
    const out = dir === 1 ? [head[len - 1], ...head.slice(0, len - 1)] : [...head.slice(1), head[0]];
    for (let i = 0; i < len; i++) arr[i] = out[i];
  };

  const patternOp = (t: TrackId, op: PatternOp) => {
    const isBass = t === 'bass1' || t === 'bass2';
    const isChord = t === 'chord';
    if ((op === 'transposeUp' || op === 'transposeDown') && !isBass && !isChord) return;
    editPattern(t, (p) => {
      if (op === 'clear') {
        const e = emptyPattern(t) as any;
        if (isBass || isChord) p.steps = e.steps;
        else if (t === 'pcf') p.steps = e.steps;
        else {
          p.rows = e.rows;
          delete p.rolls;
          delete p.chance;
          delete p.pitch;
        }
      } else if (op === 'shiftLeft' || op === 'shiftRight') {
        const dir = op === 'shiftRight' ? 1 : -1;
        if (isBass || isChord || t === 'pcf') rotate(p.steps, p.length, dir);
        else for (const r of [...p.rows, ...(p.rolls ?? []), ...(p.chance ?? []), ...(p.pitch ?? [])]) rotate(r, p.length, dir);
      } else if (op === 'transposeUp' || op === 'transposeDown') {
        const d = op === 'transposeUp' ? 1 : -1;
        for (const s of (p as BassPattern | ChordPattern).steps) {
          let n = s.note + d;
          if (n > 12) {
            n -= 12;
            s.oct = Math.min(1, s.oct + 1) as -1 | 0 | 1;
          }
          if (n < 0) {
            n += 12;
            s.oct = Math.max(-1, s.oct - 1) as -1 | 0 | 1;
          }
          s.note = n;
        }
      } else if (op === 'randomize') {
        if (isBass) {
          (p as BassPattern).steps = Array.from({ length: MAX_STEPS }, () => ({
            note: [0, 3, 5, 7, 10, 12][Math.floor(Math.random() * 6)],
            oct: (Math.random() < 0.15 ? 1 : Math.random() < 0.1 ? -1 : 0) as -1 | 0 | 1,
            gate: Math.random() < 0.7,
            accent: Math.random() < 0.25,
            slide: Math.random() < 0.2,
          }));
        } else if (isChord) {
          (p as ChordPattern).steps = randomChordPattern(Math.random, p.length).steps;
        } else if (t === 'pcf') {
          (p as PcfPattern).steps = Array.from({ length: MAX_STEPS }, () => Math.random() < 0.35);
        } else {
          delete p.rolls;
          delete p.chance;
          delete p.pitch;
          (p as DrumPattern).rows = p.rows.map((_: DrumHit[], v: number) =>
            Array.from({ length: MAX_STEPS }, () => {
              const r = Math.random();
              const density = v === 0 || v === 10 ? 0.4 : 0.12;
              return (r < density * 0.3 ? 2 : r < density ? 1 : 0) as DrumHit;
            }),
          );
        }
      }
    });
  };

  let clipboardData: unknown = null;
  let settingsData: SettingsClip | null = null;
  const kindOf = (t: TrackId) => (t === 'pcf' || t === 'chord' ? t : t.startsWith('bass') ? 'bass' : 'drum') as 'bass' | 'drum' | 'pcf' | 'chord';

  // ---------------------------------------------------------------- actions
  const actions: Actions = {
    startAudio,
    play,
    stop,
    togglePlay: () => (state.transport.playing ? stop() : play()),
    setMode: (mode) => {
      if (mode === state.transport.mode) return;
      setState('transport', 'mode', mode);
      if (state.transport.playing) play();
    },
    setRecording: (on) => setState('transport', 'recording', on),
    setLive: (on) => setState('transport', 'live', on),
    setHold: (on) => setState('transport', 'hold', on),
    nextSection: () => setState('transport', 'advance', true),
    skipSection: () => {},
    appendSections: (list) => {
      const r = appendSections(clone(state.song), list);
      batch(() => {
        for (const w of r.patterns) setState('song', 'patterns', w.track, w.index, reconcile(w.pattern) as never);
        for (const [p, v] of Object.entries(r.params) as [ParamId, number][]) setState('song', 'params', p, v);
        setState('song', 'arrangement', reconcile(r.arrangement));
        setState('song', 'automation', reconcile(r.automation));
        setState('song', { tempo: r.tempo, tempoMap: r.tempoMap });
      });
      return r;
    },
    dropPendingSections: (index) => {
      const from = index ?? sectionAt(state.song.arrangement, state.transport.bar) + 1;
      if (from < 1 || from >= state.song.arrangement.sections.length) return;
      const r = dropSections(clone(state.song), from);
      setState('song', 'arrangement', reconcile(r.arrangement));
      setState('song', 'automation', reconcile(r.automation));
      setState('song', 'tempoMap', reconcile(r.tempoMap));
    },
    setRolling: (on) => setState('transport', 'rolling', on),
    playedSections: () => [],
    namedPatterns: () => new Map(),
    namePatterns: () => {},
    updateSection: (index, patch) => {
      if (state.song.arrangement.sections[index]) setState('song', 'arrangement', 'sections', index, patch);
    },
    startLiveSet: (name, tempo) => {
      setState('song', reconcile(blankLiveSong(name, tempo)));
      setState('transport', { mode: 'song', live: true });
    },
    locate: (bar, now) => {
      setState('transport', { startBar: bar });
      if (!state.transport.playing) setState('transport', { step: bar * STEPS_PER_BAR, bar });
      else if (state.transport.mode !== 'song') return;
      else if (now) {
        setState('transport', { jumpBar: null });
        play();
      } else setState('transport', { jumpBar: bar });
    },
    setTempo: (bpm) => {
      snapshot();
      const v = Math.min(MAX_TEMPO, Math.max(MIN_TEMPO, bpm));
      setState('song', 'tempo', v);
      setState('transport', 'tempo', v);
    },
    setShuffle: (a) => {
      snapshot();
      setState('song', 'shuffle', Math.min(1, Math.max(0, a)));
    },
    setParam: (id, value) => {
      const v = clampParam(id, value);
      if (gestureDepth === 0) snapshot();
      batch(() => {
        setState('queued', id, undefined);
        setState('song', 'params', id, v);
        setState('live', id, v);
        if (state.transport.recording && state.transport.playing && state.transport.mode === 'song') setState('automated', id, true);
      });
    },
    queueParam: (id, value) => {
      const v = clampParam(id, value);
      if (!state.transport.playing) actions.setParam(id, v);
      else setState('queued', id, v === state.live[id] ? undefined : v);
    },
    exclusiveSwitch: (id, queue = false) => {
      const [device, name] = id.split('.');
      if (!(DEVICE_IDS as readonly string[]).includes(device) || (name !== 'mute' && name !== 'solo')) return;
      const waiting = queue && state.transport.playing;
      const turnOn = Math.round(waiting ? (state.queued[id] ?? state.live[id]) : state.live[id]) !== 1;
      snapshot();
      gestureDepth++; // one undo step for all of them
      for (const d of DEVICE_IDS) {
        const p = `${d}.${name}` as ParamId;
        const v = turnOn && p === id ? 1 : 0;
        if (waiting) actions.queueParam(p, v);
        else if (state.live[p] !== v || state.queued[p] !== undefined) actions.setParam(p, v);
      }
      gestureDepth--;
    },
    setParams: (values) => {
      snapshot();
      gestureDepth++; // one undo step for all of them
      for (const id of Object.keys(values) as ParamId[]) {
        const v = values[id];
        if (typeof v === 'number' && state.live[id] !== clampParam(id, v)) actions.setParam(id, v);
      }
      gestureDepth--;
    },
    resetParam: (id) => actions.setParam(id, paramSpec(id).def),
    beginGesture: () => {
      gestureDepth++;
      snapshot();
    },
    endGesture: () => {
      gestureDepth = Math.max(0, gestureDepth - 1);
    },
    setAutomationCurve: (id, points) => {
      if (gestureDepth === 0) snapshot();
      const end = state.song.arrangement.length * STEPS_PER_BAR;
      const mine = points
        .filter((pt) => Number.isFinite(pt.t) && pt.t >= 0 && pt.t < end)
        .map((pt) => ({ t: pt.t, p: id, v: clampParam(id, pt.v) }));
      batch(() => {
        const zero = mine.filter((e) => e.t === 0).pop();
        if (mine.length > 0 && !zero) mine.unshift({ t: 0, p: id, v: state.song.params[id] });
        if (zero) {
          setState('song', 'params', id, zero.v);
          setState('live', id, zero.v);
        }
        const rest = state.song.automation.filter((e) => e.p !== id);
        setState('song', 'automation', [...rest, ...mine].sort((a, b) => a.t - b.t));
        setState('automated', id, mine.length > 0 ? true : undefined!);
      });
    },
    clearAutomation: (id) => {
      snapshot();
      if (id) setState('automated', id, false);
      else setState('automated', reconcile({}));
      notify('info', id ? 'Automation cleared.' : 'All automation cleared.');
    },
    selectPattern: (t, index) => {
      setState('song', 'selected', t, index);
      if (!state.transport.playing || state.transport.mode === 'song') {
        if (!state.transport.playing) setState('active', t, index);
      }
    },
    beginStroke: () => {
      stroke = 'open';
    },
    endStroke: () => {
      stroke = null;
    },
    setBassStep: (device, step, patch) => {
      stepSnapshot();
      setState('song', 'patterns', device, selIdx(device), 'steps', step, patch);
    },
    setChordStep: (step, patch) => {
      stepSnapshot();
      setState('song', 'patterns', 'chord', selIdx('chord'), 'steps', step, patch);
    },
    setDrumHit: (device, voice, step, hit) => {
      snapshot();
      setState('song', 'patterns', device, selIdx(device), 'rows', voice, step, hit);
      if (hit === 0) {
        setDrumExtra('rolls', device, voice, step, 1);
        setDrumExtra('chance', device, voice, step, 100);
        setDrumExtra('pitch', device, voice, step, 0);
      }
    },
    setDrumRoll: (device, voice, step, roll) => {
      if (!state.song.patterns[device][selIdx(device)].rows[voice][step]) return;
      snapshot();
      setDrumExtra('rolls', device, voice, step, roll);
    },
    setDrumChance: (device, voice, step, percent) => {
      if (!state.song.patterns[device][selIdx(device)].rows[voice][step]) return;
      snapshot();
      setDrumExtra('chance', device, voice, step, percent);
    },
    setDrumPitch: (device, voice, step, semitones) => {
      if (device !== 'sampler' || !state.song.patterns[device][selIdx(device)].rows[voice][step]) return;
      snapshot();
      setDrumExtra('pitch', device, voice, step, Math.max(-12, Math.min(12, Math.round(semitones))));
    },
    setPcfStep: (step, on) => {
      snapshot();
      setState('song', 'patterns', 'pcf', selIdx('pcf'), 'steps', step, on);
    },
    setPatternLength: (t, length) => {
      snapshot();
      setState('song', 'patterns', t, selIdx(t), 'length', Math.min(MAX_STEPS, Math.max(1, Math.round(length))));
    },
    patternOp,
    copyPattern: (t) => {
      clipboardData = clone(unwrap(state.song.patterns[t][selIdx(t)]));
      setState('clipboard', kindOf(t));
      notify('info', 'Pattern copied.');
    },
    pastePattern: (t) => {
      if (state.clipboard !== kindOf(t) || !clipboardData) return;
      snapshot();
      setState('song', 'patterns', t, selIdx(t), reconcile(clone(clipboardData) as any));
    },
    copySettings: (group) => {
      settingsData = copySettings(group, unwrap(state.live));
      setState('settingsClip', settingsData.kind);
    },
    pasteSettings: (group) => {
      const values = settingsData && pasteSettings(group, settingsData);
      if (values) actions.setParams(values);
    },
    auditionDrum: () => {
      if (state.audio !== 'on') void startAudio();
    },
    auditionBass: () => {
      if (state.audio !== 'on') void startAudio();
    },
    auditionChord: () => {
      if (state.audio !== 'on') void startAudio();
    },
    auditionBassNote: () => {
      if (state.audio !== 'on') void startAudio();
    },
    auditionChordNote: () => {
      if (state.audio !== 'on') void startAudio();
    },
    setArrangementCell: (t, bar, pattern) => {
      if (bar < 0 || bar >= state.song.arrangement.length) return;
      snapshot();
      setState('song', 'arrangement', 'tracks', t, bar, Math.max(-1, Math.min(PATTERN_COUNT - 1, pattern)));
    },
    setArrangementCells: (cells) => {
      const ok = cells.filter((c) => c.bar >= 0 && c.bar < state.song.arrangement.length);
      if (ok.length === 0) return;
      snapshot();
      for (const c of ok) setState('song', 'arrangement', 'tracks', c.track, c.bar, Math.max(-1, Math.min(PATTERN_COUNT - 1, c.pattern)));
    },
    setSongLength: (bars) => {
      const n = Math.max(1, Math.min(MAX_SONG_BARS, Math.round(bars)));
      snapshot();
      setState(
        'song',
        'arrangement',
        produce((a) => {
          for (const t of TRACK_IDS) {
            const row = a.tracks[t];
            const last = row[row.length - 1] ?? 0;
            if (n > row.length) a.tracks[t] = [...row, ...new Array(n - row.length).fill(last)];
            else a.tracks[t] = row.slice(0, n);
          }
          a.length = n;
          a.loop.end = Math.min(a.loop.end, n);
          a.loop.start = Math.min(a.loop.start, a.loop.end - 1);
        }),
      );
      if (state.transport.startBar >= n) setState('transport', 'startBar', 0);
    },
    setLoop: (patch) => {
      snapshot();
      setState('song', 'arrangement', 'loop', patch);
    },
    setSongName: (name) => {
      snapshot();
      setState('song', 'name', name);
    },
    newSong: () => {
      replace(createEmptySong());
      setState('automated', reconcile({}));
    },
    loadDemo: (_id?: string) => replace(demoSong()),
    exportSongText: () => JSON.stringify(unwrap(state.song), null, 2),
    importSongText: (text) => {
      try {
        const s = JSON.parse(text) as Song;
        if (!s || typeof s !== 'object' || !s.patterns || !s.arrangement) throw new Error('not a song');
        replace(s);
        return true;
      } catch {
        notify('error', 'That file is not a SYRA song.');
        return false;
      }
    },
    exportSongFile: () => songToFile(unwrap(state.song), sampleBank.get),
    importSongFile: (bytes) => {
      try {
        const opened = songFromFile(bytes);
        for (const data of opened.audio.values()) sampleBank.add(data);
        replace(opened.song);
        setState('sampleRev', (n) => n + 1);
        return true;
      } catch {
        notify('error', 'That file is not a SYRA song.');
        return false;
      }
    },
    setSample: (pad, sample) => {
      snapshot();
      const had = unwrap(state.song).samples;
      const ref = sample ? sampleRef(sampleBank.add(sample.data), sample.name, sample.data) : null;
      const next = Array.from({ length: PAD_COUNT }, (_, i) => (i === pad ? ref : (had?.[i] ?? null)));
      setState('song', 'samples', next.some((s) => s !== null) ? next : undefined);
      setState('sampleRev', (n) => n + 1);
    },
    setSampleFit: (pad, steps) => actions.editSample(pad, { fit: steps }),
    editSample: (pad, change) => {
      const had = unwrap(state.song).samples?.[pad];
      if (!had) return;
      snapshot();
      const merged: Record<string, unknown> = { ...had };
      for (const [k, v] of Object.entries(change)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      const ref = sampleRefWith(had, merged);
      setState('song', 'samples', (list) => list!.map((s, i) => (i === pad ? ref : s)));
    },
    copyPad: (pad) => {
      const ref = unwrap(state.song).samples?.[pad];
      if (!ref) return;
      const knobs = ['level', 'tune', 'decay'].map((k) => state.song.params[`sampler.p${pad + 1}.${k}` as ParamId]);
      padClip = { ref: { ...ref }, knobs };
      setState('padClip', ref.name || 'Sample');
    },
    pastePad: (pad) => {
      if (!padClip) return;
      snapshot();
      const clip = padClip;
      setState('song', 'samples', (list) => Array.from({ length: PAD_COUNT }, (_, i) => (i === pad ? { ...clip.ref } : (list?.[i] ?? null))));
      ['level', 'tune', 'decay'].forEach((k, i) => setState('song', 'params', `sampler.p${pad + 1}.${k}` as ParamId, clip.knobs[i]));
      setState('sampleRev', (n) => n + 1);
    },
    shareUrl: async () => `${location.origin}${location.pathname}#song=${btoa(state.song.name)}`,
    exportWav: async () => {
      for (let i = 0; i <= 20; i++) {
        setState('exportProgress', i / 20);
        await new Promise((r) => setTimeout(r, timers ? 60 : 0));
      }
      setState('exportProgress', null);
      return silentWav();
    },
    undo: () => {
      const prev = undoStack.pop();
      if (!prev) return;
      redoStack.push(step());
      restore(prev);
      setState('doc', docOf.get(prev) ?? state.doc);
    },
    redo: () => {
      const next = redoStack.pop();
      if (!next) return;
      undoStack.push(step());
      restore(next);
      setState('doc', docOf.get(next) ?? state.doc);
    },
    notify,
  };

  return {
    state,
    actions,
    setState,
    dispose: () => {
      clearTimeout(clock);
      clearInterval(meterClock);
      clearTimeout(noticeTimer);
    },
  };
}

function silentWav(): Blob {
  const samples = 4410;
  const buf = new ArrayBuffer(44 + samples * 4);
  const v = new DataView(buf);
  const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF');
  v.setUint32(4, 36 + samples * 4, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, 44100, true);
  v.setUint32(28, 44100 * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, samples * 4, true);
  return new Blob([buf], { type: 'audio/wav' });
}
