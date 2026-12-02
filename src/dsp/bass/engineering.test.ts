import { describe, expect, it } from 'vitest';
import { BASS_SYNTH_PARAMS, type BassSynthParam } from '../../model/ids';
import { Rng } from '../util';
import { BassVoice } from './BassVoice';
import {
  BUSY,
  centroid,
  maxStep,
  mean,
  patternEvents,
  peak,
  powerSpectrum,
  render,
  rms,
  setParams,
  type NoteEvent,
  type Step,
} from './testing';


function busyEvents(fs: number, bars: number, bpm = 130): NoteEvent[] {
  const steps: Step[] = [];
  for (let b = 0; b < bars; b++) steps.push(...BUSY);
  return patternEvents(steps, fs, bpm);
}

function busyRender(fs: number, chunk: number, params: Record<string, number> = {}): Float32Array {
  const v = new BassVoice(fs);
  setParams(v, params);
  const len = Math.round(fs * 0.11538 * 16 * 2) + fs / 2;
  return render(v, len, busyEvents(fs, 2), chunk);
}

describe('determinism', () => {
  it('arbitrary chunk sizes give bit-identical output', () => {
    const ref = busyRender(48000, 1 << 30);
    for (const chunk of [1, 7, 64, 128]) {
      const out = busyRender(48000, chunk);
      expect(out.length).toBe(ref.length);
      let same = true;
      for (let i = 0; i < out.length; i++) if (out[i] !== ref[i]) same = false;
      expect(same).toBe(true);
    }
  });

  it('two instances given the same calls are bit-identical', () => {
    const a = busyRender(44100, 128, { reso: 0.9, wave: 1 });
    const b = busyRender(44100, 128, { reso: 0.9, wave: 1 });
    expect(Buffer.compare(Buffer.from(a.buffer), Buffer.from(b.buffer))).toBe(0);
  });

  it('reset() returns to the just-constructed sound but keeps params', () => {
    const params = { cutoff: 0.7, reso: 0.85, decay: 0.2 };
    const v = new BassVoice(48000);
    setParams(v, params);
    render(v, 20000, busyEvents(48000, 1));
    v.reset();
    const after = render(v, 30000, busyEvents(48000, 1));
    const fresh = new BassVoice(48000);
    setParams(fresh, params);
    fresh.reset(); // skip the initial knob smoothing like reset() does
    const ref = render(fresh, 30000, busyEvents(48000, 1));
    expect(Buffer.compare(Buffer.from(after.buffer), Buffer.from(ref.buffer))).toBe(0);
  });

  it('process with from === to is a no-op', () => {
    const v = new BassVoice(48000);
    v.noteOn(36, false, false);
    const buf = new Float32Array(16).fill(7);
    v.process(buf, 5, 5);
    expect(Array.from(buf)).toEqual(new Array(16).fill(7));
  });
});

describe('robustness', () => {
  it('long random sweeps of every knob, including extremes, never produce NaN/Inf or exceed 1', () => {
    for (const fs of [44100, 96000]) {
      const v = new BassVoice(fs);
      const rng = new Rng(1234);
      const block = 64;
      const out = new Float32Array(block);
      const seconds = 20;
      let maxAbs = 0;
      let notes = 0;
      for (let b = 0; b < (seconds * fs) / block; b++) {
        // knobs: mix of smooth sweeps, random jumps and hard extremes
        if (b % 3 === 0) {
          const name = BASS_SYNTH_PARAMS[rng.nextU32() % BASS_SYNTH_PARAMS.length];
          const r = rng.next();
          v.setParam(name, r < 0.25 ? 0 : r < 0.5 ? 1 : rng.next());
        }
        if (b % 40 === 0) {
          const r = rng.next();
          if (r < 0.7) {
            v.noteOn(24 + (rng.nextU32() % 37), rng.next() < 0.4, rng.next() < 0.4);
            notes++;
          } else v.noteOff();
        }
        v.process(out, 0, block);
        for (let i = 0; i < block; i++) {
          if (!Number.isFinite(out[i])) throw new Error(`non-finite at block ${b}`);
          maxAbs = Math.max(maxAbs, Math.abs(out[i]));
        }
      }
      expect(notes).toBeGreaterThan(100);
      expect(maxAbs).toBeLessThanOrEqual(1);
    }
  });

  it('every corner of the knob space is bounded', () => {
    const corners = [0, 1];
    for (const cutoff of corners)
      for (const reso of corners)
        for (const envmod of corners)
          for (const accent of corners)
            for (const wave of corners)
              for (const tune of corners) {
                const out = busyRender(48000, 128, { cutoff, reso, envmod, accent, wave, tune, decay: 1 });
                for (let i = 0; i < out.length; i++) if (!Number.isFinite(out[i])) throw new Error('NaN');
                expect(peak(out)).toBeLessThanOrEqual(1);
              }
  });

  it('bad parameter values are clamped or ignored', () => {
    const v = new BassVoice(48000);
    v.setParam('cutoff', -5);
    v.setParam('reso', 99);
    v.setParam('envmod', NaN);
    v.setParam('tune', Infinity);
    v.setParam('nonsense' as BassSynthParam, 1);
    v.noteOn(NaN, false, false);
    v.noteOn(200, true, false);
    const out = render(v, 4800);
    for (let i = 0; i < out.length; i++) expect(Number.isFinite(out[i])).toBe(true);
  });

  it('has no DC offset', () => {
    const out = busyRender(48000, 128);
    expect(Math.abs(mean(out))).toBeLessThan(0.002);
    const held = render(new BassVoice(48000), 96000, [{ at: 0, type: 'on', note: 30, accent: true }]);
    expect(Math.abs(mean(held, 24000, 96000))).toBeLessThan(0.002);
  });
});

