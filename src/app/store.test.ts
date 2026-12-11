import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParamId } from '../model/params';
import { createEffect, createRoot } from 'solid-js';
import { unwrap } from 'solid-js/store';
import { createAppStore, AUTOSAVE_KEY, CLIPBOARD_KEY, SETTINGS_KEY, type StoreOptions } from './index';
import { FakeEngine, MemoryStorage } from './fakeEngine';
import { CHORD_COUNT } from '../model/chords';
import { DEMO_SONGS, createDemoSong } from '../model/demo';
import { createEmptySong } from '../model/factory';
import { DEVICE_IDS } from '../model/ids';
import { PRESETS, matchPreset, presetParams } from '../model/presets';
import { songProblems, songToJson } from '../model/serialize';
import { encodeShare } from '../model/share';
import { parseBass, parseDrums } from '../model/notation';
import { isPatternEmpty } from '../model/ops';
import type { AutomationEvent, Song } from '../model/types';
import { songFromFile } from '../model/file';
import { MAX_SAMPLE_FRAMES, SAMPLE_RATE, sampleBank, sampleFromAudio, sampleId, sampleRef, type SampleData } from '../model/samples';
import { memorySampleStore } from './sampleStore';

function setup(opts: StoreOptions & { song?: Song } = {}) {
  const engine = new FakeEngine();
  const storage = new MemoryStorage();
  if (opts.song) storage.data.set(AUTOSAVE_KEY, songToJson(opts.song));
  const store = createAppStore(engine, { storage, hash: '', ...opts });
  return { engine, storage, store, s: store.state, a: store.actions };
}

/** A song with known content: bass1 A1 has notes, arrangement patterns vary per bar. */
function testSong(): Song {
  const song = createEmptySong();
  song.patterns.bass1[0].steps[0] = { note: 5, oct: 0, gate: true, accent: true, slide: false };
  song.arrangement.tracks.bass1 = [0, 0, 1, 1, 2, 2, -1, -1, 0, 0, 0, 0, 0, 0, 0, 0];
  return song;
}

type Ctx = ReturnType<typeof setup>;

/** Start audio, switch to song mode and play from bar 0 (position 0 emitted). */
async function playSong(ctx: Ctx, opts: { recording?: boolean; fromBar?: number } = {}) {
  ctx.a.setMode('song');
  if (opts.recording) ctx.a.setRecording(true);
  if (opts.fromBar !== undefined) ctx.a.locate(opts.fromBar);
  await ctx.a.startAudio();
  ctx.a.play();
  ctx.engine.emitPosition((opts.fromBar ?? 0) * 16, { mode: 'song' });
}

