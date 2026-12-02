/**
 * Per-voice measurements for Kit A: onset, level convention, decay to exact silence, what every
 * knob does, fundamentals, accent, retrigger without clicks, ch choking oh.
 */
import { describe, expect, it } from 'vitest';
import { KIT_A_VOICES, KIT_A_VOICE_PARAMS } from '../../../model/ids';
import { KitA } from './KitA';
import {
  centroid,
  energy,
  powerSpectrum,
  energyAbove,
  maxStep,
  peakAbs,
  peakFreq,
  renderHit,
  renderKit,
  soundEnd,
  t60,
} from './measure';
import { TOM_SPECS, tomHz } from './Tom';

const SR = 48000;
const idx = (id: string) => KIT_A_VOICES.indexOf(id as (typeof KIT_A_VOICES)[number]);
const knobsOf = (id: string) =>
  (KIT_A_VOICE_PARAMS[id as keyof typeof KIT_A_VOICE_PARAMS] as readonly string[]).filter((p) => p !== 'level');

/** Longest a hit may ring (seconds) at any knob setting, with level 1 and full accent. */
const MAX_LEN: Record<string, number> = {
  bd: 3.5,
  sd: 1.2,
  lt: 1.2,
  mt: 1.2,
  ht: 1.2,
  rs: 0.3,
  cp: 1.0,
  cb: 1.2,
  cy: 5.0,
  oh: 1.8,
  ch: 0.3,
};

describe.each(KIT_A_VOICES.map((id) => [id]))('voice %s', (id) => {
  const v = idx(id);

  it('sounds when triggered and peaks within the level convention', () => {
    const normal = renderHit(SR, v, 1.5);
    const accDefault = renderHit(SR, v, 1.5, { accent: true });
    const accFull = renderHit(SR, v, 1.5, { accent: true, accentAmount: 1 });
    expect(energy(normal)).toBeGreaterThan(1);
    // Sound starts on the trigger sample (or the next one: sines start at phase 0).
    expect(peakAbs(normal, 0, 3)).toBeGreaterThan(0);
    expect(peakAbs(normal)).toBeGreaterThan(0.5);
    expect(peakAbs(normal)).toBeLessThan(0.7);
    expect(peakAbs(accDefault)).toBeGreaterThan(peakAbs(normal) * 1.2);
    expect(peakAbs(accFull)).toBeGreaterThan(0.8);
    expect(peakAbs(accFull)).toBeLessThan(0.95);
  });

  it('accent amount 0 makes accented and normal hits identical; amount 1 is ~1.5x', () => {
    const n = renderHit(SR, v, 0.5, { accentAmount: 0 });
    const a = renderHit(SR, v, 0.5, { accent: true, accentAmount: 0 });
    expect(a).toEqual(n);
    const a1 = renderHit(SR, v, 0.5, { accent: true, accentAmount: 1 });
    const r = Math.sqrt(energy(a1) / energy(n));
    expect(r).toBeGreaterThan(1.4);
    expect(r).toBeLessThan(1.65);
  });

  it('level 0 is exactly silent and the level taper is not linear', () => {
    const silent = renderHit(SR, v, 0.5, { params: { level: 0 } });
    expect(peakAbs(silent)).toBe(0);
    const full = renderHit(SR, v, 0.5, { params: { level: 0.8 } });
    const half = renderHit(SR, v, 0.5, { params: { level: 0.4 } });
    // Square-law taper: half the knob = a quarter of the amplitude (-12 dB).
    expect(Math.sqrt(energy(half) / energy(full))).toBeCloseTo(0.25, 2);
  });

  it('decays to exact silence at every knob setting', () => {
    const knobs = knobsOf(id);
    const grid: Record<string, number>[] = [{}];
    for (const k of knobs) {
      const next: Record<string, number>[] = [];
      for (const g of grid) for (const x of [0, 0.5, 1]) next.push({ ...g, [k]: x });
      grid.splice(0, grid.length, ...next);
    }
    let longest = 0;
    for (const params of grid) {
      const x = renderHit(SR, v, MAX_LEN[id] + 0.3, { params: { ...params, level: 1 }, accent: true, accentAmount: 1 });
      const end = soundEnd(x) / SR;
      longest = Math.max(longest, end);
      expect(end).toBeGreaterThan(0.02);
      expect(end).toBeLessThan(MAX_LEN[id]);
    }
    expect(longest).toBeGreaterThan(0);
  });

  it('retriggering while sounding does not click', () => {
    const single = renderHit(SR, v, 0.6);
    // Steepest step of a hit from silence, including the step from 0 to its first sample.
    const freshStep = Math.max(Math.abs(single[0]), maxStep(single, 1, single.length));
    for (const t of [0.0031, 0.0107, 0.0233, 0.0517, 0.1013, 0.2001]) {
      const at = Math.round(t * SR);
      const kit = new KitA(SR);
      const x = renderKit(kit, at + 2000, [
        { at: 0, voice: v },
        { at, voice: v },
      ]);
      // Bound: the new hit's own steepest step, plus the old signal's local slope, plus the
      // de-click ramp (|last sample| spread over 2 ms). A hard reset would jump by |last|.
      // For the noise-like voices (sd, cp and the metal family) a fresh hit's steps vary with the
      // noise / oscillator phases, so they get more margin; for them a real click (a jump of up to
      // |last|, ~0.6) would still exceed the bound only when the hit is loud, so the tonal voices
      // carry the strict check.
      const noisy = ['sd', 'cp', 'cy', 'oh', 'ch'].includes(id);
      const oldStep = maxStep(single, at - 48, at + 1);
      const ramp = Math.abs(single[at - 1]) / (0.002 * SR);
      const limit = (noisy ? 1.3 : 1.05) * freshStep + oldStep + ramp + 1e-3;
      expect(maxStep(x, at, at + 480)).toBeLessThanOrEqual(limit);
      if (!noisy) {
        // The junction sample itself: the new hit's first step plus the old signal's slope.
        const junction = Math.abs(x[at] - x[at - 1]);
        const onset = Math.max(Math.abs(single[0]), maxStep(single, 0, 3));
        expect(junction).toBeLessThanOrEqual(onset + oldStep + ramp + 1e-3);
      }
    }
  });
});

