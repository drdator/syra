import { describe, expect, it } from 'vitest';
import { CHORD_MODE_ANALOG, CHORD_MODE_FM, CHORD_WAVES } from '../../model/chords';
import type { ChordSynthParam } from '../../model/ids';
import { centroid, fractionAbove, maxStep, mean, peak, rms, zeroCrossings } from '../bass/testing';
import { powerSpectrum, toneAmp } from '../fx/testutil';
import { midiToHz } from '../util';
import {
  CHORD_VOICES,
  chordAttackSecondsFor,
  chordCutoffHzFor,
  chordDecaySecondsFor,
  chordEnvOctavesFor,
  chordReleaseSecondsFor,
} from './ChordSynth';
import { SAW_MAX_HARMONICS, SAW_SIZE, sawHarmonics, sawTable } from './sawTables';
import { AM7, FS, ms, render, synth as plain, type Ev, type Params } from './testing';

const hz = midiToHz;
const WAVE = Object.fromEntries(CHORD_WAVES.map((name, i) => [name, i])) as Record<(typeof CHORD_WAVES)[number], number>;

/** The synth in analog mode with the registry defaults, then `p`. */
const synth = (p: Params = {}, fs = FS) => plain({ mode: CHORD_MODE_ANALOG, ...p }, fs);

/** Filter up, quick to settle, no detune: what the oscillators make, as it is. */
const OPEN: Params = { fm: 1, decay: 0, detune: 0 };

/** Peak of one note alone, and what a sawtooth of height 1 has in its h-th harmonic. */
const NOTE = 0.3;
const SAW = 2 / Math.PI;

/** Where the filter settles for a note: the knob, moved half as far as the note is from middle C. */
function settledCutoff(knob: number, note: number, fs = FS): number {
  return Math.min(chordCutoffHzFor(knob) * Math.pow(hz(note) / 261.63, 0.5), 20000, 0.45 * fs);
}

/**
 * What the filter makes of a partial at `f` with its cutoff at `cut`: four poles with a feedback
 * of 1 around them, the passband put back to 1, the frequencies warped as the sample rate warps them.
 */
function ladderGain(f: number, cut: number, fs = FS): number {
  const w = Math.tan((Math.PI * f) / fs) / Math.tan((Math.PI * cut) / fs);
  const m4 = Math.pow(1 + w * w, -2);
  const ph = -4 * Math.atan(w);
  return (2 * m4) / Math.hypot(1 + m4 * Math.cos(ph), m4 * Math.sin(ph));
}

const dB = (x: number) => 20 * Math.log10(x);

/**
 * Level of each window of `win` samples, as its RMS: the loudness contour of a steady tone. (The
 * highest sample of a sawtooth depends on where the samples fall on its edge, so peaks jitter.)
 */
function levels(x: Float32Array, win: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + win <= x.length; i += win) out.push(rms(x, i, i + win));
  return out;
}

/** Share of the power that is not within a few bins of a multiple of `f0`. */
function strayPower(x: Float32Array, fs: number, f0: number, from: number, n: number): number {
  const p = powerSpectrum(x, from, n);
  let total = 0;
  let stray = 0;
  for (let k = 1; k < p.length; k++) {
    total += p[k];
    const f = (k * fs) / n;
    const h = Math.round(f / f0);
    if (h < 1 || Math.abs(f - h * f0) * (n / fs) > 6) stray += p[k];
  }
  return stray / total;
}

describe('sawtooth tables', () => {
  it('a table holds the harmonics of a sawtooth up to its number and none above', () => {
    for (const want of [1, 2, 7, 8, 9, 20, 100, SAW_MAX_HARMONICS]) {
      const t = sawTable(want);
      const have = sawHarmonics(want);
      const amp = (h: number) => {
        let s = 0;
        for (let i = 0; i < SAW_SIZE; i++) s += t[i] * Math.sin((2 * Math.PI * h * i) / SAW_SIZE);
        return (2 * s) / SAW_SIZE;
      };
      // 2t - 1: every harmonic upside down, at 2 / (pi h).
      for (const h of [1, 2, 3, have - 1, have].filter((x) => x >= 1 && x <= have)) expect(amp(h), `${want}: harmonic ${h}`).toBeCloseTo(-SAW / h, 6);
      for (const h of [have + 1, have + 2, 2 * have + 1]) expect(Math.abs(amp(h)), `${want}: harmonic ${h}`).toBeLessThan(1e-6);
      // The guard entries repeat the start.
      expect(t[SAW_SIZE]).toBe(t[0]);
      expect(t[SAW_SIZE + 1]).toBe(t[1]);
    }
  });

  it('gives a table with no more harmonics than asked for, and at most a tone short of it', () => {
    for (let h = 1; h <= SAW_MAX_HARMONICS; h++) {
      const have = sawHarmonics(h);
      expect(have, String(h)).toBeLessThanOrEqual(h);
      expect(have, String(h)).toBeGreaterThanOrEqual(Math.min(h, Math.floor(h / Math.pow(2, 1 / 6))));
    }
    // Up to eight there is one for every number; past the most, the fullest.
    for (let h = 1; h <= 8; h++) expect(sawHarmonics(h)).toBe(h);
    expect(sawTable(100000)).toBe(sawTable(SAW_MAX_HARMONICS));
    expect(sawTable(12.9)).toBe(sawTable(12));
  });

  it('is silent when not even the first harmonic fits', () => {
    for (const h of [0, 0.99, -3, NaN]) {
      expect(sawHarmonics(h)).toBe(0);
      expect(peak(sawTable(h))).toBe(0);
    }
  });
});

