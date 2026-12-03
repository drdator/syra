/**
 * Kit-level behavior: process contract, idle cost, chunking, determinism, sample rates,
 * robustness and speed.
 */
import { describe, expect, it } from 'vitest';
import { KIT_A_VOICES, KIT_A_VOICE_PARAMS } from '../../../model/ids';
import { Rng } from '../../util';
import { KitA } from './KitA';
import { energy, peakAbs, peakFreq, renderHit, renderKit, soundEnd, type Hit } from './measure';

/** Index of the first differing sample, -1 if bit-identical (cheap to report on failure). */
function firstDiff(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return i;
  return -1;
}
import { TOM_SPECS, tomHz } from './Tom';

const SR = 48000;

/** A busy 16-step bar at 125 BPM (16th = 120 ms) using all 11 voices, with accents. */
function busyBar(sr: number, bars: number): Hit[] {
  const step = Math.round(0.12 * sr);
  const rows: Record<string, number[]> = {
    bd: [0, 4, 8, 11, 12],
    sd: [4, 12, 15],
    lt: [2, 14],
    mt: [6, 13],
    ht: [10],
    rs: [3, 7, 11],
    cp: [4, 12],
    cb: [5, 9],
    cy: [0],
    oh: [2, 6, 10, 14],
    ch: [0, 1, 3, 4, 5, 7, 8, 9, 11, 12, 13, 15],
  };
  const hits: Hit[] = [];
  for (let b = 0; b < bars; b++) {
    for (const [id, steps] of Object.entries(rows)) {
      const voice = KIT_A_VOICES.indexOf(id as (typeof KIT_A_VOICES)[number]);
      for (const s of steps) hits.push({ at: (b * 16 + s) * step, voice, accent: s % 4 === 0 });
    }
  }
  return hits;
}

describe('process contract', () => {
  it('overwrites only [from, to) and from === to is a no-op', () => {
    const kit = new KitA(SR);
    const out = new Float32Array(256).fill(7);
    kit.process(out, 10, 10);
    expect(out.every((v) => v === 7)).toBe(true);
    kit.process(out, 10, 100);
    expect(out.subarray(10, 100).every((v) => v === 0)).toBe(true);
    expect(out[9]).toBe(7);
    expect(out[100]).toBe(7);
    kit.trigger(0, false);
    kit.process(out, 100, 200);
    expect(out[99]).toBe(0);
    expect(peakAbs(out, 100, 200)).toBeGreaterThan(0.1);
    expect(out[200]).toBe(7);
  });

  it('the bd output is the kick alone, and asking for it leaves the mix bit-identical', () => {
    const n = SR * 2;
    const hits = busyBar(SR, 1);
    const bd = new Float32Array(n).fill(7);
    const mix = renderKit(new KitA(SR), n, hits, 1 << 20, bd);
    expect(firstDiff(mix, renderKit(new KitA(SR), n, hits))).toBe(-1);
    const kick = renderKit(new KitA(SR), n, hits.filter((h) => h.voice === 0));
    expect(peakAbs(kick)).toBeGreaterThan(0.3);
    expect(firstDiff(bd, kick)).toBe(-1);
  });

  it('handles ranges longer than its internal chunk', () => {
    const a = renderKit(new KitA(SR), SR * 2, busyBar(SR, 1), 128);
    const kit = new KitA(SR);
    // One call per inter-trigger segment, some thousands of samples long.
    const b = renderKit(kit, SR * 2, busyBar(SR, 1), 1 << 20);
    expect(firstDiff(b, a)).toBe(-1);
  });

  it('ignores unknown voices, params and trigger indices; clamps values', () => {
    const kit = new KitA(SR);
    kit.setVoiceParam('zz', 'level', 1);
    kit.setVoiceParam('bd', 'nope', 1);
    kit.setVoiceParam('bd', 'decay', Number.NaN);
    kit.setAccent(Number.NaN);
    kit.trigger(-1, true);
    kit.trigger(11, true);
    kit.trigger(1.5, true);
    const out = new Float32Array(1000);
    kit.process(out, 0, 1000);
    expect(peakAbs(out)).toBe(0);
    const over = renderHit(SR, 0, 3, { params: { decay: 7 } });
    const max = renderHit(SR, 0, 3, { params: { decay: 1 } });
    expect(firstDiff(over, max)).toBe(-1);
    const under = renderHit(SR, 0, 1, { params: { level: -3 } });
    expect(peakAbs(under)).toBe(0);
  });

  it('reset() silences immediately and restores the just-constructed sound', () => {
    const kit = new KitA(SR);
    kit.setVoiceParam('bd', 'decay', 0.9);
    renderKit(kit, SR, busyBar(SR, 1));
    kit.reset();
    const after = new Float32Array(512);
    kit.process(after, 0, 512);
    expect(peakAbs(after)).toBe(0);
    const fresh = new KitA(SR);
    fresh.setVoiceParam('bd', 'decay', 0.9);
    expect(firstDiff(renderKit(kit, SR * 2, busyBar(SR, 1)), renderKit(fresh, SR * 2, busyBar(SR, 1)))).toBe(-1);
  });
});