/** Advance the transport step by step, `ms` wall-clock ms per step. */
function advance(ctx: Ctx, from: number, to: number, ms = 0) {
  for (let st = from; st <= to; st++) {
    if (ms) vi.advanceTimersByTime(ms);
    ctx.engine.emitPosition(st, { mode: 'song' });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('startup', () => {
  it('starts from the demo when nothing is saved', () => {
    const { s } = setup();
    expect(unwrap(s.song)).toEqual(createDemoSong());
    expect(s.live).toEqual(s.song.params);
    expect(s.active).toEqual(s.song.selected);
    expect(s.audio).toBe('off');
    expect(s.transport).toMatchObject({ playing: false, mode: 'pattern', recording: false, step: 0, bar: 0, startBar: 0 });
    expect(s.automated).toEqual({ 'bass1.cutoff': true, 'bass1.reso': true, 'bass1.envmod': true });
    expect(s.canUndo).toBe(false);
  });

  it('restores the autosaved song', () => {
    const song = testSong();
    const { s } = setup({ song });
    expect(unwrap(s.song)).toEqual(song);
  });

  it('falls back to the demo on corrupt or unreadable storage, and works without storage', () => {
    const engine = new FakeEngine();
    const bad = new MemoryStorage();
    bad.data.set(AUTOSAVE_KEY, '{not json');
    expect(createAppStore(engine, { storage: bad, hash: '' }).state.song.name).toBe(createDemoSong().name);
    const throwing = new MemoryStorage();
    throwing.failReads = true;
    expect(createAppStore(engine, { storage: throwing, hash: '' }).state.song.name).toBe(createDemoSong().name);
    const none = createAppStore(engine, { storage: null, hash: '' });
    none.actions.setTempo(140);
    vi.advanceTimersByTime(1000);
    none.dispose();
  });
});

describe('audio', () => {
  it('startAudio: starting -> on, then pushes song and mode', async () => {
    const { s, a, engine } = setup();
    const p = a.startAudio();
    expect(s.audio).toBe('starting');
    const p2 = a.startAudio();
    await Promise.all([p, p2]);
    expect(s.audio).toBe('on');
    expect(engine.names()).toEqual(['start', 'loadSong', 'setMode', 'setLive', 'setHold']);
    expect(engine.callsOf('loadSong')[0][0]).toEqual(unwrap(s.song));
    expect(engine.callsOf('loadSong')[0][0]).not.toBe(unwrap(s.song));
    await a.startAudio();
    expect(engine.callsOf('start')).toHaveLength(1);
  });

  it('startAudio failure sets error', async () => {
    const { s, a, engine } = setup();
    engine.startResult = new Error('no audio device');
    await a.startAudio();
    expect(s.audio).toBe('error');
    expect(s.audioError).toBe('no audio device');
    expect(engine.callsOf('loadSong')).toHaveLength(0);
    // retry works
    engine.startResult = 'ok';
    await a.startAudio();
    expect(s.audio).toBe('on');
    expect(s.audioError).toBeNull();
  });

  it('play starts audio first; pattern mode plays without bar, song mode from startBar', async () => {
    const { a, engine } = setup();
    a.play();
    await vi.waitFor(() => expect(engine.callsOf('play')).toHaveLength(1));
    expect(engine.names().slice(0, 6)).toEqual(['start', 'loadSong', 'setMode', 'setLive', 'setHold', 'play']);
    expect(engine.callsOf('play')[0]).toEqual([]);
    a.setMode('song');
    a.locate(5);
    a.play();
    expect(engine.callsOf('play')[1]).toEqual([5]);
  });

  it('togglePlay and stop', async () => {
    const { a, s, engine } = setup();
    await a.startAudio();
    a.togglePlay();
    expect(engine.callsOf('play')).toHaveLength(1);
    engine.emitPosition(0);
    expect(s.transport.playing).toBe(true);
    a.togglePlay();
    expect(engine.callsOf('stop')).toHaveLength(1);
    engine.emitPosition(3, { playing: false });
    expect(s.transport.playing).toBe(false);
    // Stopped: the readout shows where Play will start from, not the step it stopped on.
    expect(s.transport.step).toBe(0);
    expect(s.transport.bar).toBe(0);
  });

  it('a stopped transport shows the start position of the current mode', async () => {
    const { engine, a, s } = setup();
    await a.startAudio();
    a.togglePlay();
    engine.emitPosition(37);
    expect(s.transport.step).toBe(37);
    // Switching mode stops playback in the engine; the pattern-mode step must not leak into
    // the song time line.
    a.setMode('song');
    engine.emitPosition(37, { playing: false });
    expect(s.transport.step).toBe(0);
    a.locate(3);
    expect(s.transport.startBar).toBe(3);
    expect(s.transport.step).toBe(48);
    expect(s.transport.bar).toBe(3);
    a.setMode('pattern');
    expect(s.transport.step).toBe(0);
    expect(s.transport.bar).toBe(0);
    a.setMode('song');
    expect(s.transport.bar).toBe(3);
  });

  it('auditions start audio and use the selected pattern', async () => {
    const { a, engine } = setup({ song: testSong() });
    a.auditionBass('bass1', 0);
    await vi.waitFor(() => expect(engine.callsOf('auditionBass')).toHaveLength(1));
    expect(engine.callsOf('auditionBass')[0]).toEqual(['bass1', 36 + 5, true]);
    a.auditionDrum('drumB', 3);
    expect(engine.callsOf('triggerDrum')[0]).toEqual(['drumB', 3, false]);
    // A pad of the sampler at a pitch (a drum kit has none).
    a.auditionDrum('sampler', 2, -7);
    a.auditionDrum('drumA', 0, 3);
    a.auditionDrum('sampler', 1, 99);
    expect(engine.callsOf('triggerDrum').slice(1)).toEqual([['sampler', 2, false, -7], ['drumA', 0, false], ['sampler', 1, false, 12]]);
    // Keys of the roll's keyboard: the bare note, and a chord of the given kind; no accent.
    a.auditionBassNote('bass2', 7);
    expect(engine.callsOf('auditionBass').at(-1)).toEqual(['bass2', 36 + 7, false]);
    a.auditionChordNote(12, 5);
    expect(engine.callsOf('auditionChord').at(-1)).toEqual([48 + 12, 5, false]);
    const n = engine.calls.length;
    a.auditionBassNote('bass2', 13);
    a.auditionChordNote(-1, 0);
    expect(engine.calls.length).toBe(n);
    a.auditionDrum('drumB', 99);
    expect(engine.callsOf('triggerDrum')).toHaveLength(4);
  });

  it('meters', () => {
    const { s, engine } = setup();
    engine.emitMeter({ devices: { bass1: 0.5, bass2: 0, drumA: 1.2, drumB: 0, chord: 0.7, sampler: 0 }, master: [0.3, 0.4] });
    expect(s.meters.devices.drumA).toBe(1.2);
    expect(s.meters.devices.chord).toBe(0.7);
    expect(s.meters.master).toEqual([0.3, 0.4]);
    // A meter falls at a steady rate (meters.test.ts): a moment later, with nothing sounding, the
    // levels are still nearly there; a higher peak shows at once.
    engine.emitMeter({ devices: { bass1: 0, bass2: 0.25, drumA: 0, drumB: 0, chord: 0, sampler: 0 }, master: [0, 0.9] });
    expect(s.meters.devices.drumA).toBeGreaterThan(0.6);
    expect(s.meters.devices.drumA).toBeLessThanOrEqual(1.2);
    expect(s.meters.devices.bass2).toBe(0.25);
    expect(s.meters.master[0]).toBeGreaterThan(0.15);
    expect(s.meters.master[1]).toBe(0.9);
  });
});

describe('document edits are forwarded with the narrowest call', () => {
  it('params, tempo, shuffle', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.setParam('bass1.cutoff', 0.9);
    a.setParam('bass1.wave', 0.8);
    a.setParam('bass1.reso', 5);
    a.setTempo(500);
    a.setShuffle(0.5);
    expect(engine.calls).toEqual([
      { name: 'setParam', args: ['bass1.cutoff', 0.9] },
      { name: 'setParam', args: ['bass1.wave', 1] },
      { name: 'setParam', args: ['bass1.reso', 1] },
      { name: 'setTempo', args: [250] },
      { name: 'setShuffle', args: [0.5] },
    ]);
    expect(s.song.params['bass1.wave']).toBe(1);
    expect(s.live['bass1.cutoff']).toBe(0.9);
    a.resetParam('bass1.cutoff');
    expect(s.song.params['bass1.cutoff']).toBe(0.4);
  });

  it('pattern steps go to the selected pattern via setPattern', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.selectPattern('bass2', 3);
    a.setBassStep('bass2', 2, { note: 7, gate: true, oct: 1 });
    expect(s.song.patterns.bass2[3].steps[2]).toMatchObject({ note: 7, gate: true, oct: 1 });
    const call = engine.callsOf('setPattern').at(-1)!;
    expect(call[0]).toBe('bass2');
    expect(call[1]).toBe(3);
    expect(call[2]).toEqual(unwrap(s.song.patterns.bass2[3]));
    expect(call[2]).not.toBe(unwrap(s.song.patterns.bass2[3]));
    a.setDrumHit('drumA', 1, 4, 2);
    expect(s.song.patterns.drumA[0].rows[1][4]).toBe(2);
    a.setPcfStep(5, true);
    expect(s.song.patterns.pcf[0].steps[5]).toBe(true);
    a.setPatternLength('drumA', 12);
    expect(s.song.patterns.drumA[0].length).toBe(12);
    expect(engine.names().filter((n) => n !== 'selectPattern').every((n) => n === 'setPattern')).toBe(true);
    // no-ops don't call the engine or create undo steps
    const n = engine.calls.length;
    a.setDrumHit('drumA', 1, 4, 2);
    a.setPatternLength('drumA', 12);
    a.setBassStep('bass2', 99, { gate: true });
    expect(engine.calls.length).toBe(n);
  });

  it('a hit of the sampler can be pitched; a drag of it is one undo step, and it goes with the hit', () => {
    vi.useFakeTimers();
    try {
      const { a, s, engine } = setup({ song: createEmptySong() });
      const p = () => unwrap(s.song.patterns.sampler[s.song.selected.sampler]);
      // A drum kit has no pitch; a step without a hit has nothing to pitch.
      a.setDrumHit('drumA', 0, 0, 1);
      a.setDrumPitch('drumA', 0, 0, 5);
      expect(unwrap(s.song.patterns.drumA[0]).pitch).toBeUndefined();
      a.setDrumPitch('sampler', 2, 4, 5);
      expect(p().pitch).toBeUndefined();
      a.setDrumHit('sampler', 2, 4, 1);
      vi.advanceTimersByTime(1000);
      // A drag: many changes of the same hit in a quick run.
      for (const n of [1, 2, 3, 4, 5]) a.setDrumPitch('sampler', 2, 4, n);
      expect(p().pitch![2][4]).toBe(5);
      expect(engine.callsOf('setPattern').at(-1)![2]).toEqual(p());
      vi.advanceTimersByTime(1000);
      a.setDrumPitch('sampler', 2, 4, 40);
      expect(p().pitch![2][4]).toBe(12);
      a.setDrumPitch('sampler', 2, 4, NaN);
      expect(p().pitch![2][4]).toBe(12);
      expect(songProblems(unwrap(s.song))).toEqual([]);
      a.undo();
      expect(p().pitch![2][4]).toBe(5);
      a.undo();
      expect(p().pitch).toBeUndefined();
      a.redo();
      // Taking the hit away takes its pitch with it.
      a.setDrumHit('sampler', 2, 4, 0);
      expect(p().pitch).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a drum hit can be rolled and given a chance; both go with the hit', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.selectPattern('drumA', 6);
    a.patternOp('drumA', 'clear');
    const p = () => unwrap(s.song.patterns.drumA[6]);
    const sent = () => engine.callsOf('setPattern').at(-1)!;
    a.setDrumHit('drumA', 10, 3, 1);
    a.setDrumHit('drumA', 10, 7, 2);
    expect(Object.keys(p())).toEqual(['length', 'rows']);

    // Where there is no hit there is nothing to roll.
    let calls = engine.calls.length;
    a.setDrumRoll('drumA', 10, 4, 3);
    a.setDrumChance('drumA', 10, 4, 50);
    a.setDrumRoll('drumA', 99, 3, 3);
    a.setDrumRoll('drumA', 10, 99, 3);
    a.setDrumRoll('drumA', 10, 3, NaN);
    a.setDrumRoll('drumA', 10, 3, 1); // what it is already
    a.setDrumChance('drumA', 10, 3, 100);
    expect(engine.calls.length).toBe(calls);
    expect(Object.keys(p())).toEqual(['length', 'rows']);

    // A roll: the table comes with the first one, and the engine gets the pattern with it.
    a.setDrumRoll('drumA', 10, 3, 3);
    expect(p().rolls![10][3]).toBe(3);
    expect(p().rolls!.flat().filter((x) => x !== 1)).toEqual([3]);
    expect(p().chance).toBeUndefined();
    expect(sent().slice(0, 2)).toEqual(['drumA', 6]);
    expect(sent()[2]).toEqual(p());
    expect((sent()[2] as { rolls: number[][] }).rolls).not.toBe(p().rolls);
    // Out of range is brought in; a chance likewise.
    a.setDrumRoll('drumA', 10, 7, 12);
    expect(p().rolls![10][7]).toBe(4);
    a.setDrumChance('drumA', 10, 7, 49.6);
    expect(p().chance![10][7]).toBe(50);
    a.setDrumChance('drumA', 10, 3, -3);
    expect(p().chance![10][3]).toBe(1);
    expect(sent()[2]).toEqual(p());
    expect(songProblems(unwrap(s.song))).toEqual([]);

    // Each is a step to undo.
    a.undo();
    expect(p().chance![10][3]).toBe(100);
    a.undo();
    expect(p().chance).toBeUndefined();
    expect(p().rolls![10][7]).toBe(4);
    a.redo();
    a.redo();
    expect([p().chance![10][7], p().chance![10][3]]).toEqual([50, 1]);

    // An accent keeps them; taking the hit away takes them along, and it comes back plain.
    a.setDrumHit('drumA', 10, 3, 2);
    expect([p().rolls![10][3], p().chance![10][3]]).toEqual([3, 1]);
    a.setDrumHit('drumA', 10, 3, 0);
    expect([p().rolls![10][3], p().chance![10][3]]).toEqual([1, 100]);
    expect(sent()[2]).toEqual(p());
    a.undo();
    expect([p().rows[10][3], p().rolls![10][3], p().chance![10][3]]).toEqual([2, 3, 1]);
    a.redo();
    a.setDrumHit('drumA', 10, 3, 1);
    expect([p().rolls![10][3], p().chance![10][3]]).toEqual([1, 100]);
    // Back to plain values, a table that says nothing is gone.
    a.setDrumRoll('drumA', 10, 7, 1);
    expect(p().rolls).toBeUndefined();
    expect(p().chance![10][7]).toBe(50);
    a.setDrumHit('drumA', 10, 7, 0);
    expect(Object.keys(p())).toEqual(['length', 'rows']);
    expect(sent()[2]).toEqual(p());
    expect(songProblems(unwrap(s.song))).toEqual([]);

    // The tools of the pattern: a shift moves them with the hits, a paste brings them (into the
    // other kit too), clearing and randomizing start over.
    a.setDrumHit('drumA', 10, 15, 1);
    a.setDrumRoll('drumA', 10, 15, 2);
    a.setDrumChance('drumA', 10, 15, 25);
    a.patternOp('drumA', 'shiftRight');
    expect([p().rows[10][0], p().rolls![10][0], p().chance![10][0], p().rolls![10][15]]).toEqual([1, 2, 25, 1]);
    expect(sent()[2]).toEqual(p());
    a.copyPattern('drumA');
    a.selectPattern('drumB', 2);
    a.pastePattern('drumB');
    const other = unwrap(s.song.patterns.drumB[2]);
    expect([other.rows[10][0], other.rolls![10][0], other.chance![10][0]]).toEqual([1, 2, 25]);
    expect(other.rolls).not.toBe(p().rolls);
    calls = engine.calls.length;
    a.pastePattern('drumB'); // the same again: nothing to do
    expect(engine.calls.length).toBe(calls);
    a.patternOp('drumB', 'randomize');
    expect(Object.keys(unwrap(s.song.patterns.drumB[2]))).toEqual(['length', 'rows']);
    a.patternOp('drumA', 'clear');
    expect(Object.keys(p())).toEqual(['length', 'rows']);
    a.undo();
    expect([p().rolls![10][0], p().chance![10][0]]).toEqual([2, 25]);
    expect(songProblems(unwrap(s.song))).toEqual([]);
  });

  it('several arrangement cells at once are one undo step', () => {
    const { a, s } = setup({ song: testSong() });
    a.setArrangementCell('drumB', 3, 7);
    a.setArrangementCells([
      { track: 'bass1', bar: 1, pattern: 5 },
      { track: 'bass2', bar: 2, pattern: 9 },
    ]);
    a.undo();
    expect(s.song.arrangement.tracks.bass1[1]).toBe(0);
    expect(s.song.arrangement.tracks.bass2[2]).toBe(0);
    expect(s.song.arrangement.tracks.drumB[3]).toBe(7);
  });

  it('arrangement cells, length and loop', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.setArrangementCell('drumB', 3, 7);
    expect(s.song.arrangement.tracks.drumB[3]).toBe(7);
    expect(engine.names()).toEqual(['setArrangement']);
    // Several at once: one engine update, one undo step; bad cells are skipped.
    a.setArrangementCells([
      { track: 'bass2', bar: 1, pattern: 5 },
      { track: 'bass2', bar: 2, pattern: 99 },
      { track: 'drumA', bar: 999, pattern: 1 },
    ]);
    expect(s.song.arrangement.tracks.bass2[1]).toBe(5);
    expect(s.song.arrangement.tracks.bass2[2]).toBe(31);
    expect(engine.names()).toEqual(['setArrangement', 'setArrangement']);
    a.setLoop({ enabled: true, start: 10, end: 4 });
    expect(s.song.arrangement.loop).toEqual({ enabled: true, start: 4, end: 10 });
    a.setLoop({ start: 99 });
    expect(s.song.arrangement.loop).toEqual({ enabled: true, start: 15, end: 16 });
    a.setSongLength(20);
    expect(s.song.arrangement.length).toBe(20);
    expect(s.song.arrangement.tracks.bass1.slice(14)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(s.song.arrangement.tracks.drumB).toHaveLength(20);
    expect(songProblems(unwrap(s.song))).toEqual([]);
    a.setSongLength(3);
    expect(s.song.arrangement.tracks.bass1).toEqual([0, 0, 1]);
    expect(s.song.arrangement.loop).toEqual({ enabled: true, start: 2, end: 3 });
    expect(songProblems(unwrap(s.song))).toEqual([]);
    expect(engine.names().every((n) => n === 'setArrangement')).toBe(true);
  });

  it('shrinking drops automation beyond the end and keeps anchors', () => {
    const { a, s, engine } = setup(); // demo: automation up to bar 32
    a.setSongLength(8);
    expect(s.song.automation.every((e) => e.t < 8 * 16)).toBe(true);
    expect(s.song.automation.filter((e) => e.t === 0)).toHaveLength(3);
    expect(engine.names()).toEqual(['setAutomation', 'setArrangement']);
    expect(songProblems(unwrap(s.song))).toEqual([]);
  });

  it('song length shrink clamps startBar; whole-song loop follows length', () => {
    const { a, s } = setup({ song: testSong() });
    a.locate(12);
    a.setSongLength(4);
    expect(s.transport.startBar).toBe(3);
    expect(s.song.arrangement.loop).toEqual({ enabled: false, start: 0, end: 4 });
    a.locate(-5);
    expect(s.transport.startBar).toBe(0);
  });

  it('keeps the copied pattern in storage, and starts with the one it finds there', () => {
    const { a, s, storage } = setup({ song: testSong() });
    expect(s.clipboard).toBe(null);
    a.copyPattern('bass1');
    expect(JSON.parse(storage.data.get(CLIPBOARD_KEY)!)).toEqual({ track: 'bass1', pattern: unwrap(s.song.patterns.bass1[0]) });

    // A new window, or this one after a reload: the pattern is there to paste.
    const engine = new FakeEngine();
    const next = createAppStore(engine, { storage, hash: '' });
    expect(next.state.clipboard).toBe('bass');
    next.actions.selectPattern('bass2', 3);
    next.actions.pastePattern('bass2');
    expect(unwrap(next.state.song.patterns.bass2[3])).toEqual(unwrap(s.song.patterns.bass1[0]));
    // Pasting is an ordinary edit there.
    expect(next.state.canUndo).toBe(true);

    // What is in storage is not trusted: a pattern is made valid, anything else is no pattern.
    storage.data.set(CLIPBOARD_KEY, JSON.stringify({ track: 'drumA', pattern: { length: 99, rows: [[2, 7, 'x']] } }));
    const mended = createAppStore(new FakeEngine(), { storage, hash: '' });
    expect(mended.state.clipboard).toBe('drum');
    mended.actions.pastePattern('drumB');
    const pasted = unwrap(mended.state.song.patterns.drumB[0]);
    expect(pasted.length).toBe(16);
    expect(pasted.rows.every((r) => r.length === 16)).toBe(true);
    expect(pasted.rows[0].slice(0, 3)).toEqual([2, 2, 0]);
    expect(songProblems(JSON.parse(songToJson(unwrap(mended.state.song))))).toEqual([]);
    for (const bad of ['', '{', 'null', '7', '[]', '{"track":"nope","pattern":{}}', '{"pattern":{}}']) {
      storage.data.set(CLIPBOARD_KEY, bad);
      expect(createAppStore(new FakeEngine(), { storage, hash: '' }).state.clipboard).toBe(null);
    }

    // Storage that cannot be written or read: copy and paste still work within the window.
    const failing = setup({ song: testSong() });
    failing.storage.failWrites = true;
    failing.storage.failReads = true;
    failing.a.copyPattern('bass1');
    expect(failing.s.clipboard).toBe('bass');
    failing.a.pastePattern('bass2');
    expect(unwrap(failing.s.song.patterns.bass2[0])).toEqual(unwrap(failing.s.song.patterns.bass1[0]));
    const none = createAppStore(new FakeEngine(), { storage: null, hash: '' });
    none.actions.copyPattern('pcf');
    expect(none.state.clipboard).toBe('pcf');
  });

  it('copies and pastes settings: a sound, a channel, an effect', () => {
    const { a, s, storage, engine } = setup({ song: testSong() });
    expect(s.settingsClip).toBe(null);
    a.pasteSettings('bass2'); // nothing copied: no-op
    expect(s.canUndo).toBe(false);

    a.setParams({ 'bass1.cutoff': 0.21, 'bass1.reso': 0.66, 'bass1.wave': 1, 'bass1.tune': 0.9, 'bass1.level': 0.3 });
    a.copySettings('bass1');
    expect(s.settingsClip).toBe('bass');
    expect(JSON.parse(storage.data.get(SETTINGS_KEY)!)).toEqual({
      kind: 'bass',
      values: { wave: 1, cutoff: 0.21, reso: 0.66, envmod: s.live['bass1.envmod'], decay: s.live['bass1.decay'], accent: s.live['bass1.accent'], slide: s.live['bass1.slide'] },
    });
    // Copying is no edit, and leaves the copied pattern alone.
    a.copyPattern('drumA');
    expect(s.clipboard).toBe('drum');
    expect(s.settingsClip).toBe('bass');

    const before = { ...unwrap(s.live) };
    a.pasteSettings('chord'); // wrong kind: no-op
    a.pasteSettings('bass2.channel');
    a.pasteSettings('nope' as never);
    expect(unwrap(s.live)).toEqual(before);
    a.pasteSettings('bass2');
    expect(s.live['bass2.cutoff']).toBe(0.21);
    expect(s.live['bass2.reso']).toBe(0.66);
    expect(s.live['bass2.wave']).toBe(1);
    expect(s.song.params['bass2.cutoff']).toBe(0.21);
    // The sound only: not where the bass is tuned or how loud it is.
    expect(s.live['bass2.tune']).toBe(before['bass2.tune']);
    expect(s.live['bass2.level']).toBe(before['bass2.level']);
    expect(engine.callsOf('setParam').some((c) => c[0] === 'bass2.cutoff' && c[1] === 0.21)).toBe(true);
    // The whole paste is one step back.
    a.undo();
    expect(s.live['bass2.cutoff']).toBe(before['bass2.cutoff']);
    expect(s.live['bass2.reso']).toBe(before['bass2.reso']);
    expect(s.live['bass2.wave']).toBe(before['bass2.wave']);

    // A channel into another, without its Mute and Solo; an effect into itself.
    a.setParams({ 'drumA.level': 0.4, 'drumA.pan': 0.25, 'drumA.reverbSend': 0.6, 'drumA.dist': 1, 'drumA.mute': 1 });
    a.copySettings('drumA.channel');
    expect(s.settingsClip).toBe('channel');
    a.pasteSettings('bass1'); // a channel is not a sound
    expect(s.live['bass1.cutoff']).toBe(0.21);
    a.pasteSettings('chord.channel');
    expect([s.live['chord.level'], s.live['chord.pan'], s.live['chord.reverbSend'], s.live['chord.dist'], s.live['chord.mute']]).toEqual([0.4, 0.25, 0.6, 1, 0]);
    a.setParams({ 'delay.feedback': 0.7, 'delay.steps': 5 });
    a.copySettings('delay');
    a.setParams({ 'delay.feedback': 0.2, 'delay.steps': 1 });
    a.pasteSettings('reverb');
    a.pasteSettings('delay');
    expect([s.live['delay.feedback'], s.live['delay.steps']]).toEqual([0.7, 5]);
  });

  it('keeps the copied settings in storage, and starts with the ones it finds there', () => {
    const { a, s, storage } = setup({ song: testSong() });
    a.setParams({ 'chord.fm': 0.81, 'chord.mode': 1, 'chord.arp': 2 });
    a.copySettings('chord');

    // A new window, or this one after a reload.
    const next = createAppStore(new FakeEngine(), { storage, hash: '' });
    expect(next.state.settingsClip).toBe('chord');
    expect(next.state.clipboard).toBe(null);
    next.actions.pasteSettings('chord');
    expect(next.state.live['chord.fm']).toBe(0.81);
    expect(next.state.live['chord.mode']).toBe(1);
    expect(next.state.live['chord.arp']).toBe(0); // how the chords are played is not their sound
    expect(s.live['chord.arp']).toBe(2);

    // What is in storage is not trusted: values are put in range, unknown ones dropped.
    storage.data.set(SETTINGS_KEY, JSON.stringify({ kind: 'reverb', values: { size: 9, decay: 'long', damp: 0.3, nope: 1 } }));
    const mended = createAppStore(new FakeEngine(), { storage, hash: '' });
    expect(mended.state.settingsClip).toBe('reverb');
    const decay = mended.state.live['reverb.decay'];
    mended.actions.pasteSettings('reverb');
    expect([mended.state.live['reverb.size'], mended.state.live['reverb.damp'], mended.state.live['reverb.decay']]).toEqual([1, 0.3, decay]);
    expect(songProblems(JSON.parse(songToJson(unwrap(mended.state.song))))).toEqual([]);
    for (const bad of ['', '{', 'null', '7', '{"kind":"bass"}', '{"kind":"master","values":{"level":1}}', '{"kind":"bass","values":{"nope":1}}']) {
      storage.data.set(SETTINGS_KEY, bad);
      expect(createAppStore(new FakeEngine(), { storage, hash: '' }).state.settingsClip, bad).toBe(null);
    }

    // Storage that cannot be written or read, or none: copy and paste still work within the window.
    const failing = setup({ song: testSong() });
    failing.storage.failWrites = true;
    failing.storage.failReads = true;
    failing.a.setParams({ 'bass1.cutoff': 0.9 });
    failing.a.copySettings('bass1');
    failing.a.pasteSettings('bass2');
    expect(failing.s.live['bass2.cutoff']).toBe(0.9);
    const none = createAppStore(new FakeEngine(), { storage: null, hash: '' });
    none.actions.copySettings('duck');
    expect(none.state.settingsClip).toBe('duck');
  });

  it('knows which document the song is: another one after a load, the one before after undo', async () => {
    const { a, s } = setup({ song: testSong() });
    expect(s.doc).toBe(0);
    // Edits are the same document, whatever they change.
    a.setSongName('Mine');
    a.patternOp('bass1', 'transposeUp');
    a.setTempo(133);
    expect(s.doc).toBe(0);
    a.undo();
    a.redo();
    expect(s.doc).toBe(0);

    // A whole other song is another document, each time.
    a.newSong();
    const fresh = s.doc;
    expect(fresh).not.toBe(0);
    a.setSongName('Second');
    expect(s.doc).toBe(fresh);
    a.loadDemo('voltage');
    const demo = s.doc;
    expect(new Set([0, fresh, demo]).size).toBe(3);
    expect(a.importSongText(songToJson(testSong()))).toBe(true);
    const opened = s.doc;
    expect(new Set([0, fresh, demo, opened]).size).toBe(4);
    expect(a.importSongText('not a song')).toBe(false);
    expect(s.doc).toBe(opened);

    // Undo goes back through them, and redo forward again, with the song.
    a.undo();
    expect([s.doc, s.song.name]).toEqual([demo, 'Voltage (demo)']);
    a.undo();
    expect([s.doc, s.song.name]).toEqual([fresh, 'Second']);
    a.undo(); // the name
    expect(s.doc).toBe(fresh);
    a.undo(); // New
    expect([s.doc, s.song.name]).toEqual([0, 'Mine']);
    a.redo();
    expect(s.doc).toBe(fresh);
    a.redo();
    a.redo();
    expect([s.doc, s.song.name]).toEqual([demo, 'Voltage (demo)']);
    a.redo();
    expect(s.doc).toBe(opened);
    expect(s.canRedo).toBe(false);

    // A song from a share link is another document too.
    const shared = createDemoSong();
    shared.name = 'From a link';
    const linked = createAppStore(new FakeEngine(), { storage: null, hash: `#s=${await encodeShare(shared)}` });
    expect(linked.state.doc).toBe(0);
    await vi.waitFor(() => expect(linked.state.song.name).toBe('From a link'));
    expect(linked.state.doc).not.toBe(0);
    linked.actions.undo();
    expect(linked.state.doc).toBe(0);
  });

  it('patternOp and clipboard', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.patternOp('bass1', 'transposeUp');
    expect(s.song.patterns.bass1[0].steps[0].note).toBe(6);
    a.patternOp('bass1', 'shiftRight');
    expect(s.song.patterns.bass1[0].steps[1].note).toBe(6);
    a.patternOp('drumA', 'transposeUp'); // no-op
    a.patternOp('drumA', 'randomize');
    expect(s.song.patterns.drumA[0].rows[0].some(Boolean)).toBe(true);
    a.copyPattern('drumA');
    expect(s.clipboard).toBe('drum');
    a.pastePattern('bass1'); // wrong kind: no-op
    a.selectPattern('drumB', 2);
    a.pastePattern('drumB');
    expect(unwrap(s.song.patterns.drumB[2])).toEqual(unwrap(s.song.patterns.drumA[0]));
    a.copyPattern('bass1');
    a.selectPattern('bass2', 4);
    a.pastePattern('bass2');
    expect(unwrap(s.song.patterns.bass2[4])).toEqual(unwrap(s.song.patterns.bass1[0]));
    // the clipboard is a copy: editing the source later does not change it
    a.setBassStep('bass1', 1, { note: 0, gate: false });
    a.selectPattern('bass2', 5);
    a.pastePattern('bass2');
    expect(s.song.patterns.bass2[5].steps[1].gate).toBe(true);
    a.patternOp('bass2', 'clear');
    expect(s.song.patterns.bass2[5].steps.some((x) => x.gate)).toBe(false);
    expect(engine.names().filter((n) => n !== 'selectPattern').every((n) => n === 'setPattern')).toBe(true);
  });
});