describe('AnalogChord: notes', () => {
  it('is silent until a chord is struck, and exactly silent again once it has rung out', () => {
    const s = synth({ release: 0 });
    expect(peak(render(s, 2000))).toBe(0);
    const out = render(s, ms(400), [{ at: 0, on: AM7 }, { at: ms(100), off: true }]);
    expect(peak(out, 0, ms(100))).toBeGreaterThan(0.2);
    expect(peak(out, ms(300))).toBe(0);
    expect(s.activeVoices).toBe(0);
  });

  it('plays every note of the chord at its pitch and nothing else, at any sample rate', () => {
    for (const fs of [44100, 48000, 96000]) {
      const chord = [57, 60, 64];
      const out = render(synth(OPEN, fs), ms(600, fs), [{ at: 0, on: chord }]);
      const level = (NOTE / Math.sqrt(3)) * SAW;
      for (const n of chord) {
        const want = level * ladderGain(hz(n), settledCutoff(1, n, fs), fs);
        expect(toneAmp(out, hz(n), fs, ms(100, fs), ms(600, fs)) / want, `${n} @ ${fs}`).toBeCloseTo(1, 2);
      }
      // The notes in between, which are no harmonic of the chord's, are not there.
      for (const n of [58, 59, 62]) expect(toneAmp(out, hz(n), fs, ms(100, fs), ms(600, fs)), `${n} @ ${fs}`).toBeLessThan(level * 0.01);
    }
  });

  it('is in tune to a fraction of a cent', () => {
    for (const fs of [44100, 48000, 96000]) {
      for (const note of [36, 57, 86]) {
        const out = render(synth(OPEN, fs), fs, [{ at: 0, on: [note] }]);
        const z = zeroCrossings(out, ms(100, fs), fs);
        const measured = ((z.length - 1) * fs) / (z[z.length - 1] - z[0]);
        expect(Math.abs(1200 * Math.log2(measured / hz(note))), `${note} @ ${fs}`).toBeLessThan(0.2);
      }
    }
  });

  it('is about as loud as the FM engine, whatever the wave', () => {
    const fm = render(plain({ mode: CHORD_MODE_FM }), ms(500), [{ at: 0, on: AM7 }]);
    const analog = render(synth(), ms(500), [{ at: 0, on: AM7 }]);
    expect(Math.abs(dB(peak(analog) / peak(fm)))).toBeLessThan(3);
    expect(Math.abs(dB(rms(analog) / rms(fm)))).toBeLessThan(3);
    // With the filter up, every wave has the power of two saws at a half each; the narrow pulse,
    // which is all peak, a little less.
    const two = NOTE * Math.sqrt(2 * 0.25 * (1 / 3));
    CHORD_WAVES.forEach((name, wave) => {
      const out = render(synth({ fm: 1, ratio: wave }), 2 * FS, [{ at: 0, on: [57] }]);
      const level = dB(rms(out, ms(200)) / two);
      if (name === 'Pulse') expect(level).toBeCloseTo(-1.5, 0);
      else expect(Math.abs(level), name).toBeLessThan(1);
    });
    // And no wave peaks far over a chord of the FM engine, however hard it is accented.
    CHORD_WAVES.forEach((name, wave) => {
      for (const chord of [AM7, [36, 43, 48, 51], [60, 63, 70, 74]]) {
        const out = render(synth({ fm: 0.55, ratio: wave, accent: 1 }), ms(600), [{ at: 0, on: chord, accent: true }]);
        expect(peak(out), `${name} ${chord}`).toBeLessThan(1.1);
      }
    });
  });

  it('an accent is louder and brighter, by as much as the Accent knob says', () => {
    expect(chordEnvOctavesFor(false, 1)).toBe(3);
    expect(chordEnvOctavesFor(true, 0)).toBe(3);
    expect(chordEnvOctavesFor(true, 1)).toBe(4.5);
    const play = (accent: boolean, knob: number) => render(synth({ accent: knob }), ms(300), [{ at: 0, on: AM7, accent }]);
    const plain_ = play(false, 1);
    const hard = play(true, 1);
    expect(peak(hard)).toBeGreaterThan(peak(plain_) * 1.4);
    expect(peak(hard)).toBeLessThan(1);
    expect(centroid(hard, FS, ms(20), 4096)).toBeGreaterThan(centroid(plain_, FS, ms(20), 4096) * 1.15);
    // With the knob at zero an accent changes nothing.
    expect(play(true, 0)).toEqual(play(false, 0));
  });
});

