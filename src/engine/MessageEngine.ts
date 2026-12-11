/**
 * The main-thread half every engine shares: it turns Engine calls into protocol messages
 * (protocol.ts), turns the engine's reports back into callbacks, and lets the audio rest when
 * nothing sounds (idle.ts). Where the messages go is up to the subclass: an AudioWorklet
 * (WorkletEngine) or the native engine of the iOS app (NativeEngine). All timing lives there.
 *
 * Data sent to the engine is copied field by field into fresh plain objects first. The store
 * keeps the song in a SolidJS store, whose proxies can neither be structured-cloned nor trusted
 * to stay as they were; copying also means later mutations on the main thread can never race
 * with what was sent.
 */
import { DEVICE_IDS, DRUM_IDS, BASS_IDS, PAD_COUNT, TRACK_IDS, type BassId, type DrumId, type TrackId } from '../model/ids';
import { pcmToBase64, sampleBank, type SampleRef } from '../model/samples';
import { PARAM_IDS, isParamId, paramIndex, type ParamId } from '../model/params';
import type { AnyPattern, Arrangement, AutomationEvent, PlayMode, Song, TempoPoint } from '../model/types';
import { IdleWatch } from './idle';
import type { EngineSong, FromWorklet, PadSample, ToWorklet } from './protocol';
import type { Engine, EnginePosition, MeterLevels, RenderOptions } from './types';

/** Messages that make a sound, and so wake resting audio. Others (knobs, patterns) only change
 *  state, which the engine takes in when it runs again. */
const WAKES = new Set<ToWorklet['t']>(['play', 'drum', 'bass', 'chord']);

export abstract class MessageEngine implements Engine {
  /** Stopped and silent for a while: the audio is suspended until the next sound (idle.ts). */
  private resting = false;
  private readonly idle = new IdleWatch();
  private readonly positionListeners = new Set<(pos: EnginePosition) => void>();
  private readonly meterListeners = new Set<(levels: MeterLevels) => void>();
  private readonly queuedListeners = new Set<(id: ParamId, value: number) => void>();

  abstract start(): Promise<void>;
  abstract get running(): boolean;
  abstract renderWav(song: Song, options: RenderOptions): Promise<Blob>;

  /** Deliver one message to the engine. Only called while running. */
  protected abstract send(msg: ToWorklet): void;
  /**
   * Stop the audio output: nothing is playing and every tail has died away. Returns null if
   * that is not possible right now; if the promise rejects, the audio is taken to be running still.
   */
  protected abstract suspend(): Promise<void> | null;
  /** Start the audio output again, for a sound. Called in the same task as the click or key
   *  that asked for it, so a browser that wants a user gesture for it gets one. */
  protected abstract resume(): void;

  /** The audio runs (again): whatever was known about resting is void. */
  protected awake(): void {
    this.resting = false;
    this.idle.reset();
  }

  /** The audio does not run, though nothing here put it to rest: the next sound has to wake it. */
  protected asleep(): void {
    this.resting = true;
  }