describe('a stroke across the steps of a pattern', () => {
  it('is one undo step, whatever it changed; an edit outside one is its own', () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    const notes = () => s.song.patterns.bass1[0].steps.slice(0, 6).map((x) => (x.gate ? x.note : '-')).join(' ');
    a.beginStroke();
    a.setBassStep('bass1', 0, { note: 3, gate: true });
    a.setBassStep('bass1', 1, { note: 4, gate: true, slide: true });
    a.setBassStep('bass1', 1, { note: 4, gate: true }); // nothing new: not an edit
    a.setChordStep(2, { note: 5, gate: true, tie: true });
    a.endStroke();
    // The engine has every edit as it is made.
    expect(engine.callsOf('setPattern')).toHaveLength(3);
    a.setBassStep('bass1', 2, { note: 5, gate: true });
    a.setBassStep('bass1', 3, { note: 6, gate: true });
    // A stroke nothing was done in is nothing to undo, and one that is begun ends the one before it.
    a.beginStroke();
    a.endStroke();
    a.endStroke();
    a.beginStroke();
    a.setBassStep('bass1', 4, { note: 7, gate: true });
    a.beginStroke();
    a.setBassStep('bass1', 5, { note: 8, gate: true });
    a.setBassStep('bass1', 0, { gate: false });
    a.endStroke();
    expect(notes()).toBe('- 4 5 6 7 8');

    a.undo();
    expect(notes()).toBe('3 4 5 6 7 -');
    a.undo();
    expect(notes()).toBe('3 4 5 6 - -');
    a.undo();
    a.undo();
    expect(notes()).toBe('3 4 - - - -');
    expect(s.song.patterns.chord[0].steps[2]).toMatchObject({ note: 5, gate: true, tie: true });
    a.undo();
    expect(notes()).toBe('- - - - - -');
    expect(s.song.patterns.bass1[0].steps[1].slide).toBe(false);
    expect(s.song.patterns.chord[0].steps[2]).toMatchObject({ gate: false, tie: false });
    expect(s.canUndo).toBe(false);
    // And it comes back as one.
    a.redo();
    expect(notes()).toBe('3 4 - - - -');
    expect(s.song.patterns.chord[0].steps[2].gate).toBe(true);
  });

  it('an undo in the middle of one leaves what is drawn after it as a step of its own', () => {
    const { a, s } = setup({ song: createEmptySong() });
    const gates = () => s.song.patterns.bass1[0].steps.slice(0, 4).map((x) => +x.gate).join('');
    a.beginStroke();
    a.setBassStep('bass1', 0, { gate: true });
    a.setBassStep('bass1', 1, { gate: true });
    a.undo();
    expect(gates()).toBe('0000');
    a.setBassStep('bass1', 2, { gate: true });
    a.setBassStep('bass1', 3, { gate: true });
    a.endStroke();
    expect(gates()).toBe('0011');
    a.undo();
    expect(gates()).toBe('0000');
    expect(s.canUndo).toBe(false);
  });
});

describe('chords', () => {
  it('setChordStep edits the selected chord pattern, clamped, as one undo step per edit', () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    a.selectPattern('chord', 2);
    engine.reset();
    a.setChordStep(4, { note: 9, chord: 3, gate: true });
    expect(unwrap(s.song.patterns.chord[2].steps[4])).toEqual({ note: 9, oct: 0, chord: 3, gate: true, accent: false, tie: false });
    expect(s.song.patterns.chord[0].steps[4].gate).toBe(false);
    const call = engine.callsOf('setPattern').at(-1)!;
    expect(call.slice(0, 2)).toEqual(['chord', 2]);
    expect(call[2]).toEqual(unwrap(s.song.patterns.chord[2]));
    expect(call[2]).not.toBe(unwrap(s.song.patterns.chord[2]));
    a.setChordStep(4, { note: 40, oct: -7 as never, chord: 99, accent: true, tie: true });
    expect(unwrap(s.song.patterns.chord[2].steps[4])).toEqual({ note: 12, oct: -1, chord: CHORD_COUNT - 1, gate: true, accent: true, tie: true });
    a.setChordStep(4, { note: 2.6, chord: -3, oct: 0.4 as never });
    expect(s.song.patterns.chord[2].steps[4]).toMatchObject({ note: 3, oct: 0, chord: 0 });
    expect(engine.names().every((n) => n === 'setPattern')).toBe(true);
    expect(songProblems(unwrap(s.song))).toEqual([]);

    // Nothing to change, or nonsense: no engine call, no undo step.
    const n = engine.calls.length;
    a.setChordStep(4, { note: 3, gate: true });
    a.setChordStep(4, {});
    a.setChordStep(4, { note: NaN, chord: 'min' as never, gate: 1 as never });
    a.setChordStep(99, { gate: true });
    a.setChordStep(-1, { gate: true });
    a.setChordStep(4, null as never);
    expect(engine.calls.length).toBe(n);

    a.undo();
    expect(s.song.patterns.chord[2].steps[4]).toMatchObject({ note: 12, oct: -1, chord: CHORD_COUNT - 1 });
    a.undo();
    a.undo();
    expect(unwrap(s.song.patterns.chord[2].steps[4])).toEqual({ note: 0, oct: 0, chord: 3, gate: false, accent: false, tie: false });
    expect(engine.callsOf('setPattern').length + engine.callsOf('loadSong').length).toBeGreaterThan(n);
  });

  it('the pattern tools work on chord patterns: transpose, shift, randomize, clear, length', () => {
    const { a, s } = setup({ song: createEmptySong() });
    a.setChordStep(0, { note: 11, chord: 2, gate: true, tie: true });
    a.patternOp('chord', 'transposeUp');
    a.patternOp('chord', 'transposeUp');
    expect(s.song.patterns.chord[0].steps[0]).toMatchObject({ note: 1, oct: 1, chord: 2, gate: true, tie: true });
    // Every step moves, the rests too, like a bass line.
    expect(s.song.patterns.chord[0].steps[5]).toMatchObject({ note: 2, oct: 0 });
    a.patternOp('chord', 'transposeDown');
    expect(s.song.patterns.chord[0].steps[0]).toMatchObject({ note: 0, oct: 1 });
    a.patternOp('chord', 'shiftRight');
    expect(s.song.patterns.chord[0].steps[1]).toMatchObject({ note: 0, oct: 1, chord: 2, gate: true });
    expect(s.song.patterns.chord[0].steps[0].gate).toBe(false);
    a.setPatternLength('chord', 12);
    expect(s.song.patterns.chord[0].length).toBe(12);
    a.patternOp('chord', 'randomize');
    expect(s.song.patterns.chord[0].length).toBe(12);
    expect(s.song.patterns.chord[0].steps.some((x) => x.gate)).toBe(true);
    expect(songProblems(unwrap(s.song))).toEqual([]);
    a.patternOp('chord', 'clear');
    expect(s.song.patterns.chord[0].steps.some((x) => x.gate)).toBe(false);
    expect(s.song.patterns.chord[0].length).toBe(12);
  });

  it('a copied chord pattern pastes into chord patterns only', () => {
    const { a, s } = setup({ song: createEmptySong() });
    a.setChordStep(3, { note: 7, chord: 5, gate: true, accent: true });
    a.copyPattern('chord');
    expect(s.clipboard).toBe('chord');
    a.pastePattern('bass1');
    expect(s.song.patterns.bass1[0].steps[3].gate).toBe(false);
    a.selectPattern('chord', 9);
    a.pastePattern('chord');
    expect(unwrap(s.song.patterns.chord[9])).toEqual(unwrap(s.song.patterns.chord[0]));
    // A bass pattern does not paste into the chord track either.
    a.copyPattern('bass1');
    expect(s.clipboard).toBe('bass');
    a.setChordStep(0, { gate: true });
    a.pastePattern('chord');
    expect(s.song.patterns.chord[9].steps[0].gate).toBe(true);
  });

  it('auditionChord starts audio and plays the chord of the step as it is in the selected pattern', async () => {
    const { a, engine } = setup({ song: createEmptySong() });
    a.selectPattern('chord', 1);
    a.setChordStep(6, { note: 9, oct: -1, chord: 7, gate: true, accent: true });
    a.auditionChord(6);
    await vi.waitFor(() => expect(engine.callsOf('auditionChord')).toHaveLength(1));
    expect(engine.callsOf('auditionChord')[0]).toEqual([48 + 9 - 12, 7, true]);
    // A step that is off still has a chord to listen to.
    a.auditionChord(0);
    expect(engine.callsOf('auditionChord')[1]).toEqual([48, 3, false]);
    a.auditionChord(99);
    a.auditionChord(-1);
    expect(engine.callsOf('auditionChord')).toHaveLength(2);
  });

  it('the chord knobs and channel are params like any other: set, queued, automated', async () => {
    const ctx = setup({ song: createEmptySong() });
    const { a, s, engine } = ctx;
    a.setParam('chord.fm', 0.8);
    a.setParam('chord.ratio', 5);
    expect(s.live['chord.fm']).toBe(0.8);
    expect(engine.callsOf('setParam').slice(-2)).toEqual([['chord.fm', 0.8], ['chord.ratio', 5]]);
    await playSong(ctx, { recording: true });
    a.setParam('chord.decay', 0.9);
    expect(unwrap(s.song.automation).some((e: AutomationEvent) => e.p === 'chord.decay' && e.v === 0.9)).toBe(true);
    expect(s.automated['chord.decay']).toBe(true);
  });
});

describe('setParams (several controls at once: a preset of an instrument)', () => {
  const chord = (group: string, name: string) => presetParams('chord', PRESETS.chord.find((p) => p.group === group && p.name === name)!);
  /** The preset the chord synth is on, as "group name". */
  const sound = (s: Ctx['s']) => {
    const p = PRESETS.chord[matchPreset('chord', unwrap(s.live))];
    return p ? `${p.group} ${p.name}` : 'Custom';
  };

  it('sets every control it names; the engine hears of those that changed and of nothing else', () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    engine.reset();
    // Ratio 1 and Decay 0.45 are where they are already.
    a.setParams({ 'chord.mode': 1, 'chord.ratio': 1, 'chord.fm': 0.72, 'chord.decay': 0.45 });
    expect([s.live['chord.mode'], s.live['chord.ratio'], s.live['chord.fm'], s.live['chord.decay']]).toEqual([1, 1, 0.72, 0.45]);
    expect([s.song.params['chord.mode'], s.song.params['chord.fm']]).toEqual([1, 0.72]);
    expect(engine.calls).toEqual([
      { name: 'setParam', args: ['chord.mode', 1] },
      { name: 'setParam', args: ['chord.fm', 0.72] },
    ]);
    expect(songProblems(unwrap(s.song))).toEqual([]);
    // All of it in place: nothing happens, and there is nothing to undo.
    a.undo();
    engine.reset();
    a.setParams({ 'chord.mode': 0, 'chord.fm': 0.35 });
    expect(engine.calls).toEqual([]);
    expect(s.canUndo).toBe(false);
  });

  it('clamps like setParam, and ignores what is no param or no number', () => {
    const { a, s } = setup({ song: createEmptySong() });
    a.setParams({ 'chord.fm': 7, 'chord.mode': 9, 'chord.ratio': 2.6, 'nope.x': 1, 'chord.decay': 'long', 'chord.attack': NaN } as never);
    expect(s.live['chord.fm']).toBe(1);
    expect(s.live['chord.mode']).toBe(1);
    expect(s.live['chord.ratio']).toBe(3);
    expect(s.live['chord.decay']).toBe(0.45);
    expect(s.live['chord.attack']).toBe(0.1);
    expect(songProblems(unwrap(s.song))).toEqual([]);
    for (const junk of [null, undefined, 3, 'x']) expect(() => a.setParams(junk as never)).not.toThrow();
  });

  it('is one undo step, however many controls it moved', () => {
    const { a, s } = setup({ song: createEmptySong() });
    a.setParam('chord.fm', 0.8);
    a.setParams(chord('VA', 'Strings'));
    expect(sound(s)).toBe('VA Strings');
    a.undo();
    expect(s.live['chord.mode']).toBe(0);
    expect(s.live['chord.fm']).toBe(0.8);
    expect(s.live['chord.detune']).toBe(0.3);
    a.redo();
    expect(sound(s)).toBe('VA Strings');
    // Two in a row are two steps.
    a.setParams(chord('FM', 'Bell'));
    a.setParams(chord('VA', 'Rave'));
    a.undo();
    expect(sound(s)).toBe('FM Bell');
    a.undo();
    expect(sound(s)).toBe('VA Strings');
    // And a knob turned straight after is a step of its own.
    a.setParams(chord('FM', 'Glass'));
    a.setParam('chord.fm', 0.9);
    expect(sound(s)).toBe('Custom');
    a.undo();
    expect(sound(s)).toBe('FM Glass');
    // A whole drum kit is one step too.
    const kit = presetParams('drumB', PRESETS.drumB.find((p) => p.name === 'Techno')!);
    expect(Object.keys(kit).length).toBeGreaterThan(20);
    a.setParams(kit);
    expect(PRESETS.drumB[matchPreset('drumB', unwrap(s.live))].name).toBe('Techno');
    a.undo();
    expect(PRESETS.drumB[matchPreset('drumB', unwrap(s.live))].name).toBe('Classic');
    expect(sound(s)).toBe('FM Glass');
  });

  it('a preset of any instrument leaves its channel strip, a bass its Tune, and the other instruments as they are', () => {
    const { a, s } = setup({ song: createEmptySong() });
    for (const d of DEVICE_IDS) {
      a.setParam(`${d}.level`, 0.4);
      a.setParam(`${d}.pan`, 0.3);
      a.setParam(`${d}.reverbSend`, 0.6);
      a.setParam(`${d}.dist`, 1);
    }
    a.setParam('bass1.tune', 0.25);
    a.setParam('bass2.tune', 0.75);
    for (const d of DEVICE_IDS) {
      PRESETS[d].forEach((p, i) => {
        a.setParams(presetParams(d, p));
        expect(matchPreset(d, unwrap(s.live)), `${d} ${p.name}`).toBe(i);
        // The others stay on the last of theirs (or on the first, if their turn is yet to come).
        for (const other of DEVICE_IDS) {
          // (The sampler has no presets: its sound is its samples.)
          if (other === d || PRESETS[other].length === 0) continue;
          const at = DEVICE_IDS.indexOf(other) < DEVICE_IDS.indexOf(d) ? PRESETS[other].length - 1 : 0;
          expect(matchPreset(other, unwrap(s.live)), `${other} while ${d} ${p.name}`).toBe(at);
        }
      });
      expect([s.live[`${d}.level`], s.live[`${d}.pan`], s.live[`${d}.reverbSend`], s.live[`${d}.dist`]], d).toEqual([0.4, 0.3, 0.6, 1]);
    }
    expect([s.live['bass1.tune'], s.live['bass2.tune']]).toEqual([0.25, 0.75]);
    expect(songProblems(unwrap(s.song))).toEqual([]);
  });

  it('takes back a change that was waiting on one of its controls', async () => {
    const ctx = setup({ song: testSong() });
    await ctx.a.startAudio();
    ctx.a.play();
    ctx.engine.emitPosition(0);
    ctx.a.queueParam('chord.mode', 1);
    expect(ctx.s.queued['chord.mode']).toBe(1);
    ctx.engine.reset();
    ctx.a.setParams({ 'chord.mode': 0, 'chord.fm': 0.5 });
    expect(ctx.s.queued['chord.mode']).toBeUndefined();
    expect(ctx.s.live['chord.mode']).toBe(0);
    // The engine is told the mode again, to drop the change that waited.
    expect(ctx.engine.calls.map((c) => c.args)).toEqual([['chord.mode', 0], ['chord.fm', 0.5]]);
  });

  it('while recording, the controls it moved are written into the automation and the rest are not', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx, { recording: true });
    advance(ctx, 1, 4);
    ctx.a.setParams({ 'chord.mode': 1, 'chord.ratio': 1, 'chord.fm': 0.72 });
    const automated = new Set(ctx.s.song.automation.map((e) => e.p));
    expect([...automated].sort()).toEqual(['chord.fm', 'chord.mode']);
    expect(ctx.s.live['chord.mode']).toBe(1);
    // The song starts as it did.
    expect(ctx.s.song.params['chord.mode']).toBe(0);
  });
});