describe('AnalogChord: waves', () => {
  const f = hz(57);
  /** Harmonics 0.5, 1, 1.5, 2, 3 ... of one note with the filter up, as a share of a note's peak. */
  const partials = (wave: number) => {
    const out = render(synth({ ...OPEN, ratio: wave }), ms(700), [{ at: 0, on: [57] }]);
    const at = (h: number) => toneAmp(out, f * h, FS, ms(100), ms(700)) / NOTE / ladderGain(f * h, settledCutoff(1, 57));
    return { half: at(0.5), fifth: at(1.5), h: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => (n === 0 ? 0 : at(n))) };
  };

  it('Saw: every harmonic, the h-th at 1/h', () => {
    const p = partials(WAVE.Saw);
    for (let n = 1; n <= 8; n++) expect(p.h[n] * n, `harmonic ${n}`).toBeCloseTo(SAW, 2);
    expect(p.half).toBeLessThan(1e-4);
    expect(p.fifth).toBeLessThan(1e-4);
  });

  it('Square: the odd harmonics only', () => {
    const p = partials(WAVE.Square);
    for (const n of [3, 5, 7]) expect((p.h[n] * n) / p.h[1], `harmonic ${n}`).toBeCloseTo(1, 2);
    for (const n of [2, 4, 6, 8]) expect(p.h[n] / p.h[1], `harmonic ${n}`).toBeLessThan(1e-3);
  });

  it('Pulse: a quarter wide, so every fourth harmonic is missing', () => {
    const p = partials(WAVE.Pulse);
    expect(p.h[2] / p.h[1]).toBeCloseTo(Math.SQRT1_2, 2);
    expect(p.h[3] / p.h[1]).toBeCloseTo(1 / 3, 2);
    for (const n of [4, 8]) expect(p.h[n] / p.h[1], `harmonic ${n}`).toBeLessThan(1e-3);
  });

  it('Sub adds a square an octave below, Octave a saw an octave above, Fifth one a fifth above, Mix a square', () => {
    const saw = partials(WAVE.Saw);
    const sub = partials(WAVE.Sub);
    // A square of 0.19 an octave down: its first harmonic is 4 / pi of that.
    expect(sub.half).toBeCloseTo((0.19 * 4) / Math.PI, 2);
    expect(sub.fifth).toBeCloseTo(sub.half / 3, 2);
    expect(sub.h[2] / sub.h[1]).toBeCloseTo(0.5, 2);

    const octave = partials(WAVE.Octave);
    expect(octave.half).toBeLessThan(1e-4);
    expect(octave.h[3] / octave.h[1]).toBeCloseTo(1 / 3, 2);
    // The even harmonics get the upper saw's on top.
    expect(octave.h[2] / octave.h[1]).toBeGreaterThan((saw.h[2] / saw.h[1]) * 1.5);
    expect(octave.h[4] / octave.h[1]).toBeGreaterThan((saw.h[4] / saw.h[1]) * 1.5);

    const fifth = partials(WAVE.Fifth);
    expect(fifth.fifth).toBeCloseTo(0.34 * SAW, 2);
    expect(fifth.half).toBeLessThan(1e-4);

    const mix = partials(WAVE.Mix);
    // The square adds to the odd harmonics only.
    expect(mix.h[2] / mix.h[1]).toBeLessThan((saw.h[2] / saw.h[1]) * 0.75);
    expect(mix.h[2] / mix.h[4]).toBeCloseTo(2, 1);
    expect(mix.h[3] / mix.h[1]).toBeCloseTo(1 / 3, 2);
  });

  it('PWM: the widths drift, so the even harmonics come and go while the note stays', () => {
    const out = render(synth({ ...OPEN, ratio: WAVE.PWM }), 4 * FS, [{ at: 0, on: [57] }]);
    const win = ms(50);
    const first: number[] = [];
    const second: number[] = [];
    for (let at = ms(100); at + win <= out.length; at += win) {
      first.push(toneAmp(out, f, FS, at, at + win));
      second.push(toneAmp(out, 2 * f, FS, at, at + win));
    }
    expect(Math.max(...second)).toBeGreaterThan(NOTE * 0.2);
    expect(Math.min(...second)).toBeLessThan(Math.max(...second) * 0.1);
    expect(Math.min(...first)).toBeGreaterThan(Math.max(...first) * 0.3);
    // A plain pulse stands still.
    const still = render(synth({ ...OPEN, ratio: WAVE.Pulse }), FS, [{ at: 0, on: [57] }]);
    const a = toneAmp(still, 2 * f, FS, ms(100), ms(150));
    expect(toneAmp(still, 2 * f, FS, ms(800), ms(850))).toBeCloseTo(a, 3);
  });

  it('puts nothing where no harmonic is, up to the highest notes, at any sample rate', () => {
    for (const fs of [44100, 48000, 96000]) {
      for (const note of [60, 79, 86, 98]) {
        for (const name of ['Sub', 'Saw', 'Square', 'Pulse', 'Mix', 'Octave', 'Fifth'] as const) {
          const n = 32768;
          const out = render(synth({ fm: 1, detune: 0, ratio: WAVE[name] }, fs), n + ms(200, fs), [{ at: 0, on: [note] }]);
          // Sub and Fifth sound at multiples of half the note's pitch.
          expect(strayPower(out, fs, hz(note) / 2, ms(200, fs), n), `${name} ${note} @ ${fs}`).toBeLessThan(1e-7);
        }
      }
    }
  });

  it('a note too high for the sample rate is left out instead of folding back', () => {
    // 12.5 kHz: the note fits, the saw an octave above it does not.
    const out = render(synth({ ...OPEN, ratio: WAVE.Octave }), 16384 + ms(100), [{ at: 0, on: [127] }]);
    expect(strayPower(out, FS, hz(127), ms(100), 16384)).toBeLessThan(1e-7);
    expect(toneAmp(out, hz(127), FS, ms(100), out.length)).toBeGreaterThan(0.05);
  });
});

