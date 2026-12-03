import { describe, expect, it } from 'vitest';
import { Rng } from '../../util';
import { KIT_B_VOICE_PARAMS, KIT_B_VOICES } from '../../../model/ids';
import {
  bandPower,
  busyPattern,
  centroid,
  peak,
  peakFreq,
  renderEvents,
  renderHit,
  soundEnd,
  zeroCrossingFreq,
  type VoiceId,
} from './analysis';
import { KitB } from './KitB';

describe('KitB as a DrumKitDsp', () => {
  it('lists the Kit B voices in trigger order', () => {
    expect(new KitB(48000).voices).toEqual(KIT_B_VOICES);
  });

  it('an untriggered kit writes exact zeros (overwriting the buffer)', () => {
    const kit = new KitB(48000);
    const out = new Float32Array(4096).fill(0.5);
    kit.process(out, 0, 4096);
    expect(peak(out)).toBe(0);
  });

  it('from === to is a no-op; only [from, to) is written', () => {
    const kit = new KitB(48000);
    kit.trigger(0, false);
    const out = new Float32Array(256).fill(7);
    kit.process(out, 10, 10);
    expect(out.every((x) => x === 7)).toBe(true);
    kit.process(out, 10, 20);
    expect(out[9]).toBe(7);
    expect(out[20]).toBe(7);
  });

  it('the bd output is the kick alone, and asking for it leaves the mix bit-identical', () => {
    const sr = 48000;
    const { events, total } = busyPattern(sr, 130, 2);
    const bd = new Float32Array(total).fill(7);
    const mix = renderEvents(new KitB(sr), events, total, 128, bd);
    expect(mix).toEqual(renderEvents(new KitB(sr), events, total, 128));
    const kick = renderEvents(new KitB(sr), events.filter((e) => e.voice === 0), total, 128);
    expect(peak(kick)).toBeGreaterThan(0.3);
    expect(bd).toEqual(kick);
  });

  it('returns to exact zeros after a busy pattern has died away', () => {
    const sr = 48000;
    const kit = new KitB(sr);
    const { events, total } = busyPattern(sr, 130, 2);
    renderEvents(kit, events, total, 128);
    const tail = renderEvents(kit, [], 8 * sr, 128);
    expect(soundEnd(tail) / sr).toBeLessThan(5);
    const after = new Float32Array(1024);
    kit.process(after, 0, 1024);
    expect(peak(after)).toBe(0);
  });

  it('process in chunks of 1, 7, 64, 128 is bit-identical to one call', () => {
    const sr = 48000;
    const { events, total } = busyPattern(sr, 137, 2);
    const ref = renderEvents(new KitB(sr), events, total, total);
    for (const chunk of [1, 7, 64, 128]) {
      expect(renderEvents(new KitB(sr), events, total, chunk), `chunk ${chunk}`).toEqual(ref);
    }
  });

  it('is deterministic across instances and after reset()', () => {
    const sr = 44100;
    const { events, total } = busyPattern(sr, 128, 2);
    const a = new KitB(sr);
    const b = new KitB(sr);
    for (const kit of [a, b]) {
      kit.setVoiceParam('sd', 'snappy', 0.9);
      kit.setVoiceParam('bd', 'decay', 0.8);
      kit.setAccent(0.9);
    }
    const ra = renderEvents(a, events, total, 128);
    expect(renderEvents(b, events, total, 128)).toEqual(ra);
    // Mid-hit reset: back to silence, same render again, params kept.
    a.trigger(7, true);
    a.process(new Float32Array(500), 0, 500);
    a.reset();
    const silent = new Float32Array(256);
    a.process(silent, 0, 256);
    expect(peak(silent)).toBe(0);
    expect(renderEvents(a, events, total, 128)).toEqual(ra);
  });

  it('ignores unknown voices / params and clamps out-of-range values', () => {
    const kit = new KitB(48000);
    kit.setVoiceParam('xx', 'level', 1);
    kit.setVoiceParam('bd', 'nope', 1);
    kit.setVoiceParam('bd', 'decay', 7);
    const clamped = renderEvents(kit, [{ at: 0, voice: 0, accent: false }], 48000, 128);
    expect(clamped).toEqual(renderHit('bd', { seconds: 1, params: { decay: 1 } }));
    kit.trigger(-1, false);
    kit.trigger(11, false);
    kit.trigger(2.5, false);
  });
});