describe('queued params (changes that wait for the end of the pattern)', () => {
  async function playing() {
    const ctx = setup({ song: testSong() });
    await ctx.a.startAudio();
    ctx.a.play();
    ctx.engine.emitPosition(0);
    ctx.engine.reset();
    return ctx;
  }

  it('stopped: queueParam is setParam', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.queueParam('bass1.mute', 1);
    expect(s.song.params['bass1.mute']).toBe(1);
    expect(s.queued).toEqual({});
    expect(engine.calls).toEqual([{ name: 'setParam', args: ['bass1.mute', 1] }]);
  });

  it('playing: the control keeps its value until the engine reports the change, then it is an undoable edit', async () => {
    const { a, s, engine } = await playing();
    a.queueParam('bass1.mute', 5);
    expect(engine.calls).toEqual([{ name: 'queueParam', args: ['bass1.mute', 1] }]);
    expect(s.queued['bass1.mute']).toBe(1);
    expect(s.live['bass1.mute']).toBe(0);
    expect(s.song.params['bass1.mute']).toBe(0);
    expect(s.canUndo).toBe(false);
    engine.emitPosition(5);
    expect(s.queued['bass1.mute']).toBe(1);

    engine.emitQueuedParam('bass1.mute', 1);
    expect(s.queued['bass1.mute']).toBeUndefined();
    expect(s.live['bass1.mute']).toBe(1);
    expect(s.song.params['bass1.mute']).toBe(1);
    expect(engine.names()).toEqual(['queueParam']); // the engine already has the value
    a.undo();
    expect(s.song.params['bass1.mute']).toBe(0);
  });

  it('queueing the value a control already has takes the waiting change back', async () => {
    const { a, s, engine } = await playing();
    a.queueParam('drumA.solo', 0); // nothing waits: nothing to do
    expect(engine.calls).toEqual([]);
    a.queueParam('drumA.solo', 1);
    a.queueParam('drumA.solo', 0);
    expect(s.queued['drumA.solo']).toBeUndefined();
    expect(engine.calls).toEqual([
      { name: 'queueParam', args: ['drumA.solo', 1] },
      { name: 'setParam', args: ['drumA.solo', 0] }, // makes the engine drop its waiting change
    ]);
    engine.emitQueuedParam('drumA.solo', 1); // a report that was already under way is not ours any more
    expect(s.live['drumA.solo']).toBe(0);
    expect(s.canUndo).toBe(false);
  });

  it('setParam takes a waiting change back, also when it sets the current value', async () => {
    const { a, s, engine } = await playing();
    a.queueParam('bass2.mute', 1);
    a.setParam('bass2.mute', 1);
    expect(s.queued['bass2.mute']).toBeUndefined();
    expect(s.live['bass2.mute']).toBe(1);
    a.queueParam('bass2.mute', 0);
    a.setParam('bass2.mute', 1);
    expect(s.queued['bass2.mute']).toBeUndefined();
    expect(engine.calls.slice(1)).toEqual([
      { name: 'setParam', args: ['bass2.mute', 1] },
      { name: 'queueParam', args: ['bass2.mute', 0] },
      { name: 'setParam', args: ['bass2.mute', 1] },
    ]);
  });

  describe('exclusiveSwitch (Option-click on Solo or Mute)', () => {
    const switches = (s: Ctx['s'], name: 'solo' | 'mute') => DEVICES.map((d) => s.live[`${d}.${name}`]);
    const DEVICES = ['bass1', 'bass2', 'drumA', 'drumB', 'chord'] as const;

    it('on a switch that is off: this one on, the others off', () => {
      const { a, s, engine } = setup({ song: testSong() });
      a.setParam('bass1.solo', 1);
      a.setParam('drumB.solo', 1);
      engine.reset();
      a.exclusiveSwitch('drumA.solo');
      expect(switches(s, 'solo')).toEqual([0, 0, 1, 0, 0]);
      expect(DEVICES.map((d) => s.song.params[`${d}.solo`])).toEqual([0, 0, 1, 0, 0]);
      // The engine hears of the three that changed, and of nothing else.
      expect(engine.calls.map((c) => c.args).sort()).toEqual([['bass1.solo', 0], ['drumA.solo', 1], ['drumB.solo', 0]].sort());
      expect(switches(s, 'mute')).toEqual([0, 0, 0, 0, 0]);
    });

    it('on a switch that is on: all of them off', () => {
      const { a, s, engine } = setup({ song: testSong() });
      for (const d of ['bass1', 'drumA', 'chord'] as const) a.setParam(`${d}.solo`, 1);
      engine.reset();
      a.exclusiveSwitch('drumA.solo');
      expect(switches(s, 'solo')).toEqual([0, 0, 0, 0, 0]);
      expect(engine.calls).toHaveLength(3);
      // The only one that is on: it goes off, and that is all.
      a.setParam('bass2.solo', 1);
      engine.reset();
      a.exclusiveSwitch('bass2.solo');
      expect(switches(s, 'solo')).toEqual([0, 0, 0, 0, 0]);
      expect(engine.calls).toEqual([{ name: 'setParam', args: ['bass2.solo', 0] }]);
    });

    it('works the same on Mute, and leaves the other kind of switch alone', () => {
      const { a, s } = setup({ song: testSong() });
      a.setParam('bass1.solo', 1);
      a.setParam('bass2.mute', 1);
      a.setParam('chord.mute', 1);
      a.exclusiveSwitch('drumB.mute');
      expect(switches(s, 'mute')).toEqual([0, 0, 0, 1, 0]);
      expect(switches(s, 'solo')).toEqual([1, 0, 0, 0, 0]);
      a.exclusiveSwitch('drumB.mute');
      expect(switches(s, 'mute')).toEqual([0, 0, 0, 0, 0]);
      expect(switches(s, 'solo')).toEqual([1, 0, 0, 0, 0]);
    });

    it('is one undo step, however many switches it moved', () => {
      const { a, s } = setup({ song: testSong() });
      a.setParam('bass1.solo', 1);
      a.setParam('drumB.solo', 1);
      a.setParam('chord.solo', 1);
      a.exclusiveSwitch('bass2.solo'); // four switches
      expect(switches(s, 'solo')).toEqual([0, 1, 0, 0, 0]);
      a.undo();
      expect(switches(s, 'solo')).toEqual([1, 0, 0, 1, 1]);
      a.redo();
      expect(switches(s, 'solo')).toEqual([0, 1, 0, 0, 0]);
      // Two in a row are two steps.
      a.exclusiveSwitch('drumA.solo');
      a.exclusiveSwitch('chord.solo');
      expect(switches(s, 'solo')).toEqual([0, 0, 0, 0, 1]);
      a.undo();
      expect(switches(s, 'solo')).toEqual([0, 0, 1, 0, 0]);
      a.undo();
      expect(switches(s, 'solo')).toEqual([0, 1, 0, 0, 0]);
      // And a knob turned straight after is a step of its own.
      a.exclusiveSwitch('bass1.mute');
      a.setParam('bass1.cutoff', 0.9);
      a.undo();
      expect(s.live['bass1.mute']).toBe(1);
      expect(s.live['bass1.cutoff']).not.toBe(0.9);
    });

    it('takes back changes that were waiting', async () => {
      const { a, s, engine } = await playing();
      a.queueParam('bass1.solo', 1);
      a.queueParam('chord.solo', 1);
      expect(Object.keys(s.queued).sort()).toEqual(['bass1.solo', 'chord.solo']);
      a.exclusiveSwitch('drumA.solo');
      expect(s.queued['bass1.solo']).toBeUndefined();
      expect(s.queued['chord.solo']).toBeUndefined();
      expect(switches(s, 'solo')).toEqual([0, 0, 1, 0, 0]);
      // The engine was told to drop the two that waited, and to solo the drums.
      expect(engine.calls.filter((c) => c.name === 'setParam').map((c) => c.args).sort()).toEqual(
        [['bass1.solo', 0], ['chord.solo', 0], ['drumA.solo', 1]].sort(),
      );
    });

    it('with queue, while playing, every change waits for its own pattern', async () => {
      const { a, s, engine } = await playing();
      a.setParam('bass1.solo', 1);
      engine.reset();
      a.exclusiveSwitch('drumA.solo', true);
      expect(switches(s, 'solo')).toEqual([1, 0, 0, 0, 0]); // nothing has switched yet
      expect(s.queued['drumA.solo']).toBe(1);
      expect(s.queued['bass1.solo']).toBe(0);
      expect(Object.keys(s.queued)).toHaveLength(2);
      expect(engine.calls.map((c) => [c.name, ...c.args]).sort()).toEqual(
        [['queueParam', 'bass1.solo', 0], ['queueParam', 'drumA.solo', 1]].sort(),
      );
      engine.emitQueuedParam('drumA.solo', 1);
      engine.emitQueuedParam('bass1.solo', 0);
      expect(switches(s, 'solo')).toEqual([0, 0, 1, 0, 0]);
      expect(s.queued).toEqual({});
      // Again on the same one, which is on now: all off, waiting.
      a.exclusiveSwitch('drumA.solo', true);
      expect(s.queued).toEqual({ 'drumA.solo': 0 });
      // And once more while that waits: it is heading off, so this heads it back on.
      a.exclusiveSwitch('drumA.solo', true);
      expect(s.queued['drumA.solo']).toBeUndefined();
      expect(switches(s, 'solo')).toEqual([0, 0, 1, 0, 0]);
    });

    it('with queue while stopped it switches at once', () => {
      const { a, s } = setup({ song: testSong() });
      a.setParam('chord.mute', 1);
      a.exclusiveSwitch('bass1.mute', true);
      expect(switches(s, 'mute')).toEqual([1, 0, 0, 0, 0]);
      expect(s.queued).toEqual({});
    });

    it('ignores anything that is not a Mute or a Solo switch', () => {
      const { a, s, engine } = setup({ song: testSong() });
      a.setParam('bass1.dist', 1);
      engine.reset();
      for (const id of ['bass2.dist', 'bass1.cutoff', 'bass1.level', 'pcf.target', 'delay.triplet', 'drumA.bd.level', 'nope.solo', 'pcf.solo', ''] as never[]) {
        a.exclusiveSwitch(id);
      }
      expect(engine.calls).toEqual([]);
      expect(s.live['bass1.dist']).toBe(1);
      expect(s.live['bass2.dist']).toBe(0);
    });

    it('while recording, every switch it moves is recorded', async () => {
      const ctx = setup({ song: testSong() });
      ctx.a.setParam('bass1.solo', 1);
      await playSong(ctx, { recording: true });
      ctx.engine.emitPosition(8, { mode: 'song' });
      ctx.a.exclusiveSwitch('drumA.solo');
      expect(ctx.s.automated['drumA.solo']).toBe(true);
      expect(ctx.s.automated['bass1.solo']).toBe(true);
      // The ones that were in place already are not written into the automation.
      for (const d of ['bass2', 'drumB', 'chord'] as const) expect(ctx.s.automated[`${d}.solo`], d).toBeFalsy();
      expect(ctx.s.live['drumA.solo']).toBe(1);
      expect(ctx.s.live['bass1.solo']).toBe(0);
    });
  });

  it('stopping makes the waiting changes; loading a song forgets them', async () => {
    const { a, s, engine } = await playing();
    a.queueParam('bass1.mute', 1);
    a.queueParam('drumB.solo', 1);
    engine.emitQueuedParam('drumB.solo', 1); // the engine got to this one first
    engine.emitPosition(7, { playing: false });
    expect(s.queued).toEqual({});
    expect(s.song.params['bass1.mute']).toBe(1);
    expect(s.song.params['drumB.solo']).toBe(1);

    a.play();
    engine.emitPosition(0);
    a.queueParam('bass1.mute', 0);
    a.newSong();
    expect(s.queued).toEqual({});
    engine.emitQueuedParam('bass1.mute', 0);
    expect(s.canRedo).toBe(false);
    expect(s.song.params['bass1.mute']).toBe(0); // the new song's own value
  });

  it('while recording, the change is written as automation when it is made', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx, { recording: true });
    advance(ctx, 1, 14);
    ctx.a.queueParam('bass1.mute', 1);
    expect(ctx.s.song.automation).toEqual([]);
    ctx.engine.emitQueuedParam('bass1.mute', 1);
    expect(ctx.s.song.params['bass1.mute']).toBe(0);
    expect(ctx.s.live['bass1.mute']).toBe(1);
    expect(ctx.s.song.automation.map((e) => [e.p, e.v])).toEqual([['bass1.mute', 0], ['bass1.mute', 1]]);
  });
});

describe('pattern selection', () => {
  it('pattern mode: queued while playing, active catches up from the engine', async () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.selectPattern('bass1', 3);
    expect(s.song.selected.bass1).toBe(3);
    expect(s.active.bass1).toBe(3); // stopped: active = selected
    await a.startAudio();
    a.play();
    engine.emitPosition(0, { active: { bass1: 3 } });
    a.selectPattern('bass1', 5);
    expect(engine.callsOf('selectPattern').at(-1)).toEqual(['bass1', 5]);
    expect(s.song.selected.bass1).toBe(5);
    expect(s.active.bass1).toBe(3);
    engine.emitPosition(16, { active: { bass1: 5 } });
    expect(s.active.bass1).toBe(5);
    expect(s.canUndo).toBe(false); // selection is navigation, not an edit
  });

  it('song mode, not recording: only the editor changes', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx);
    ctx.a.selectPattern('bass2', 6);
    expect(ctx.s.song.selected.bass2).toBe(6);
    expect(ctx.engine.callsOf('setArrangement')).toHaveLength(0);
    expect(ctx.s.song.arrangement.tracks.bass2[1]).toBe(0);
  });

  it('song mode follow: editors show the arrangement, without undo steps or saves', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx);
    vi.advanceTimersByTime(1000);
    const writes = ctx.storage.writes;
    advance(ctx, 1, 32);
    expect(ctx.s.song.selected.bass1).toBe(1);
    advance(ctx, 33, 64);
    expect(ctx.s.song.selected.bass1).toBe(2);
    advance(ctx, 65, 96); // bar 6 is silent (-1): selection stays
    expect(ctx.s.song.selected.bass1).toBe(2);
    vi.advanceTimersByTime(1000);
    expect(ctx.storage.writes).toBe(writes);
    expect(ctx.s.canUndo).toBe(false);
    ctx.engine.emitPosition(96, { playing: false, mode: 'song' });
    expect(ctx.s.active).toEqual(ctx.s.song.selected);
  });

  it('locate while playing in song mode goes there when the bar ends; with `now`, at once', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx);
    const plays = ctx.engine.callsOf('play').length;
    ctx.a.locate(4);
    expect(ctx.engine.callsOf('locate').at(-1)).toEqual([4]);
    expect(ctx.engine.callsOf('play').length).toBe(plays); // not started over
    expect(ctx.s.transport).toMatchObject({ startBar: 4, jumpBar: 4 });
    // It waits through the bar that plays, and is over when playback is at the top of its bar.
    advance(ctx, 1, 15);
    expect(ctx.s.transport.jumpBar).toBe(4);
    ctx.engine.emitPosition(64, { mode: 'song' });
    expect(ctx.s.transport).toMatchObject({ bar: 4, jumpBar: null });

    // Another bar replaces one that waits; stopping drops it.
    ctx.a.locate(2);
    ctx.a.locate(6);
    expect(ctx.engine.callsOf('locate').at(-1)).toEqual([6]);
    expect(ctx.s.transport.jumpBar).toBe(6);
    ctx.engine.emitPosition(70, { playing: false, mode: 'song' });
    expect(ctx.s.transport).toMatchObject({ jumpBar: null, startBar: 6 });

    // At once: the engine starts over from there, and nothing waits.
    ctx.a.play();
    ctx.engine.emitPosition(96, { mode: 'song' });
    ctx.a.locate(3);
    ctx.a.locate(1, true);
    expect(ctx.engine.callsOf('play').at(-1)).toEqual([1]);
    expect(ctx.s.transport).toMatchObject({ startBar: 1, jumpBar: null });

    // Stopped, and in pattern mode, the engine is not asked.
    ctx.engine.emitPosition(16, { playing: false, mode: 'song' });
    const asked = ctx.engine.callsOf('locate').length;
    ctx.a.locate(5);
    expect(ctx.s.transport).toMatchObject({ startBar: 5, bar: 5, jumpBar: null });
    ctx.a.setMode('pattern');
    ctx.a.play();
    ctx.engine.emitPosition(0, { mode: 'pattern' });
    ctx.a.locate(2);
    expect(ctx.engine.callsOf('locate').length).toBe(asked);
    expect(ctx.s.transport.jumpBar).toBeNull();
  });
});