describe('AnalogChord: filter', () => {
  it('the Cutoff knob runs from 50 Hz to all the way up', () => {
    expect(chordCutoffHzFor(0)).toBeCloseTo(50, 9);
    expect(chordCutoffHzFor(0.5)).toBeCloseTo(1000, 9);
    expect(chordCutoffHzFor(1)).toBeCloseTo(20000, 6);
    // From where the first harmonic gets through: below that there is only less of it.
    const bright = [0.35, 0.5, 0.65, 0.8, 1].map((fm) => centroid(render(synth({ fm, decay: 0 }), ms(400), [{ at: 0, on: [57] }]), FS, ms(200), 4096));
    for (let i = 1; i < bright.length; i++) expect(bright[i], `step ${i}`).toBeGreaterThan(bright[i - 1] * 1.2);
    const loud = [0, 0.1, 0.2, 0.3].map((fm) => rms(render(synth({ fm, decay: 0 }), ms(400), [{ at: 0, on: [57] }]), ms(200)));
    for (let i = 1; i < loud.length; i++) expect(loud[i], `step ${i}`).toBeGreaterThan(loud[i - 1] * 2);
  });

  it('settles where the knob is: 3.5 dB down there, 24 dB per octave above, a low peak below', () => {
    // Middle C with the cutoff on its fourth harmonic.
    const f = hz(60);
    const knob = Math.log(4 * f / 50) / Math.log(400);
    expect(settledCutoff(knob, 60)).toBeCloseTo(4 * f, 1);
    const out = render(synth({ fm: knob, decay: 0, detune: 0 }), ms(900), [{ at: 0, on: [60] }]);
    const gain = (h: number) => dB((toneAmp(out, f * h, FS, ms(300), ms(900)) * h) / (NOTE * SAW));
    expect(gain(1)).toBeCloseTo(dB(ladderGain(f, 4 * f)), 1);
    expect(gain(1)).toBeGreaterThan(0);
    expect(gain(2)).toBeGreaterThan(1.5);
    expect(gain(2)).toBeLessThan(3);
    expect(gain(4)).toBeCloseTo(-3.5, 0);
    for (const h of [2, 3, 4, 6, 8, 16]) expect(gain(h), `harmonic ${h}`).toBeCloseTo(dB(ladderGain(f * h, 4 * f)), 1);
    expect(gain(16) - gain(8)).toBeLessThan(-22);
    expect(gain(16) - gain(8)).toBeGreaterThan(-25);
  });

  it('follows the keyboard half way', () => {
    // The same knob an octave down: the cutoff is half an octave lower, not a whole one.
    const knob = Math.log(4 * hz(60) / 50) / Math.log(400);
    const f = hz(48);
    const cut = settledCutoff(knob, 48);
    expect(cut / (4 * hz(60))).toBeCloseTo(Math.SQRT1_2, 4);
    const out = render(synth({ fm: knob, decay: 0, detune: 0 }), ms(900), [{ at: 0, on: [48] }]);
    for (const h of [1, 4, 6, 8, 12]) {
      const gain = dB((toneAmp(out, f * h, FS, ms(300), ms(900)) * h) / (NOTE * SAW));
      expect(gain, `harmonic ${h}`).toBeCloseTo(dB(ladderGain(f * h, cut)), 1);
    }
  });

  it('a note is brightest when struck and mellows at the pace of the Decay knob', () => {
    expect(chordDecaySecondsFor(0)).toBeCloseTo(0.03, 9);
    expect(chordDecaySecondsFor(1)).toBeCloseTo(4, 9);
    // Settles on the second harmonic, so it is struck with sixteen.
    const f = hz(57);
    const knob = Math.log((2 * f * Math.pow(2, 0.125)) / 50) / Math.log(400);
    const at = (decay: number, t: number, n = 2048) =>
      fractionAbove(render(synth({ fm: knob, decay, detune: 0 }), ms(900), [{ at: 0, on: [57] }]), FS, ms(t), n, 3.5 * f);
    // A short decay (0.17 s) has dulled within a third of a second; a long one is still bright after half a second.
    expect(at(0.35, 5, 1024)).toBeGreaterThan(at(0.35, 300, 1024) * 10);
    expect(at(1, 500)).toBeGreaterThan(at(0.35, 500) * 10);
    // While they are on their way (0.1 s, 0.35 s and 1.2 s to get there), a longer decay is the brighter one.
    for (const t of [50, 150]) {
      expect(at(0.5, t), `${t} ms`).toBeGreaterThan(at(0.25, t) * 1.3);
      expect(at(0.75, t), `${t} ms`).toBeGreaterThan(at(0.5, t) * 1.3);
    }
    expect(at(0.75, 400)).toBeGreaterThan(at(0.5, 400) * 2);
  });

  it('is three octaves above the knob at the strike and has covered 95% of the way after the Decay time', () => {
    // Where the cutoff is can be read off two harmonics on its slope: the further apart their
    // levels, the lower it is.
    const f = hz(60);
    const knob = Math.log(2 * f / 50) / Math.log(400);
    const seconds = chordDecaySecondsFor(0.6);
    const out = render(synth({ fm: knob, decay: 0.6, detune: 0 }), ms(1500), [{ at: 0, on: [60] }]);
    const win = ms(40);
    const tilt = (from: number, cut: number) => {
      const got = dB(toneAmp(out, 12 * f, FS, from, from + win) / toneAmp(out, 6 * f, FS, from, from + win));
      const want = dB(ladderGain(12 * f, cut) / ladderGain(6 * f, cut) / 2);
      return [got, want];
    };
    // Shortly after the strike: all but there (16 times the settled cutoff, less the 40 ms gone).
    const early = (t: number) => 2 * f * Math.pow(2, 3 * Math.exp((-3 * t) / seconds));
    let [got, want] = tilt(0, early(0.02));
    expect(got).toBeCloseTo(want, 0);
    // After the Decay time, 5% of three octaves are left.
    [got, want] = tilt(Math.round(seconds * FS) - win / 2, 2 * f * Math.pow(2, 0.15));
    expect(Math.abs(got - want)).toBeLessThan(1.5);
    // Twice the time later it has all but arrived.
    [got, want] = tilt(ms(1400), 2 * f);
    expect(Math.abs(got - want)).toBeLessThan(0.5);
  });

  it('with Cutoff all the way up the filter stays open', () => {
    const f = hz(57);
    const out = render(synth({ fm: 1, decay: 0.3, detune: 0 }), ms(900), [{ at: 0, on: [57] }]);
    for (const [from, to] of [[20, 120], [500, 900]]) {
      for (const h of [1, 10, 20, 40]) {
        const gain = dB((toneAmp(out, f * h, FS, ms(from), ms(to)) * h) / (NOTE * SAW));
        expect(Math.abs(gain), `harmonic ${h} at ${from} ms`).toBeLessThan(h < 40 ? 1 : 2.5);
      }
    }
  });

  it('leaves no DC on the output, whatever the wave', () => {
    CHORD_WAVES.forEach((name, wave) => {
      const out = render(synth({ ratio: wave, fm: 0.6 }), 2 * FS, [{ at: 0, on: AM7 }]);
      expect(Math.abs(mean(out, ms(200))), name).toBeLessThan(1e-3);
    });
  });
});

