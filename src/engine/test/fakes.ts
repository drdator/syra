/**
 * Fake DSP units for engine tests. They implement the src/dsp/types.ts interfaces, record every
 * call with the exact frame at which it happened (read from the core's `now`), and write simple
 * recognisable signals:
 *   - FakeBass: outputs `value` (accent: 2 * value) while its gate is open, 0 otherwise
 *   - FakeChord: the same, and records the notes of every chord
 *   - FakeKit: outputs a constant `dc`, plus an impulse (1, accent 2) on the frame of a trigger
 *   - FakeDistortion: multiplies by `gain` (default 2)
 *   - FakePatternFilter: multiplies by `gain` (default 0.5)
 *   - FakeCompressor: multiplies by `gain` (default 0.25), mono and stereo
 *   - FakeDelay: adds send * wetL / send * wetR to the outputs (default 0: inert)
 *   - FakeLimiter: identity
 * All are memoryless per range (or only change state at trigger frames), so they are as
 * chunking-invariant as the contract requires of the real units.
 */
import type {
  BassVoiceDsp,
  ChordSynthDsp,
  CompressorDsp,
  DelayDsp,
  DistortionDsp,
  DrumKitDsp,
  DspFactory,
  LimiterDsp,
  PatternFilterDsp,
  ReverbDsp,
} from '../../dsp/types';
import { KIT_A_VOICES, KIT_B_VOICES } from '../../model/ids';

export interface CallRecord {
  frame: number;
  unit: string;
  call: string;
  args: unknown[];
}

export class Recorder {
  calls: CallRecord[] = [];
  clock: () => number = () => -1;
  enabled = true;
  rec(unit: string, call: string, ...args: unknown[]): void {
    if (this.enabled) this.calls.push({ frame: this.clock(), unit, call, args });
  }
  find(unit: string, call?: string): CallRecord[] {
    return this.calls.filter((c) => c.unit === unit && (call === undefined || c.call === call));
  }
  clear(): void {
    this.calls = [];
  }
}

export class FakeBass implements BassVoiceDsp {
  gate = false;
  accent = false;
  note = -1;
  value = 0;
  constructor(
    readonly name: string,
    readonly log: Recorder,
  ) {}
  setParam(name: string, value: number): void {
    this.log.rec(this.name, 'setParam', name, value);
  }
  noteOn(note: number, accent: boolean, slide: boolean): void {
    this.gate = true;
    this.note = note;
    this.accent = accent;
    this.log.rec(this.name, 'noteOn', note, accent, slide);
  }
  noteOff(): void {
    this.gate = false;
    this.log.rec(this.name, 'noteOff');
  }
  process(out: Float32Array, from: number, to: number): void {
    const v = this.gate ? (this.accent ? 2 : 1) * this.value : 0;
    out.fill(v, from, to);
  }
  reset(): void {
    this.log.rec(this.name, 'reset');
  }
}

export class FakeChord implements ChordSynthDsp {
  gate = false;
  accent = false;
  notes: number[] = [];
  value = 0;
  constructor(readonly log: Recorder) {}
  setParam(name: string, value: number): void {
    this.log.rec('chord', 'setParam', name, value);
  }
  noteOn(notes: ArrayLike<number>, count: number, accent: boolean, legato: boolean): void {
    this.gate = true;
    this.accent = accent;
    this.notes = Array.from({ length: count }, (_, i) => notes[i]);
    this.log.rec('chord', 'noteOn', this.notes, accent, legato);
  }
  noteOff(): void {
    this.gate = false;
    this.log.rec('chord', 'noteOff');
  }
  process(out: Float32Array, from: number, to: number): void {
    const v = this.gate ? (this.accent ? 2 : 1) * this.value : 0;
    out.fill(v, from, to);
  }
  reset(): void {
    this.log.rec('chord', 'reset');
  }
}

export class FakeKit implements DrumKitDsp {
  dc = 0;
  impulses = true;
  private pending = 0;
  constructor(
    readonly name: string,
    readonly voices: readonly string[],
    readonly log: Recorder,
  ) {}
  setVoiceParam(voice: string, name: string, value: number): void {
    this.log.rec(this.name, 'setVoiceParam', voice, name, value);
  }
  setAccent(value: number): void {
    this.log.rec(this.name, 'setAccent', value);
  }
  trigger(voiceIndex: number, accent: boolean): void {
    if (this.impulses) this.pending += accent ? 2 : 1;
    this.log.rec(this.name, 'trigger', voiceIndex, accent);
  }
  process(out: Float32Array, from: number, to: number): void {
    out.fill(this.dc, from, to);
    if (from < to && this.pending !== 0) {
      out[from] += this.pending;
      this.pending = 0;
    }
  }
  reset(): void {
    this.log.rec(this.name, 'reset');
  }
}

