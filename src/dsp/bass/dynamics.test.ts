import { describe, expect, it } from 'vitest';
import { BassVoice, decaySecondsFor, slideTauFor } from './BassVoice';
import {
  centroid,
  estimatePitch,
  hzToMidi,
  maxStep,
  patternEvents,
  peak,
  render,
  rms,
  setParams,
  type NoteEvent,
} from './testing';
import { midiToHz } from '../util';

const FS = 48000;
const ms = (t: number) => Math.round((t * FS) / 1000);

function voice(params: Record<string, number> = {}): BassVoice {
  const v = new BassVoice(FS);
  setParams(v, params);
  v.reset();
  return v;
}

/** Drive a voice sample by sample, recording a getter, applying events. */
function trace(v: BassVoice, length: number, events: NoteEvent[], get: (v: BassVoice) => number) {
  const out = new Float32Array(length);
  const values = new Float64Array(length);
  let e = 0;
  for (let i = 0; i < length; i++) {
    while (e < events.length && events[e].at <= i) {
      const x = events[e++];
      if (x.type === 'on') v.noteOn(x.note ?? 48, !!x.accent, !!x.slide);
      else v.noteOff();
    }
    v.process(out, i, i + 1);
    values[i] = get(v);
  }
  return { out, values };
}

/** Time (ms) from `start` until values first cross `level` (in direction of travel). */
function crossing(values: Float64Array, start: number, level: number, rising: boolean): number {
  for (let i = start; i < values.length; i++) {
    if (rising ? values[i] >= level : values[i] <= level) return ((i - start) * 1000) / FS;
  }
  return Infinity;
}