describe('fundamentals', () => {
  it('bd settles at 52 Hz after a downward sweep from ~88 Hz', () => {
    const x = renderHit(SR, idx('bd'), 1);
    expect(peakFreq(x, SR, Math.round(0.1 * SR), Math.round(0.3 * SR), 30, 200)).toBeCloseTo(52, 0);
    // Onset period is shorter: the first half-cycle (zero crossing) comes early.
    let zc = 1;
    while (!(x[zc - 1] > 0 && x[zc] <= 0)) zc++;
    const firstHalfHz = SR / (2 * zc);
    expect(firstHalfHz).toBeGreaterThan(65);
    expect(firstHalfHz).toBeLessThan(95);
  });

  it('sd body 180 Hz and overtone 332 Hz', () => {
    const x = renderHit(SR, idx('sd'), 0.3, { params: { snappy: 0 } });
    const len = Math.round(0.1 * SR);
    const start = Math.round(0.02 * SR);
    expect(peakFreq(x, SR, start, len, 120, 250)).toBeGreaterThan(176);
    expect(peakFreq(x, SR, start, len, 120, 250)).toBeLessThan(184);
    expect(peakFreq(x, SR, start, len, 260, 450)).toBeGreaterThan(326);
    expect(peakFreq(x, SR, start, len, 260, 450)).toBeLessThan(338);
  });

  it.each([['lt'], ['mt'], ['ht']])('%s tune maps to its register', (id) => {
    const spec = TOM_SPECS[id as keyof typeof TOM_SPECS];
    for (const tune of [0, 0.5, 1]) {
      const x = renderHit(SR, idx(id), 0.5, { params: { tune } });
      const f = peakFreq(x, SR, Math.round(0.08 * SR), Math.round(0.25 * SR), 50, 400);
      expect(f / tomHz(spec, tune)).toBeGreaterThan(0.985);
      expect(f / tomHz(spec, tune)).toBeLessThan(1.015);
    }
  });

  it('tom registers do not overlap', () => {
    expect(tomHz(TOM_SPECS.lt, 1)).toBeLessThan(tomHz(TOM_SPECS.mt, 0));
    expect(tomHz(TOM_SPECS.mt, 1)).toBeLessThan(tomHz(TOM_SPECS.ht, 0));
  });

  it('rs partials at 455 and 1710 Hz', () => {
    const x = renderHit(SR, idx('rs'), 0.1);
    const len = Math.round(0.04 * SR);
    expect(peakFreq(x, SR, 0, len, 300, 900) / 455).toBeCloseTo(1, 1);
    expect(peakFreq(x, SR, 0, len, 1300, 2500) / 1710).toBeCloseTo(1, 1);
  });

  it('cb oscillators at 540 and 800 Hz', () => {
    const x = renderHit(SR, idx('cb'), 0.5);
    const start = Math.round(0.02 * SR);
    const len = Math.round(0.25 * SR);
    expect(peakFreq(x, SR, start, len, 450, 650)).toBeCloseTo(540, 0);
    expect(peakFreq(x, SR, start, len, 700, 900)).toBeCloseTo(800, 0);
  });

  it('cp is band-passed noise around 1 kHz', () => {
    const x = renderHit(SR, idx('cp'), 0.4);
    const len = Math.round(0.2 * SR);
    expect(energyAbove(x, SR, 0, len, 600) - energyAbove(x, SR, 0, len, 2000)).toBeGreaterThan(0.6);
    const c = centroid(x, SR, 0, len);
    expect(c).toBeGreaterThan(900);
    expect(c).toBeLessThan(2500);
    // Of three equal-width bands, the one around 1 kHz holds the most energy.
    const band = (lo: number, hi: number) => energyAbove(x, SR, 0, len, lo) - energyAbove(x, SR, 0, len, hi);
    expect(band(700, 1200)).toBeGreaterThan(band(1200, 1700));
    expect(band(700, 1200)).toBeGreaterThan(band(200, 700));
  });

  it('hats are high and metallic; the cymbal sits lower', () => {
    for (const id of ['oh', 'ch']) {
      const x = renderHit(SR, idx(id), 0.3);
      expect(energyAbove(x, SR, 0, 2048, 5000)).toBeGreaterThan(0.9);
    }
    const cy = renderHit(SR, idx('cy'), 1);
    const c = centroid(cy, SR, Math.round(0.1 * SR), 8192);
    expect(c).toBeGreaterThan(2500);
    expect(c).toBeLessThan(9000);
  });
});