describe('AnalogChord: detune and envelope', () => {
  const f = hz(57);
  const period = Math.round(FS / f);

  it('Detune splits a note into two a few cents apart, which beat against each other', () => {
    const beatHz = f * (Math.pow(2, 14 / 1200) - Math.pow(2, -14 / 1200));
    // The first harmonic alone, in windows that are short next to a beat.
    const first = (detune: number, seconds: number) => {
      const out = render(synth({ fm: 1, decay: 0, detune }), FS, [{ at: 0, on: [57] }]);
      const mid = Math.round(seconds * FS);
      return toneAmp(out, f, FS, mid - 4 * period, mid + 4 * period) / (NOTE * SAW);
    };
    // In step at the start and after one beat, cancelling half a beat in.
    expect(first(1, 0.5 / beatHz)).toBeLessThan(0.1);
    expect(first(1, 1 / beatHz)).toBeGreaterThan(0.9);
    for (const t of [0.5 / beatHz, 1 / beatHz]) expect(first(0, t)).toBeCloseTo(1, 1);
  });

  it('Attack is the time a note takes to reach 95% of its level', () => {
    for (const knob of [0.5, 0.75]) {
      const seconds = chordAttackSecondsFor(knob);
      const c = levels(render(synth({ ...OPEN, attack: knob }), ms(1200), [{ at: 0, on: [57] }]), period);
      const full = c[c.length - 1];
      const reached = (c.findIndex((v) => v >= 0.95 * full) * period) / FS;
      expect(reached, `knob ${knob}`).toBeGreaterThan(seconds * 0.85);
      expect(reached, `knob ${knob}`).toBeLessThan(seconds * 1.15 + period / FS);
    }
  });

  it('Release is the time a note takes to fall to 5% once it is let go', () => {
    for (const fs of [44100, 96000]) {
      for (const knob of [0.4, 0.7]) {
        const seconds = chordReleaseSecondsFor(knob);
        const off = ms(200, fs);
        const out = render(synth({ ...OPEN, release: knob }, fs), off + Math.round((seconds + 0.2) * fs), [{ at: 0, on: [57] }, { at: off, off: true }]);
        const p = Math.round(fs / f);
        const end = off + Math.round(seconds * fs);
        const held = peak(out, off - 4 * p, off);
        expect(peak(out, end - p, end + p) / held, `knob ${knob} @ ${fs}`).toBeGreaterThan(0.04);
        expect(peak(out, end - p, end + p) / held, `knob ${knob} @ ${fs}`).toBeLessThan(0.065);
      }
    }
  });

  it('a held note stays at full level', () => {
    const held = levels(render(synth(OPEN), ms(2000), [{ at: 0, on: [57] }]), period);
    const settled = held.slice(40);
    expect(Math.min(...settled)).toBeGreaterThan(Math.max(...settled) * 0.99);
  });
});