describe('setAutomationCurve (the automation lane)', () => {
  const curve = (s: Ctx['s'], p = 'bass1.cutoff') => s.song.automation.filter((e) => e.p === p).map((e) => [e.t, e.v]);

  it('replaces one control\'s automation and leaves the others alone', () => {
    const song = testSong();
    song.params['bass1.cutoff'] = 0.2;
    song.params['bass1.reso'] = 0.5;
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 0, p: 'bass1.reso', v: 0.5 },
      { t: 8, p: 'bass1.cutoff', v: 0.9 },
      { t: 12, p: 'bass1.reso', v: 0.1 },
    ];
    const { a, s, engine } = setup({ song });
    engine.reset();
    a.setAutomationCurve('bass1.cutoff', [
      { t: 0, v: 0.2 },
      { t: 32, v: 0.4 },
      { t: 16, v: 0.7 },
    ]);
    expect(curve(s)).toEqual([[0, 0.2], [16, 0.7], [32, 0.4]]);
    expect(curve(s, 'bass1.reso')).toEqual([[0, 0.5], [12, 0.1]]);
    // In canonical order, so it survives saving and share links unchanged.
    expect(songProblems(unwrap(s.song))).toEqual([]);
    vi.advanceTimersByTime(1000);
    const pushed = engine.callsOf('setAutomation').at(-1)![0] as AutomationEvent[];
    expect(pushed.filter((e) => e.p === 'bass1.cutoff').map((e) => e.t)).toEqual([0, 16, 32]);
  });

  it('adds a start point from the song when none is given, and a point at 0 sets where the song starts', () => {
    const { a, s, engine } = setup({ song: testSong() });
    const before = s.song.params['bass1.cutoff'];
    a.setAutomationCurve('bass1.cutoff', [{ t: 20, v: 0.9 }]);
    expect(curve(s)).toEqual([[0, before], [20, 0.9]]);
    expect(s.automated['bass1.cutoff']).toBe(true);
    engine.reset();
    a.setAutomationCurve('bass1.cutoff', [{ t: 0, v: 0.1 }, { t: 20, v: 0.9 }]);
    expect(s.song.params['bass1.cutoff']).toBe(0.1);
    expect(s.live['bass1.cutoff']).toBe(0.1); // stopped: the control shows where the song starts
    expect(engine.callsOf('setParam')).toEqual([['bass1.cutoff', 0.1]]);
  });

  it('cleans up what it is given: clamps values, rounds times, drops points outside the song', () => {
    const { a, s } = setup({ song: testSong() });
    const end = s.song.arrangement.length * 16;
    a.setAutomationCurve('bass1.cutoff', [
      { t: 0, v: 3 },
      { t: 4.00004, v: -1 },
      { t: 4.5, v: 0.5 },
      { t: 4.5, v: 0.6 }, // same time: the last one wins
      { t: -2, v: 0.3 },
      { t: end, v: 0.3 },
      { t: NaN, v: 0.3 },
      { t: 9, v: NaN },
    ]);
    // Two points at the same time are a jump: both stay.
    expect(curve(s)).toEqual([[0, 1], [4, 0], [4.5, 0.5], [4.5, 0.6]]);
    a.setAutomationCurve('bass1.wave', [{ t: 0, v: 0 }, { t: 3, v: 0.7 }]);
    expect(curve(s, 'bass1.wave')).toEqual([[0, 0], [3, 1]]);
  });

  it('no points removes the automation; the control goes back to the song\'s value', () => {
    const song = testSong();
    song.params['bass1.cutoff'] = 0.3;
    song.automation = [{ t: 0, p: 'bass1.cutoff', v: 0.3 }, { t: 8, p: 'bass1.cutoff', v: 0.9 }];
    const { a, s } = setup({ song });
    a.setAutomationCurve('bass1.cutoff', []);
    expect(curve(s)).toEqual([]);
    expect(s.automated['bass1.cutoff']).toBeUndefined();
    expect(s.live['bass1.cutoff']).toBe(0.3);
  });

  it('while the song plays, the control and the engine jump to the new curve at the play position', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx);
    advance(ctx, 1, 10);
    ctx.engine.reset();
    ctx.a.setAutomationCurve('bass1.cutoff', [{ t: 0, v: 0.2 }, { t: 4, v: 0.6 }, { t: 30, v: 0.9 }]);
    const onRamp = 0.6 + (0.3 * 6) / 26; // step 10, on the ramp from step 4 to 30
    expect(ctx.s.live['bass1.cutoff']).toBeCloseTo(onRamp, 12);
    expect(ctx.engine.callsOf('setParam')).toEqual([['bass1.cutoff', ctx.s.live['bass1.cutoff']]]);
    advance(ctx, 11, 30);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.9);
  });

  it('a drag in the lane is one undo step; separate edits are separate steps', () => {
    const { a, s } = setup({ song: testSong() });
    const start = s.song.params['bass1.cutoff'];
    a.beginGesture('bass1.cutoff');
    for (let i = 1; i <= 5; i++) a.setAutomationCurve('bass1.cutoff', [{ t: 8, v: i / 10 }]);
    a.endGesture('bass1.cutoff');
    expect(curve(s)).toEqual([[0, start], [8, 0.5]]);
    vi.advanceTimersByTime(2000);
    a.setAutomationCurve('bass1.cutoff', [{ t: 0, v: start }, { t: 8, v: 0.5 }, { t: 24, v: 0.9 }]);
    a.undo();
    expect(curve(s)).toEqual([[0, start], [8, 0.5]]);
    a.undo();
    expect(curve(s)).toEqual([]);
    expect(s.automated['bass1.cutoff']).toBeUndefined();
    a.redo();
    expect(curve(s)).toEqual([[0, start], [8, 0.5]]);
  });

  it('the same curve again changes nothing and makes no undo step', () => {
    const { a, s } = setup({ song: testSong() });
    a.setAutomationCurve('bass1.cutoff', [{ t: 8, v: 0.5 }]);
    vi.advanceTimersByTime(2000);
    a.setAutomationCurve('bass1.cutoff', [{ t: 8, v: 0.5 }]);
    a.undo();
    expect(curve(s)).toEqual([]);
  });

  it('ignores ids that are not params', () => {
    const { a, s } = setup({ song: testSong() });
    const before = JSON.stringify(unwrap(s.song));
    a.setAutomationCurve('bass9.cutoff' as never, [{ t: 4, v: 1 }]);
    a.setAutomationCurve('bass1.cutoff', null as never);
    expect(JSON.stringify(unwrap(s.song))).toBe(before);
  });
});

