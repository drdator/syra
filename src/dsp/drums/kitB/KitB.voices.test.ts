import { describe, expect, it } from 'vitest';
import { KIT_B_VOICE_PARAMS, KIT_B_VOICES } from '../../../model/ids';
import {
  bandEnergy,
  centroid,
  decayTime,
  maxStep,
  peak,
  peakFreq,
  renderEvents,
  renderHit,
  soundEnd,
  voiceIndex,
  zeroCrossingFreq,
  type VoiceId,
} from './analysis';
import { KitB } from './KitB';

const SR = 48000;
const ms = (t: number) => Math.round((t / 1000) * SR);

/** Longest time (seconds) a single hit of each voice may take to reach exact silence. */
const MAX_LENGTH: Record<VoiceId, number> = {
  bd: 1.6,
  sd: 0.8,
  lt: 2.0,
  mt: 1.6,
  ht: 1.4,
  rs: 0.2,
  cp: 0.6,
  cr: 5.0,
  rd: 6.0,
  oh: 2.5,
  ch: 0.4,
};

/** Every combination of 0 / 0.5 / 1 for the voice's non-level knobs. */
function knobGrid(voice: VoiceId): Record<string, number>[] {
  const names = (KIT_B_VOICE_PARAMS[voice] as readonly string[]).filter((p) => p !== 'level');
  let grid: Record<string, number>[] = [{}];
  for (const n of names) {
    const next: Record<string, number>[] = [];
    for (const g of grid) for (const v of [0, 0.5, 1]) next.push({ ...g, [n]: v });
    grid = next;
  }
  return grid;
}

describe('every voice', () => {
  for (const v of KIT_B_VOICES) {
    describe(v, () => {
      it('sounds when triggered, peaks within the level convention', () => {
        const normal = renderHit(v, { seconds: 1 });
        const acc = renderHit(v, { seconds: 1, accent: true, accentAmount: 1 });
        const accDefault = renderHit(v, { seconds: 1, accent: true }); // kit accent default 0.6
        expect(peak(normal)).toBeGreaterThan(0.5);
        expect(peak(normal)).toBeLessThan(0.7);
        expect(peak(acc)).toBeGreaterThan(0.8);
        expect(peak(acc)).toBeLessThan(0.95);
        expect(peak(accDefault)).toBeGreaterThan(peak(normal) * 1.2);
        expect(peak(accDefault)).toBeLessThan(peak(acc));
      });

      it('accent amount 0 makes accented and normal hits identical', () => {
        const a = renderHit(v, { seconds: 0.5, accent: true, accentAmount: 0 });
        const b = renderHit(v, { seconds: 0.5, accent: false, accentAmount: 0 });
        expect(a).toEqual(b);
      });

      it('level 0 is exactly silent, level taper is not linear', () => {
        expect(peak(renderHit(v, { seconds: 0.5, params: { level: 0 } }))).toBe(0);
        const half = peak(renderHit(v, { seconds: 0.5, params: { level: 0.4 } }));
        const def = peak(renderHit(v, { seconds: 0.5, params: { level: 0.8 } }));
        expect(half / def).toBeCloseTo(0.25, 2);
      });

      it('decays to exact silence in bounded time at every knob setting', () => {
        for (const params of knobGrid(v)) {
          for (const accent of [false, true]) {
            const buf = renderHit(v, { seconds: MAX_LENGTH[v] + 0.5, params, accent, accentAmount: 1 });
            const end = soundEnd(buf) / SR;
            expect(end, JSON.stringify(params)).toBeGreaterThan(0.01);
            expect(end, JSON.stringify(params)).toBeLessThan(MAX_LENGTH[v]);
          }
        }
      });

      it('retriggering while sounding does not click', () => {
        // Largest step a hit makes on its own from silence (its attack). Noise voices draw new
        // noise for every hit, so take the worst attack over 12 fresh hits from idle.
        const spacing = ms(MAX_LENGTH[v] * 1000);
        const i = voiceIndex(v);
        const freshEvents = Array.from({ length: 12 }, (_, k) => ({ at: k * spacing, voice: i, accent: false }));
        const fresh = renderEvents(new KitB(SR), freshEvents, 12 * spacing, 128);
        let attackStep = 0;
        for (const e of freshEvents) attackStep = Math.max(attackStep, maxStep(fresh, e.at, e.at + ms(3)));
        for (const offsetMs of [3, 11, 29, 63, 140]) {
          const at = ms(offsetMs);
          const buf = renderEvents(
            new KitB(SR),
            [
              { at: 0, voice: i, accent: true },
              { at, voice: i, accent: false },
            ],
            at + ms(20),
            128,
          );
          const before = maxStep(buf, at - ms(2), at);
          const around = maxStep(buf, at - 1, at + ms(3));
          // 1.25: headroom for the random spread of noise attacks (the retriggered hit draws
          // different noise than the 12 reference hits).
          expect(around, `retrigger at ${offsetMs} ms`).toBeLessThanOrEqual(Math.max(attackStep, before) * 1.25 + 1e-3);
        }
      });
    });
  }
});

