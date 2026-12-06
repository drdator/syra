/**
 * AudioWorkletProcessor wrapping a SynthCore. Loaded by WorkletEngine through Vite's
 * `?worker&url` import, which bundles this file and its imports into one JS module.
 *
 * Never throws out of process() or the message handler: a bad message is reported back as an
 * 'error' message and otherwise ignored; if rendering throws, the block is silenced.
 */
import { DEVICE_IDS } from '../model/ids';
import { SynthCore } from './core/SynthCore';
import { PROCESSOR_NAME, type FromWorklet, type ToWorklet } from './protocol';

const DEVICES = DEVICE_IDS.length;

// AudioWorkletGlobalScope members (not in the DOM lib).
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

class SyraProcessor extends AudioWorkletProcessor {
  private readonly core = new SynthCore(sampleRate);
  private scratchR = new Float32Array(128);
  private errors = 0;

  constructor(options?: unknown) {
    super(options);
    this.port.onmessage = (e: MessageEvent) => {
      try {
        this.handle(e.data as ToWorklet);
      } catch (err) {
        this.reportError('message', err);
      }
      this.drain();
    };
  }

  private handle(m: ToWorklet): void {
    if (!m || typeof m !== 'object') return;
    const core = this.core;
    switch (m.t) {
      case 'p':
        core.setParam(m.i, m.v);
        break;
      case 'pq':
        core.queueParam(m.i, m.v);
        break;
      case 'pl':
        core.latchParam(m.i, m.v);
        break;
      case 'unlatch':
        core.releaseLatches();
        break;
      case 'live':
        core.setLive(m.on);
        break;
      case 'hold':
        core.setHold(m.on);
        break;
      case 'adv':
        core.setAdvance(m.on);
        break;
      case 'skip':
        core.skipSection();
        break;
      case 'shift':
        core.shiftBack(m.bars);
        break;
      case 'tm':
        core.setTempoMap(m.p);
        break;
      case 'lt':
        core.latchTempo(m.v);
        break;
      case 'batch':
        for (const x of m.ms) this.handle(x);
        break;
      case 'load':
        core.loadSong(m.song);
        break;
      case 'tempo':
        core.setTempo(m.v);
        break;
      case 'shuffle':
        core.setShuffle(m.v);
        break;
      case 'pat':
        core.setPattern(m.track, m.index, m.pattern);
        break;
      case 'sel':
        core.selectPattern(m.track, m.index);
        break;
      case 'mode':
        core.setMode(m.mode);
        break;
      case 'arr':
        core.setArrangement(m.arrangement);
        break;
      case 'auto':
        core.setAutomation(m.events);
        break;
      case 'play':
        core.play(m.bar);
        break;
      case 'stop':
        core.stop();
        break;
      case 'drum':
        core.triggerDrum(m.device, m.voice, m.accent);
        break;
      case 'bass':
        core.auditionBass(m.device, m.note, m.accent);
        break;
      case 'chord':
        core.auditionChord(m.note, m.type, m.accent);
        break;
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const L = out[0];
    let R = out[1];
    if (!R) {
      if (this.scratchR.length < L.length) this.scratchR = new Float32Array(L.length);
      R = this.scratchR;
    }
    try {
      this.core.process(L, R, L.length);
    } catch (err) {
      L.fill(0);
      R.fill(0);
      this.reportError('process', err);
    }
    this.drain();
    return true;
  }

  /** Post applied queued params, queued position records and a due meter report. */
  private drain(): void {
    try {
      const core = this.core;
      const applied = core.applied;
      for (let k = 0; k < applied.count; k++) {
        const msg: FromWorklet = { t: 'pq', i: applied.param[k], v: applied.value[k] };
        this.port.postMessage(msg);
      }
      applied.count = 0;
      for (let p = core.positions.shift(); p; p = core.positions.shift()) {
        const msg: FromWorklet = {
          t: 'pos',
          playing: p.playing,
          mode: p.mode === 1 ? 'song' : 'pattern',
          step: p.step,
          bpm: p.tempo,
          trimmed: p.trimmed,
          a: Array.from(p.active),
        };
        this.port.postMessage(msg);
      }
      const m = core.takeMeters();
      if (m) {
        // Device peaks in DEVICE_IDS order, then master left and right.
        const msg: FromWorklet = { t: 'meter', d: Array.from(m.subarray(0, DEVICES)), m: [m[DEVICES], m[DEVICES + 1]] };
        this.port.postMessage(msg);
      }
    } catch (err) {
      this.reportError('drain', err);
    }
  }

  private reportError(where: string, err: unknown): void {
    // Rate-limit: a persistent failure in process() would otherwise post 375 messages a second.
    this.errors++;
    if (this.errors > 20 && this.errors % 1000 !== 0) return;
    try {
      const msg: FromWorklet = { t: 'error', message: `${where}: ${err instanceof Error ? err.message : String(err)}` };
      this.port.postMessage(msg);
    } catch {
      // nothing left to do
    }
  }
}

registerProcessor(PROCESSOR_NAME, SyraProcessor);