describe('live and automation playback', () => {
  function automatedSong(): Song {
    const song = testSong();
    song.params['bass1.cutoff'] = 0.2;
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 8, p: 'bass1.cutoff', v: 0.5 },
      { t: 20.5, p: 'bass1.cutoff', v: 0.8 },
    ];
    return song;
  }

  it('follows the automation during song playback, along its ramps, then restores on stop', async () => {
    const ctx = setup({ song: automatedSong() });
    await playSong(ctx);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    advance(ctx, 1, 4);
    expect(ctx.s.live['bass1.cutoff']).toBeCloseTo(0.35, 12); // half way from 0.2 to 0.5
    advance(ctx, 5, 8);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
    advance(ctx, 9, 20);
    expect(ctx.s.live['bass1.cutoff']).toBeCloseTo(0.5 + (0.3 * 12) / 12.5, 12);
    advance(ctx, 21, 21);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.8);
    expect(ctx.s.song.params['bass1.cutoff']).toBe(0.2);
    ctx.engine.reset();
    ctx.engine.emitPosition(21, { playing: false, mode: 'song' });
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    expect(ctx.engine.callsOf('setParam')).toEqual([['bass1.cutoff', 0.2]]);
  });

  it('chases on play from a bar and on loop jumps', async () => {
    const ctx = setup({ song: automatedSong() });
    await playSong(ctx, { fromBar: 1 });
    expect(ctx.s.live['bass1.cutoff']).toBeCloseTo(0.5 + (0.3 * 8) / 12.5, 12); // step 16, on the ramp
    ctx.engine.emitPosition(24, { mode: 'song' }); // jump past the last event
    expect(ctx.s.live['bass1.cutoff']).toBe(0.8);
    ctx.engine.emitPosition(0, { mode: 'song' }); // loop jump back
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    ctx.engine.emitPosition(1, { mode: 'song' });
    ctx.engine.emitPosition(8, { mode: 'song' }); // locate forward
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
  });

  it('pattern mode ignores automation', async () => {
    const ctx = setup({ song: automatedSong() });
    await ctx.a.startAudio();
    ctx.a.play();
    for (let st = 0; st < 30; st++) ctx.engine.emitPosition(st);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
  });

  describe('a hand on an automated knob while the song plays', () => {
    const cutoff = (events: unknown) => (events as AutomationEvent[]).filter((e) => e.p === 'bass1.cutoff');

    it('sets the automation aside until it lets go, and changes nothing in the song', async () => {
      const song = automatedSong();
      song.params['bass1.reso'] = 0.1;
      song.automation.push({ t: 0, p: 'bass1.reso', v: 0.1 }, { t: 16, p: 'bass1.reso', v: 0.9 });
      song.automation.sort((a, b) => a.t - b.t);
      const ctx = setup({ song });
      const before = structuredClone(unwrap(ctx.s.song));
      await playSong(ctx);
      advance(ctx, 1, 4);
      expect(ctx.s.live['bass1.cutoff']).toBeCloseTo(0.35, 12);
      ctx.engine.reset();

      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.9);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.9);
      // The engine plays on without this knob's curve (and with the other knob's), at the hand's value.
      expect(ctx.engine.calls.map((c) => c.name)).toEqual(['setAutomation', 'setParam']);
      expect(cutoff(ctx.engine.callsOf('setAutomation')[0][0])).toEqual([]);
      expect((ctx.engine.callsOf('setAutomation')[0][0] as AutomationEvent[]).some((e) => e.p === 'bass1.reso')).toBe(true);
      expect(ctx.engine.callsOf('setParam')).toEqual([['bass1.cutoff', 0.9]]);

      // The song goes on: the held knob stays with the hand, the other one follows its curve.
      advance(ctx, 5, 8);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.9);
      expect(ctx.s.live['bass1.reso']).toBeCloseTo(0.5, 12);
      ctx.a.setParam('bass1.cutoff', 0.7);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.7);
      vi.advanceTimersByTime(1000);
      expect(ctx.engine.callsOf('setAutomation')).toHaveLength(1);

      // Let go at step 8: the curve is back, and the knob is where the curve has it.
      ctx.engine.reset();
      ctx.engine.emitPosition(8, { mode: 'song' });
      ctx.a.endGesture('bass1.cutoff');
      expect(ctx.engine.calls.map((c) => c.name)).toEqual(['setAutomation', 'setParam']);
      expect(cutoff(ctx.engine.callsOf('setAutomation')[0][0])).toHaveLength(3);
      expect(ctx.engine.callsOf('setParam')).toEqual([['bass1.cutoff', 0.5]]);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
      advance(ctx, 9, 20);
      expect(ctx.s.live['bass1.cutoff']).toBeCloseTo(0.5 + (0.3 * 12) / 12.5, 12);

      // None of it was an edit.
      expect(unwrap(ctx.s.song)).toEqual(before);
      expect(ctx.s.canUndo).toBe(false);
    });

    it('a knob that is pressed but not moved keeps following its automation', async () => {
      const ctx = setup({ song: automatedSong() });
      await playSong(ctx);
      ctx.engine.reset();
      ctx.a.beginGesture('bass1.cutoff');
      advance(ctx, 1, 4);
      expect(ctx.s.live['bass1.cutoff']).toBeCloseTo(0.35, 12);
      ctx.a.endGesture('bass1.cutoff');
      expect(ctx.engine.calls).toEqual([]);
    });

    it('stopping under the hand gives the engine the curve back; the knob then sets the song\'s value', async () => {
      const ctx = setup({ song: automatedSong() });
      await playSong(ctx);
      advance(ctx, 1, 4);
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.9);
      ctx.engine.reset();
      ctx.engine.emitPosition(4, { playing: false, mode: 'song' });
      expect(cutoff(ctx.engine.callsOf('setAutomation').at(-1)![0])).toHaveLength(3);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
      // Stopped, the knob is the value the song starts with, as for any automated knob.
      ctx.a.setParam('bass1.cutoff', 0.6);
      ctx.a.endGesture('bass1.cutoff');
      expect(ctx.s.song.params['bass1.cutoff']).toBe(0.6);
      expect(ctx.s.song.automation[0]).toEqual({ t: 0, p: 'bass1.cutoff', v: 0.6 });
      expect(ctx.s.live['bass1.cutoff']).toBe(0.6);
    });

    it('leaving song mode under the hand does the same', async () => {
      const ctx = setup({ song: automatedSong() });
      await playSong(ctx);
      advance(ctx, 1, 4);
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.9);
      ctx.engine.reset();
      ctx.a.setMode('pattern');
      expect(cutoff(ctx.engine.callsOf('setAutomation').at(-1)![0])).toHaveLength(3);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
      ctx.a.endGesture('bass1.cutoff');
      expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    });

    it('a knob without automation, pattern mode and a stopped song are edits as before', async () => {
      const ctx = setup({ song: automatedSong() });
      // Stopped.
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.3);
      ctx.a.endGesture('bass1.cutoff');
      expect(ctx.s.song.params['bass1.cutoff']).toBe(0.3);
      // Pattern mode, playing.
      await ctx.a.startAudio();
      ctx.a.play();
      ctx.engine.emitPosition(0);
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.4);
      ctx.a.endGesture('bass1.cutoff');
      expect(ctx.s.song.params['bass1.cutoff']).toBe(0.4);
      ctx.a.stop();
      ctx.engine.emitPosition(0, { playing: false });
      // Song mode, playing, a knob that has no automation.
      await playSong(ctx);
      ctx.a.beginGesture('bass1.reso');
      ctx.a.setParam('bass1.reso', 0.8);
      ctx.a.endGesture('bass1.reso');
      expect(ctx.s.song.params['bass1.reso']).toBe(0.8);
    });

    it('a drag in the automation lane is an edit of the curve, heard at once', async () => {
      const ctx = setup({ song: automatedSong() });
      await playSong(ctx);
      advance(ctx, 1, 4);
      ctx.engine.reset();
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setAutomationCurve('bass1.cutoff', [
        { t: 0, v: 0.2 },
        { t: 8, v: 1 },
      ]);
      ctx.a.endGesture('bass1.cutoff');
      vi.advanceTimersByTime(300);
      const pushed = ctx.engine.callsOf('setAutomation').at(-1)![0];
      expect(cutoff(pushed)).toEqual([
        { t: 0, p: 'bass1.cutoff', v: 0.2 },
        { t: 8, p: 'bass1.cutoff', v: 1 },
      ]);
      expect(ctx.s.canUndo).toBe(true);
    });

    it('with Live on the knob is latched instead, and stays where the hand left it', async () => {
      const ctx = setup({ song: automatedSong() });
      const before = structuredClone(unwrap(ctx.s.song));
      ctx.a.setLive(true);
      await playSong(ctx);
      advance(ctx, 1, 4);
      ctx.engine.reset();
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.9);
      ctx.a.endGesture('bass1.cutoff');
      // The engine keeps the whole curve and passes it by; nothing is set aside or handed back.
      expect(ctx.engine.calls).toEqual([{ name: 'latchParam', args: ['bass1.cutoff', 0.9] }]);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.9);
      advance(ctx, 5, 8);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.9);
      expect(unwrap(ctx.s.song)).toEqual(before);
    });

    it('Live turned on under the hand: a knob the hand then moves stays, one it only holds goes back', async () => {
      const song = automatedSong();
      song.params['bass1.reso'] = 0.1;
      song.automation.push({ t: 0, p: 'bass1.reso', v: 0.1 }, { t: 16, p: 'bass1.reso', v: 0.9 });
      song.automation.sort((a, b) => a.t - b.t);
      const ctx = setup({ song });
      await playSong(ctx);
      advance(ctx, 1, 4);
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.9);
      ctx.a.beginGesture('bass1.reso');
      ctx.a.setParam('bass1.reso', 0.3);
      ctx.a.setLive(true);
      ctx.a.setParam('bass1.cutoff', 0.8);
      ctx.engine.reset();
      ctx.engine.emitPosition(8, { mode: 'song' });
      ctx.a.endGesture('bass1.cutoff');
      ctx.a.endGesture('bass1.reso');
      // Both curves are back with the engine; the latched knob stays, the other is on its curve again.
      const pushed = ctx.engine.callsOf('setAutomation').at(-1)![0] as AutomationEvent[];
      expect(cutoff(pushed)).toHaveLength(3);
      expect(pushed.some((e) => e.p === 'bass1.reso')).toBe(true);
      expect(ctx.engine.callsOf('setParam')).toEqual([['bass1.reso', 0.5]]);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.8);
      expect(ctx.s.live['bass1.reso']).toBe(0.5);
      advance(ctx, 9, 12);
      expect(ctx.s.live['bass1.cutoff']).toBe(0.8);
    });

    it('while recording, the hand is written into the automation as before', async () => {
      const ctx = setup({ song: automatedSong() });
      await playSong(ctx, { recording: true });
      advance(ctx, 1, 4);
      ctx.a.beginGesture('bass1.cutoff');
      ctx.a.setParam('bass1.cutoff', 0.9);
      ctx.a.endGesture('bass1.cutoff');
      expect(ctx.s.song.automation.some((e) => e.p === 'bass1.cutoff' && e.v === 0.9)).toBe(true);
    });
  });

  it('setParam outside recording updates the anchor of an automated param', async () => {
    const ctx = setup({ song: automatedSong() });
    ctx.a.setParam('bass1.cutoff', 0.33);
    expect(ctx.s.song.automation[0]).toEqual({ t: 0, p: 'bass1.cutoff', v: 0.33 });
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(ctx.engine.callsOf('setAutomation')).toHaveLength(1);
  });

  it('Live: an automated knob the user moves is latched and stays put; the song is not changed; stop lets go', async () => {
    const ctx = setup({ song: automatedSong() });
    const before = structuredClone(unwrap(ctx.s.song));
    ctx.a.setLive(true);
    await playSong(ctx);
    advance(ctx, 1, 4);
    ctx.engine.reset();
    ctx.a.setParam('bass1.cutoff', 0.9);
    expect(ctx.engine.calls).toEqual([{ name: 'latchParam', args: ['bass1.cutoff', 0.9] }]);
    advance(ctx, 5, 21);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.9);
    vi.advanceTimersByTime(1000);
    expect(unwrap(ctx.s.song)).toEqual(before);
    expect(ctx.s.canUndo).toBe(false);
    // A knob without automation is set as always.
    ctx.engine.reset();
    ctx.a.setParam('bass1.reso', 0.1);
    expect(ctx.engine.callsOf('setParam')).toEqual([['bass1.reso', 0.1]]);
    expect(ctx.s.song.params['bass1.reso']).toBe(0.1);

    ctx.engine.emitPosition(21, { playing: false, mode: 'song' });
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    await playSong(ctx);
    advance(ctx, 1, 8);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
  });

  it('Live: turning it off, or arming Rec, hands the knobs back to their automation', async () => {
    const ctx = setup({ song: automatedSong() });
    ctx.a.setLive(true);
    await playSong(ctx);
    ctx.a.setParam('bass1.cutoff', 0.9);
    ctx.engine.reset();
    ctx.a.setLive(false);
    expect(ctx.engine.calls).toEqual([{ name: 'setLive', args: [false] }, { name: 'releaseLatches', args: [] }]);
    advance(ctx, 1, 8);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);

    ctx.a.setLive(true);
    ctx.a.setParam('bass1.cutoff', 0.9);
    ctx.engine.reset();
    ctx.a.setRecording(true);
    expect(ctx.engine.callsOf('releaseLatches')).toHaveLength(1);
    ctx.a.setParam('bass1.cutoff', 0.7);
    expect(ctx.engine.callsOf('latchParam')).toEqual([]);
    expect(ctx.s.song.automation.some((e) => e.p === 'bass1.cutoff' && e.v === 0.7)).toBe(true);
  });

  it('Live sections: a set grows by sections appended in one undo step and one engine update', async () => {
    const ctx = setup();
    ctx.a.startLiveSet('Friday', 134);
    expect(ctx.s.song.tempo).toBe(134);
    expect(ctx.s.transport.mode).toBe('song');
    expect(ctx.s.transport.live).toBe(true);
    expect(ctx.engine.callsOf('setLive')).toEqual([[true]]);
    await playSong(ctx);
    ctx.engine.reset();

    const kick = parseDrums('drumB', { bd: 'x...x...x...x...' });
    const riff = parseBass('A1^ - A1 C2');
    ctx.a.appendSections([
      { name: 'Groove', mode: 'loop', bars: 2, tracks: { drumB: [kick, kick] }, automation: [] },
      { name: 'Riff', mode: 'loop', bars: 2, tracks: { drumB: [kick, kick], bass1: [riff, riff] }, automation: [{ t: 0, p: 'bass1.cutoff', v: 0.7 }] },
    ]);
    expect(ctx.s.song.arrangement.sections.map((x) => x.name)).toEqual(['Groove', 'Riff']);
    expect(ctx.s.automated['bass1.cutoff']).toBe(true);
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
    // Everything reaches the engine together, so playback never sees half of it.
    const names = ctx.engine.names();
    expect(names[0]).toBe('atomically');
    expect(names[names.length - 1]).toBe('atomically-end');
    expect(new Set(names.slice(1, -1))).toEqual(new Set(['setTempo', 'setTempoMap', 'setPattern', 'setArrangement', 'setAutomation']));

    // A batch that does not add up changes nothing.
    const before = structuredClone(unwrap(ctx.s.song));
    expect(() => ctx.a.appendSections([{ name: 'Bad', mode: 'loop', bars: 2, tracks: { bass1: [riff] }, automation: [] }])).toThrow(/bass1 has 1 bars/);
    expect(unwrap(ctx.s.song)).toEqual(before);

    // Playing Groove: Riff has not played yet and can be taken back; undo brings it back.
    ctx.a.dropPendingSections();
    expect(ctx.s.song.arrangement.sections.map((x) => x.name)).toEqual(['Groove']);
    expect(ctx.s.song.arrangement.length).toBe(2);
    ctx.a.undo();
    expect(ctx.s.song.arrangement.sections.map((x) => x.name)).toEqual(['Groove', 'Riff']);
    ctx.a.undo();
    expect(ctx.s.song.arrangement.sections).toEqual([]);
  });

  it('a rolling set cuts what has played as playback enters the next section, and plays on from the same place', async () => {
    const ctx = setup();
    ctx.a.startLiveSet('Long', 130);
    expect(ctx.s.transport.rolling).toBe(true);
    await playSong(ctx);
    const kick = parseDrums('drumB', { bd: 'x...x...x...x...' });
    const riff = parseBass('A1^ - A1 C2');
    ctx.a.appendSections([
      { name: 'Intro', mode: 'once', bars: 2, tracks: { bass1: [riff, riff] }, automation: [] },
      { name: 'Groove', mode: 'loop', bars: 2, tracks: { drumB: [kick, kick] }, automation: [] },
    ]);
    const riffSlot = ctx.s.song.arrangement.tracks.bass1[0];
    ctx.engine.emitPosition(31, { mode: 'song' });
    ctx.engine.reset();
    ctx.engine.emitPosition(32, { mode: 'song' });

    // Groove is all that is left, from bar 0; the intro is kept to play again, as section 0 of the set.
    expect(ctx.s.song.arrangement.sections).toEqual([{ start: 0, mode: 'loop', name: 'Groove' }]);
    expect(ctx.s.transport).toMatchObject({ step: 0, bar: 0, played: 1 });
    expect(ctx.a.playedSections().map((p) => [p.number, p.section.name])).toEqual([[0, 'Intro']]);
    expect(isPatternEmpty(ctx.s.song.patterns.bass1[riffSlot])).toBe(true);
    // The editors follow what plays now.
    expect(ctx.s.song.selected.drumB).toBe(ctx.s.song.arrangement.tracks.drumB[0]);
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
    // The engine moves back with the song, in the same update.
    const names = ctx.engine.names();
    expect(names.slice(0, 2)).toEqual(['atomically', 'shiftBack']);
    expect(ctx.engine.callsOf('shiftBack')).toEqual([[2]]);
    // Undo cannot go back to before the cut.
    expect(ctx.s.canUndo).toBe(false);

    // A position the engine reported before it had the cut is read in the new song time.
    ctx.engine.emitPosition(33, { mode: 'song', trimmed: 0 });
    expect(ctx.s.transport.step).toBe(1);
    ctx.engine.emitPosition(2, { mode: 'song', trimmed: 2 });
    expect(ctx.s.transport.step).toBe(2);

    // A song that is not a rolling set is never cut.
    ctx.a.importSongText(songToJson(testSong()));
    expect(ctx.s.transport).toMatchObject({ rolling: false, played: 0 });
    expect(ctx.a.playedSections()).toEqual([]);
  });

  it('a jump that waits when a rolling set is cut still goes to the same bar of the music', async () => {
    const ctx = setup();
    ctx.a.startLiveSet('Long', 130);
    await playSong(ctx);
    const kick = parseDrums('drumB', { bd: 'x...x...x...x...' });
    ctx.a.appendSections([
      { name: 'Intro', mode: 'once', bars: 2, tracks: { drumB: [kick, kick] }, automation: [] },
      { name: 'Groove', mode: 'loop', bars: 4, tracks: { drumB: [kick, kick, kick, kick] }, automation: [] },
    ]);
    ctx.engine.emitPosition(31, { mode: 'song' });
    // Asked for at the very end of the intro: the engine is already in the next bar.
    ctx.a.locate(4);
    expect(ctx.s.transport).toMatchObject({ jumpBar: 4, startBar: 4 });
    ctx.engine.emitPosition(32, { mode: 'song' });
    expect(ctx.engine.callsOf('shiftBack')).toEqual([[2]]);
    expect(ctx.s.transport).toMatchObject({ jumpBar: 2, startBar: 2, bar: 0 });
    // The jump is over when playback is at the top of that bar, as the engine counts it now.
    ctx.engine.emitPosition(32, { mode: 'song', trimmed: 2 });
    expect(ctx.s.transport).toMatchObject({ jumpBar: null, bar: 2 });
  });

  it('tempo: Live glides to it without changing the song, Rec writes a ramp, otherwise it is the song\'s tempo', async () => {
    const ctx = setup({ song: testSong() });
    ctx.a.setLive(true);
    await playSong(ctx);
    advance(ctx, 1, 20);
    const base = ctx.s.song.tempo;
    ctx.engine.reset();
    ctx.a.setTempo(131);
    expect(ctx.engine.calls).toEqual([{ name: 'latchTempo', args: [131] }]);
    expect(ctx.s.song.tempo).toBe(base);
    expect(ctx.s.song.tempoMap).toEqual([]);
    expect(ctx.s.canUndo).toBe(false);

    ctx.a.setRecording(true);
    ctx.a.setTempo(140);
    // From where playback is (step 20, still the song's tempo) to 140 a bar later.
    expect(unwrap(ctx.s.song.tempoMap)).toEqual([{ t: 0, bpm: base }, { t: 20, bpm: base }, { t: 36, bpm: 140 }]);
    expect(ctx.engine.callsOf('setTempoMap').at(-1)).toEqual([unwrap(ctx.s.song.tempoMap)]);
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);

    ctx.engine.emitPosition(40, { playing: false, mode: 'song' });
    ctx.a.setRecording(false);
    ctx.a.setTempo(100);
    expect(ctx.s.song.tempo).toBe(100);
    expect(ctx.s.transport.tempo).toBe(100);
    expect(ctx.s.song.tempoMap[0]).toEqual({ t: 0, bpm: 100 });
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
  });

  it('clearAutomation removes events, refreshes automated, restores live', async () => {
    const ctx = setup({ song: automatedSong() });
    await playSong(ctx);
    advance(ctx, 1, 8);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
    ctx.engine.reset();
    ctx.a.clearAutomation('bass1.cutoff');
    expect(ctx.s.song.automation).toEqual([]);
    expect(ctx.s.automated['bass1.cutoff']).toBeUndefined();
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    expect(ctx.engine.calls).toEqual([
      { name: 'setParam', args: ['bass1.cutoff', 0.2] },
      { name: 'setAutomation', args: [[]] },
    ]);
    ctx.a.undo();
    expect(ctx.s.automated['bass1.cutoff']).toBe(true);
    ctx.a.clearAutomation();
    expect(ctx.s.song.automation).toEqual([]);
  });
});

