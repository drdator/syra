/** Test helpers for the chord synth: a synth with known knobs, and a render that plays events. */
import type { ChordSynthParam } from '../../model/ids';
import { peak } from '../bass/testing';
import { ChordSynth } from './ChordSynth';

export const FS = 48000;
export const ms = (t: number, fs = FS) => Math.round((t / 1000) * fs);

export type Params = Partial<Record<ChordSynthParam, number>>;

/** A synth with the registry defaults, then `p`. */
export function synth(p: Params = {}, fs = FS): ChordSynth {
  const s = new ChordSynth(fs);
  const all: Params = { ratio: 1, fm: 0.35, decay: 0.45, attack: 0.1, release: 0.45, detune: 0.3, accent: 0.6, ...p };
  for (const [k, v] of Object.entries(all)) s.setParam(k as ChordSynthParam, v as number);
  return s;
}

export interface Ev {
  at: number;
  on?: number[];
  accent?: boolean;
  legato?: boolean;
  off?: boolean;
  set?: [ChordSynthParam, number];
}

export function render(s: ChordSynth, length: number, events: Ev[] = [], chunk = 128): Float32Array {
  const out = new Float32Array(length);
  const sorted = [...events].sort((a, b) => a.at - b.at);
  let ev = 0;
  let pos = 0;
  while (pos < length) {
    while (ev < sorted.length && sorted[ev].at <= pos) {
      const e = sorted[ev++];
      if (e.set) s.setParam(e.set[0], e.set[1]);
      if (e.on) s.noteOn(e.on, e.on.length, e.accent ?? false, e.legato ?? false);
      if (e.off) s.noteOff();
    }
    let end = Math.min(length, pos + chunk);
    if (ev < sorted.length && sorted[ev].at < end) end = sorted[ev].at;
    s.process(out, pos, end);
    pos = end;
  }
  return out;
}

/** Peak level of each window of `win` samples: the loudness contour of a steady tone. */
export function contour(x: Float32Array, win: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + win <= x.length; i += win) out.push(peak(x, i, i + win));
  return out;
}

export const AM7 = [57, 60, 64, 67];
