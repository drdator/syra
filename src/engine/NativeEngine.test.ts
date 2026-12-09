/**
 * The web side of the iOS app's bridge, against a stand-in for the app: what it posts to the
 * app's two message handlers, and what it makes of the app's calls back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoSong } from '../model/demo';
import { TRACK_IDS } from '../model/ids';
import { paramIndex } from '../model/params';
import { IDLE_REPORTS } from './idle';
import { NativeEngine } from './NativeEngine';
import { nativeHost, type HostMessage } from './native';
import type { FromWorklet, ToWorklet } from './protocol';
import type { EnginePosition, MeterLevels } from './types';

/** Everything the page posted, in order: host ops by name, engine messages by their tag. */
let posted: string[];
let engineMessages: ToWorklet[];
let hostMessages: HostMessage[];

function installApp() {
  posted = [];
  engineMessages = [];
  hostMessages = [];
  vi.stubGlobal('window', {
    webkit: {
      messageHandlers: {
        syraEngine: {
          postMessage(text: string) {
            expect(typeof text).toBe('string');
            const m = JSON.parse(text) as ToWorklet;
            engineMessages.push(m);
            posted.push(m.t);
          },
        },
        syraHost: {
          postMessage(m: HostMessage) {
            hostMessages.push(m);
            posted.push(`host:${m.op}`);
          },
        },
      },
    },
  });
}

const silent: FromWorklet = { t: 'meter', d: [0, 0, 0, 0, 0], m: [0, 0] };

async function started(): Promise<NativeEngine> {
  const engine = new NativeEngine(nativeHost()!);
  const done = engine.start();
  window.__syraNative!.started();
  await done;
  return engine;
}