  /** One report from the engine. */
  protected receive(m: FromWorklet): void {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'pos') {
      this.idle.setPlaying(m.playing);
      const active = {} as Record<TrackId, number>;
      for (let i = 0; i < TRACK_IDS.length; i++) active[TRACK_IDS[i]] = m.a[i] ?? -1;
      const pos: EnginePosition = { playing: m.playing, mode: m.mode, step: m.step, bar: Math.floor(m.step / 16), tempo: m.bpm, trimmed: m.trimmed ?? 0, active };
      for (const cb of this.positionListeners) cb(pos);
    } else if (m.t === 'meter') {
      if (this.idle.report([...m.d, ...m.m])) this.rest();
      const devices = {} as MeterLevels['devices'];
      for (let i = 0; i < DEVICE_IDS.length; i++) devices[DEVICE_IDS[i]] = m.d[i] ?? 0;
      const levels: MeterLevels = { devices, master: [m.m[0] ?? 0, m.m[1] ?? 0] };
      if (Array.isArray(m.pads)) levels.pads = m.pads.slice(0, PAD_COUNT);
      for (const cb of this.meterListeners) cb(levels);
    } else if (m.t === 'pq') {
      const id = PARAM_IDS[m.i];
      if (id !== undefined) for (const cb of this.queuedListeners) cb(id, m.v);
    } else if (m.t === 'error') {
      console.error('[engine]', m.message);
    }
  }

  /** Messages collected by atomically(), or null. */
  private pending: ToWorklet[] | null = null;

  private post(msg: ToWorklet): void {
    if (!this.running) return;
    if (this.pending) {
      this.pending.push(msg);
      return;
    }
    const all = msg.t === 'batch' ? msg.ms : [msg];
    if (this.resting && all.some((m) => WAKES.has(m.t))) {
      this.awake();
      this.resume();
    }
    if (all.some((m) => m.t === 'play')) this.idle.setPlaying(true);
    this.send(msg);
  }

  atomically(fn: () => void): void {
    if (this.pending) {
      fn();
      return;
    }
    const list: ToWorklet[] = [];
    this.pending = list;
    try {
      fn();
    } finally {
      this.pending = null;
    }
    if (list.length === 1) this.post(list[0]);
    else if (list.length > 1) this.post({ t: 'batch', ms: list });
  }

  private rest(): void {
    if (this.resting) return;
    const done = this.suspend();
    if (!done) return;
    this.resting = true;
    void done.catch(() => {
      this.resting = false;
    });
  }

  /**
   * The recording each pad of the engine has, by id: what it was last given. A recording it has
   * is named when the song is loaded again, not sent again.
   */
  private readonly padHas: (string | null)[] = new Array<string | null>(PAD_COUNT).fill(null);

  loadSong(song: Song): void {
    if (!this.running) return;
    this.post({ t: 'load', song: plainSong(song, this.padHas) });
  }

  setSample(pad: number, sample: SampleRef | null): void {
    if (!this.running || !Number.isInteger(pad) || pad < 0 || pad >= PAD_COUNT) return;
    this.post({ t: 'sample', pad, sample: padSample(sample, this.padHas, pad) });
  }

  setParam(id: ParamId, value: number): void {
    if (!this.running || !isParamId(id)) return;
    this.post({ t: 'p', i: paramIndex(id), v: +value });
  }

  queueParam(id: ParamId, value: number): void {
    if (!this.running || !isParamId(id)) return;
    this.post({ t: 'pq', i: paramIndex(id), v: +value });
  }

  latchParam(id: ParamId, value: number): void {
    if (!this.running || !isParamId(id)) return;
    this.post({ t: 'pl', i: paramIndex(id), v: +value });
  }

  releaseLatches(): void {
    this.post({ t: 'unlatch' });
  }

  setLive(on: boolean): void {
    this.post({ t: 'live', on: on === true });
  }

  setHold(on: boolean): void {
    this.post({ t: 'hold', on: on === true });
  }

  setAdvance(on: boolean): void {
    this.post({ t: 'adv', on: on === true });
  }

  skipSection(): void {
    this.post({ t: 'skip' });
  }

  locate(bar: number): void {
    if (Number.isFinite(bar)) this.post({ t: 'loc', bar });
  }

  shiftBack(bars: number): void {
    if (Number.isInteger(bars) && bars > 0) this.post({ t: 'shift', bars });
  }

  setTempoMap(points: TempoPoint[]): void {
    this.post({ t: 'tm', p: Array.from(points ?? [], (p) => ({ t: p.t, bpm: p.bpm })) });
  }

  latchTempo(bpm: number): void {
    this.post({ t: 'lt', v: bpm });
  }

  setTempo(bpm: number): void {
    this.post({ t: 'tempo', v: +bpm });
  }

  setShuffle(amount: number): void {
    this.post({ t: 'shuffle', v: +amount });
  }

  setPattern(track: TrackId, index: number, pattern: AnyPattern): void {
    if (!this.running) return;
    const t = TRACK_IDS.indexOf(track);
    if (t < 0) return;
    this.post({ t: 'pat', track: t, index, pattern: plainPattern(pattern) });
  }

  selectPattern(track: TrackId, index: number): void {
    const t = TRACK_IDS.indexOf(track);
    if (t < 0) return;
    this.post({ t: 'sel', track: t, index });
  }

  setMode(mode: PlayMode): void {
    this.post({ t: 'mode', mode });
  }

  setArrangement(arrangement: Arrangement): void {
    if (!this.running) return;
    this.post({ t: 'arr', arrangement: plainArrangement(arrangement) });
  }

  setAutomation(events: AutomationEvent[]): void {
    if (!this.running) return;
    this.post({ t: 'auto', events: plainAutomation(events) });
  }

  play(fromBar = 0): void {
    this.post({ t: 'play', bar: fromBar });
  }

  stop(): void {
    this.post({ t: 'stop' });
  }

  triggerDrum(device: DrumId, voiceIndex: number, accent: boolean, pitch = 0): void {
    const d = DRUM_IDS.indexOf(device);
    if (d < 0) return;
    this.post(pitch ? { t: 'drum', device: d, voice: voiceIndex, accent: !!accent, pitch } : { t: 'drum', device: d, voice: voiceIndex, accent: !!accent });
  }

  auditionBass(device: BassId, midiNote: number, accent: boolean): void {
    const d = BASS_IDS.indexOf(device);
    if (d < 0) return;
    this.post({ t: 'bass', device: d, note: midiNote, accent: !!accent });
  }

  auditionChord(midiRoot: number, chordType: number, accent: boolean): void {
    this.post({ t: 'chord', note: midiRoot, type: chordType, accent: !!accent });
  }

  onPosition(cb: (pos: EnginePosition) => void): () => void {
    this.positionListeners.add(cb);
    return () => this.positionListeners.delete(cb);
  }

  onMeter(cb: (levels: MeterLevels) => void): () => void {
    this.meterListeners.add(cb);
    return () => this.meterListeners.delete(cb);
  }

  onQueuedParam(cb: (id: ParamId, value: number) => void): () => void {
    this.queuedListeners.add(cb);
    return () => this.queuedListeners.delete(cb);
  }

  dispose(): void {
    this.positionListeners.clear();
    this.meterListeners.clear();
    this.queuedListeners.clear();
  }
}