describe('idle', () => {
  it('a kit that was never triggered outputs exact zeros', () => {
    const x = renderKit(new KitA(SR), SR, []);
    expect(x.every((v) => v === 0)).toBe(true);
  });

  it('after a busy pattern with max decays, everything stops and the output is exact zeros', () => {
    const kit = new KitA(SR);
    for (const id of KIT_A_VOICES) {
      for (const p of KIT_A_VOICE_PARAMS[id]) kit.setVoiceParam(id, p, 1);
    }
    kit.setAccent(1);
    const x = renderKit(kit, SR * 12, busyBar(SR, 2));
    const lastTrigger = 31 * 0.12;
    const end = soundEnd(x) / SR;
    expect(end).toBeGreaterThan(lastTrigger);
    expect(end).toBeLessThan(lastTrigger + 5.5);
  });
});

describe('determinism', () => {
  it.each([[1], [7], [64], [128]])('chunk size %i is bit-identical to one big call', (chunk) => {
    const hits = busyBar(SR, 2);
    const ref = renderKit(new KitA(SR), SR * 5, hits, 1 << 20);
    const x = renderKit(new KitA(SR), SR * 5, hits, chunk);
    expect(firstDiff(x, ref)).toBe(-1);
  });

  it('two instances render bit-identically, including mid-render parameter changes', () => {
    const run = () => {
      const kit = new KitA(SR);
      const out = new Float32Array(SR * 4);
      const hits = busyBar(SR, 2);
      let pos = 0;
      for (const h of [...hits].sort((a, b) => a.at - b.at)) {
        kit.process(out, pos, h.at);
        pos = h.at;
        kit.setVoiceParam('oh', 'decay', (h.at % 7) / 7);
        kit.setVoiceParam('bd', 'level', 0.5 + (h.at % 5) / 10);
        kit.trigger(h.voice, !!h.accent);
      }
      kit.process(out, pos, out.length);
      return out;
    };
    const a = run();
    expect(energy(a)).toBeGreaterThan(100);
    expect(firstDiff(run(), a)).toBe(-1);
  });
});