describe('bass drum', () => {
  it('pitch sweep ends near the intended fundamental (50 Hz at centre tune)', () => {
    for (const [tune, hz] of [
      [0, 50 * Math.pow(2, -1.5 / 12)],
      [0.5, 50],
      [1, 50 * Math.pow(2, 1.5 / 12)],
    ]) {
      const buf = renderHit('bd', { params: { tune, decay: 1, attack: 0 } });
      const f = zeroCrossingFreq(buf, SR, ms(250), ms(700));
      expect(f, `tune ${tune}`).toBeGreaterThan(hz * 0.98);
      expect(f, `tune ${tune}`).toBeLessThan(hz * 1.02);
    }
  });

  it('sweeps down from several times the fundamental', () => {
    const buf = renderHit('bd', { params: { attack: 0 } });
    const early = zeroCrossingFreq(buf, SR, 0, ms(12));
    expect(early).toBeGreaterThan(120);
  });

  it('tune deepens and lengthens the sweep', () => {
    const lo = renderHit('bd', { params: { tune: 0, attack: 0 } });
    const hi = renderHit('bd', { params: { tune: 1, attack: 0 } });
    const fLo = zeroCrossingFreq(lo, SR, 0, ms(40));
    const fHi = zeroCrossingFreq(hi, SR, 0, ms(40));
    expect(fHi).toBeGreaterThan(fLo * 1.4);
  });

  it('decay spans a tight punch to a long tail', () => {
    const short = decayTime(renderHit('bd', { params: { decay: 0 } }), SR);
    const long = decayTime(renderHit('bd', { params: { decay: 1 } }), SR);
    expect(short).toBeGreaterThan(0.08);
    expect(short).toBeLessThan(0.16);
    expect(long).toBeGreaterThan(0.8);
    expect(long).toBeLessThan(1.2);
  });

  it('retrigger at the loudest point of a clickless kick stays continuous', () => {
    const kit = new KitB(SR);
    kit.setVoiceParam('bd', 'attack', 0);
    const ref = renderHit('bd', { params: { attack: 0 } });
    // Loudest sample of the first 50 ms: retriggering there is the worst case.
    let at = 0;
    for (let i = 0; i < ms(50); i++) if (Math.abs(ref[i]) > Math.abs(ref[at])) at = i;
    const buf = renderEvents(
      kit,
      [
        { at: 0, voice: 0, accent: false },
        { at, voice: 0, accent: false },
      ],
      at + ms(30),
      128,
    );
    expect(Math.abs(buf[at - 1])).toBeGreaterThan(0.45);
    // Without the de-click the step would be the full held value (> 0.5); with it, the step is
    // no larger than the new hit's own steepest motion.
    expect(maxStep(buf, at - 1, at + ms(5))).toBeLessThan(maxStep(ref, 1, ms(5)) * 1.1 + 1e-3);
  });

  it('attack sets the onset high-frequency energy (click)', () => {
    const e = (attack: number) => bandEnergy(renderHit('bd', { params: { attack } }), SR, 0, ms(10), 2000, 20000);
    expect(e(0.5)).toBeGreaterThan(e(0) * 10);
    expect(e(1)).toBeGreaterThan(e(0.5) * 2);
  });

  it('body has no aliasing or high-frequency junk (attack 0, accented)', () => {
    const buf = renderHit('bd', { params: { attack: 0, tune: 1 }, accent: true, accentAmount: 1, sampleRate: 44100 });
    const total = bandEnergy(buf, 44100, 0, 8192, 0, 22050);
    const high = bandEnergy(buf, 44100, 0, 8192, 5000, 22050);
    expect(high / total).toBeLessThan(1e-5);
  });
});

