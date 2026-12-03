import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEffect, createRoot } from 'solid-js';
import { unwrap } from 'solid-js/store';
import { createAppStore, AUTOSAVE_KEY, type StoreOptions } from './index';
import { FakeEngine, MemoryStorage } from './fakeEngine';
import { createDemoSong } from '../model/demo';
import { createEmptySong } from '../model/factory';
import { songProblems, songToJson } from '../model/serialize';
import { encodeShare } from '../model/share';
import type { AutomationEvent, Song } from '../model/types';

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
    expect(engine.names()).toEqual(['start', 'loadSong', 'setMode']);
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
    expect(engine.names().slice(0, 4)).toEqual(['start', 'loadSong', 'setMode', 'play']);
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
    a.auditionDrum('drumB', 99);
    expect(engine.callsOf('triggerDrum')).toHaveLength(1);
  });

  it('meters', () => {
    const { s, engine } = setup();
    engine.emitMeter({ devices: { bass1: 0.5, bass2: 0, drumA: 1.2, drumB: 0 }, master: [0.3, 0.4] });
    expect(s.meters.devices.drumA).toBe(1.2);
    expect(s.meters.master).toEqual([0.3, 0.4]);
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

  it('arrangement cells, length and loop', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.setArrangementCell('drumB', 3, 7);
    expect(s.song.arrangement.tracks.drumB[3]).toBe(7);
    expect(engine.names()).toEqual(['setArrangement']);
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

  it('patternOp and clipboard', () => {
    const { a, s, engine } = setup({ song: testSong() });
    a.patternOp('bass1', 'transposeUp');
    expect(s.song.patterns.bass1[0].steps[0].note).toBe(6);
    a.patternOp('bass1', 'shiftRight');
    expect(s.song.patterns.bass1[0].steps[1].note).toBe(6);
    a.patternOp('drumA', 'transposeUp'); // no-op
    a.patternOp('drumA', 'randomize');
    expect(s.song.patterns.drumA[0].rows[0].some(Boolean)).toBe(true);
    const beat = JSON.stringify(unwrap(s.song.patterns.drumA[0]));
    a.patternOp('drumA', 'newNotes'); // bass only: no-op
    a.patternOp('drumA', 'newRhythm');
    expect(JSON.stringify(unwrap(s.song.patterns.drumA[0]))).toBe(beat);
    a.patternOp('drumA', 'mutate');
    expect(JSON.stringify(unwrap(s.song.patterns.drumA[0]))).not.toBe(beat);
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

  it('locate while playing in song mode restarts the engine there', async () => {
    const ctx = setup({ song: testSong() });
    await playSong(ctx);
    ctx.a.locate(4);
    expect(ctx.engine.callsOf('play').at(-1)).toEqual([4]);
    expect(ctx.s.transport.startBar).toBe(4);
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

  it('applies reached events to live during song playback, then restores on stop', async () => {
    const ctx = setup({ song: automatedSong() });
    await playSong(ctx);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    advance(ctx, 1, 8);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
    advance(ctx, 9, 20);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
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
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
    ctx.engine.emitPosition(24, { mode: 'song' }); // jump past the last event
    expect(ctx.s.live['bass1.cutoff']).toBe(0.8);
    ctx.engine.emitPosition(0, { mode: 'song' }); // loop jump back
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
    ctx.engine.emitPosition(1, { mode: 'song' });
    ctx.engine.emitPosition(9, { mode: 'song' }); // locate forward
    expect(ctx.s.live['bass1.cutoff']).toBe(0.5);
  });

  it('pattern mode ignores automation', async () => {
    const ctx = setup({ song: automatedSong() });
    await ctx.a.startAudio();
    ctx.a.play();
    for (let st = 0; st < 30; st++) ctx.engine.emitPosition(st);
    expect(ctx.s.live['bass1.cutoff']).toBe(0.2);
  });

  it('setParam outside recording updates the anchor of an automated param', async () => {
    const ctx = setup({ song: automatedSong() });
    ctx.a.setParam('bass1.cutoff', 0.33);
    expect(ctx.s.song.automation[0]).toEqual({ t: 0, p: 'bass1.cutoff', v: 0.33 });
    expect(songProblems(unwrap(ctx.s.song))).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(ctx.engine.callsOf('setAutomation')).toHaveLength(1);
  });

  it('clearAutomation removes events, refreshes automated, restores live', async () => {
    const ctx = setup({ song: automatedSong() });
    await playSong(ctx);
    advance(ctx, 1, 10);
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
    expect(ev[1]).toMatchObject({ p: 'bass1.reso', v: 0.9 });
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
    // Old events from the gesture start (3) to its end (~8) are gone; the rest is untouched.
    expect(ev.filter((e) => e.v === 0.9).map((e) => e.t)).toEqual([1, 2, 9, 10, 11, 12, 13, 14, 15]);
    expect(ev.filter((e) => e.v < 0.2).map((e) => e.v)).toEqual([0.1, 0.15]);
    expect(ev[0]).toEqual({ t: 0, p: 'bass1.cutoff', v: 0.4 });
    // While the gesture was held, the old curve did not move the displayed knob.
    expect(ctx.s.live['bass1.cutoff']).toBe(0.15);
    // Without a gesture, events are simply added.
    ctx.a.setParam('bass1.cutoff', 0.2);
    expect(ctx.s.song.automation.filter((e) => e.v === 0.9)).toHaveLength(9);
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
    ctx.engine.emitMeter({ devices: { bass1: 1, bass2: 0, drumA: 0, drumB: 0 }, master: [1, 1] });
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
    expect(url.startsWith('#s=1')).toBe(true);
    const other = setup({ hash: url });
    await vi.waitFor(() => expect(unwrap(other.s.song)).toEqual(testSong()));
  });

  it('dispose unsubscribes, clears timers and stops the engine', () => {
    const { store, engine, a, s } = setup();
    a.notify('info', 'x');
    expect(engine.listenerCount).toBe(2);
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