describe('AnalogChord: chords in a row', () => {
  /** Mellow enough that the waveform is smooth: a click would stand out. */
  const SOFT: Params = { fm: 0.3, decay: 0.2 };

  it('a tied chord that is the same chord simply goes on sounding; struck again it is bright again', () => {
    const play = (again: Ev[]) => render(synth({ fm: 0.4, decay: 0.2 }), ms(400), [{ at: 0, on: AM7 }, ...again]);
    const held = play([]);
    expect(play([{ at: ms(120), on: AM7, legato: true }])).toEqual(held);
    const struck = play([{ at: ms(120), on: AM7 }]);
    expect(centroid(struck, FS, ms(125), 2048)).toBeGreaterThan(centroid(held, FS, ms(125), 2048) * 1.3);
  });

  it('the last chord rings out under the next one; notes they share take up their old voice', () => {
    const s = synth({ ...OPEN, release: 0.85 });
    const out = render(s, ms(400), [
      { at: 0, on: [57, 60, 64, 67] },
      { at: ms(50), off: true },
      { at: ms(100), on: [53, 57, 60, 65] },
      { at: ms(150), off: true },
    ]);
    // E and G belong to the first chord only and are still there well into the second.
    expect(toneAmp(out, hz(64), FS, ms(150), ms(400))).toBeGreaterThan(0.15 * SAW * 0.5);
    expect(toneAmp(out, hz(67), FS, ms(150), ms(400))).toBeGreaterThan(0.15 * SAW * 0.5);
    // Six notes in all: A and C were struck again on the voices that still rang with them.
    expect(s.activeVoices).toBe(6);
  });

  it('never needs more than its eight voices, and taking one over does not click', () => {
    const chords = [[45, 48, 52, 55], [46, 50, 53, 57], [47, 51, 54, 58], [44, 49, 56, 59]];
    const events: Ev[] = [];
    chords.forEach((c, k) => events.push({ at: ms(60 * k), on: c }, { at: ms(60 * k + 30), off: true }));
    const s = synth({ ...SOFT, release: 1 });
    const out = render(s, ms(500), events);
    expect(s.activeVoices).toBe(CHORD_VOICES);
    // No steeper than the same chords are when each has all the voices to itself.
    let calm = 0;
    for (const c of chords) calm = Math.max(calm, maxStep(render(synth({ ...SOFT, release: 1 }), ms(200), [{ at: 0, on: c }])));
    expect(maxStep(out)).toBeLessThan(calm * 2 * 1.25);
    for (const n of chords[3]) expect(toneAmp(out, hz(n), FS, ms(300), ms(500)), String(n)).toBeGreaterThan(0.02);
  });

  it('striking a note that is still ringing does not click either', () => {
    const out = render(synth({ ...SOFT, release: 0.8 }), ms(600), [
      { at: 0, on: AM7 },
      { at: ms(30), off: true },
      { at: ms(117), on: AM7, accent: true },
      { at: ms(140), off: true },
      { at: ms(233), on: AM7 },
    ]);
    const calm = render(synth({ ...SOFT, release: 0.8 }), ms(600), [{ at: 0, on: AM7, accent: true }]);
    expect(maxStep(out)).toBeLessThan(maxStep(calm) * 1.25);
  });
});