describe('snare', () => {
  it('tune moves the body pitch', () => {
    const f = (tune: number) => peakFreq(renderHit('sd', { params: { tune, snappy: 0 } }), SR, ms(15), ms(80), 100, 500);
    expect(f(0)).toBeGreaterThan(140);
    expect(f(0)).toBeLessThan(165);
    expect(f(1)).toBeGreaterThan(235);
    expect(f(1)).toBeLessThan(270);
  });

  it('snappy sets the noise energy', () => {
    const e = (snappy: number) => bandEnergy(renderHit('sd', { params: { snappy } }), SR, 0, ms(200), 1500, 20000);
    expect(e(0.5)).toBeGreaterThan(e(0) * 30);
    expect(e(1)).toBeGreaterThan(e(0.5) * 3);
  });

  it('tone brightens the noise and lengthens it', () => {
    const lo = renderHit('sd', { params: { tone: 0, snappy: 1 } });
    const hi = renderHit('sd', { params: { tone: 1, snappy: 1 } });
    expect(centroid(hi, SR, 0, ms(100))).toBeGreaterThan(centroid(lo, SR, 0, ms(100)) * 1.4);
    expect(soundEnd(hi)).toBeGreaterThan(soundEnd(lo) * 1.5);
  });

  it('body has no aliasing (snappy 0, accented, top tune)', () => {
    const buf = renderHit('sd', { params: { snappy: 0, tune: 1 }, accent: true, accentAmount: 1, sampleRate: 44100 });
    const total = bandEnergy(buf, 44100, 0, 8192, 0, 22050);
    const high = bandEnergy(buf, 44100, 0, 8192, 6000, 22050);
    expect(high / total).toBeLessThan(1e-4);
  });
});

describe('toms', () => {
  const pitch = (v: VoiceId, params: Record<string, number> = {}) =>
    zeroCrossingFreq(renderHit(v, { params }), SR, ms(120), ms(300));

  it('three clearly separated registers', () => {
    const lt = pitch('lt');
    const mt = pitch('mt');
    const ht = pitch('ht');
    expect(lt).toBeGreaterThan(80);
    expect(mt / lt).toBeGreaterThan(1.3);
    expect(ht / mt).toBeGreaterThan(1.3);
    expect(ht).toBeLessThan(230);
  });

  for (const v of ['lt', 'mt', 'ht'] as const) {
    it(`${v}: tune moves the pitch, decay the length, pitch envelope falls`, () => {
      expect(pitch(v, { tune: 1 }) / pitch(v, { tune: 0 })).toBeGreaterThan(1.6);
      const short = decayTime(renderHit(v, { params: { decay: 0 } }), SR);
      const long = decayTime(renderHit(v, { params: { decay: 1 } }), SR);
      expect(long / short).toBeGreaterThan(4);
      const buf = renderHit(v);
      expect(zeroCrossingFreq(buf, SR, 0, ms(25))).toBeGreaterThan(pitch(v) * 1.2);
    });

    it(`${v}: no aliasing`, () => {
      const buf = renderHit(v, { params: { tune: 1 }, accent: true, accentAmount: 1, sampleRate: 44100 });
      const total = bandEnergy(buf, 44100, Math.round(ms(10) * 0.92), 8192, 0, 22050);
      const high = bandEnergy(buf, 44100, Math.round(ms(10) * 0.92), 8192, 6000, 22050);
      expect(high / total).toBeLessThan(1e-4);
    });
  }
});

