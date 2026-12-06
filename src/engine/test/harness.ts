/** Shared helpers for engine tests. */
import { SynthCore } from '../core/SynthCore';
import { createEmptySong } from '../../model/factory';
import { PARAM_IDS } from '../../model/params';
import type { BassPattern, ChordPattern, DrumPattern, PcfPattern, Song } from '../../model/types';
import { makeFakeDsp, type FakeRig } from './fakes';

export interface Pos {
  frame: number;
  playing: boolean;
  mode: number;
  step: number;
  tempo: number;
  trimmed: number;
  active: number[];
}

export interface Setup {
  core: SynthCore;
  rig: FakeRig;
  positions: Pos[];
  /** Queued param changes the core reported as applied: [param id, value]. */
  applied: [string, number][];
}

export function setup(song: Song = createEmptySong(), sampleRate = 48000): Setup {
  const rig = makeFakeDsp();
  const core = new SynthCore(sampleRate, rig.factory);
  rig.log.clock = () => core.now;
  core.loadSong(song);
  core.settle();
  rig.log.clear();
  return { core, rig, positions: [], applied: [] };
}

/** Render `frames` in calls of `chunk`, collecting positions. Returns the audio. */
export function render(s: Setup, frames: number, chunk = 128): { L: Float32Array; R: Float32Array } {
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  let done = 0;
  while (done < frames) {
    const n = Math.min(chunk, frames - done);
    s.core.process(L.subarray(done, done + n), R.subarray(done, done + n), n);
    drain(s);
    done += n;
  }
  return { L, R };
}

export function drain(s: Setup): void {
  const a = s.core.applied;
  for (let k = 0; k < a.count; k++) s.applied.push([PARAM_IDS[a.param[k]], a.value[k]]);
  a.count = 0;
  for (let p = s.core.positions.shift(); p; p = s.core.positions.shift()) {
    s.positions.push({ frame: p.frame, playing: p.playing, mode: p.mode, step: p.step, tempo: p.tempo, trimmed: p.trimmed, active: Array.from(p.active) });
  }
}

/** A song at the given tempo (silent patterns). */
export function song(tempo = 120): Song {
  const s = createEmptySong();
  s.tempo = tempo;
  return s;
}

export function drum(s: Song, kit: 'drumA' | 'drumB', pattern: number, voice: number, steps: number[], hit: 1 | 2 = 1): DrumPattern {
  const p = s.patterns[kit][pattern];
  for (const st of steps) p.rows[voice][st] = hit;
  return p;
}

export function bass(
  s: Song,
  dev: 'bass1' | 'bass2',
  pattern: number,
  steps: Record<number, { note?: number; oct?: -1 | 0 | 1; accent?: boolean; slide?: boolean }>,
  length = 16,
): BassPattern {
  const p = s.patterns[dev][pattern];
  p.length = length;
  for (const [k, v] of Object.entries(steps)) {
    const st = p.steps[Number(k)];
    st.gate = true;
    st.note = v.note ?? 0;
    st.oct = v.oct ?? 0;
    st.accent = v.accent ?? false;
    st.slide = v.slide ?? false;
  }
  return p;
}

/** Chords on the given steps of a chord pattern; `chord` is an index into CHORD_TYPES (default 0, major). */
export function chord(
  s: Song,
  pattern: number,
  steps: Record<number, { note?: number; oct?: -1 | 0 | 1; chord?: number; accent?: boolean; tie?: boolean }>,
  length = 16,
): ChordPattern {
  const p = s.patterns.chord[pattern];
  p.length = length;
  for (const [k, v] of Object.entries(steps)) {
    const st = p.steps[Number(k)];
    st.gate = true;
    st.note = v.note ?? 0;
    st.oct = v.oct ?? 0;
    st.chord = v.chord ?? 0;
    st.accent = v.accent ?? false;
    st.tie = v.tie ?? false;
  }
  return p;
}

export function pcf(s: Song, pattern: number, steps: number[]): PcfPattern {
  const p = s.patterns.pcf[pattern];
  for (const st of steps) p.steps[st] = true;
  return p;
}

/** Frames of a unit's calls. */
export function frames(s: Setup, unit: string, call: string): number[] {
  return s.rig.log.find(unit, call).map((c) => c.frame);
}

export function expectedStepFrame(k: number, stepSamples: number, offset = 0): number {
  return Math.ceil(k * stepSamples + offset - 1e-6) + 0;
}