describe('recording', () => {
  it('writes automation instead of params, with anchor, debounced push', async () => {
    const ctx = setup({ song: testSong() });
    const before = ctx.s.song.params['bass1.reso'];
    await playSong(ctx, { recording: true });
    advance(ctx, 1, 4);
    ctx.engine.reset();
    ctx.a.setParam('bass1.reso', 0.9);
    expect(ctx.s.song.params['bass1.reso']).toBe(before);
    expect(ctx.s.live['bass1.reso']).toBe(0.9);
    expect(ctx.s.automated['bass1.reso']).toBe(true);
    const ev = ctx.s.song.automation;
    expect(ev[0]).toEqual({ t: 0, p: 'bass1.reso', v: before });
    // A jump: held at the old value until the knob was turned, then the new one.
    expect(ev[1]).toMatchObject({ p: 'bass1.reso', v: before });
    expect(ev[2]).toMatchObject({ p: 'bass1.reso', v: 0.9 });
    expect(ev[2].t).toBe(ev[1].t);
    expect(ev[1].t).toBeGreaterThanOrEqual(4);
    expect(ev[1].t).toBeLessThan(5);
    expect(ctx.engine.names()).toEqual(['setParam']);
    vi.advanceTimersByTime(260);
    expect(ctx.engine.callsOf('setAutomation')).toHaveLength(1);
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
  });

  it('estimates the fractional step from elapsed time', async () => {
    const ctx = setup({ song: testSong() }); // 126 bpm: a step is ~119 ms
    await playSong(ctx, { recording: true });
    advance(ctx, 1, 10);
    vi.advanceTimersByTime(60);
    ctx.a.setParam('bass1.cutoff', 0.7);
    const t = ctx.s.song.automation.find((e) => e.t > 0)!.t;
    expect(t).toBeCloseTo(10.5, 1);
  });

  it('thins: no duplicate values, at most ~50 events/s, last value kept', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx, { recording: true });
    ctx.a.beginGesture('bass1.cutoff');
    // 200 moves 5 ms apart = 1 s of dragging
    for (let k = 0; k < 200; k++) {
      vi.advanceTimersByTime(5);
      if (k % 24 === 0) ctx.engine.emitPosition(k / 24 + 1, { mode: 'song' });
      ctx.a.setParam('bass1.cutoff', 0.3 + k * 0.001);
    }
    ctx.a.setParam('bass1.cutoff', 0.3 + 199 * 0.001); // same value again
    ctx.a.endGesture('bass1.cutoff');
    const events = ctx.s.song.automation.filter((e) => e.p === 'bass1.cutoff' && e.t > 0);
    expect(events.length).toBeLessThanOrEqual(55);
    expect(events.length).toBeGreaterThan(20);
    expect(events.at(-1)!.v).toBeCloseTo(0.499);
    const pushes = ctx.engine.callsOf('setAutomation');
    expect(pushes.length).toBeGreaterThanOrEqual(3);
    expect(pushes.length).toBeLessThanOrEqual(6);
    expect((pushes.at(-1)![0] as AutomationEvent[]).filter((e) => e.p === 'bass1.cutoff')).toHaveLength(events.length + 1);
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
  });

  it('a gesture overwrites the old curve over the region it covers', async () => {
    const song = testSong();
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.4 },
      ...Array.from({ length: 15 }, (_, k): AutomationEvent => ({ t: k + 1, p: 'bass1.cutoff', v: 0.9 })),
    ];
    const ctx = setup({ song });
    await playSong(ctx, { recording: true });
    advance(ctx, 1, 3);
    ctx.a.beginGesture('bass1.cutoff');
    ctx.a.setParam('bass1.cutoff', 0.1);
    advance(ctx, 4, 8, 30);
    ctx.a.setParam('bass1.cutoff', 0.15);
    ctx.a.endGesture('bass1.cutoff');
    const ev = ctx.s.song.automation.filter((e) => e.p === 'bass1.cutoff');
    // Old events from the gesture start (3) to its end (8) are gone; the rest is untouched. At 3
    // and 8 are the jumps from and back to the old curve.
    expect(ev.filter((e) => e.v === 0.9).map((e) => e.t)).toEqual([1, 2, 3, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(ev.filter((e) => e.v < 0.2).map((e) => e.v)).toEqual([0.1, 0.15]);
    expect(ev[0]).toEqual({ t: 0, p: 'bass1.cutoff', v: 0.4 });
    // Jumps where the hand took over (from the old 0.9 to 0.1) and let go (from 0.15 back to it).
    const start = ev.findIndex((e) => e.v === 0.1);
    expect(ev[start - 1]).toEqual({ t: ev[start].t, p: 'bass1.cutoff', v: 0.9 });
    const end = ev.length - 1 - [...ev].reverse().findIndex((e) => e.v === 0.15);
    expect(ev[end + 1]).toEqual({ t: ev[end].t, p: 'bass1.cutoff', v: 0.9 });
    expect(ev[start].t).toBe(3);
    expect(ev[end].t).toBe(8);
    // On letting go the knob is back on the old curve.
    expect(ctx.s.live['bass1.cutoff']).toBe(0.9);
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
  });

  it('while a knob is held, the engine gets no old curve ahead of the hand', async () => {
    const song = testSong();
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.4 },
      { t: 32, p: 'bass1.cutoff', v: 0.9 },
    ];
    const ctx = setup({ song });
    await playSong(ctx, { recording: true });
    advance(ctx, 1, 3);
    ctx.a.beginGesture('bass1.cutoff');
    ctx.a.setParam('bass1.cutoff', 0.1);
    advance(ctx, 4, 6, 30);
    vi.advanceTimersByTime(300);
    const pushed = ctx.engine.callsOf('setAutomation').at(-1)![0] as AutomationEvent[];
    expect(pushed.filter((e) => e.p === 'bass1.cutoff').every((e) => e.t < 7)).toBe(true);
    ctx.a.endGesture('bass1.cutoff');
    const after = ctx.engine.callsOf('setAutomation').at(-1)![0] as AutomationEvent[];
    expect(after.some((e) => e.p === 'bass1.cutoff' && e.t === 32)).toBe(true);
  });

  it('when the pass ends, a recorded sweep keeps only the points its curve needs', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx, { recording: true });
    ctx.a.beginGesture('bass1.cutoff');
    // A straight sweep over 16 steps (a step is ~119 ms at 126 bpm), a value every 12 ms.
    for (let k = 0; k <= 160; k++) {
      vi.advanceTimersByTime(12);
      if (k % 10 === 0) ctx.engine.emitPosition(k / 10 + 1, { mode: 'song' });
      ctx.a.setParam('bass1.cutoff', Math.round(1000 * (0.2 + (0.6 * k) / 160)) / 1000);
    }
    ctx.a.endGesture('bass1.cutoff');
    const recorded = ctx.s.song.automation.filter((e) => e.p === 'bass1.cutoff').length;
    expect(recorded).toBeGreaterThan(50);
    ctx.engine.emitPosition(18, { playing: false, mode: 'song' });
    const kept = ctx.s.song.automation.filter((e) => e.p === 'bass1.cutoff');
    expect(kept.length).toBeLessThan(8);
    expect(kept.at(-1)!.v).toBe(0.8);
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
    // Recording and thinning are one undo step.
    ctx.a.undo();
    expect(ctx.s.song.automation.filter((e) => e.p === 'bass1.cutoff')).toEqual([]);
  });

  it('a whole recording pass is one undo step', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx, { recording: true });
    for (let st = 1; st < 40; st++) {
      vi.advanceTimersByTime(100);
      ctx.engine.emitPosition(st, { mode: 'song' });
      ctx.a.setParam('bass1.cutoff', st / 100);
      if (st === 20) ctx.a.selectPattern('bass2', 3);
    }
    ctx.engine.emitPosition(40, { playing: false, mode: 'song' });
    expect(ctx.s.song.automation.length).toBeGreaterThan(10);
    expect(ctx.s.song.arrangement.tracks.bass2[2]).toBe(3);
    ctx.engine.reset();
    ctx.a.undo();
    expect(ctx.s.song.automation).toEqual([]);
    expect(unwrap(ctx.s.song.arrangement)).toEqual(testSong().arrangement);
    expect(ctx.s.canUndo).toBe(false);
    expect(ctx.engine.names()).toEqual(['loadSong']);
    ctx.a.redo();
    expect(ctx.s.song.automation.length).toBeGreaterThan(10);
  });

  it('paints selected patterns into the arrangement from the next bar on', async () => {
    const ctx = setup({ song: testSong() });
    ctx.a.setLoop({ enabled: true, start: 0, end: 4 });
    await playSong(ctx, { recording: true });
    advance(ctx, 1, 20); // in bar 1
    ctx.engine.reset();
    ctx.a.selectPattern('drumA', 5);
    expect(ctx.s.song.selected.drumA).toBe(5);
    expect(ctx.s.song.arrangement.tracks.drumA.slice(0, 4)).toEqual([0, 0, 5, 0]);
    expect(ctx.engine.names()).toEqual(['setArrangement']);
    expect((ctx.engine.callsOf('setArrangement')[0][0] as any).tracks.drumA[2]).toBe(5);
    advance(ctx, 21, 47);
    expect(ctx.s.song.arrangement.tracks.drumA.slice(0, 4)).toEqual([0, 0, 5, 5]);
    advance(ctx, 48, 63); // bar 3: the bar after it is the loop start, painted ahead
    expect(ctx.s.song.arrangement.tracks.drumA.slice(0, 4)).toEqual([5, 0, 5, 5]);
    ctx.engine.emitPosition(0, { mode: 'song' }); // loop jump
    expect(ctx.s.song.arrangement.tracks.drumA.slice(0, 4)).toEqual([5, 5, 5, 5]);
    // untouched tracks keep their arrangement
    expect(unwrap(ctx.s.song.arrangement.tracks.bass1)).toEqual(testSong().arrangement.tracks.bass1);
    // pass ends when recording is switched off
    ctx.a.setRecording(false);
    ctx.a.setArrangementCell('drumA', 1, 9);
    advance(ctx, 1, 20);
    expect(ctx.s.song.arrangement.tracks.drumA[1]).toBe(9);
  });

  it('recording is inactive in pattern mode or when stopped', async () => {
    const ctx = setup({ song: testSong() });
    ctx.a.setRecording(true);
    ctx.a.setParam('bass1.cutoff', 0.8);
    expect(ctx.s.song.params['bass1.cutoff']).toBe(0.8);
    expect(ctx.s.song.automation).toEqual([]);
    await ctx.a.startAudio();
    ctx.a.play();
    ctx.engine.emitPosition(0);
    ctx.a.setParam('bass1.cutoff', 0.7);
    expect(ctx.s.song.automation).toEqual([]);
  });
});

describe('undo / redo', () => {
  it('one step per discrete edit, redo restores, new edit clears redo', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.setTempo(130);
    vi.advanceTimersByTime(600);
    a.setDrumHit('drumA', 0, 0, 1);
    a.setDrumHit('drumA', 0, 1, 1);
    expect(s.canUndo).toBe(true);
    a.undo();
    expect(s.song.patterns.drumA[0].rows[0][1]).toBe(0);
    expect(s.song.patterns.drumA[0].rows[0][0]).toBe(1);
    expect(s.canRedo).toBe(true);
    a.undo();
    a.undo();
    expect(s.song.tempo).toBe(126);
    expect(s.canUndo).toBe(false);
    a.redo();
    expect(s.song.tempo).toBe(130);
    a.setSongName('x');
    expect(s.canRedo).toBe(false);
    expect(engine.callsOf('loadSong')).toHaveLength(4);
  });

  it('a gesture is one step; quick un-gestured changes of one param coalesce', () => {
    const { a, s } = setup({ song: testSong() });
    a.beginGesture('bass1.cutoff');
    for (let k = 0; k < 10; k++) {
      vi.advanceTimersByTime(300);
      a.setParam('bass1.cutoff', k / 10);
    }
    a.endGesture('bass1.cutoff');
    a.setParam('bass1.cutoff', 0.95);
    a.setParam('bass1.cutoff', 0.96);
    vi.advanceTimersByTime(100);
    a.setParam('bass1.cutoff', 0.97);
    vi.advanceTimersByTime(600);
    a.setParam('bass1.cutoff', 0.98);
    a.setParam('bass1.reso', 0.1);
    a.undo();
    expect(s.song.params['bass1.reso']).toBe(0.6);
    a.undo();
    expect(s.song.params['bass1.cutoff']).toBe(0.97);
    a.undo();
    expect(s.song.params['bass1.cutoff']).toBe(0.9);
    a.undo();
    expect(s.song.params['bass1.cutoff']).toBe(0.4);
    expect(s.canUndo).toBe(false);
  });

  it('transport, position and meters never create steps', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx);
    advance(ctx, 1, 40);
    ctx.a.setMode('pattern');
    ctx.a.setRecording(true);
    ctx.a.locate(3);
    ctx.engine.emitMeter({ devices: { bass1: 1, bass2: 0, drumA: 0, drumB: 0, chord: 0, sampler: 0 }, master: [1, 1] });
    expect(ctx.s.canUndo).toBe(false);
  });

  it('undo while playing pushes the restored song and chases live', async () => {
    const song = testSong();
    song.automation = [{ t: 0, p: 'bass1.cutoff', v: 0.4 }, { t: 2, p: 'bass1.cutoff', v: 0.7 }];
    const ctx = setup({ song });
    await playSong(ctx);
    advance(ctx, 1, 4);
    ctx.a.clearAutomation();
    ctx.engine.reset();
    ctx.a.undo();
    expect(ctx.engine.names()).toEqual(['loadSong']);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.7);
  });

  it('history is capped', () => {
    const { a, s } = setup({ song: testSong() });
    for (let k = 0; k < 150; k++) a.setArrangementCell('bass1', 0, k % 2 ? 3 : 4);
    let n = 0;
    while (s.canUndo) {
      a.undo();
      n++;
    }
    expect(n).toBe(100);
  });

  it('new song and demo are undoable', () => {
    const { a, s } = setup({ song: testSong() });
    a.newSong();
    expect(unwrap(s.song)).toEqual(createEmptySong());
    a.loadDemo();
    expect(unwrap(s.song)).toEqual(createDemoSong());
    expect(s.automated['bass1.cutoff']).toBe(true);
    a.undo();
    expect(s.automated).toEqual({});
    a.undo();
    expect(unwrap(s.song)).toEqual(testSong());
  });

  it('loadDemo loads the demo song asked for, hands it to the engine, and each load is one undo step', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.startAudio();
    for (const d of DEMO_SONGS) {
      engine.reset();
      a.loadDemo(d.id);
      expect(unwrap(s.song), d.id).toEqual(d.create());
      expect(s.song.name).toBe(`${d.name} (demo)`);
      expect(engine.callsOf('loadSong')).toHaveLength(1);
      expect(engine.callsOf('loadSong')[0][0]).toEqual(d.create());
      // The knobs show the new song's values.
      expect(s.live['bass1.cutoff']).toBe(d.create().params['bass1.cutoff']);
    }
    // Back through them one at a time, to the song that was there before.
    for (let i = DEMO_SONGS.length - 2; i >= 0; i--) {
      a.undo();
      expect(s.song.name).toBe(`${DEMO_SONGS[i].name} (demo)`);
    }
    a.undo();
    expect(unwrap(s.song)).toEqual(testSong());
    a.redo();
    expect(unwrap(s.song)).toEqual(DEMO_SONGS[0].create());
  });

  it('loadDemo without an id, or with one that is not a demo, loads the first demo song', () => {
    const { a, s } = setup({ song: testSong() });
    const first = DEMO_SONGS[0].create();
    a.loadDemo('no-such-song');
    expect(unwrap(s.song)).toEqual(first);
    a.loadDemo(DEMO_SONGS[1].id);
    a.loadDemo();
    expect(unwrap(s.song)).toEqual(first);
    // A click handler may pass its event along; that is not an id.
    a.loadDemo(DEMO_SONGS[1].id);
    (a.loadDemo as (x: unknown) => void)({ type: 'click' });
    expect(unwrap(s.song)).toEqual(first);
  });
});