describe('AnalogChord: knobs while it sounds', () => {
  it('a new wave takes over the sounding notes without a click', () => {
    const f = hz(57);
    const patch: Params = { fm: 0.45, decay: 0, detune: 0 };
    const out = render(synth({ ...patch, ratio: WAVE.Saw }), ms(700), [{ at: 0, on: [57] }, { at: ms(300), set: ['ratio', WAVE.Square] }]);
    const first = (from: number, to: number) => toneAmp(out, f, FS, ms(from), ms(to));
    const second = (from: number, to: number) => toneAmp(out, 2 * f, FS, ms(from), ms(to));
    expect(second(100, 300) / first(100, 300)).toBeGreaterThan(0.2);
    // A square has no even harmonics.
    expect(second(400, 700) / first(400, 700)).toBeLessThan(1e-3);
    // From a few hundredths of a second on it is the sound of a note that was a square all along.
    const always = render(synth({ ...patch, ratio: WAVE.Square }), ms(700), [{ at: 0, on: [57] }]);
    expect(first(400, 700)).toBeCloseTo(toneAmp(always, f, FS, ms(400), ms(700)), 3);
    expect(toneAmp(out, 3 * f, FS, ms(400), ms(700))).toBeCloseTo(toneAmp(always, 3 * f, FS, ms(400), ms(700)), 3);
    // The change itself is no steeper than either wave is on its own.
    const before = maxStep(out, ms(200), ms(295));
    const after = maxStep(always, ms(400), ms(700));
    expect(maxStep(out, ms(295), ms(400))).toBeLessThan(Math.max(before, after) * 1.1);
  });

  it('a wave with a third oscillator comes and goes without a click too', () => {
    const patch: Params = { fm: 0.45, decay: 0, detune: 0.3 };
    for (const [a, b] of [[WAVE.Saw, WAVE.Sub], [WAVE.Fifth, WAVE.Pulse], [WAVE.PWM, WAVE.Octave]]) {
      const out = render(synth({ ...patch, ratio: a }), ms(700), [{ at: 0, on: AM7 }, { at: ms(300), set: ['ratio', b] }]);
      const from = render(synth({ ...patch, ratio: a }), ms(700), [{ at: 0, on: AM7 }]);
      const to = render(synth({ ...patch, ratio: b }), ms(700), [{ at: 0, on: AM7 }]);
      const calm = Math.max(maxStep(from, ms(200)), maxStep(to, ms(200)));
      expect(maxStep(out, ms(200)), `${a} to ${b}`).toBeLessThan(calm * 1.25);
    }
  });

  it('Cutoff, Decay, Detune and the envelope times can be turned under a held chord without a click', () => {
    const steady = render(synth({ fm: 0.6, decay: 0 }), ms(600), [{ at: 0, on: AM7 }]);
    const turned = render(synth({ fm: 0.3, decay: 0 }), ms(600), [
      { at: 0, on: AM7 },
      { at: ms(150), set: ['fm', 0.6] },
      { at: ms(200), set: ['detune', 1] },
      { at: ms(250), set: ['fm', 0.2] },
      { at: ms(300), set: ['attack', 1] },
      { at: ms(350), set: ['release', 0] },
      { at: ms(400), set: ['fm', 0.6] },
      { at: ms(450), set: ['detune', 0] },
      { at: ms(500), set: ['decay', 1] },
    ]);
    // Past the strike, which is the brightest moment of both.
    expect(maxStep(turned, ms(100))).toBeLessThan(maxStep(steady, ms(100)) * 1.1);
  });

  it('Accent only counts for the chords struck after it was turned', () => {
    const a = render(synth({ accent: 1 }), ms(300), [{ at: 0, on: AM7, accent: true }, { at: ms(50), set: ['accent', 0] }]);
    const b = render(synth({ accent: 1 }), ms(300), [{ at: 0, on: AM7, accent: true }]);
    expect(a).toEqual(b);
  });
});