describe('envelopes and bursts', () => {
  it('cp has four bursts ~10 ms apart followed by a tail', () => {
    const x = renderHit(SR, idx('cp'), 0.5);
    const ms = (a: number, b: number) => peakAbs(x, Math.round((a * SR) / 1000), Math.round((b * SR) / 1000));
    for (let k = 0; k < 3; k++) {
      // Burst start is well above the end of the previous burst's decay.
      expect(ms(10 * (k + 1), 10 * (k + 1) + 2)).toBeGreaterThan(1.5 * ms(10 * k + 7, 10 * k + 10));
    }
    expect(ms(100, 110)).toBeGreaterThan(0.05);
    expect(t60(x, SR)).toBeGreaterThan(0.25);
  });

  it('cb decays in two stages', () => {
    const x = renderHit(SR, idx('cb'), 1);
    const ms = (a: number) => peakAbs(x, Math.round((a * SR) / 1000), Math.round(((a + 5) * SR) / 1000));
    const early = ms(0) / ms(25); // strike: fast
    const late = ms(100) / ms(125); // ring: slow (~110 ms time constant)
    expect(early).toBeGreaterThan(2);
    expect(late).toBeLessThan(1.4);
    expect(late).toBeGreaterThan(1.1);
  });
});

describe('knobs', () => {
  it('bd decay sets T60 from a tight thump to a long boom', () => {
    const d = [0, 0.5, 1].map((decay) => t60(renderHit(SR, idx('bd'), 3.5, { params: { decay } }), SR));
    expect(d[0]).toBeGreaterThan(0.1);
    expect(d[0]).toBeLessThan(0.2);
    expect(d[1]).toBeGreaterThan(d[0] * 2);
    expect(d[2]).toBeGreaterThan(1.8);
  });

  it('bd tone brightens the attack', () => {
    // Energy above 1 kHz in a 15 ms window around the onset (the sine body is far below).
    const hf = [0, 0.5, 1].map((tone) => {
      const x = renderHit(SR, idx('bd'), 0.1, { params: { tone } });
      return energyAbove(x, SR, -240, 720, 1000) * energy(x, 0, 480);
    });
    expect(hf[1]).toBeGreaterThan(hf[0] * 3);
    expect(hf[2]).toBeGreaterThan(hf[1] * 3);
    // Spectral centroid of the first millisecond (2 ms window centered on the onset).
    const c = [0, 0.5, 1].map((tone) =>
      centroid(renderHit(SR, idx('bd'), 0.1, { params: { tone } }), SR, -48, 96),
    );
    expect(c[1]).toBeGreaterThan(c[0] * 1.1);
    expect(c[2]).toBeGreaterThan(c[1] * 2);
  });

  it('sd tone raises the spectral centroid', () => {
    const c = [0, 0.5, 1].map((tone) =>
      centroid(renderHit(SR, idx('sd'), 0.2, { params: { tone } }), SR, 0, 2400),
    );
    expect(c[1]).toBeGreaterThan(c[0] * 1.5);
    expect(c[2]).toBeGreaterThan(c[1] * 1.5);
  });

  it('sd snappy raises noise energy above 3 kHz and lengthens it', () => {
    const hf = [0, 0.5, 1].map((snappy) => {
      const x = renderHit(SR, idx('sd'), 0.3, { params: { snappy } });
      const len = Math.round(0.15 * SR);
      return energyAbove(x, SR, 0, len, 3000) * energy(x, 0, len);
    });
    expect(hf[1]).toBeGreaterThan(hf[0] * 10);
    expect(hf[2]).toBeGreaterThan(hf[1] * 2.5);
    const len = [0, 1].map((snappy) => t60(renderHit(SR, idx('sd'), 1, { params: { snappy, tone: 1 } }), SR));
    expect(len[1]).toBeGreaterThan(len[0] * 1.3);
  });

  it('cy tone raises the centroid and decay lengthens it', () => {
    const c = [0, 0.5, 1].map((tone) =>
      centroid(renderHit(SR, idx('cy'), 0.3, { params: { tone } }), SR, 2000, 4800),
    );
    expect(c[1]).toBeGreaterThan(c[0] * 1.2);
    expect(c[2]).toBeGreaterThan(c[1] * 1.1);
    const d = [0, 0.5, 1].map((decay) => t60(renderHit(SR, idx('cy'), 5, { params: { decay } }), SR));
    expect(d[0]).toBeLessThan(0.7);
    expect(d[1]).toBeGreaterThan(d[0] * 1.8);
    expect(d[2]).toBeGreaterThan(3);
  });

  it('oh decay rings from ~150 ms to ~1 s', () => {
    const d = [0, 0.5, 1].map((decay) => t60(renderHit(SR, idx('oh'), 2, { params: { decay } }), SR));
    expect(d[0]).toBeGreaterThan(0.1);
    expect(d[0]).toBeLessThan(0.25);
    expect(d[1]).toBeGreaterThan(0.3);
    expect(d[1]).toBeLessThan(0.6);
    expect(d[2]).toBeGreaterThan(0.9);
    expect(t60(renderHit(SR, idx('ch'), 1), SR)).toBeLessThan(0.1);
  });

  it('decay changes apply to a sounding hit; tone changes wait for the next trigger', () => {
    const base = renderHit(SR, idx('bd'), 3);
    const kit = new KitA(SR);
    const x = new Float32Array(3 * SR);
    kit.trigger(idx('bd'), false);
    kit.process(x, 0, 2400);
    kit.setVoiceParam('bd', 'decay', 1);
    kit.setVoiceParam('bd', 'tone', 1);
    kit.process(x, 2400, x.length);
    expect(x.subarray(0, 2400)).toEqual(base.subarray(0, 2400));
    expect(soundEnd(x)).toBeGreaterThan(soundEnd(base) * 2);
    // No jump where the decay changed.
    expect(maxStep(x, 2390, 2410)).toBeLessThan(0.01);

    const sdBase = renderHit(SR, idx('sd'), 0.5);
    const kit2 = new KitA(SR);
    const y = new Float32Array(0.5 * SR);
    kit2.trigger(idx('sd'), false);
    kit2.process(y, 0, 1000);
    kit2.setVoiceParam('sd', 'tone', 1);
    kit2.setVoiceParam('sd', 'snappy', 1);
    kit2.process(y, 1000, y.length);
    expect(y).toEqual(sdBase);
  });

  it('level changes on a sounding voice ramp without clicks', () => {
    const kit = new KitA(SR);
    const x = new Float32Array(SR);
    kit.trigger(idx('bd'), false);
    kit.process(x, 0, 4000);
    kit.setVoiceParam('bd', 'level', 0);
    kit.process(x, 4000, x.length);
    expect(maxStep(x, 3990, 4500)).toBeLessThan(0.01);
    expect(peakAbs(x, 4000 + 0.006 * SR)).toBe(0);
  });
});