// ---------------------------------------------------------------------------------------------
// Plain copies (strip store proxies; only the fields the engine reads)
// ---------------------------------------------------------------------------------------------

function plainPattern(p: AnyPattern): AnyPattern {
  const src = p as unknown as Record<string, unknown>;
  if (Array.isArray(src.rows)) {
    const table = (x: unknown) => (x as unknown[][]).map((r) => Array.from(r ?? []));
    const out: Record<string, unknown> = { length: src.length as number, rows: table(src.rows) };
    // Rolls, chances and pitches of the hits: there only when the pattern has any.
    for (const key of ['rolls', 'chance', 'pitch']) if (Array.isArray(src[key])) out[key] = table(src[key]);
    return out as unknown as AnyPattern;
  }
  const steps = (Array.isArray(src.steps) ? src.steps : []) as unknown[];
  return {
    length: src.length as number,
    steps: steps.map((s) => {
      if (s === null || typeof s !== 'object') return s; // pcf steps are booleans
      const b = s as Record<string, unknown>;
      if ('chord' in b) return { note: b.note, oct: b.oct, chord: b.chord, gate: b.gate, accent: b.accent, tie: b.tie };
      return { note: b.note, oct: b.oct, gate: b.gate, accent: b.accent, slide: b.slide };
    }),
  } as AnyPattern;
}

function plainArrangement(a: Arrangement): Arrangement {
  const tracks = {} as Record<TrackId, number[]>;
  for (const t of TRACK_IDS) tracks[t] = Array.from(a.tracks?.[t] ?? []);
  return {
    length: a.length,
    tracks,
    loop: { enabled: a.loop?.enabled, start: a.loop?.start, end: a.loop?.end },
    sections: Array.from(a.sections ?? [], (s) => ({ start: s.start, mode: s.mode, name: s.name })),
  };
}

function plainAutomation(events: AutomationEvent[]): AutomationEvent[] {
  return Array.from(events ?? [], (e) => ({ t: e.t, p: e.p, v: e.v }));
}

/**
 * What the engine is told of the recording on a pad: its audio, from sampleBank, unless `has`
 * says the engine has it already (has[pad] is its id). `has` is brought up to date.
 */
function padSample(ref: SampleRef | null | undefined, has: (string | null)[] | undefined, pad: number): PadSample | null {
  const data = ref ? sampleBank.get(ref.id) : undefined;
  if (!ref || !data) {
    if (has) has[pad] = null;
    return null;
  }
  // How the pad plays it, as the song says (the ref is in its one form: what is left out is plain).
  const { id: _id, name: _name, rate: _rate, frames: _frames, ...play } = ref;
  if (has && has[pad] === ref.id) return { id: ref.id, rate: data.rate, ...play };
  if (has) has[pad] = ref.id;
  return { id: ref.id, rate: data.rate, data: pcmToBase64(data.pcm), ...play };
}

/**
 * A plain copy of a song: no store proxies, only what the engine reads, and with the audio of
 * its samples (see padSample; without `has`, all of it: what a fresh engine needs).
 */
export function plainSong(song: Song, has?: (string | null)[]): EngineSong {
  const params = {} as Record<ParamId, number>;
  for (const id of PARAM_IDS) params[id] = song.params?.[id];
  const patterns = {} as Song['patterns'];
  for (const t of TRACK_IDS) {
    (patterns as Record<TrackId, AnyPattern[]>)[t] = Array.from((song.patterns?.[t] ?? []) as AnyPattern[], plainPattern);
  }
  const selected = {} as Record<TrackId, number>;
  for (const t of TRACK_IDS) selected[t] = song.selected?.[t];
  const out: EngineSong = {
    version: song.version,
    name: String(song.name ?? ''),
    tempo: song.tempo,
    shuffle: song.shuffle,
    params,
    patterns,
    selected,
    arrangement: plainArrangement(song.arrangement),
    automation: plainAutomation(song.automation),
    tempoMap: Array.from(song.tempoMap ?? [], (p) => ({ t: p.t, bpm: p.bpm })),
  };
  const samples = Array.from({ length: PAD_COUNT }, (_, pad) => padSample(song.samples?.[pad], has, pad));
  if (samples.some((s) => s !== null)) out.samples = samples;
  return out;
}
