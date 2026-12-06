import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppStore } from '../app';
import { FakeEngine, MemoryStorage } from '../app/fakeEngine';
import type { AppStore } from '../app/types';
import { MIDI_HAND_MS, MIDI_STORAGE_KEY, createMidi, isTwoState, parseMidi, sourceShort, sourceText, type Midi, type MidiPort } from './index';
import { parseTarget } from './targets';

const cc = (number: number, value: number, channel = 0) => [0xb0 | channel, number, value];
const noteOn = (number: number, velocity = 100, channel = 0) => [0x90 | channel, number, velocity];
const noteOff = (number: number, channel = 0) => [0x80 | channel, number, 0];

/** A port a test plays: `send` is the controller, `fail` makes the browser refuse. */
function fakePort(options: { granted?: boolean; fail?: Error } = {}) {
  let handlers: Parameters<MidiPort['open']>[0] | null = null;
  const port: MidiPort & { opened: number; closed: number; send(data: number[]): void; plug(names: string[]): void } = {
    opened: 0,
    closed: 0,
    granted: async () => options.granted ?? false,
    async open(on) {
      port.opened++;
      if (options.fail) throw options.fail;
      handlers = on;
      on.inputs(['Test Keys']);
      return () => {
        port.closed++;
        handlers = null;
      };
    },
    send: (data) => handlers?.message(data),
    plug: (names) => handlers?.inputs(names),
  };
  return port;
}

describe('MIDI messages', () => {
  it('reads controllers, notes and the pitch wheel, and nothing else', () => {
    expect(parseMidi(cc(21, 127, 3))).toEqual({ kind: 'cc', channel: 3, number: 21, value: 1, on: true, source: 'cc:3:21' });
    expect(parseMidi(cc(21, 63))).toMatchObject({ value: 63 / 127, on: false });
    expect(parseMidi(noteOn(60))).toMatchObject({ kind: 'note', number: 60, on: true, source: 'note:0:60' });
    // A note on with velocity 0 is a note off.
    expect(parseMidi(noteOn(60, 0))).toMatchObject({ on: false, value: 0 });
    expect(parseMidi(noteOff(60, 9))).toMatchObject({ on: false, source: 'note:9:60' });
    expect(parseMidi([0xe0, 0, 64])).toMatchObject({ kind: 'bend', value: 8192 / 16383, on: true, source: 'bend:0' });
    expect(parseMidi([0xe5, 127, 127])).toMatchObject({ value: 1, channel: 5 });
    // Clock, a program change, aftertouch, All Notes Off, a message cut short.
    for (const other of [[0xf8], [0xc0, 5], [0xd0, 64], [0xa0, 60, 64], [0xb0, 123, 0], [0xb0, 21], []]) expect(parseMidi(other)).toBeNull();
  });

  it('names sources the way they are shown', () => {
    expect(sourceShort('cc:0:21')).toBe('CC 21');
    expect(sourceShort('note:0:60')).toBe('C3');
    expect(sourceShort('note:0:61')).toBe('C#3');
    expect(sourceShort('bend:2')).toBe('Bend');
    expect(sourceText('cc:0:21')).toBe('CC 21, channel 1');
    expect(sourceText('note:9:36')).toBe('Note C1, channel 10');
    expect(sourceText('bend:15')).toBe('Pitch bend, channel 16');
    expect(sourceShort('cc:16:1')).toBe('?');
  });

  it('knows its targets', () => {
    expect(parseTarget('bass1.cutoff')).toEqual({ type: 'param', id: 'bass1.cutoff' });
    expect(parseTarget('@play')).toEqual({ type: 'action', action: 'play' });
    expect(parseTarget('pattern:drumA:31')).toEqual({ type: 'pattern', track: 'drumA', index: 31 });
    for (const bad of ['bass1.nope', '@launch', 'pattern:drumA:32', 'pattern:tuba:1', 'pattern:drumA:x', '', null, 3]) expect(parseTarget(bad)).toBeNull();
    expect(isTwoState('bass1.mute')).toBe(true);
    expect(isTwoState('bass1.wave')).toBe(true);
    expect(isTwoState('bass1.cutoff')).toBe(false);
    expect(isTwoState('delay.steps')).toBe(false);
    expect(isTwoState('@play')).toBe(false);
  });
});