describe('choke', () => {
  it('ch chokes a ringing oh quickly and without a click', () => {
    const oh = idx('oh');
    const ch = idx('ch');
    const at = Math.round(0.1 * SR);
    const ohAlone = renderKit(new KitA(SR), SR, [{ at: 0, voice: oh }]);
    const both = renderKit(new KitA(SR), SR, [
      { at: 0, voice: oh },
      { at, voice: ch },
    ]);
    const chAlone = renderKit(new KitA(SR), SR, [{ at, voice: ch }]);
    const w0 = at + Math.round(0.08 * SR);
    const w1 = at + Math.round(0.3 * SR);
    // Without the choke the open hat is still loud here; with it only the ch tail remains.
    expect(energy(both, w0, w1)).toBeLessThan(0.01 * energy(ohAlone, w0, w1));
    expect(energy(both, w0, w1)).toBeLessThan(2 * energy(chAlone, w0, w1) + 1e-6);
    expect(soundEnd(both)).toBeLessThan(at + 0.12 * SR);
    // The fade is not a cut: shortly after the choke the oh is still present at a fraction.
    expect(peakAbs(both, at + 0.003 * SR, at + 0.006 * SR)).toBeGreaterThan(0.05);
    const steps = maxStep(both, at, at + 480);
    expect(steps).toBeLessThan(maxStep(ohAlone, 0, at + 480) + maxStep(chAlone, at, at + 480));
  });

  it('ch does not affect other voices', () => {
    const cy = idx('cy');
    const withCh = renderKit(new KitA(SR), SR, [
      { at: 0, voice: cy },
      { at: 4800, voice: idx('ch') },
    ]);
    const alone = renderKit(new KitA(SR), SR, [{ at: 0, voice: cy }]);
    // The cymbal is still ringing, as loud as without the ch, long after ch is gone.
    const r = energy(withCh, 0.5 * SR, 0.6 * SR) / energy(alone, 0.5 * SR, 0.6 * SR);
    expect(r).toBeGreaterThan(0.5);
    expect(r).toBeLessThan(2);
  });
});