describe('AnalogChord: contract', () => {
  const busy: Ev[] = [
    { at: 0, on: AM7, accent: true },
    { at: 1111, off: true },
    { at: 2203, on: [53, 57, 60, 64] },
    { at: 3001, on: [53, 57, 60, 65], legato: true },
    { at: 3500, set: ['ratio', WAVE.PWM] },
    { at: 4099, set: ['detune', 0.9] },
    { at: 5003, off: true },
    { at: 6007, on: [60] },
    { at: 6500, set: ['fm', 0.9] },
    { at: 7001, on: [48, 55, 62, 69], accent: true },
    { at: 8200, set: ['ratio', WAVE.Sub] },
    { at: 9000, set: ['decay', 0.1] },
  ];

  it('the output does not depend on how the process calls are cut', () => {
    const ref = render(synth(), 12000, busy, 128);
    for (const chunk of [1, 7, 64, 5000]) expect(render(synth(), 12000, busy, chunk), `chunk ${chunk}`).toEqual(ref);
  });

  it('is deterministic, and reset returns it to silence with its knobs as they were', () => {
    const s = synth({ ratio: WAVE.PWM, fm: 0.8 });
    const first = render(s, 9000, busy.slice(0, 3));
    expect(render(synth({ ratio: WAVE.PWM, fm: 0.8 }), 9000, busy.slice(0, 3))).toEqual(first);
    s.noteOn(AM7, 4, true, false);
    s.reset();
    expect(s.activeVoices).toBe(0);
    expect(peak(render(s, 500))).toBe(0);
    expect(render(s, 9000, busy.slice(0, 3))).toEqual(first);
  });

  it('never puts out NaN or runs away, whatever it is handed', () => {
    const s = synth();
    const junk = [NaN, Infinity, -Infinity, -5, 99, 0.5];
    const names = ['ratio', 'fm', 'decay', 'attack', 'release', 'detune', 'accent', 'nonsense'] as ChordSynthParam[];
    const out = new Float32Array(256);
    let k = 0;
    for (const v of junk) {
      for (const name of names) {
        s.setParam(name, v);
        s.setParam(name, undefined as unknown as number);
        s.noteOn([60, NaN, -3, 200, 64][k % 5] === 60 ? [60, 64, 67] : [NaN, -3, 200, 64.5, 127, 0], [4, 0, 99, -1, 2][k % 5], k % 2 === 0, k % 3 === 0);
        if (k % 4 === 3) s.noteOff();
        s.process(out, 0, 256);
        for (let i = 0; i < 256; i++) {
          expect(Number.isFinite(out[i])).toBe(true);
          expect(Math.abs(out[i])).toBeLessThanOrEqual(1);
        }
        k++;
      }
    }
  });

  it('eight voices cost a small part of real time, whatever the wave', () => {
    for (const wave of [WAVE.Saw, WAVE.PWM, WAVE.Mix]) {
      const s = synth({ release: 1, ratio: wave });
      const out = new Float32Array(128);
      s.noteOn([45, 48, 52, 55], 4, false, false);
      for (let i = 0; i < 20; i++) s.process(out, 0, 128);
      s.noteOff();
      s.noteOn([46, 50, 53, 57], 4, false, false);
      for (let i = 0; i < 200; i++) s.process(out, 0, 128); // warm up
      const blocks = Math.round(FS / 128);
      const t0 = performance.now();
      for (let i = 0; i < blocks; i++) s.process(out, 0, 128);
      const elapsed = performance.now() - t0;
      expect(s.activeVoices).toBe(CHORD_VOICES);
      expect(elapsed).toBeLessThan(250); // one second of sound; it takes about ten milliseconds
    }
  });
});