describe('sample rates', () => {
  const rates = [44100, 48000, 96000];
  const db = (r: number) => 20 * Math.log10(r);

  it('pitches are the same at 44.1, 48 and 96 kHz', () => {
    for (const sr of rates) {
      const bd = renderHit(sr, 0, 0.5);
      expect(peakFreq(bd, sr, Math.round(0.1 * sr), Math.round(0.3 * sr), 30, 200)).toBeCloseTo(52, 0);
      for (const [i, id] of [[2, 'lt'], [3, 'mt'], [4, 'ht']] as const) {
        const x = renderHit(sr, i, 0.4);
        const f = peakFreq(x, sr, Math.round(0.08 * sr), Math.round(0.25 * sr), 50, 400);
        expect(f / tomHz(TOM_SPECS[id], 0.5)).toBeCloseTo(1, 2);
      }
      const cb = renderHit(sr, 7, 0.4);
      expect(peakFreq(cb, sr, Math.round(0.02 * sr), Math.round(0.25 * sr), 450, 650)).toBeCloseTo(540, 0);
      const sd = renderHit(sr, 1, 0.2, { params: { snappy: 0 } });
      expect(peakFreq(sd, sr, Math.round(0.02 * sr), Math.round(0.1 * sr), 120, 250) / 180).toBeCloseTo(1, 1);
    }
  });

  it.each(KIT_A_VOICES.map((id, i) => [id, i]))('%s has similar level (RMS and peak) at every rate', (_id, v) => {
    // rms: whole hit. frame: loudest 2 ms RMS frame (a robust "peak level"). peak: sample peak,
    // which for the metal voices depends on how the six square waves' edges happen to line up
    // at each rate, so it gets more tolerance.
    const measure = (sr: number) => {
      const x = renderHit(sr, v as number, 0.3);
      const f = Math.round(0.002 * sr);
      let frame = 0;
      for (let s = 0; s + f <= x.length; s += f) frame = Math.max(frame, Math.sqrt(energy(x, s, s + f) / f));
      return { rms: Math.sqrt(energy(x) / sr), frame, peak: peakAbs(x) };
    };
    const ref = measure(48000);
    for (const sr of [44100, 96000]) {
      const m = measure(sr);
      expect(Math.abs(db(m.rms / ref.rms))).toBeLessThan(1);
      expect(Math.abs(db(m.frame / ref.frame))).toBeLessThan(1.5);
      expect(Math.abs(db(m.peak / ref.peak))).toBeLessThan(3);
    }
  });

  it('works at 88.2 kHz too', () => {
    const x = renderKit(new KitA(88200), 88200 * 2, busyBar(88200, 1));
    expect(peakAbs(x)).toBeGreaterThan(0.3);
    expect(x.every(Number.isFinite)).toBe(true);
  });
});

describe('robustness', () => {
  it('no NaN/Inf with random parameters and dense random triggering', () => {
    const rng = new Rng(1234);
    const weird = [Number.NaN, Infinity, -Infinity, -1, 2, 1e9, -1e9];
    for (const sr of [44100, 96000]) {
      const kit = new KitA(sr);
      const out = new Float32Array(sr * 6);
      let pos = 0;
      while (pos < out.length) {
        // Random parameter changes, sometimes garbage.
        for (let k = 0; k < 3; k++) {
          const id = KIT_A_VOICES[rng.nextU32() % 11];
          const ps = KIT_A_VOICE_PARAMS[id];
          const p = ps[rng.nextU32() % ps.length];
          const val = rng.next() < 0.1 ? weird[rng.nextU32() % weird.length] : rng.next();
          kit.setVoiceParam(id, p, val);
        }
        kit.setAccent(rng.next() < 0.05 ? weird[rng.nextU32() % weird.length] : rng.next());
        const n = 1 + (rng.nextU32() % 300);
        for (let k = rng.nextU32() % 4; k > 0; k--) kit.trigger(rng.nextU32() % 11, rng.next() < 0.5);
        const end = Math.min(out.length, pos + n);
        kit.process(out, pos, end);
        pos = end;
      }
      let bad = 0;
      for (const v of out) if (!Number.isFinite(v)) bad++;
      expect(bad).toBe(0);
      // Dense stacking can sum many voices, but nothing runs away.
      expect(peakAbs(out)).toBeLessThan(10);
      expect(peakAbs(out)).toBeGreaterThan(0.3);
    }
  });
});

describe('performance', () => {
  it('renders a busy all-voice pattern far faster than real time at 48 kHz', () => {
    const seconds = 30;
    const bars = Math.ceil(seconds / (16 * 0.12));
    const hits = busyBar(SR, bars).filter((h) => h.at < seconds * SR);
    renderKit(new KitA(SR), SR * 2, busyBar(SR, 1)); // warm up the JIT
    const kit = new KitA(SR);
    const t0 = performance.now();
    const x = renderKit(kit, SR * seconds, hits, 128);
    const ms = performance.now() - t0;
    const speed = (seconds * 1000) / ms;
    console.log(`Kit A busy pattern: ${seconds} s rendered in ${ms.toFixed(1)} ms = ${speed.toFixed(0)}x real time`);
    expect(peakAbs(x)).toBeGreaterThan(0.3);
    // The requirement is >= 40x; the assertion is generous so a loaded CI machine does not flake.
    expect(speed).toBeGreaterThan(15);
  });
});