describe('accent brightness', () => {
  it('accented bd has a stronger click and sd more noise', () => {
    const bdN = renderHit(SR, idx('bd'), 0.1, { accentAmount: 1 });
    const bdA = renderHit(SR, idx('bd'), 0.1, { accent: true, accentAmount: 1 });
    const hf = (x: Float32Array) => energyAbove(x, SR, -240, 720, 1000);
    expect(hf(bdA)).toBeGreaterThan(hf(bdN) * 1.2);
    const sdN = renderHit(SR, idx('sd'), 0.2, { accentAmount: 1 });
    const sdA = renderHit(SR, idx('sd'), 0.2, { accent: true, accentAmount: 1 });
    expect(energyAbove(sdA, SR, 0, 4800, 3000)).toBeGreaterThan(energyAbove(sdN, SR, 0, 4800, 3000) * 1.05);
  });
});

describe('cymbal spectrum and level across tone', () => {
  /** Band energies (dB re total) of a 16384-point spectrum starting 2000 samples into the hit. */
  function bands(tone: number) {
    const x = renderHit(SR, idx('cy'), 1, { params: { tone } });
    const p = powerSpectrum(x, 2000, 16384, 16384);
    const binHz = SR / 16384;
    let total = 0;
    const e = { b300to1k: 0, below3k: 0, b3to8k: 0, above8k: 0 };
    for (let k = 1; k < p.length; k++) {
      const f = k * binHz;
      total += p[k];
      if (f < 3000) e.below3k += p[k];
      if (f >= 300 && f < 1000) e.b300to1k += p[k];
      if (f >= 3000 && f < 8000) e.b3to8k += p[k];
      if (f >= 8000) e.above8k += p[k];
    }
    const db = (v: number) => 10 * Math.log10(v / total);
    return {
      b300to1k: db(e.b300to1k),
      below3k: db(e.below3k),
      b3to8k: db(e.b3to8k),
      above8k: db(e.above8k),
      peak: peakAbs(x),
    };
  }

  it('keeps the squares\' low tones out, sits in 3..8 kHz and gets brighter with tone', () => {
    const r = [0, 0.25, 0.5, 0.75, 1].map(bands);
    for (const b of r) {
      expect(b.b300to1k).toBeLessThan(-25);
      expect(b.below3k).toBeLessThan(-8);
    }
    // Body in 3..8 kHz at the dark and default settings.
    expect(r[0].b3to8k).toBeGreaterThan(-3);
    expect(r[2].b3to8k).toBeGreaterThan(-3);
    // Air: within 10 dB of the total at the default, rising monotonically with tone.
    expect(r[2].above8k).toBeGreaterThan(-10);
    for (let i = 1; i < r.length; i++) expect(r[i].above8k).toBeGreaterThan(r[i - 1].above8k);
    expect(r[4].above8k).toBeGreaterThan(-4);
  });

  it('peak stays within 1.5 dB of the default across the tone knob', () => {
    const ref = bands(0.5).peak;
    for (const tone of [0, 0.25, 0.75, 1]) {
      const d = 20 * Math.log10(bands(tone).peak / ref);
      expect(Math.abs(d)).toBeLessThan(1.5);
    }
  });

  it('a cymbal started while the hats keep the metal bank running has no onset spike', () => {
    for (let k = 0; k < 12; k++) {
      const kit = new KitA(SR);
      kit.setVoiceParam('ch', 'level', 0); // keeps the bank running without adding sound
      const at = 1500 + k * 397;
      const x = renderKit(kit, at + SR / 2, [
        { at: 0, voice: idx('ch') },
        { at, voice: idx('cy') },
      ]);
      // Fresh-hit peak is 0.60; depending on the bank's phase at the trigger a hit can reach
      // ~0.9. Before the shared CymbalPath, filters starting from rest on the running bank
      // produced onset spikes up to ~2.1.
      expect(peakAbs(x)).toBeLessThan(0.95);
    }
  });
});