describe('slide', () => {
  const tie = ms(200);

  function slide(from: number, to: number, params: Record<string, number> = {}) {
    const v = voice(params);
    return trace(
      v,
      ms(600),
      [
        { at: 0, type: 'on', note: from },
        { at: tie, type: 'on', note: to, slide: true },
      ],
      (x) => x.currentPitch,
    );
  }

  it('glides with a constant RC time whatever the interval', () => {
    for (const [a, b] of [
      [36, 48],
      [48, 36],
      [36, 37],
      [30, 54],
    ]) {
      const { values } = slide(a, b);
      const up = b > a;
      const t63 = crossing(values, tie, a + 0.632 * (b - a), up);
      const t95 = crossing(values, tie, a + 0.95 * (b - a), up);
      expect(t63).toBeGreaterThan(25);
      expect(t63).toBeLessThan(35);
      expect(t95).toBeGreaterThan(80);
      expect(t95).toBeLessThan(100);
    }
  });

  it('the Slide knob sets the glide time: 5 ms at 0, 30 ms at the centre, 180 ms at 1', () => {
    for (const [knob, tau] of [
      [0, 5],
      [0.25, 12.2],
      [0.5, 30],
      [0.75, 73.5],
      [1, 180],
    ]) {
      expect(slideTauFor(knob) * 1000).toBeCloseTo(tau, 0);
      const v = voice({ slide: knob });
      const { values } = trace(
        v,
        ms(900),
        [
          { at: 0, type: 'on', note: 36 },
          { at: tie, type: 'on', note: 48, slide: true },
        ],
        (x) => x.currentPitch,
      );
      const t63 = crossing(values, tie, 36 + 0.632 * 12, true);
      expect(Math.abs(t63 - tau) / tau, `knob ${knob}: 63 % after ${t63} ms`).toBeLessThan(0.12);
    }
  });

  it('moving the Slide knob in the middle of a glide leaves the pitch continuous', () => {
    const v = voice({ slide: 1 });
    const n = ms(500);
    const out = new Float32Array(n);
    const pitch = new Float64Array(n);
    v.noteOn(36, false, false);
    for (let i = 0; i < n; i += 16) {
      if (i === ms(100)) v.noteOn(60, false, true);
      if (i >= ms(120)) v.setParam('slide', (i / 16) % 2 ? 0 : 1); // flap between the extremes
      v.process(out, i, Math.min(n, i + 16));
      for (let j = i; j < Math.min(n, i + 16); j++) pitch[j] = v.currentPitch;
    }
    let maxStep = 0;
    for (let i = 1; i < n; i++) maxStep = Math.max(maxStep, Math.abs(pitch[i] - pitch[i - 1]));
    // 24 semitones at the fastest setting move at most 24 / (5 ms) per second
    expect(maxStep).toBeLessThanOrEqual((24 / 0.005 / FS) * 1.01 * 16);
    expect(pitch[n - 1]).toBeGreaterThan(59.5);
    expect(out.every(Number.isFinite)).toBe(true);
  });

  it('arrives at the target pitch (measured from audio)', () => {
    const { out } = slide(36, 48, { cutoff: 1, reso: 0, envmod: 0 });
    const hz = estimatePitch(out, FS, ms(450), ms(120), midiToHz(48) / 1.2, midiToHz(48) * 1.2);
    expect(Math.abs(hzToMidi(hz) - 48) * 100).toBeLessThan(3);
  });

  it('does not retrigger the envelopes and has no discontinuity at the tie', () => {
    const v = voice();
    const fenv = trace(v, ms(400), [
      { at: 0, type: 'on', note: 36 },
      { at: tie, type: 'on', note: 43, slide: true },
    ], (x) => x.filterEnvelope);
    // the filter envelope keeps decaying through the tie
    for (let i = tie - ms(5); i < tie + ms(50); i++) expect(fenv.values[i]).toBeLessThanOrEqual(fenv.values[i - 1]);

    const v2 = voice();
    const amp = trace(v2, ms(400), [
      { at: 0, type: 'on', note: 36 },
      { at: tie, type: 'on', note: 43, slide: true },
    ], (x) => x.ampEnvelope);
    for (let i = tie - ms(5); i < tie + ms(50); i++) expect(amp.values[i]).toBeLessThanOrEqual(amp.values[i - 1] + 1e-12);

    // the waveform is continuous across the tie: no bigger sample-to-sample jump than in the
    // 50 ms before it
    const before = maxStep(amp.out, tie - ms(50), tie);
    const around = maxStep(amp.out, tie - 2, tie + ms(10));
    expect(around).toBeLessThanOrEqual(before * 1.25);
  });

  it('a slide with nothing sounding plays as a normal note', () => {
    const v = voice();
    const out = render(v, ms(100), [{ at: 0, type: 'on', note: 40, slide: true }]);
    expect(peak(out)).toBeGreaterThan(0.2);
    expect(v.currentPitch).toBe(40);
  });

  it('accent on a slid-to note raises the level smoothly without retriggering', () => {
    const v = voice();
    const { out, values } = trace(v, ms(400), [
      { at: 0, type: 'on', note: 36 },
      { at: tie, type: 'on', note: 36, accent: true, slide: true },
    ], (x) => x.filterEnvelope);
    expect(rms(out, tie + ms(20), tie + ms(80))).toBeGreaterThan(1.2 * rms(out, tie - ms(60), tie));
    expect(values[tie + 10]).toBeLessThan(values[tie - 10]);
    expect(maxStep(out, tie - 2, tie + ms(10))).toBeLessThanOrEqual(1.25 * maxStep(out, tie - ms(50), tie));
  });
});