describe('sample-rate independence (44.1 / 48 / 96 kHz)', () => {
  const rates = [44100, 48000, 96000];

  it('kick, tom and snare pitches match', () => {
    for (const [voice, measure] of [
      ['bd', (b: Float32Array, sr: number) => zeroCrossingFreq(b, sr, Math.round(0.25 * sr), Math.round(0.7 * sr))],
      ['mt', (b: Float32Array, sr: number) => zeroCrossingFreq(b, sr, Math.round(0.12 * sr), Math.round(0.3 * sr))],
      ['sd', (b: Float32Array, sr: number) => peakFreq(b, sr, Math.round(0.015 * sr), Math.round(0.08 * sr), 100, 500)],
    ] as const) {
      const params: Record<string, number> = voice === 'bd' ? { decay: 1, attack: 0 } : voice === 'sd' ? { snappy: 0 } : {};
      const f = rates.map((sr) => measure(renderHit(voice, { sampleRate: sr, params }), sr));
      for (const x of f) expect(Math.abs(x / f[1] - 1), `${voice} ${f}`).toBeLessThan(0.01);
    }
  });

  it('every voice has similar level and brightness', () => {
    for (const v of KIT_B_VOICES) {
      const stats = rates.map((sr) => {
        const b = renderHit(v, { sampleRate: sr, seconds: 0.5 });
        const len = Math.round(0.2 * sr);
        const e = bandPower(b, sr, 0, len, 20, 18000);
        return { energy: e, centroid: centroid(b, sr, 0, len, 18000), peak: peak(b) };
      });
      for (const s of stats) {
        const db = 10 * Math.log10(s.energy / stats[1].energy);
        expect(Math.abs(db), `${v} energy dB`).toBeLessThan(1.5);
        expect(Math.abs(s.centroid / stats[1].centroid - 1), `${v} centroid`).toBeLessThan(0.1);
        // Peaks of noise voices are statistical (more samples per second -> a higher crest), so
        // the level check is the band energy above; the peak only gets a loose bound.
        expect(Math.abs(s.peak / stats[1].peak - 1), `${v} peak`).toBeLessThan(0.3);
      }
    }
  });
});

describe('robustness', () => {
  it('never outputs NaN/Inf with random params and dense random triggers', () => {
    const rng = new Rng(12345);
    const weird = [NaN, Infinity, -Infinity, -3, 5, 0, 1, 1e-30];
    for (const sr of [44100, 96000]) {
      const kit = new KitB(sr);
      const out = new Float32Array(128);
      let maxAbs = 0;
      for (let block = 0; block < Math.round((6 * sr) / 128); block++) {
        if (block % 4 === 0) {
          const v = KIT_B_VOICES[Math.floor(rng.next() * 11)] as VoiceId;
          const names = KIT_B_VOICE_PARAMS[v] as readonly string[];
          const name = names[Math.floor(rng.next() * names.length)];
          const value = rng.next() < 0.1 ? weird[Math.floor(rng.next() * weird.length)] : rng.next();
          kit.setVoiceParam(v, name, value);
          if (rng.next() < 0.05) kit.setAccent(rng.next() < 0.2 ? NaN : rng.next());
        }
        let pos = 0;
        while (pos < 128) {
          const end = Math.min(128, pos + 1 + Math.floor(rng.next() * 40));
          if (rng.next() < 0.5) kit.trigger(Math.floor(rng.next() * 11), rng.next() < 0.3);
          kit.process(out, pos, end);
          pos = end;
        }
        for (let i = 0; i < 128; i++) {
          if (!Number.isFinite(out[i])) throw new Error(`non-finite at block ${block}`);
          maxAbs = Math.max(maxAbs, Math.abs(out[i]));
        }
      }
      // Eleven voices hammered at once; bounded, not necessarily below 1.
      expect(maxAbs).toBeLessThan(8);
    }
  });
});

describe('performance', () => {
  it('renders a busy 11-voice pattern far faster than real time at 48 kHz', () => {
    const sr = 48000;
    const { events, total } = busyPattern(sr, 130, 16);
    // Warm up the JIT.
    renderEvents(new KitB(sr), events, Math.round(total / 4), 128);
    const t0 = performance.now();
    renderEvents(new KitB(sr), events, total, 128);
    const elapsed = (performance.now() - t0) / 1000;
    const speed = total / sr / elapsed;
    console.log(`Kit B busy pattern: ${(total / sr).toFixed(1)} s of audio in ${(elapsed * 1000).toFixed(0)} ms = ${speed.toFixed(0)}x real time`);
    // Target is 40x; the threshold is generous so a loaded CI machine does not flake.
    expect(speed).toBeGreaterThan(15);
  });
});