describe('persistence and documents', () => {
  it('autosaves debounced and on dispose; tolerates failing storage', () => {
    const { a, store, storage } = setup({ song: testSong() });
    a.setTempo(131);
    a.setTempo(132);
    vi.advanceTimersByTime(400);
    expect(storage.writes).toBe(0);
    vi.advanceTimersByTime(200);
    expect(storage.writes).toBe(1);
    expect(JSON.parse(storage.data.get(AUTOSAVE_KEY)!).tempo).toBe(132);
    a.setTempo(133);
    store.dispose();
    expect(storage.writes).toBe(2);
    expect(JSON.parse(storage.data.get(AUTOSAVE_KEY)!).tempo).toBe(133);

    const failing = setup();
    failing.storage.failWrites = true;
    failing.a.setTempo(100);
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(() => failing.store.dispose()).not.toThrow();
  });

  it('export / import text', () => {
    const { a, s, engine } = setup({ song: testSong() });
    const text = a.exportSongText();
    expect(JSON.parse(text)).toEqual(testSong());
    expect(a.importSongText('{"version": 1, "name": "Imported", "tempo": 99}')).toBe(true);
    expect(s.song.name).toBe('Imported');
    expect(engine.callsOf('loadSong')).toHaveLength(1);
    expect(a.importSongText('garbage')).toBe(false);
    expect(a.importSongText('{"version": 7}')).toBe(false);
    expect(s.song.name).toBe('Imported');
    expect(s.notice?.kind).toBe('error');
    expect(engine.callsOf('loadSong')).toHaveLength(1);
    a.undo();
    expect(unwrap(s.song)).toEqual(testSong());
  });

  it('notices replace each other and clear after a few seconds', () => {
    const { a, s } = setup();
    a.notify('info', 'one');
    vi.advanceTimersByTime(3000);
    a.notify('error', 'two');
    vi.advanceTimersByTime(3000);
    expect(s.notice).toEqual({ kind: 'error', text: 'two' });
    vi.advanceTimersByTime(1100);
    expect(s.notice).toBeNull();
  });

  it('exportWav reports progress and resets it', async () => {
    const { a, s, engine } = setup({ song: testSong() });
    const seen: (number | null)[] = [];
    createRoot(() => createEffect(() => seen.push(s.exportProgress)));
    const blob = await a.exportWav(8);
    expect(blob).toBeInstanceOf(Blob);
    expect(seen).toEqual([null, 0, 0.25, 0.5, 1, null]);
    const [song, opts] = engine.callsOf('renderWav')[0] as [Song, any];
    expect(song).toEqual(testSong());
    expect(opts).toMatchObject({ mode: 'pattern', bars: 8 });
    engine.renderError = new Error('boom');
    await expect(a.exportWav()).rejects.toThrow('boom');
    expect(s.exportProgress).toBeNull();
  });

  it('loads a shared song from the hash, replacing the autosave (undoable)', async () => {
    vi.useRealTimers();
    const shared = createDemoSong();
    shared.name = 'Shared one';
    const encoded = await encodeShare(shared);
    const { s, a, engine } = setup({ song: testSong(), hash: `#s=${encoded}` });
    expect(s.song.name).toBe('Untitled'); // synchronous start from storage
    await vi.waitFor(() => expect(s.song.name).toBe('Shared one'));
    expect(unwrap(s.song)).toEqual(shared);
    expect(s.notice?.kind).toBe('info');
    expect(engine.callsOf('loadSong')).toHaveLength(1);
    a.undo();
    expect(s.song.name).toBe('Untitled');
  });

  it('a broken share link keeps the current song and shows an error', async () => {
    vi.useRealTimers();
    const { s } = setup({ song: testSong(), hash: '#s=1garbage' });
    await vi.waitFor(() => expect(s.notice?.kind).toBe('error'));
    expect(unwrap(s.song)).toEqual(testSong());
  });

  it('shareUrl round-trips', async () => {
    vi.useRealTimers();
    const { a } = setup({ song: testSong() });
    const url = await a.shareUrl();
    expect(url.startsWith('#s=3')).toBe(true);
    const other = setup({ hash: url });
    await vi.waitFor(() => expect(unwrap(other.s.song)).toEqual(testSong()));
  });

  it('dispose unsubscribes, clears timers and stops the engine', () => {
    const { store, engine, a, s } = setup();
    a.notify('info', 'x');
    expect(engine.listenerCount).toBe(3);
    store.dispose();
    expect(engine.listenerCount).toBe(0);
    expect(engine.callsOf('stop')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    engine.emitPosition(5);
    expect(s.transport.step).toBe(0);
  });
});

describe('reactivity', () => {
  it('an effect reading one leaf does not re-run when another leaf changes', () => {
    const { a, s } = setup({ song: testSong() });
    let cutoffRuns = 0, stepRuns = 0, cellRuns = 0, liveRuns = 0;
    const dispose = createRoot((d) => {
      createEffect(() => {
        void s.song.params['bass1.cutoff'];
        cutoffRuns++;
      });
      createEffect(() => {
        void s.song.patterns.bass1[0].steps[3].note;
        stepRuns++;
      });
      createEffect(() => {
        void s.song.arrangement.tracks.drumA[2];
        cellRuns++;
      });
      createEffect(() => {
        void s.live['bass1.cutoff'];
        liveRuns++;
      });
      return d;
    });
    expect([cutoffRuns, stepRuns, cellRuns, liveRuns]).toEqual([1, 1, 1, 1]);
    a.setParam('bass1.reso', 0.1);
    a.setBassStep('bass1', 4, { note: 3 });
    a.setArrangementCell('drumA', 3, 2);
    a.setTempo(140);
    expect([cutoffRuns, stepRuns, cellRuns, liveRuns]).toEqual([1, 1, 1, 1]);
    a.setParam('bass1.cutoff', 0.9);
    a.setBassStep('bass1', 3, { note: 3 });
    a.setArrangementCell('drumA', 2, 2);
    expect([cutoffRuns, stepRuns, cellRuns, liveRuns]).toEqual([2, 2, 2, 2]);
    // pattern ops diff into the store: an untouched step does not notify
    a.patternOp('bass1', 'transposeUp'); // step 3 (gated? no matter: rests transpose too)
    expect(stepRuns).toBe(3);
    a.setBassStep('bass1', 0, { accent: false });
    expect(stepRuns).toBe(3);
    dispose();
  });
});

describe('the sampler', () => {
  /** A short tone as a sample; `hz` tells one from another. */
  const tone = (hz: number, frames = 800): SampleData => {
    const x = new Float32Array(frames);
    for (let i = 0; i < frames; i++) x[i] = 0.7 * Math.cos((2 * Math.PI * hz * i) / SAMPLE_RATE);
    return sampleFromAudio([x], SAMPLE_RATE)!;
  };
  /** A sample this page has not met: its audio is in no bank until someone puts it there. */
  let fresh = 0;
  const unmet = (): SampleData => {
    const pcm = new Int16Array(600).map((_, i) => (((i * 37 + ++fresh * 911) % 4096) - 2048) << 4);
    return { rate: SAMPLE_RATE, pcm };
  };

  it('a sample goes on a pad and comes off again, each as one undo step', () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    expect(s.song.samples).toBeUndefined();
    const kick = tone(100);
    a.setSample(2, { name: 'kick', data: kick });
    const ref = { id: sampleId(kick), name: 'kick', rate: SAMPLE_RATE, frames: 800 };
    expect(unwrap(s.song).samples).toEqual([null, null, ref, null, null, null, null, null]);
    expect(sampleBank.get(ref.id)).toBe(kick);
    expect(engine.callsOf('setSample')).toEqual([[2, ref]]);
    expect(s.sampleRev).toBe(1);
    expect(songProblems(unwrap(s.song))).toEqual([]);

    a.setSample(0, { name: 'hat', data: tone(5000) });
    a.setSample(2, { name: 'another kick with a name that is too long to show', data: tone(90) });
    expect(s.song.samples![2]!.name).toBe('another kick with a name that is too lon');
    expect(s.song.samples![0]!.name).toBe('hat');
    a.undo();
    expect(s.song.samples![2]).toEqual(ref);
    // Undo hands the engine the whole song, which names its samples.
    expect((engine.callsOf('loadSong').at(-1)![0] as Song).samples![2]).toEqual(ref);

    a.setSample(2, null);
    a.setSample(2, null); // nothing there: nothing to undo
    a.setSample(0, null);
    // A song without samples says nothing of them, as before there were any.
    expect('samples' in unwrap(s.song)).toBe(false);
    expect(engine.callsOf('setSample').slice(-2)).toEqual([[2, null], [0, null]]);
    a.undo();
    expect(s.song.samples!.map((x) => x?.name ?? null)).toEqual(['hat', null, null, null, null, null, null, null]);
    a.undo();
    expect(s.song.samples!.map((x) => x?.name ?? null)).toEqual(['hat', null, 'kick', null, null, null, null, null]);
    a.redo();
    a.redo();
    expect('samples' in unwrap(s.song)).toBe(false);
  });

  it('a sample is fitted to a number of steps and let go again, each as one undo step', () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    const loop = tone(300);
    a.setSampleFit(0, 16); // no sample there: nothing to fit
    expect(s.song.samples).toBeUndefined();
    a.setSample(0, { name: 'loop', data: loop });
    const ref = { id: sampleId(loop), name: 'loop', rate: SAMPLE_RATE, frames: 800 };
    a.setSampleFit(0, 16);
    expect(s.song.samples![0]).toEqual({ ...ref, fit: 16 });
    expect(engine.callsOf('setSample').at(-1)).toEqual([0, { ...ref, fit: 16 }]);
    expect(songProblems(unwrap(s.song))).toEqual([]);
    // What is not a number of steps it can be fitted to changes nothing; nor does the same again.
    const sent = engine.callsOf('setSample').length;
    for (const bad of [0, 65, 2.5, -1, NaN]) a.setSampleFit(0, bad);
    a.setSampleFit(0, 16);
    a.setSampleFit(9, 16);
    expect(s.song.samples![0]!.fit).toBe(16);
    expect(engine.callsOf('setSample').length).toBe(sent);

    // Another sample on a fitted pad is fitted the same; taken off, the pad is not fitted.
    a.setSample(0, { name: 'other', data: tone(400) });
    expect(s.song.samples![0]!.fit).toBe(16);
    a.setSample(0, null);
    a.setSample(0, { name: 'loop', data: loop });
    expect(s.song.samples![0]).toEqual(ref);

    a.setSampleFit(0, 8);
    a.setSampleFit(0, null);
    expect(s.song.samples![0]).toEqual(ref);
    expect(engine.callsOf('setSample').at(-1)).toEqual([0, ref]);
    a.undo();
    expect(s.song.samples![0]!.fit).toBe(8);
    a.undo();
    expect(s.song.samples![0]).toEqual(ref);
    a.redo();
    expect(s.song.samples![0]!.fit).toBe(8);
  });

  it('how a pad plays its sample is changed field by field; a drag of one mark is one undo step', () => {
    vi.useFakeTimers();
    try {
      const { a, s, engine } = setup({ song: createEmptySong() });
      const loop = tone(300);
      a.editSample(0, { in: 10 }); // no sample there
      expect(s.song.samples).toBeUndefined();
      a.setSample(0, { name: 'loop', data: loop });
      const ref = { id: sampleId(loop), name: 'loop', rate: SAMPLE_RATE, frames: 800 };
      // A drag: many changes of the In mark in a quick run.
      for (const f of [10, 40, 80, 120]) a.editSample(0, { in: f });
      expect(s.song.samples![0]).toEqual({ ...ref, in: 120 });
      expect(engine.callsOf('setSample').at(-1)).toEqual([0, { ...ref, in: 120 }]);
      vi.advanceTimersByTime(1000);
      a.editSample(0, { out: 700, reverse: true, fadeIn: 30 });
      vi.advanceTimersByTime(1000);
      a.editSample(0, { fadeOut: 900 }); // more than is played: cut to what is left
      expect(s.song.samples![0]).toEqual({ ...ref, in: 120, out: 700, reverse: true, fadeIn: 30, fadeOut: 550 });
      expect(songProblems(unwrap(s.song))).toEqual([]);
      // Null puts a field back as it is plainly; what is not one of them is passed by.
      vi.advanceTimersByTime(1000);
      a.editSample(0, { reverse: null, fadeOut: null, name: 'x' } as never);
      expect(s.song.samples![0]).toEqual({ ...ref, in: 120, out: 700, fadeIn: 30 });
      a.undo();
      expect(s.song.samples![0]!.reverse).toBe(true);
      a.undo();
      a.undo();
      expect(s.song.samples![0]).toEqual({ ...ref, in: 120 });
      a.undo();
      expect(s.song.samples![0]).toEqual(ref);
      // Another recording on the pad is played plainly (only a fit stays).
      a.editSample(0, { in: 50, fit: 4 });
      a.setSample(0, { name: 'other', data: tone(500) });
      expect(s.song.samples![0]).toMatchObject({ name: 'other', fit: 4 });
      expect(s.song.samples![0]!.in).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pad is copied with how it plays and its knobs, and pasted on another as one undo step', () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    const loop = tone(300, 8000);
    // A pad without a sample is not copied: there is nothing to paste.
    a.copyPad(1);
    expect(s.padClip).toBeNull();
    a.pastePad(4);
    expect(s.song.samples).toBeUndefined();

    a.setSample(1, { name: 'loop', data: loop });
    a.editSample(1, { in: 800, reverse: true, fadeOut: 40, fit: 8 });
    a.setParam('sampler.p2.tune', 0.75);
    a.setParam('sampler.p2.decay', 0.3);
    a.setSample(4, { name: 'kept', data: tone(900) });
    a.setParam('sampler.p5.level', 0.2);
    a.copyPad(1);
    expect(s.padClip).toBe('loop');
    const copied = s.song.samples![1]!;
    // What is copied is what the pad was then: a later change of it is not pasted.
    a.editSample(1, { reverse: null });
    a.setParam('sampler.p2.tune', 0.1);

    engine.calls.length = 0;
    a.pastePad(4);
    expect(s.song.samples![4]).toEqual(copied);
    expect(s.song.samples![1]!.reverse).toBeUndefined();
    expect(['level', 'tune', 'start', 'decay'].map((k) => s.live[`sampler.p5.${k}` as ParamId])).toEqual([
      s.live['sampler.p2.level'],
      0.75,
      s.live['sampler.p2.start'],
      0.3,
    ]);
    expect(engine.callsOf('setSample')).toEqual([[4, copied]]);
    expect(songProblems(unwrap(s.song))).toEqual([]);
    // One step back: the pad as it was, its sample and its knobs.
    a.undo();
    expect(s.song.samples![4]!.name).toBe('kept');
    expect(s.live['sampler.p5.level']).toBe(0.2);
    expect(s.live['sampler.p5.tune']).not.toBe(0.75);
    a.redo();
    expect(s.song.samples![4]).toEqual(copied);
    // On an empty pad too, and on the same pad again; the copy stays for another paste.
    a.pastePad(7);
    a.pastePad(1);
    expect(s.song.samples![7]).toEqual(copied);
    expect(s.song.samples![1]).toEqual(copied);
    expect(s.padClip).toBe('loop');
    a.pastePad(99);
    a.copyPad(-1);
    expect(s.padClip).toBe('loop');
  });

  it('takes only what is a sample, on a pad there is', () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    const good = tone(200);
    a.setSample(8, { name: 'x', data: good });
    a.setSample(-1, { name: 'x', data: good });
    a.setSample(1.5, { name: 'x', data: good });
    a.setSample(0, { name: 'x', data: { rate: 100, pcm: good.pcm } });
    a.setSample(0, { name: 'x', data: { rate: SAMPLE_RATE, pcm: new Int16Array(1) } });
    a.setSample(0, { name: 'x', data: { rate: SAMPLE_RATE, pcm: new Int16Array(MAX_SAMPLE_FRAMES + 1) } });
    a.setSample(0, { name: 'x', data: { rate: SAMPLE_RATE, pcm: [1, 2, 3] as unknown as Int16Array } });
    expect(s.song.samples).toBeUndefined();
    expect(s.canUndo).toBe(false);
    expect(engine.callsOf('setSample')).toEqual([]);
  });

  it('the pads are played from a grid like a drum machine\'s: hits, rolls, chances, and a hand on a pad', async () => {
    const { a, s, engine } = setup({ song: createEmptySong() });
    a.setDrumHit('sampler', 7, 4, 2);
    a.setDrumRoll('sampler', 7, 4, 3);
    a.setDrumChance('sampler', 7, 4, 50);
    a.setDrumHit('sampler', 8, 0, 1); // there is no ninth pad
    const p = unwrap(s.song).patterns.sampler[0];
    expect(p.rows).toHaveLength(8);
    expect(p.rows[7][4]).toBe(2);
    expect(p.rolls![7][4]).toBe(3);
    expect(p.chance![7][4]).toBe(50);
    await a.startAudio();
    a.setDrumHit('sampler', 0, 0, 1);
    expect(engine.callsOf('setPattern').at(-1)!.slice(0, 2)).toEqual(['sampler', 0]);
    a.auditionDrum('sampler', 7);
    a.auditionDrum('sampler', 8);
    expect(engine.callsOf('triggerDrum')).toEqual([['sampler', 7, false]]);
    // Its tools are a drum pattern's, and a pattern goes between it and a drum machine.
    a.patternOp('sampler', 'randomize');
    expect(isPatternEmpty(s.song.patterns.sampler[0])).toBe(false);
    expect(s.song.patterns.sampler[0].rows).toHaveLength(8);
    a.copyPattern('sampler');
    a.selectPattern('drumA', 3);
    a.pastePattern('drumA');
    expect(s.song.patterns.drumA[3].rows).toHaveLength(11);
    expect(unwrap(s.song).patterns.drumA[3].rows.slice(0, 8)).toEqual(unwrap(s.song).patterns.sampler[0].rows);
    expect(songProblems(unwrap(s.song))).toEqual([]);
  });

  it('a song file holds the song with its samples, and opens as another document', () => {
    const { a, s } = setup({ song: createEmptySong() });
    a.setSongName('Sampled');
    a.setSample(0, { name: 'kick', data: tone(110) });
    a.setSample(5, { name: 'stab', data: tone(330, 2000) });
    a.setDrumHit('sampler', 5, 8, 1);
    const bytes = a.exportSongFile();
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('SYRA');
    const opened = songFromFile(bytes);
    expect(opened.song).toEqual(unwrap(s.song));
    expect(opened.audio.size).toBe(2);

    const other = setup({ song: createEmptySong() });
    const rev = other.s.sampleRev;
    expect(other.a.importSongFile(bytes)).toBe(true);
    expect(unwrap(other.s.song)).toEqual(unwrap(s.song));
    expect(other.s.sampleRev).toBeGreaterThan(rev);
    expect(other.s.doc).not.toBe(0);
    expect((other.engine.callsOf('loadSong').at(-1)![0] as Song).samples![5]!.name).toBe('stab');
    other.a.undo();
    expect(other.s.song.samples).toBeUndefined();
    // The text of a file from before there were samples opens the same way.
    expect(other.a.importSongFile(new TextEncoder().encode(songToJson(createDemoSong())))).toBe(true);
    expect(other.s.song.name).toBe(createDemoSong().name);
    // What is no song changes nothing and says so.
    expect(other.a.importSongFile(bytes.subarray(0, bytes.length - 5))).toBe(false);
    expect(other.s.notice).toMatchObject({ kind: 'error' });
    expect(other.s.song.name).toBe(createDemoSong().name);
  });

  it('the audio of the samples is kept between visits, beside the song, and no longer than the song names it', async () => {
    const kept = memorySampleStore();
    const { a, s, storage } = setup({ song: createEmptySong(), samples: kept });
    const kick = tone(120);
    const hat = tone(6000);
    a.setSample(0, { name: 'kick', data: kick });
    a.setSample(1, { name: 'hat', data: hat });
    expect(kept.kept.size).toBe(0);
    await vi.advanceTimersByTimeAsync(600);
    expect([...kept.kept.keys()].sort()).toEqual([sampleId(kick), sampleId(hat)].sort());
    expect(JSON.parse(storage.data.get(AUTOSAVE_KEY)!).samples[1].name).toBe('hat');
    // The song in localStorage names them and has none of their audio.
    expect(storage.data.get(AUTOSAVE_KEY)!.length).toBeLessThan(songToJson(createEmptySong()).length + 400);
    a.setSample(1, null);
    await vi.advanceTimersByTimeAsync(600);
    expect([...kept.kept.keys()]).toEqual([sampleId(kick)]);
    // Undone: the page still has the audio, and keeps it again.
    a.undo();
    await vi.advanceTimersByTimeAsync(600);
    expect(kept.kept.size).toBe(2);
    expect(s.song.samples![1]!.name).toBe('hat');
  });

  it('the next visit reads the audio back and gives it to the engine', async () => {
    const data = unmet();
    const id = sampleId(data);
    const song = createEmptySong();
    song.samples = [null, null, null, { id, name: 'vox', rate: data.rate, frames: data.pcm.length }, null, null, null, null];
    const kept = memorySampleStore(new Map([[id, data]]));
    const { s, engine } = setup({ song, samples: kept });
    expect(s.song.samples![3]!.name).toBe('vox');
    expect(sampleBank.has(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sampleBank.get(id)).toBe(data);
    expect(s.sampleRev).toBe(1);
    expect(engine.callsOf('setSample')).toEqual([[3, song.samples[3]]]);
    // It was not thrown away by a save that came before it was read.
    await vi.advanceTimersByTimeAsync(600);
    expect(kept.kept.has(id)).toBe(true);
  });

  it('a share link names the samples and cannot carry their audio: it says so where a pad is silent', async () => {
    vi.useRealTimers();
    const here = tone(777);
    const gone = unmet();
    const shared = createEmptySong();
    shared.name = 'Linked';
    shared.samples = [sampleRef(sampleBank.add(here), 'here', here), { id: sampleId(gone), name: 'gone', rate: gone.rate, frames: gone.pcm.length }, null, null, null, null, null, null];
    const { s } = setup({ song: createEmptySong(), hash: `#s=${await encodeShare(shared)}` });
    await vi.waitFor(() => expect(s.song.name).toBe('Linked'));
    expect(unwrap(s.song)).toEqual(shared);
    await vi.waitFor(() => expect(s.notice?.text).toBe('Loaded shared song "Linked". A link does not carry samples: one pad of the sampler is silent.'));
    // With all of its audio here, there is nothing to say.
    shared.samples[1] = null;
    const all = setup({ song: createEmptySong(), hash: `#s=${await encodeShare(shared)}` });
    await vi.waitFor(() => expect(all.s.song.name).toBe('Linked'));
    await new Promise((r) => setTimeout(r, 20));
    expect(all.s.notice?.text).toBe('Loaded shared song "Linked".');
  });
});