describe('filter envelope', () => {
  function decayTime(params: Record<string, number>, accent: boolean): number {
    const v = voice(params);
    const { values } = trace(v, ms(2600), [{ at: 0, type: 'on', note: 36, accent }], (x) => x.filterEnvelope);
    let top = 0;
    while (values[top] < 1) top++;
    return crossing(values, top, 0.05, false) / 1000;
  }

  it('decay knob spans about 0.02 s to 2 s (time to fall to 5%), with the classic 0.2 s at the centre', () => {
    expect(decayTime({ decay: 0 }, false)).toBeCloseTo(0.02, 3);
    expect(decayTime({ decay: 0.25 }, false)).toBeCloseTo(Math.sqrt(0.02 * 0.2), 2);
    expect(decayTime({ decay: 0.5 }, false)).toBeCloseTo(0.2, 2);
    expect(decayTime({ decay: 1 }, false)).toBeCloseTo(2, 2);
    for (const k of [0, 0.3, 0.7, 1]) expect(decayTime({ decay: k }, false)).toBeCloseTo(decaySecondsFor(k), 2);
  });

  it('accent forces the classic 0.2 s decay, wherever the knob is', () => {
    expect(decayTime({ decay: 1 }, true)).toBeCloseTo(0.2, 2);
    expect(decayTime({ decay: 0.5 }, true)).toBeCloseTo(0.2, 2);
    expect(decayTime({ decay: 0 }, true)).toBeCloseTo(0.2, 2);
  });

  it('attack is about 3 ms', () => {
    const v = voice();
    const { values } = trace(v, ms(10), [{ at: 0, type: 'on', note: 36 }], (x) => x.filterEnvelope);
    const t = crossing(values, 0, 1, true);
    expect(t).toBeGreaterThan(2);
    expect(t).toBeLessThan(4);
  });

  it('decay knob changes the audible brightness later in the note', () => {
    const c = [0.5, 0.75, 1].map((decay) => {
      const out = render(voice({ decay }), ms(700), [{ at: 0, type: 'on', note: 36 }]);
      return centroid(out, FS, ms(400), 4096);
    });
    expect(c[1]).toBeGreaterThan(c[0] * 1.15);
    expect(c[2]).toBeGreaterThan(c[1] * 1.15);
  });

  it('decay knob is heard all along its travel in a running line of 16ths (notes of half a step)', () => {
    // The end of a note at 130 bpm, some 50 ms after it started: each quarter turn of the knob
    // leaves it clearly brighter than the one before. (With only the classic 0.2 .. 2 s on the
    // knob, the whole travel made about as much difference here as one of these quarters.)
    const bpm = 130;
    const stepLen = Math.round((60 / bpm / 4) * FS);
    const steps = Array.from({ length: 12 }, () => ({ note: 36 }));
    const late = [0, 0.25, 0.5, 0.75, 1].map((decay) => {
      const out = render(voice({ cutoff: 0.3, reso: 0.72, envmod: 0.45, decay }), 12 * stepLen, patternEvents(steps, FS, bpm));
      return centroid(out, FS, 8 * stepLen + (stepLen >> 1) - 1024, 1024);
    });
    for (let i = 1; i < late.length; i++) expect(late[i], `knob ${i / 4}`).toBeGreaterThan(late[i - 1] * 1.08);
    expect(late[4]).toBeGreaterThan(late[0] * 1.9);
  });
});

describe('accent', () => {
  function note(params: Record<string, number>, accent: boolean) {
    return render(voice(params), ms(250), [
      { at: 0, type: 'on', note: 36, accent },
      { at: ms(60), type: 'off' },
    ]);
  }

  it('makes notes louder, by an amount set with the Accent knob', () => {
    const plain = peak(note({}, false));
    const def = peak(note({}, true));
    const full = peak(note({ accent: 1 }, true));
    const none = peak(note({ accent: 0 }, true));
    expect(def / plain).toBeGreaterThan(1.3);
    expect(full).toBeGreaterThan(def * 1.1);
    expect(none / plain).toBeLessThan(1.1);
    expect(full).toBeLessThan(1);
  });

  it('consecutive accents open the filter progressively', () => {
    const steps = Array.from({ length: 4 }, () => ({ note: 36, accent: true }));
    const stepLen = Math.round((60 / 125 / 4) * FS);
    const v = voice({ reso: 0.8 });
    const ev = patternEvents(steps, FS, 125);
    const { out, values } = trace(v, stepLen * 4, ev, (x) => x.accentSweep);
    const sweepPeak = (n: number) => Math.max(...values.subarray(n * stepLen, (n + 1) * stepLen));
    const bright = (n: number) => centroid(out, FS, n * stepLen, 2048);
    expect(sweepPeak(1)).toBeGreaterThan(sweepPeak(0) * 1.15);
    expect(sweepPeak(2)).toBeGreaterThan(sweepPeak(1));
    expect(bright(2)).toBeGreaterThan(bright(0) * 1.25);
  });

  it('un-accented notes let the accent sweep discharge', () => {
    const steps = [
      { note: 36, accent: true },
      ...Array.from({ length: 8 }, () => ({ note: 36 })),
    ];
    const v = voice();
    render(v, Math.round((60 / 125 / 4) * FS * 9), patternEvents(steps, FS, 125));
    expect(v.accentSweep).toBeLessThan(0.02);
  });
});