describe('MIDI learn and control', () => {
  let engine: FakeEngine;
  let store: AppStore;
  let storage: MemoryStorage;
  let port: ReturnType<typeof fakePort>;
  let midi: Midi;

  /** Learn: pick `target`, play `message`, leave learning. */
  function learn(target: Parameters<Midi['select']>[0], message: number[]) {
    midi.setLearning(true);
    midi.select(target);
    port.send(message);
    midi.setLearning(false);
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    engine = new FakeEngine();
    store = createAppStore(engine, { storage: new MemoryStorage(), hash: '' });
    storage = new MemoryStorage();
    port = fakePort();
    midi = createMidi(store, { port, storage });
    await midi.connect();
  });

  afterEach(() => {
    midi.dispose();
    store.dispose();
    vi.useRealTimers();
  });

  it('connects once, names the inputs, and stops listening when disposed', async () => {
    expect(midi.state).toMatchObject({ supported: true, status: 'on', inputs: ['Test Keys'], learning: false, maps: [] });
    await midi.connect();
    expect(port.opened).toBe(1);
    port.plug(['Test Keys', 'Pads']);
    expect(midi.state.inputs).toEqual(['Test Keys', 'Pads']);
    midi.dispose();
    expect(port.closed).toBe(1);
  });

  it('learning maps the next message to the control picked, and works nothing meanwhile', () => {
    midi.setLearning(true);
    const before = store.state.live['bass1.cutoff'];
    // Nothing picked: the message is only shown.
    port.send(cc(21, 90));
    expect(midi.state.heard).toMatchObject({ source: 'cc:0:21' });
    expect(midi.state.maps).toEqual([]);

    midi.select('bass1.cutoff');
    port.send(cc(21, 100));
    expect(midi.state.maps).toEqual([{ source: 'cc:0:21', target: 'bass1.cutoff' }]);
    expect(midi.mapOf('bass1.cutoff')?.source).toBe('cc:0:21');
    expect(store.state.live['bass1.cutoff']).toBe(before);
    // Still picked: another message maps it anew, and a key let go maps nothing.
    port.send(noteOn(48));
    port.send(noteOff(48));
    port.send(cc(22, 1, 2));
    expect(midi.state.maps).toEqual([{ source: 'cc:2:22', target: 'bass1.cutoff' }]);

    midi.setLearning(false);
    expect(midi.state.selected).toBeNull();
    port.send(cc(22, 127, 2));
    expect(store.state.live['bass1.cutoff']).toBe(1);
  });

  it('a controller turns a knob over its whole range, as one gesture and one undo step', () => {
    learn('bass1.cutoff', cc(21, 0));
    const before = store.state.song.params['bass1.cutoff'];
    for (const v of [10, 40, 64, 127]) port.send(cc(21, v));
    expect(store.state.live['bass1.cutoff']).toBe(1);
    expect(engine.callsOf('setParam').at(-1)).toEqual(['bass1.cutoff', 1]);
    vi.advanceTimersByTime(MIDI_HAND_MS + 1);
    port.send(cc(21, 0));
    expect(store.state.live['bass1.cutoff']).toBe(0);
    vi.advanceTimersByTime(MIDI_HAND_MS + 1);
    // Two turns of the knob: two steps back.
    store.actions.undo();
    expect(store.state.song.params['bass1.cutoff']).toBe(1);
    store.actions.undo();
    expect(store.state.song.params['bass1.cutoff']).toBe(before);
  });

  it('other channels and numbers do nothing; one message may work several controls', () => {
    learn('bass1.cutoff', cc(21, 0));
    learn('bass2.cutoff', cc(21, 0));
    const reso = store.state.live['bass1.reso'];
    port.send(cc(21, 127, 1));
    port.send(cc(22, 127));
    port.send(noteOn(21));
    expect(store.state.live['bass1.cutoff']).not.toBe(1);
    port.send(cc(21, 127));
    expect(store.state.live['bass1.cutoff']).toBe(1);
    expect(store.state.live['bass2.cutoff']).toBe(1);
    expect(store.state.live['bass1.reso']).toBe(reso);
  });

  it('a note flips a switch; a controller flips it at each press, or is followed', () => {
    learn('bass1.mute', noteOn(36));
    port.send(noteOn(36));
    expect(store.state.live['bass1.mute']).toBe(1);
    port.send(noteOff(36));
    expect(store.state.live['bass1.mute']).toBe(1);
    port.send(noteOn(36));
    expect(store.state.live['bass1.mute']).toBe(0);

    // A button that sends 127 down and 0 up.
    learn('drumA.solo', cc(40, 127));
    port.send(cc(40, 0));
    expect(store.state.live['drumA.solo']).toBe(0);
    port.send(cc(40, 127));
    port.send(cc(40, 0));
    expect(store.state.live['drumA.solo']).toBe(1);
    port.send(cc(40, 127));
    port.send(cc(40, 127)); // held: no second press
    port.send(cc(40, 0));
    expect(store.state.live['drumA.solo']).toBe(0);

    midi.setFollow('drumA.solo', true);
    expect(midi.mapOf('drumA.solo')).toEqual({ source: 'cc:0:40', target: 'drumA.solo', follow: true });
    port.send(cc(40, 64));
    expect(store.state.live['drumA.solo']).toBe(1);
    port.send(cc(40, 63));
    expect(store.state.live['drumA.solo']).toBe(0);
    midi.setFollow('drumA.solo', false);
    expect(midi.mapOf('drumA.solo')).toEqual({ source: 'cc:0:40', target: 'drumA.solo' });
  });

  it('a menu follows a controller through its options and a note steps through them; a note throws a knob', () => {
    learn('delay.steps', cc(30, 0));
    port.send(cc(30, 127));
    expect(store.state.live['delay.steps']).toBe(15);
    port.send(cc(30, 0));
    expect(store.state.live['delay.steps']).toBe(0);
    port.send(cc(30, 64));
    expect(store.state.live['delay.steps']).toBe(8);

    learn('duck.source', noteOn(50));
    expect(store.state.live['duck.source']).toBe(0);
    for (const want of [1, 2, 0]) {
      port.send(noteOn(50));
      expect(store.state.live['duck.source']).toBe(want);
    }

    learn('reverb.level', noteOn(51));
    store.actions.setParam('reverb.level', 0.3);
    port.send(noteOn(51));
    expect(store.state.live['reverb.level']).toBe(0);
    port.send(noteOn(51));
    expect(store.state.live['reverb.level']).toBe(1);
  });

  it('works the transport and picks patterns', () => {
    learn('@play', noteOn(60));
    learn('@song-mode', cc(50, 127));
    learn('@pattern-mode', cc(51, 127));
    learn('@record', noteOn(61));
    learn('@live', noteOn(62));
    learn('pattern:drumA:5', noteOn(40));
    for (const c of [50, 51]) port.send(cc(c, 0));

    port.send(noteOn(40));
    expect(store.state.song.selected.drumA).toBe(5);
    port.send(cc(50, 127));
    expect(store.state.transport.mode).toBe('song');
    port.send(noteOn(61));
    expect(store.state.transport.recording).toBe(true);
    port.send(noteOn(61));
    expect(store.state.transport.recording).toBe(false);
    port.send(noteOn(62));
    expect(store.state.transport.live).toBe(true);
    port.send(cc(51, 127));
    expect(store.state.transport.mode).toBe('pattern');
    const toggle = vi.spyOn(store.actions, 'togglePlay');
    port.send(noteOn(60));
    port.send(noteOff(60));
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('a control has one mapping; mappings are removed one by one or all at once', () => {
    learn('bass1.cutoff', cc(21, 0));
    learn('bass1.reso', cc(22, 0));
    learn('bass1.cutoff', cc(23, 0));
    expect(midi.state.maps).toEqual([
      { source: 'cc:0:22', target: 'bass1.reso' },
      { source: 'cc:0:23', target: 'bass1.cutoff' },
    ]);
    midi.unmap('bass1.reso');
    expect(midi.mapOf('bass1.reso')).toBeUndefined();
    port.send(cc(22, 127));
    expect(store.state.live['bass1.reso']).not.toBe(1);
    midi.clear();
    expect(midi.state.maps).toEqual([]);
    expect(JSON.parse(storage.getItem(MIDI_STORAGE_KEY)!)).toEqual({ v: 1, maps: [] });
  });

  it('keeps the mappings for the next visit, without what it cannot read', async () => {
    learn('bass1.cutoff', cc(21, 0));
    learn('bass1.mute', cc(40, 127));
    midi.setFollow('bass1.mute', true);
    const saved = JSON.parse(storage.getItem(MIDI_STORAGE_KEY)!);
    expect(saved.maps).toHaveLength(2);

    saved.maps.push({ source: 'cc:0:1', target: 'gone.param' }, { source: 'tuba', target: 'bass1.reso' }, null, 7);
    storage.setItem(MIDI_STORAGE_KEY, JSON.stringify(saved));
    const again = createMidi(store, { port: fakePort(), storage });
    expect(again.state.maps).toEqual([
      { source: 'cc:0:21', target: 'bass1.cutoff' },
      { source: 'cc:0:40', target: 'bass1.mute', follow: true },
    ]);
    again.dispose();

    storage.setItem(MIDI_STORAGE_KEY, '{broken');
    const blank = createMidi(store, { port: fakePort(), storage });
    expect(blank.state.maps).toEqual([]);
    blank.dispose();
  });

  it('saves the mappings as the text of a file and loads them back, in place of those there', async () => {
    learn('bass1.cutoff', cc(21, 0));
    learn('bass1.mute', cc(40, 127));
    midi.setFollow('bass1.mute', true);
    const text = midi.exportText();
    expect(JSON.parse(text)).toEqual({
      format: 'syra-midi',
      version: 1,
      maps: [
        { source: 'cc:0:21', target: 'bass1.cutoff' },
        { source: 'cc:0:40', target: 'bass1.mute', follow: true },
      ],
    });

    // Another browser: nothing mapped, MIDI not yet asked for.
    const otherPort = fakePort();
    const otherStorage = new MemoryStorage();
    const other = createMidi(store, { port: otherPort, storage: otherStorage });
    other.setLearning(true);
    other.select('bass2.reso');
    otherPort.send(cc(9, 1));
    other.setLearning(false);
    expect(other.importText(text)).toBe(2);
    expect(other.state.maps).toEqual(midi.state.maps);
    expect(JSON.parse(otherStorage.getItem(MIDI_STORAGE_KEY)!).maps).toEqual(midi.state.maps);
    await vi.advanceTimersByTimeAsync(0);
    otherPort.send(cc(21, 127));
    expect(store.state.live['bass1.cutoff']).toBe(1);

    // What is no file of mappings changes nothing: a song, other JSON, no JSON at all.
    for (const bad of [store.actions.exportSongText(), '{"maps":[]}', '{"format":"syra-midi"}', '[]', 'hello', '']) {
      expect(other.importText(bad)).toBeNull();
    }
    expect(other.state.maps).toHaveLength(2);
    // A file may be empty, and may hold lines this version cannot read.
    expect(other.importText('{"format":"syra-midi","maps":[{"source":"cc:0:1","target":"gone.param"},{"source":"note:0:60","target":"@play"}]}')).toBe(1);
    expect(other.state.maps).toEqual([{ source: 'note:0:60', target: '@play' }]);
    expect(other.importText('{"format":"syra-midi","maps":[]}')).toBe(0);
    other.dispose();
  });

  it('with mappings from before it listens at once if MIDI is already allowed, and otherwise waits to be asked', async () => {
    learn('bass1.cutoff', cc(21, 0));
    const allowed = fakePort({ granted: true });
    const a = createMidi(store, { port: allowed, storage });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.state.status).toBe('on');
    allowed.send(cc(21, 127));
    expect(store.state.live['bass1.cutoff']).toBe(1);
    a.dispose();

    const asks = fakePort({ granted: false });
    const b = createMidi(store, { port: asks, storage });
    await vi.advanceTimersByTimeAsync(0);
    expect(b.state.status).toBe('off');
    expect(asks.opened).toBe(0);
    b.setLearning(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.state.status).toBe('on');
    b.dispose();
  });

  it('says so when the browser refuses, and can be asked again; without a port there is no MIDI', async () => {
    const refused = Object.assign(new Error('no'), { name: 'SecurityError' });
    const closedPort = fakePort({ fail: refused });
    const m = createMidi(store, { port: closedPort, storage: null });
    m.setLearning(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(m.state).toMatchObject({ status: 'error', learning: true });
    expect(m.state.error).toMatch(/did not allow MIDI/);
    await m.connect();
    expect(closedPort.opened).toBe(2);
    m.dispose();

    const none = createMidi(store, { storage: null });
    none.setLearning(true);
    expect(none.state).toMatchObject({ supported: false, learning: false, status: 'off' });
    none.dispose();
  });
});
