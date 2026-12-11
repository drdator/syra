/** A scriptable Engine for store tests: records every call and lets the test emit callbacks. */
import type { Engine, EnginePosition, MeterLevels, RenderOptions } from '../engine/types';
import { TRACK_IDS, type TrackId } from '../model/ids';
import type { ParamId } from '../model/params';
import type { PlayMode, Song, TempoPoint } from '../model/types';

export interface Call {
  name: string;
  args: unknown[];
}

export class FakeEngine implements Engine {
  running = false;
  calls: Call[] = [];
  startResult: 'ok' | Error = 'ok';
  renderProgress: number[] = [0.25, 0.5, 1];
  renderError: Error | null = null;
  private posCbs = new Set<(p: EnginePosition) => void>();
  private meterCbs = new Set<(m: MeterLevels) => void>();
  private queuedCbs = new Set<(id: ParamId, v: number) => void>();

  private rec(name: string, args: unknown[]) {
    this.calls.push({ name, args });
  }
  /** Calls with the given name (or all), most recent last. */
  callsOf(name: string): unknown[][] {
    return this.calls.filter((c) => c.name === name).map((c) => c.args);
  }
  names(): string[] {
    return this.calls.map((c) => c.name);
  }
  reset() {
    this.calls = [];
  }

  async start() {
    this.rec('start', []);
    if (this.startResult !== 'ok') throw this.startResult;
    this.running = true;
  }
  loadSong(song: Song) { this.rec('loadSong', [song]); }
  setSample(pad: number, sample: unknown) { this.rec('setSample', [pad, sample]); }
  setParam(id: string, v: number) { this.rec('setParam', [id, v]); }
  queueParam(id: string, v: number) { this.rec('queueParam', [id, v]); }
  latchParam(id: string, v: number) { this.rec('latchParam', [id, v]); }
  releaseLatches() { this.rec('releaseLatches', []); }
  setLive(on: boolean) { this.rec('setLive', [on]); }
  setHold(on: boolean) { this.rec('setHold', [on]); }
  setAdvance(on: boolean) { this.rec('setAdvance', [on]); }
  skipSection() { this.rec('skipSection', []); }
  locate(bar: number) { this.rec('locate', [bar]); }
  shiftBack(bars: number) { this.rec('shiftBack', [bars]); }
  setTempoMap(points: TempoPoint[]) { this.rec('setTempoMap', [points]); }
  latchTempo(bpm: number) { this.rec('latchTempo', [bpm]); }
  /** Calls made inside atomically() are recorded between 'atomically' and 'atomically-end'. */
  atomically(fn: () => void) {
    this.rec('atomically', []);
    fn();
    this.rec('atomically-end', []);
  }
  setTempo(v: number) { this.rec('setTempo', [v]); }
  setShuffle(v: number) { this.rec('setShuffle', [v]); }
  setPattern(track: TrackId, index: number, pattern: unknown) { this.rec('setPattern', [track, index, pattern]); }
  selectPattern(track: TrackId, index: number) { this.rec('selectPattern', [track, index]); }
  setMode(mode: PlayMode) { this.rec('setMode', [mode]); }
  setArrangement(a: unknown) { this.rec('setArrangement', [a]); }
  setAutomation(e: unknown) { this.rec('setAutomation', [e]); }
  play(fromBar?: number) { this.rec('play', fromBar === undefined ? [] : [fromBar]); }
  stop() { this.rec('stop', []); }
  triggerDrum(d: string, v: number, a: boolean, pitch = 0) { this.rec('triggerDrum', pitch ? [d, v, a, pitch] : [d, v, a]); }
  auditionBass(d: string, n: number, a: boolean) { this.rec('auditionBass', [d, n, a]); }
  auditionChord(n: number, c: number, a: boolean) { this.rec('auditionChord', [n, c, a]); }
  onPosition(cb: (p: EnginePosition) => void) {
    this.posCbs.add(cb);
    return () => this.posCbs.delete(cb);
  }
  onMeter(cb: (m: MeterLevels) => void) {
    this.meterCbs.add(cb);
    return () => this.meterCbs.delete(cb);
  }
  onQueuedParam(cb: (id: ParamId, v: number) => void) {
    this.queuedCbs.add(cb);
    return () => this.queuedCbs.delete(cb);
  }
  async renderWav(song: Song, options: RenderOptions) {
    this.rec('renderWav', [song, options]);
    for (const f of this.renderProgress) {
      await Promise.resolve();
      options.onProgress?.(f);
    }
    if (this.renderError) throw this.renderError;
    return new Blob(['RIFF']);
  }
  dispose() { this.rec('dispose', []); }

  get listenerCount() {
    return this.posCbs.size + this.meterCbs.size + this.queuedCbs.size;
  }

  emitPosition(step: number, opts: { playing?: boolean; mode?: PlayMode; tempo?: number; trimmed?: number; active?: Partial<Record<TrackId, number>> } = {}) {
    const active = {} as Record<TrackId, number>;
    for (const t of TRACK_IDS) active[t] = opts.active?.[t] ?? 0;
    const pos: EnginePosition = { playing: opts.playing ?? true, mode: opts.mode ?? 'pattern', step, bar: Math.floor(step / 16), tempo: opts.tempo ?? 120, trimmed: opts.trimmed ?? 0, active };
    for (const cb of this.posCbs) cb(pos);
  }
  emitMeter(m: MeterLevels) {
    for (const cb of this.meterCbs) cb(m);
  }
  /** The engine reports that a queued param change has been applied. */
  emitQueuedParam(id: ParamId, v: number) {
    for (const cb of this.queuedCbs) cb(id, v);
  }
}

export class MemoryStorage {
  data = new Map<string, string>();
  writes = 0;
  failWrites = false;
  failReads = false;
  getItem(k: string) {
    if (this.failReads) throw new Error('denied');
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    if (this.failWrites) throw new Error('QuotaExceededError');
    this.writes++;
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}