describe('rim shot and clap', () => {
  it('rim shot is short, bright and hard', () => {
    const buf = renderHit('rs');
    expect(soundEnd(buf) / SR).toBeLessThan(0.15);
    expect(centroid(buf, SR, 0, ms(40))).toBeGreaterThan(900);
    // Reaches its peak within the first millisecond.
    expect(peak(buf, 0, ms(1))).toBeGreaterThan(peak(buf) * 0.6);
  });

  it('clap has several distinct bursts then a short tail', () => {
    const buf = renderHit('cp');
    // Envelope dips between bursts: compare RMS at burst onsets vs. just before them.
    const rms = (a: number, b: number) => {
      let s = 0;
      for (let i = ms(a); i < ms(b); i++) s += buf[i] * buf[i];
      return Math.sqrt(s / (ms(b) - ms(a)));
    };
    for (const t of [7, 14.5, 23]) expect(rms(t, t + 1.5)).toBeGreaterThan(rms(t - 1.5, t) * 1.5);
    expect(centroid(buf, SR, 0, ms(100))).toBeGreaterThan(1500);
    expect(decayTime(buf, SR)).toBeLessThan(0.35);
  });
});

describe('cymbals and hats', () => {
  it('crash is a long wash, ride long and more tonal', () => {
    const cr = renderHit('cr', { seconds: 5 });
    const rd = renderHit('rd', { seconds: 6 });
    expect(decayTime(cr, SR)).toBeGreaterThan(1.5);
    expect(decayTime(rd, SR)).toBeGreaterThan(1.5);
    expect(centroid(cr, SR, 0, ms(200))).toBeGreaterThan(centroid(rd, SR, 0, ms(200)));
  });

  for (const v of ['cr', 'rd'] as const) {
    it(`${v}: tune shifts the brightness`, () => {
      const c = (tune: number) => centroid(renderHit(v, { params: { tune } }), SR, 0, ms(300));
      expect(c(1)).toBeGreaterThan(c(0.5) * 1.08);
      expect(c(0.5)).toBeGreaterThan(c(0) * 1.08);
    });
  }

  for (const v of ['oh', 'ch'] as const) {
    it(`${v}: decay sets the length, sound is bright`, () => {
      const short = decayTime(renderHit(v, { params: { decay: 0 } }), SR);
      const long = decayTime(renderHit(v, { params: { decay: 1 } }), SR);
      expect(long / short).toBeGreaterThan(4);
      expect(centroid(renderHit(v), SR, 0, ms(50))).toBeGreaterThan(7000);
    });
  }

  it('open hat rings much longer than closed hat at defaults', () => {
    expect(decayTime(renderHit('oh'), SR)).toBeGreaterThan(decayTime(renderHit('ch'), SR) * 4);
  });

  it('closed hat chokes a ringing open hat with a smooth fade', () => {
    const at = ms(150);
    const kit = new KitB(SR);
    // A muted closed hat still chokes, which isolates the open hat's fade.
    kit.setVoiceParam('ch', 'level', 0);
    const choked = renderEvents(
      kit,
      [
        { at: 0, voice: voiceIndex('oh'), accent: false },
        { at, voice: voiceIndex('ch'), accent: false },
      ],
      SR,
      128,
    );
    const free = renderHit('oh', { seconds: 1 });
    // Identical up to the choke.
    expect(choked.subarray(0, at)).toEqual(free.subarray(0, at));
    // Silent soon after, while the free open hat still rings.
    expect(soundEnd(choked)).toBeLessThan(at + ms(60));
    expect(peak(free, at + ms(60), at + ms(100))).toBeGreaterThan(0.05);
    // No click: the fade never steps more than the hat's own sample-to-sample motion.
    expect(maxStep(choked, at, at + ms(5))).toBeLessThanOrEqual(maxStep(free, at - ms(5), at + ms(5)));
  });

  it('closed hat at normal level chokes too, and its own hit sounds', () => {
    const kit = new KitB(SR);
    const at = ms(150);
    const buf = renderEvents(
      kit,
      [
        { at: 0, voice: voiceIndex('oh'), accent: false },
        { at, voice: voiceIndex('ch'), accent: false },
      ],
      SR,
      128,
    );
    expect(peak(buf, at, at + ms(20))).toBeGreaterThan(0.3);
    expect(soundEnd(buf)).toBeLessThan(at + ms(400));
  });
});