describe('smoothing', () => {
  /** Abrupt change vs. the same change spread over 60 ms: the abrupt one must not be spikier. */
  function zipper(name: BassSynthParam, from: number, to: number) {
    const fs = 48000;
    const run = (ramp: boolean) => {
      const v = new BassVoice(fs);
      setParams(v, { [name]: from });
      v.reset();
      const out = new Float32Array(fs / 2);
      v.noteOn(36, false, false);
      const at = fs / 5;
      v.process(out, 0, at);
      if (!ramp) v.setParam(name, to);
      for (let i = at; i < out.length; i += 16) {
        if (ramp) v.setParam(name, from + (to - from) * Math.min(1, (i - at) / (0.06 * fs)));
        v.process(out, i, Math.min(out.length, i + 16));
      }
      return maxStep(out, at - 10, at + fs / 10);
    };
    return { abrupt: run(false), ramped: run(true) };
  }

  for (const [name, a, b] of [
    ['cutoff', 0, 1],
    ['cutoff', 1, 0],
    ['reso', 0, 1],
    ['envmod', 0, 1],
    ['tune', 0, 1],
    ['wave', 0, 1],
    ['decay', 0, 1],
    ['accent', 0, 1],
  ] as const) {
    it(`${name} ${a} -> ${b} does not click`, () => {
      const { abrupt, ramped } = zipper(name, a, b);
      expect(abrupt).toBeLessThanOrEqual(ramped * 1.3 + 0.01);
    });
  }
});

describe('sample rates', () => {
  it('44.1, 48, 88.2 and 96 kHz sound the same (level and brightness)', () => {
    const results = [44100, 48000, 88200, 96000].map((fs) => {
      const v = new BassVoice(fs);
      const len = Math.round(fs * 2);
      const out = render(v, len, busyEvents(fs, 1, 120));
      // centroid over a few windows, with window length scaled to the rate
      const n = fs > 60000 ? 8192 : 4096;
      let c = 0;
      for (let w = 0; w < 8; w++) c += centroid(out, fs, Math.round(w * 0.2 * fs), n);
      return { fs, rms: rms(out), peak: peak(out), centroid: c / 8 };
    });
    const ref = results[1];
    for (const r of results) {
      expect(Math.abs(20 * Math.log10(r.rms / ref.rms))).toBeLessThan(0.5);
      expect(Math.abs(r.centroid / ref.centroid - 1)).toBeLessThan(0.05);
      expect(Math.abs(r.peak / ref.peak - 1)).toBeLessThan(0.1);
    }
  });
});

describe('performance', () => {
  it('renders a busy pattern much faster than real time at 48 kHz', () => {
    const fs = 48000;
    const seconds = 20;
    const v = new BassVoice(fs);
    setParams(v, { reso: 0.8, envmod: 0.7 });
    const events = busyEvents(fs, Math.ceil(seconds / (16 * 0.11538)));
    render(v, fs, events); // warm-up
    v.reset();
    const t0 = performance.now();
    render(v, fs * seconds, events, 128);
    const elapsed = (performance.now() - t0) / 1000;
    const factor = seconds / elapsed;
    // the measured factor is printed by report.test.ts; keep this threshold generous
    expect(factor).toBeGreaterThan(20);
  });
});

describe('aliasing', () => {
  it('a high bright note has little inharmonic energy below 15 kHz at 44.1 kHz', () => {
    for (const wave of [0, 1]) {
      const fs = 44100;
      const note = 72; // top note with tune at +12
      const v = new BassVoice(fs);
      setParams(v, { wave, reso: 0.3, cutoff: 1, envmod: 0 });
      v.reset();
      const x = render(v, Math.round(fs * 0.6), [{ at: 0, type: 'on', note }]);
      const n = 16384;
      const p = powerSpectrum(x, Math.round(fs * 0.2), n);
      const f0 = 440 * Math.pow(2, (note - 69) / 12);
      let harm = 0;
      let other = 0;
      for (let k = 1; k < n / 2; k++) {
        const f = (k * fs) / n;
        if (f > 15000) break;
        const h = f / f0;
        if (Math.abs(h - Math.round(h)) * f0 < (6 * fs) / n) harm += p[k];
        else other += p[k];
      }
      expect(10 * Math.log10(other / harm)).toBeLessThan(-45);
    }
  });
});