describe('gate and silence', () => {
  it('decays to silence quickly after gate off, without a click', () => {
    for (const params of [{}, { reso: 1, cutoff: 1, envmod: 1 }, { wave: 1 }] as Record<string, number>[]) {
      const off = ms(100);
      const out = render(voice(params), ms(300), [
        { at: 0, type: 'on', note: 36, accent: true },
        { at: off, type: 'off' },
      ]);
      let last = off;
      for (let i = off; i < out.length; i++) if (Math.abs(out[i]) >= 1e-4) last = i;
      expect(((last - off) * 1000) / FS).toBeLessThan(40);
      // release only scales the signal down: no new large steps
      expect(maxStep(out, off, off + ms(15))).toBeLessThanOrEqual(maxStep(out, off - ms(20), off) * 1.05);
    }
  });

  it('note start from silence is click-free (ramped attack)', () => {
    const out = render(voice({ reso: 1, cutoff: 1, envmod: 1, accent: 1 }), ms(20), [
      { at: 0, type: 'on', note: 36, accent: true },
    ]);
    // the first 0.5 ms stays small
    expect(peak(out, 0, ms(0.5))).toBeLessThan(0.1);
  });

  it('an idle voice outputs exact zeros', () => {
    const v = voice();
    const out = render(v, ms(600), [
      { at: 0, type: 'on', note: 36 },
      { at: ms(60), type: 'off' },
    ]);
    expect(v.isIdle).toBe(true);
    for (let i = ms(200); i < out.length; i++) expect(out[i]).toBe(0);
    const fresh = new Float32Array(1000).fill(1);
    new BassVoice(FS).process(fresh, 0, 1000);
    expect(peak(fresh)).toBe(0);
  });

  it('a voice left idle for minutes stays fast and silent', () => {
    const v = voice();
    render(v, ms(100), [
      { at: 0, type: 'on', note: 36, accent: true },
      { at: ms(50), type: 'off' },
    ]);
    const buf = new Float32Array(128);
    const t0 = performance.now();
    for (let b = 0; b < (FS * 120) / 128; b++) v.process(buf, 0, 128);
    const elapsed = performance.now() - t0;
    expect(peak(buf)).toBe(0);
    // two minutes of idle audio must take a small fraction of real time
    expect(elapsed).toBeLessThan(2000);
    // and the voice still plays normally afterwards
    const out = render(v, ms(50), [{ at: 0, type: 'on', note: 36 }]);
    expect(peak(out)).toBeGreaterThan(0.2);
  });

  it('amplitude decays slowly while the gate is held', () => {
    const out = render(voice(), ms(3000), [{ at: 0, type: 'on', note: 36 }]);
    const early = rms(out, ms(500), ms(700));
    const late = rms(out, ms(2500), ms(2700));
    expect(late).toBeGreaterThan(early * 0.2);
    expect(late).toBeLessThan(early * 0.8);
  });
});