describe('the bridge to the iOS app', () => {
  beforeEach(installApp);
  afterEach(() => vi.unstubAllGlobals());

  it('is there only inside the app', () => {
    expect(nativeHost()).not.toBeNull();
    vi.stubGlobal('window', { webkit: { messageHandlers: { syraEngine: { postMessage() {} } } } });
    expect(nativeHost()).toBeNull();
    vi.stubGlobal('window', {});
    expect(nativeHost()).toBeNull();
  });

  it('starts when the app says so, and sends nothing before', async () => {
    const engine = new NativeEngine(nativeHost()!);
    engine.play();
    engine.setTempo(120);
    expect(posted).toEqual([]);
    expect(engine.running).toBe(false);

    const first = engine.start();
    expect(engine.start()).toBe(first);
    expect(posted).toEqual(['host:start']);
    window.__syraNative!.started();
    await first;
    expect(engine.running).toBe(true);
    await engine.start();
    expect(posted).toEqual(['host:start']);
  });

  it('reports a start that failed, and can try again', async () => {
    const engine = new NativeEngine(nativeHost()!);
    const first = engine.start();
    window.__syraNative!.started('no audio');
    await expect(first).rejects.toThrow('no audio');
    expect(engine.running).toBe(false);
    const second = engine.start();
    window.__syraNative!.started();
    await second;
    expect(engine.running).toBe(true);
    expect(posted).toEqual(['host:start', 'host:start']);
  });

  it('sends the protocol messages as JSON, and wakes the audio only for a sound', async () => {
    const engine = await started();
    posted.length = 0;
    const song = createDemoSong();
    engine.loadSong(song);
    engine.setMode('song');
    engine.setParam('bass1.cutoff', 0.25);
    engine.setTempo(133);
    // The app starts silent: none of that needs the audio output.
    expect(posted).toEqual(['load', 'mode', 'p', 'tempo']);
    expect(engineMessages[0]).toEqual({ t: 'load', song: JSON.parse(JSON.stringify(song)) });
    expect(engineMessages[2]).toEqual({ t: 'p', i: paramIndex('bass1.cutoff'), v: 0.25 });

    posted.length = 0;
    engine.play(2);
    engine.triggerDrum('drumA', 3, true);
    engine.stop();
    expect(posted).toEqual(['host:wake', 'play', 'drum', 'stop']);
    expect(engineMessages.slice(-3)).toEqual([
      { t: 'play', bar: 2 },
      { t: 'drum', device: 0, voice: 3, accent: true },
      { t: 'stop' },
    ]);
  });

  it("hands the engine's reports to its listeners", async () => {
    const engine = await started();
    const positions: EnginePosition[] = [];
    const meters: MeterLevels[] = [];
    const queued: [string, number][] = [];
    engine.onPosition((p) => positions.push(p));
    engine.onMeter((m) => meters.push(m));
    engine.onQueuedParam((id, v) => queued.push([id, v]));
    window.__syraNative!.events([
      { t: 'pq', i: paramIndex('drumA.mute'), v: 1 },
      { t: 'pos', playing: true, mode: 'song', step: 35, bpm: 132.5, trimmed: 3, a: [0, 1, 2, 3, -1, 5, 6] },
      { t: 'meter', d: [0.1, 0.2, 0.3, 0.4, 0.5, 0.05], m: [0.6, 0.7] },
    ]);
    expect(queued).toEqual([['drumA.mute', 1]]);
    const active = Object.fromEntries(TRACK_IDS.map((id, i) => [id, [0, 1, 2, 3, -1, 5, 6][i]]));
    expect(active.bass2).toBe(1);
    expect(positions).toEqual([{ playing: true, mode: 'song', step: 35, bar: 2, tempo: 132.5, trimmed: 3, active }]);
    expect(meters).toEqual([{ devices: { bass1: 0.1, bass2: 0.2, drumA: 0.3, drumB: 0.4, chord: 0.5, sampler: 0.05 }, master: [0.6, 0.7] }]);
    // Anything else the app might hand over is ignored.
    window.__syraNative!.events(null as unknown as FromWorklet[]);
    window.__syraNative!.events([null as unknown as FromWorklet]);
    expect(positions.length).toBe(1);
  });

  it('lets the audio rest when all is quiet, and wakes it for the next sound', async () => {
    const engine = await started();
    engine.play();
    window.__syraNative!.events([{ t: 'pos', playing: true, mode: 'pattern', step: 0, bpm: 120, trimmed: 0, a: [0, 0, 0, 0, 0, 0] }]);
    window.__syraNative!.events(Array.from({ length: IDLE_REPORTS * 2 }, () => silent));
    // Playing: silence is no reason to rest.
    expect(posted).not.toContain('host:rest');

    engine.stop();
    window.__syraNative!.events([{ t: 'pos', playing: false, mode: 'pattern', step: 4, bpm: 120, trimmed: 0, a: [0, 0, 0, 0, 0, 0] }]);
    window.__syraNative!.events(Array.from({ length: IDLE_REPORTS - 1 }, () => silent));
    expect(posted).not.toContain('host:rest');
    window.__syraNative!.events([silent]);
    expect(posted.filter((p) => p === 'host:rest')).toEqual(['host:rest']);

    posted.length = 0;
    engine.setParam('bass1.cutoff', 0.5);
    expect(posted).toEqual(['p']);
    engine.auditionBass('bass2', 40, false);
    engine.auditionChord(48, 3, true);
    expect(posted).toEqual(['p', 'host:wake', 'bass', 'chord']);
  });

  it('wakes the audio again after the app stopped it on its own account', async () => {
    const engine = await started();
    engine.play();
    posted.length = 0;
    engine.play();
    expect(posted).toEqual(['play']);
    // A phone call, say.
    window.__syraNative!.asleep();
    posted.length = 0;
    engine.play();
    expect(posted).toEqual(['host:wake', 'play']);
  });

  it('is silent once disposed', async () => {
    const engine = await started();
    posted.length = 0;
    engine.dispose();
    engine.play();
    expect(posted).toEqual([]);
    await expect(engine.start()).rejects.toThrow();
  });
});
