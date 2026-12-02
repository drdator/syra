/** A scriptable Engine for store tests: records every call and lets the test emit callbacks. */
import type { Engine, EnginePosition, MeterLevels, RenderOptions } from '../engine/types';
import { TRACK_IDS, type TrackId } from '../model/ids';
import type { PlayMode, Song } from '../model/types';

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
  setParam(id: string, v: number) { this.rec('setParam', [id, v]); }
  setTempo(v: number) { this.rec('setTempo', [v]); }
  setShuffle(v: number) { this.rec('setShuffle', [v]); }
  setPattern(track: TrackId, index: number, pattern: unknown) { this.rec('setPattern', [track, index, pattern]); }
  selectPattern(track: TrackId, index: number) { this.rec('selectPattern', [track, index]); }
  setMode(mode: PlayMode) { this.rec('setMode', [mode]); }
  setArrangement(a: unknown) { this.rec('setArrangement', [a]); }
  setAutomation(e: unknown) { this.rec('setAutomation', [e]); }
  play(fromBar?: number) { this.rec('play', fromBar === undefined ? [] : [fromBar]); }
  stop() { this.rec('stop', []); }
  triggerDrum(d: string, v: number, a: boolean) { this.rec('triggerDrum', [d, v, a]); }
  auditionBass(d: string, n: number, a: boolean) { this.rec('auditionBass', [d, n, a]); }
  onPosition(cb: (p: EnginePosition) => void) {
    this.posCbs.add(cb);
    return () => this.posCbs.delete(cb);
  }
  onMeter(cb: (m: MeterLevels) => void) {
    this.meterCbs.add(cb);
    return () => this.meterCbs.delete(cb);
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
    return this.posCbs.size + this.meterCbs.size;
  }

  emitPosition(step: number, opts: { playing?: boolean; mode?: PlayMode; active?: Partial<Record<TrackId, number>> } = {}) {
    const active = {} as Record<TrackId, number>;
    for (const t of TRACK_IDS) active[t] = opts.active?.[t] ?? 0;
    const pos: EnginePosition = { playing: opts.playing ?? true, mode: opts.mode ?? 'pattern', step, bar: Math.floor(step / 16), active };
    for (const cb of this.posCbs) cb(pos);
  }
  emitMeter(m: MeterLevels) {
    for (const cb of this.meterCbs) cb(m);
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