export class FakeDistortion implements DistortionDsp {
  gain = 2;
  constructor(
    readonly name: string,
    readonly log: Recorder,
  ) {}
  setParam(name: string, value: number): void {
    this.log.rec(this.name, 'setParam', name, value);
  }
  process(buf: Float32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) buf[i] *= this.gain;
  }
  reset(): void {
    this.log.rec(this.name, 'reset');
  }
}

export class FakePatternFilter implements PatternFilterDsp {
  gain = 0.5;
  constructor(readonly log: Recorder) {}
  setParam(name: string, value: number): void {
    this.log.rec('pcf', 'setParam', name, value);
  }
  trigger(): void {
    this.log.rec('pcf', 'trigger');
  }
  process(buf: Float32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) buf[i] *= this.gain;
  }
  reset(): void {
    this.log.rec('pcf', 'reset');
  }
}

export class FakeCompressor implements CompressorDsp {
  gain = 0.25;
  monoCalls = 0;
  stereoCalls = 0;
  constructor(readonly log: Recorder) {}
  setParam(name: string, value: number): void {
    this.log.rec('comp', 'setParam', name, value);
  }
  process(buf: Float32Array, from: number, to: number): void {
    this.monoCalls++;
    for (let i = from; i < to; i++) buf[i] *= this.gain;
  }
  processStereo(l: Float32Array, r: Float32Array, from: number, to: number): void {
    this.stereoCalls++;
    for (let i = from; i < to; i++) {
      l[i] *= this.gain;
      r[i] *= this.gain;
    }
  }
  reset(): void {
    this.log.rec('comp', 'reset');
  }
}

/** Adds send * wetL / send * wetR to the outputs (default 0: inert), like FakeDelay. */
export class FakeReverb implements ReverbDsp {
  wetL = 0;
  wetR = 0;
  constructor(readonly log: Recorder) {}
  setParam(name: string, value: number): void {
    this.log.rec('reverb', 'setParam', name, value);
  }
  process(send: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) {
      outL[i] += send[i] * this.wetL;
      outR[i] += send[i] * this.wetR;
    }
  }
  reset(): void {
    this.log.rec('reverb', 'reset');
  }
}

export class FakeDelay implements DelayDsp {
  wetL = 0;
  wetR = 0;
  time = -1;
  constructor(readonly log: Recorder) {}
  setParam(name: string, value: number): void {
    this.log.rec('delay', 'setParam', name, value);
  }
  setTime(seconds: number): void {
    this.time = seconds;
    this.log.rec('delay', 'setTime', seconds);
  }
  process(send: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) {
      outL[i] += send[i] * this.wetL;
      outR[i] += send[i] * this.wetR;
    }
  }
  reset(): void {
    this.log.rec('delay', 'reset');
  }
}

export class FakeLimiter implements LimiterDsp {
  constructor(readonly log: Recorder) {}
  processStereo(_l: Float32Array, _r: Float32Array, _from: number, _to: number): void {}
  reset(): void {
    this.log.rec('limiter', 'reset');
  }
}

export interface FakeRig {
  factory: DspFactory;
  log: Recorder;
  bass: FakeBass[];
  chord: FakeChord[];
  kits: FakeKit[];
  dist: FakeDistortion[];
  delay: FakeDelay[];
  reverb: FakeReverb[];
  comp: FakeCompressor[];
  pcf: FakePatternFilter[];
  limiter: FakeLimiter[];
}

/** A factory whose units are collected in creation order (the core creates bass1, bass2, ...). */
export function makeFakeDsp(): FakeRig {
  const log = new Recorder();
  const rig: FakeRig = {
    log,
    bass: [],
    chord: [],
    kits: [],
    dist: [],
    delay: [],
    reverb: [],
    comp: [],
    pcf: [],
    limiter: [],
    factory: {
      bass: () => {
        const u = new FakeBass(`bass${rig.bass.length + 1}`, log);
        rig.bass.push(u);
        return u;
      },
      chord: () => {
        const u = new FakeChord(log);
        rig.chord.push(u);
        return u;
      },
      kitA: () => {
        const u = new FakeKit('drumA', KIT_A_VOICES, log);
        rig.kits.push(u);
        return u;
      },
      kitB: () => {
        const u = new FakeKit('drumB', KIT_B_VOICES, log);
        rig.kits.push(u);
        return u;
      },
      distortion: () => {
        const u = new FakeDistortion(`dist${rig.dist.length}`, log);
        rig.dist.push(u);
        return u;
      },
      reverb: () => {
        const u = new FakeReverb(log);
        rig.reverb.push(u);
        return u;
      },
      delay: () => {
        const u = new FakeDelay(log);
        rig.delay.push(u);
        return u;
      },
      compressor: () => {
        const u = new FakeCompressor(log);
        rig.comp.push(u);
        return u;
      },
      patternFilter: () => {
        const u = new FakePatternFilter(log);
        rig.pcf.push(u);
        return u;
      },
      limiter: () => {
        const u = new FakeLimiter(log);
        rig.limiter.push(u);
        return u;
      },
    },
  };
  return rig;
}
