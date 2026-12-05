import { describe, expect, it } from 'vitest';
import { CHORD_MODES, CHORD_MODE_ANALOG, CHORD_MODE_FM } from '../../model/chords';
import type { ChordSynthParam } from '../../model/ids';
import { centroid, fractionAbove, maxStep, mean, peak, powerSpectrum, zeroCrossings } from '../bass/testing';
import { toneAmp } from '../fx/testutil';
import { midiToHz } from '../util';
import {
  CHORD_VOICES,
  chordAttackSecondsFor,
  chordDecaySecondsFor,
  chordDetuneCentsFor,
  chordIndexFor,
  chordReleaseSecondsFor,
} from './ChordSynth';
import { AM7, FS, contour, ms, render, synth, type Ev, type Params } from './testing';

const hz = midiToHz;

/** A plain tone: no modulation, no detune, so one note is one sine. */
const PURE: Params = { fm: 0, detune: 0 };

describe('ChordSynth: notes', () => {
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
      const out = render(synth(PURE, fs), ms(600, fs), [{ at: 0, on: chord }]);
      const level = 0.3 / Math.sqrt(3);
      for (const n of chord) expect(toneAmp(out, hz(n), fs, ms(100, fs), ms(600, fs)), `${n} @ ${fs}`).toBeCloseTo(level, 2);
      // The notes in between and the octaves are not there.
      for (const n of [58, 59, 62, 69, 72]) expect(toneAmp(out, hz(n), fs, ms(100, fs), ms(600, fs)), `${n} @ ${fs}`).toBeLessThan(level * 0.01);
    }
  });

  it('is in tune to a fraction of a cent', () => {
    for (const fs of [44100, 48000, 96000]) {
      for (const note of [36, 57, 86]) {
        const out = render(synth(PURE, fs), fs, [{ at: 0, on: [note] }]);
        const z = zeroCrossings(out, ms(100, fs), fs);
        const measured = ((z.length - 1) * fs) / (z[z.length - 1] - z[0]);
        expect(Math.abs(1200 * Math.log2(measured / hz(note))), `${note} @ ${fs}`).toBeLessThan(0.2);
      }
    }
  });

  it('one note alone is as loud as a chord: about a third of full scale, and a chord about half', () => {
    expect(peak(render(synth(), ms(500), [{ at: 0, on: [60] }]))).toBeCloseTo(0.3, 1);
    const chord = peak(render(synth(), ms(500), [{ at: 0, on: AM7 }]));
    expect(chord).toBeGreaterThan(0.35);
    expect(chord).toBeLessThanOrEqual(0.6);
  });

  it('an accent is louder and brighter, by as much as the Accent knob says', () => {
    const play = (accent: boolean, knob: number) => render(synth({ accent: knob }), ms(300), [{ at: 0, on: AM7, accent }]);
    const plain = play(false, 1);
    const hard = play(true, 1);
    expect(peak(hard)).toBeGreaterThan(peak(plain) * 1.4);
    expect(peak(hard)).toBeLessThan(0.95);
    expect(centroid(hard, FS, ms(20), 4096)).toBeGreaterThan(centroid(plain, FS, ms(20), 4096) * 1.15);
    // With the knob at zero an accent changes nothing.
    expect(play(true, 0)).toEqual(play(false, 0));
  });
});

describe('ChordSynth: tone', () => {
  it('without FM a note is a pure sine', () => {
    const out = render(synth(PURE), ms(500), [{ at: 0, on: [57] }]);
    const f = hz(57);
    for (let h = 2; h <= 8; h++) expect(toneAmp(out, f * h, FS, ms(100), ms(500)), `harmonic ${h}`).toBeLessThan(0.3 * 1e-4);
  });

  it('FM adds partials where the ratio puts them: every harmonic at 1, the odd ones at 2', () => {
    const f = hz(57);
    const amps = (ratio: number) => {
      const out = render(synth({ ratio, fm: 0.5, decay: 1, detune: 0 }), ms(400), [{ at: 0, on: [57] }]);
      return [0, 1, 2, 3, 4, 5].map((h) => (h === 0 ? 0 : toneAmp(out, f * h, FS, ms(50), ms(400)) / 0.3));
    };
    const full = amps(1); // ratio index 1 = 1
    expect(full[2]).toBeGreaterThan(0.2);
    expect(full[3]).toBeGreaterThan(0.1);
    expect(full[4]).toBeGreaterThan(0.02);
    const hollow = amps(2); // ratio index 2 = 2
    expect(hollow[3]).toBeGreaterThan(0.2);
    expect(hollow[5]).toBeGreaterThan(0.05);
    expect(hollow[2]).toBeLessThan(0.002);
    expect(hollow[4]).toBeLessThan(0.002);
  });

  it('the FM knob runs from a sine to a buzz', () => {
    expect(chordIndexFor(0)).toBe(0);
    expect(chordIndexFor(0.5)).toBeCloseTo(2, 9);
    expect(chordIndexFor(1)).toBeCloseTo(8, 9);
    const bright = [0, 0.25, 0.5, 0.75, 1].map((fm) => centroid(render(synth({ fm, decay: 1 }), ms(300), [{ at: 0, on: [57] }]), FS, ms(30), 4096));
    for (let i = 1; i < bright.length; i++) expect(bright[i], `fm ${i / 4}`).toBeGreaterThan(bright[i - 1] * 1.2);
  });

  it('a note is brightest when struck and mellows at the pace of the Decay knob', () => {
    expect(chordDecaySecondsFor(0)).toBeCloseTo(0.03, 9);
    expect(chordDecaySecondsFor(1)).toBeCloseTo(4, 9);
    // Brightness as the share of the power above the third harmonic: it only grows with the push
    // (the centroid does not: FM moves power back and forth between the low harmonics).
    const at = (decay: number, t: number, n = 2048) =>
      fractionAbove(render(synth({ fm: 0.7, decay, detune: 0 }), ms(900), [{ at: 0, on: [57] }]), FS, ms(t), n, 3.5 * hz(57));
    // A short decay (0.17 s) has dulled within a third of a second; a long one is still bright after half a second.
    expect(at(0.35, 5, 1024)).toBeGreaterThan(at(0.35, 300, 1024) * 10);
    expect(at(1, 500)).toBeGreaterThan(at(0.35, 500) * 10);
    // While they are on their way (0.1 s, 0.35 s and 1.2 s to get there), a longer decay is the brighter one.
    for (const t of [50, 150]) {
      expect(at(0.5, t), `${t} ms`).toBeGreaterThan(at(0.25, t) * 2);
      expect(at(0.75, t), `${t} ms`).toBeGreaterThan(at(0.5, t) * 2);
    }
    expect(at(0.75, 400)).toBeGreaterThan(at(0.5, 400) * 2);
    // It settles on a mellow tone, not on a sine: a fifth of the push stays.
    const settled = render(synth({ fm: 0.7, decay: 0, detune: 0 }), ms(600), [{ at: 0, on: [57] }]);
    const second = toneAmp(settled, hz(57) * 2, FS, ms(300), ms(600)) / 0.3;
    expect(second).toBeGreaterThan(0.1);
    expect(second).toBeLessThan(0.5);
  });

  it('Detune splits a note into two a few cents apart, which beat against each other', () => {
    expect(chordDetuneCentsFor(0)).toBe(0);
    expect(chordDetuneCentsFor(1)).toBeCloseTo(14, 9);
    const f = hz(57);
    const beatHz = f * (Math.pow(2, 14 / 1200) - Math.pow(2, -14 / 1200));
    const period = Math.round(FS / f);
    const wide = contour(render(synth({ fm: 0, detune: 1 }), FS, [{ at: 0, on: [57] }]), period);
    const at = (seconds: number) => wide[Math.round((seconds * FS) / period)];
    // In step at the start and after one beat, cancelling half a beat in.
    expect(at(0.5 / beatHz)).toBeLessThan(0.3 * 0.12);
    expect(at(1 / beatHz)).toBeGreaterThan(0.3 * 0.95);
    const none = contour(render(synth(PURE), FS, [{ at: 0, on: [57] }]), period);
    expect(Math.min(...none.slice(10))).toBeGreaterThan(0.3 * 0.99);
  });

  it('high notes are held back so that their partials stay below half the sample rate', () => {
    // C7 with the modulator seven times higher: partials at 2.1 kHz and, one modulator away on
    // either side, at 12.6 and 16.7 kHz. The next pair, at 27 and 31 kHz, would fold back.
    const f = hz(96);
    const n = 16384;
    const out = render(synth({ ratio: 7, fm: 1, decay: 1, detune: 0 }), n + ms(50), [{ at: 0, on: [96] }]);
    const p = powerSpectrum(out, ms(50), n);
    const bin = (x: number) => Math.round((x * n) / FS);
    let total = 0;
    let wanted = 0;
    for (let k = 1; k < p.length; k++) {
      total += p[k];
      if ([1, 6, 8].some((h) => Math.abs(k - bin(h * f)) <= 4)) wanted += p[k];
    }
    expect(wanted / total).toBeGreaterThan(0.999);
  });

  it('leaves no DC on the output, at the ratios where the modulator lands on 0 Hz too', () => {
    for (const ratio of [0, 1, 2]) {
      const out = render(synth({ ratio, fm: 0.8, decay: 1 }), FS, [{ at: 0, on: AM7 }]);
      expect(Math.abs(mean(out, ms(100))), `ratio ${ratio}`).toBeLessThan(1e-3);
    }
  });
});

describe('ChordSynth: envelope', () => {
  const period = Math.round(FS / hz(57));

  it('Attack is the time a note takes to reach 95% of its level', () => {
    expect(chordAttackSecondsFor(0)).toBeCloseTo(0.002, 9);
    expect(chordAttackSecondsFor(1)).toBeCloseTo(1, 9);
    for (const knob of [0.5, 0.75]) {
      const seconds = chordAttackSecondsFor(knob);
      const c = contour(render(synth({ ...PURE, attack: knob }), ms(1200), [{ at: 0, on: [57] }]), period);
      const reached = (c.findIndex((v) => v >= 0.95 * 0.3) * period) / FS;
      expect(reached, `knob ${knob}`).toBeGreaterThan(seconds * 0.85);
      expect(reached, `knob ${knob}`).toBeLessThan(seconds * 1.15 + period / FS);
      expect(c[c.length - 1]).toBeCloseTo(0.3, 3);
    }
  });

  it('Release is the time a note takes to fall to 5% once it is let go', () => {
    expect(chordReleaseSecondsFor(0)).toBeCloseTo(0.03, 9);
    expect(chordReleaseSecondsFor(1)).toBeCloseTo(4, 9);
    for (const fs of [44100, 96000]) {
      for (const knob of [0.4, 0.7]) {
        const seconds = chordReleaseSecondsFor(knob);
        const off = ms(200, fs);
        const out = render(synth({ ...PURE, release: knob }, fs), off + Math.round((seconds + 0.2) * fs), [{ at: 0, on: [57] }, { at: off, off: true }]);
        const p = Math.round(fs / hz(57));
        const end = off + Math.round(seconds * fs);
        expect(peak(out, end - p, end + p) / 0.3, `knob ${knob} @ ${fs}`).toBeGreaterThan(0.04);
        expect(peak(out, end - p, end + p) / 0.3, `knob ${knob} @ ${fs}`).toBeLessThan(0.065);
      }
    }
  });

  it('a held note stays at full level; a short one is let go from wherever its attack had got to', () => {
    const held = contour(render(synth(PURE), ms(2000), [{ at: 0, on: [57] }]), period);
    expect(Math.min(...held.slice(10))).toBeGreaterThan(0.3 * 0.999);
    const short = render(synth({ ...PURE, attack: 0.8, release: 0.3 }), ms(600), [{ at: 0, on: [57] }, { at: ms(60), off: true }]);
    const top = peak(short);
    expect(top).toBeGreaterThan(0.03);
    expect(top).toBeLessThan(0.2);
    expect(peak(short, ms(80), ms(600))).toBeLessThan(top);
  });
});

describe('ChordSynth: chords in a row', () => {
  it('a tied chord that is the same chord simply goes on sounding', () => {
    const play = (again: Ev[]) => render(synth({ fm: 0.7, decay: 0.2 }), ms(400), [{ at: 0, on: AM7 }, ...again]);
    const held = play([]);
    expect(play([{ at: ms(120), on: AM7, legato: true }])).toEqual(held);
    // Struck again without the tie it is bright again.
    const struck = play([{ at: ms(120), on: AM7 }]);
    expect(centroid(struck, FS, ms(125), 2048)).toBeGreaterThan(centroid(held, FS, ms(125), 2048) * 1.3);
  });

  it('a tied chord keeps the notes it shares with the one before, lets go of the rest and strikes the new ones', () => {
    const level = 0.3 / Math.sqrt(3);
    const s = synth({ ...PURE, release: 0 });
    const out = render(s, ms(700), [{ at: 0, on: [57, 60, 64] }, { at: ms(200), on: [57, 60, 65], legato: true }]);
    const amp = (note: number, from: number, to: number) => toneAmp(out, hz(note), FS, ms(from), ms(to));
    expect(amp(64, 20, 200)).toBeCloseTo(level, 2);
    expect(amp(65, 20, 200)).toBeLessThan(level * 0.03);
    for (const n of [57, 60, 65]) expect(amp(n, 350, 700), String(n)).toBeCloseTo(level, 2);
    expect(amp(64, 350, 700)).toBeLessThan(level * 0.03);
    expect(s.activeVoices).toBe(3);
    // The notes that stay hold their level across the change.
    for (const n of [57, 60]) expect(amp(n, 150, 250), String(n)).toBeCloseTo(level, 2);
  });

  it('a tie with nothing held is an ordinary strike', () => {
    const a = render(synth(), ms(300), [{ at: 0, on: AM7, legato: true }]);
    const b = render(synth(), ms(300), [{ at: 0, on: AM7 }]);
    expect(a).toEqual(b);
    // Also after the chord before was let go: its tail is not "held".
    const c = render(synth(), ms(300), [{ at: 0, on: [50] }, { at: ms(50), off: true }, { at: ms(100), on: [50], legato: true }]);
    const d = render(synth(), ms(300), [{ at: 0, on: [50] }, { at: ms(50), off: true }, { at: ms(100), on: [50] }]);
    expect(c).toEqual(d);
  });

  it('the last chord rings out under the next one; notes they share take up their old voice', () => {
    const s = synth({ ...PURE, release: 0.85 });
    const out = render(s, ms(400), [
      { at: 0, on: [57, 60, 64, 67] },
      { at: ms(50), off: true },
      { at: ms(100), on: [53, 57, 60, 65] },
      { at: ms(150), off: true },
    ]);
    // E and G belong to the first chord only and are still there well into the second.
    expect(toneAmp(out, hz(64), FS, ms(150), ms(400))).toBeGreaterThan(0.15 * 0.5);
    expect(toneAmp(out, hz(67), FS, ms(150), ms(400))).toBeGreaterThan(0.15 * 0.5);
    // Six notes in all: A and C were struck again on the voices that still rang with them.
    expect(s.activeVoices).toBe(6);
  });

  it('never needs more than its eight voices, and taking one over does not click', () => {
    // Three chords of four different notes each, with a release far longer than the gaps: the
    // third has to take over voices of the first while they are still loud.
    const chords = [[45, 48, 52, 55], [46, 50, 53, 57], [47, 51, 54, 58], [44, 49, 56, 59]];
    const s = synth({ ...PURE, release: 1 });
    const events: Ev[] = [];
    chords.forEach((c, k) => events.push({ at: ms(40 * k), on: c }, { at: ms(40 * k + 20), off: true }));
    const out = render(s, ms(400), events);
    expect(s.activeVoices).toBe(CHORD_VOICES);
    // Eight sines of at most 247 Hz and 0.15 each cannot move faster than this from one sample to the next.
    const slope = 8 * 0.15 * 2 * Math.PI * (hz(59) / FS);
    expect(maxStep(out)).toBeLessThan(slope);
    // The newest chord is all there.
    for (const n of chords[3]) expect(toneAmp(out, hz(n), FS, ms(200), ms(400)), String(n)).toBeGreaterThan(0.1);
  });

  it('striking a note that is still ringing does not click either', () => {
    const out = render(synth({ release: 0.8 }), ms(600), [
      { at: 0, on: AM7 },
      { at: ms(30), off: true },
      { at: ms(117), on: AM7, accent: true },
      { at: ms(140), off: true },
      { at: ms(233), on: AM7 },
    ]);
    // Compare with the steepest the same notes get when nothing is restruck.
    const calm = render(synth({ release: 0.8 }), ms(600), [{ at: 0, on: AM7, accent: true }]);
    expect(maxStep(out)).toBeLessThan(maxStep(calm) * 1.25);
  });
});

describe('ChordSynth: knobs while it sounds', () => {
  it('a new ratio takes over the sounding notes without a click', () => {
    const f = hz(57);
    const out = render(synth({ ratio: 1, fm: 0.6, decay: 1, detune: 0 }), ms(600), [{ at: 0, on: [57] }, { at: ms(200), set: ['ratio', 2] }]);
    const second = (from: number, to: number) => toneAmp(out, 2 * f, FS, ms(from), ms(to)) / 0.3;
    expect(second(50, 200)).toBeGreaterThan(0.2);
    // At 2 only the odd harmonics are left.
    expect(second(300, 600)).toBeLessThan(0.002);
    expect(toneAmp(out, 4 * f, FS, ms(300), ms(600)) / 0.3).toBeLessThan(0.002);
    expect(toneAmp(out, 5 * f, FS, ms(300), ms(600)) / 0.3).toBeGreaterThan(0.2);
    // The change itself: no steeper than the same note is when it has had the new ratio all along.
    // (A modulator that jumped would move the output by several times that in one sample.)
    const always = render(synth({ ratio: 2, fm: 0.6, decay: 1, detune: 0 }), ms(600), [{ at: 0, on: [57] }]);
    expect(maxStep(out, ms(195), ms(260))).toBeLessThan(maxStep(always, ms(150), ms(260)) * 1.1);
    // And from a few hundredths of a second on, the two are the same sound.
    expect(toneAmp(out, 3 * f, FS, ms(300), ms(600))).toBeCloseTo(toneAmp(always, 3 * f, FS, ms(300), ms(600)), 3);
  });

  it('FM, Detune and the envelope times can be turned under a held chord without a click', () => {
    const steady = render(synth({ fm: 1, decay: 1 }), ms(500), [{ at: 0, on: AM7 }]);
    const turned = render(synth({ fm: 0.2, decay: 1 }), ms(500), [
      { at: 0, on: AM7 },
      { at: ms(100), set: ['fm', 1] },
      { at: ms(150), set: ['detune', 1] },
      { at: ms(200), set: ['fm', 0] },
      { at: ms(250), set: ['attack', 1] },
      { at: ms(300), set: ['release', 0] },
      { at: ms(350), set: ['fm', 1] },
      { at: ms(400), set: ['detune', 0] },
    ]);
    expect(maxStep(turned)).toBeLessThan(maxStep(steady) * 1.1);
  });

  it('Accent only counts for the chords struck after it was turned', () => {
    const a = render(synth({ accent: 1 }), ms(300), [{ at: 0, on: AM7, accent: true }, { at: ms(50), set: ['accent', 0] }]);
    const b = render(synth({ accent: 1 }), ms(300), [{ at: 0, on: AM7, accent: true }]);
    expect(a).toEqual(b);
  });
});

describe('ChordSynth: modes', () => {
  const FM = CHORD_MODE_FM;
  const ANALOG = CHORD_MODE_ANALOG;
  /** Mellow in both modes, so that a click would stand out. */
  const SOFT: Params = { fm: 0.3, decay: 0.2, release: 0.7 };

  it('is the FM synth until told otherwise, and has an engine for every mode', () => {
    expect(CHORD_MODES.map((m) => m.id)).toEqual(['fm', 'analog']);
    const events: Ev[] = [{ at: 0, on: AM7 }, { at: ms(100), off: true }];
    const untold = render(synth(), ms(300), events);
    expect(render(synth({ mode: FM }), ms(300), events)).toEqual(untold);
    const analog = render(synth({ mode: ANALOG }), ms(300), events);
    expect(analog).not.toEqual(untold);
    expect(peak(analog)).toBeGreaterThan(0.2);
    // A sawtooth has every harmonic at 1/h; this little FM has next to nothing by the eighth.
    const eighth = (x: Float32Array) => toneAmp(x, 8 * hz(57), FS, 0, ms(100)) / toneAmp(x, hz(57), FS, 0, ms(100));
    expect(eighth(analog)).toBeGreaterThan(eighth(untold) * 20);
  });

  it('a new mode only counts for the chords struck after it: a held chord goes on as it was', () => {
    const held = render(synth(), ms(400), [{ at: 0, on: AM7 }]);
    const s = synth();
    const switched = render(s, ms(400), [{ at: 0, on: AM7 }, { at: ms(100), set: ['mode', ANALOG] }]);
    expect(switched).toEqual(held);
    expect(s.activeVoices).toBe(4);
    // And its tail, when it is let go after the change.
    const tail = [{ at: 0, on: AM7 }, { at: ms(200), off: true }];
    expect(render(synth(), ms(400), [...tail, { at: ms(100), set: ['mode', ANALOG] as [ChordSynthParam, number] }])).toEqual(render(synth(), ms(400), tail));
  });

  it('the next chord is struck in the new mode, and the old one rings out under it', () => {
    const patch: Params = { fm: 0.5, decay: 0.5, detune: 0, release: 0.85 };
    const s = synth(patch);
    const out = render(s, ms(500), [
      { at: 0, on: [57, 60, 64, 67] },
      { at: ms(100), set: ['mode', ANALOG] },
      { at: ms(200), on: [54] },
    ]);
    // Four notes of FM letting go, one of sawtooth held.
    expect(s.activeVoices).toBe(5);
    expect(toneAmp(out, hz(64), FS, ms(250), ms(500))).toBeGreaterThan(0.15 * 0.3);
    // The new note has the harmonics of a sawtooth: its fifth, where the old chord has nothing,
    // is what the analog engine makes of that note on its own.
    const fifth = (x: Float32Array, from: number) => toneAmp(x, 5 * hz(54), FS, from, from + ms(100));
    const alone = render(synth({ ...patch, mode: ANALOG }), ms(300), [{ at: 0, on: [54] }]);
    expect(fifth(alone, 0)).toBeGreaterThan(0.02);
    expect(fifth(out, ms(200)) / fifth(alone, 0)).toBeCloseTo(1, 1);
    // Without the change the note is FM, which has next to no fifth harmonic here.
    const stayed = render(synth(patch), ms(500), [{ at: 0, on: [57, 60, 64, 67] }, { at: ms(200), on: [54] }]);
    expect(fifth(stayed, ms(200))).toBeLessThan(fifth(alone, 0) * 0.3);
  });

  it('a chord tied across the change is struck whole: nothing of it is held in the new mode', () => {
    const s = synth({ ...PURE, release: 0 });
    render(s, ms(300), [
      { at: 0, on: [57, 60, 64] },
      { at: ms(100), set: ['mode', ANALOG] },
      { at: ms(120), on: [57, 60, 65], legato: true },
    ]);
    // The old three have rung out (the release is 30 ms); the new three sound.
    expect(s.activeVoices).toBe(3);
    const tied = render(synth({ mode: ANALOG }), ms(200), [{ at: 0, on: [57, 60, 65], legato: true }]);
    expect(tied).toEqual(render(synth({ mode: ANALOG }), ms(200), [{ at: 0, on: [57, 60, 65] }]));
  });

  it('changing mode does not click, there or back', () => {
    const events = (modes: number[]): Ev[] => {
      const out: Ev[] = [];
      modes.forEach((m, k) => out.push({ at: ms(90 * k), set: ['mode', m] }, { at: ms(90 * k + 10), on: AM7 }, { at: ms(90 * k + 50), off: true }));
      return out;
    };
    const mixed = render(synth(SOFT), ms(600), events([FM, ANALOG, FM, ANALOG, ANALOG, FM]));
    const fm = render(synth(SOFT), ms(600), events([FM, FM, FM, FM, FM, FM]));
    const analog = render(synth(SOFT), ms(600), events([ANALOG, ANALOG, ANALOG, ANALOG, ANALOG, ANALOG]));
    // Two engines ring at once, so at worst as steep as both together.
    expect(maxStep(mixed)).toBeLessThan((maxStep(fm) + maxStep(analog)) * 1.1);
  });

  it('every engine hears every knob, whichever mode it was turned in', () => {
    const events: Ev[] = [{ at: 0, on: AM7, accent: true }, { at: ms(150), off: true }];
    const patch: Params = { ratio: 3, fm: 0.6, decay: 0.3, attack: 0.3, release: 0.2, detune: 0.8, accent: 0.9 };
    const before = synth({ mode: FM });
    for (const [k, v] of Object.entries(patch)) before.setParam(k as ChordSynthParam, v);
    before.setParam('mode', ANALOG);
    expect(render(before, ms(400), events)).toEqual(render(synth({ ...patch, mode: ANALOG }), ms(400), events));
    // And back: the FM engine has kept up while the analog one played.
    const back = synth({ mode: ANALOG });
    for (const [k, v] of Object.entries(patch)) back.setParam(k as ChordSynthParam, v);
    back.setParam('mode', FM);
    expect(render(back, ms(400), events)).toEqual(render(synth({ ...patch, mode: FM }), ms(400), events));
  });

  it('a mode that does not exist is the nearest that does; no number at all changes nothing', () => {
    const events: Ev[] = [{ at: 0, on: AM7 }];
    const fm = render(synth({ mode: FM }), ms(100), events);
    const analog = render(synth({ mode: ANALOG }), ms(100), events);
    expect(render(synth({ mode: -3 }), ms(100), events)).toEqual(fm);
    expect(render(synth({ mode: 0.4 }), ms(100), events)).toEqual(fm);
    expect(render(synth({ mode: 0.6 }), ms(100), events)).toEqual(analog);
    expect(render(synth({ mode: 99 }), ms(100), events)).toEqual(analog);
    for (const junk of [NaN, Infinity, undefined as unknown as number]) {
      const s = synth({ mode: ANALOG });
      s.setParam('mode', junk);
      expect(render(s, ms(100), events)).toEqual(analog);
    }
  });

  it('gate off and reset reach the notes of every mode', () => {
    const s = synth({ release: 0 });
    render(s, ms(100), [{ at: 0, on: AM7 }, { at: ms(50), set: ['mode', ANALOG] }]);
    expect(s.activeVoices).toBe(4);
    // The gate closes on the chord that is still held in the mode it was struck in.
    s.noteOff();
    render(s, ms(200));
    expect(s.activeVoices).toBe(0);
    render(s, ms(50), [{ at: 0, on: AM7 }, { at: ms(20), set: ['mode', FM] }, { at: ms(30), on: [50, 53] }]);
    expect(s.activeVoices).toBe(6);
    s.reset();
    expect(s.activeVoices).toBe(0);
    expect(peak(render(s, 500))).toBe(0);
  });
});

describe('ChordSynth: contract', () => {
  const busy: Ev[] = [
    { at: 0, on: AM7, accent: true },
    { at: 1111, off: true },
    { at: 2203, on: [53, 57, 60, 64] },
    { at: 3001, on: [53, 57, 60, 65], legato: true },
    { at: 3500, set: ['ratio', 4] },
    { at: 4099, set: ['detune', 0.9] },
    { at: 5003, off: true },
    { at: 6007, on: [60] },
    { at: 6500, set: ['fm', 0.9] },
    { at: 7001, on: [48, 55, 62, 69], accent: true },
  ];

  it('the output does not depend on how the process calls are cut', () => {
    const ref = render(synth(), 12000, busy, 128);
    for (const chunk of [1, 7, 64, 5000]) expect(render(synth(), 12000, busy, chunk), `chunk ${chunk}`).toEqual(ref);
  });

  it('process over an empty range does nothing', () => {
    const s = synth();
    s.noteOn(AM7, 4, false, false);
    const out = new Float32Array(64).fill(7);
    s.process(out, 10, 10);
    s.process(out, 20, 10);
    expect(Array.from(out)).toEqual(new Array(64).fill(7));
    s.process(out, 10, 20);
    expect(out[9]).toBe(7);
    expect(out[20]).toBe(7);
    expect(out[15]).not.toBe(7);
  });

  it('is deterministic, and reset returns it to silence with its knobs as they were', () => {
    const s = synth({ ratio: 3, fm: 0.8 });
    const first = render(s, 9000, busy.slice(0, 5));
    expect(render(synth({ ratio: 3, fm: 0.8 }), 9000, busy.slice(0, 5))).toEqual(first);
    s.noteOn(AM7, 4, true, false);
    s.reset();
    expect(s.activeVoices).toBe(0);
    expect(peak(render(s, 500))).toBe(0);
    s.reset();
    s.setParam('ratio', 3);
    s.setParam('detune', 0.3);
    expect(render(s, 9000, busy.slice(0, 5))).toEqual(first);
  });

  it('never puts out NaN or runs away, whatever it is handed', () => {
    const s = synth();
    const junk = [NaN, Infinity, -Infinity, -5, 99, 0.5];
    const names = ['mode', 'ratio', 'fm', 'decay', 'attack', 'release', 'detune', 'accent', 'nonsense'] as ChordSynthParam[];
    const out = new Float32Array(256);
    let k = 0;
    for (const v of junk) {
      for (const name of names) {
        s.setParam(name, v);
        s.setParam(name, undefined as unknown as number);
        s.noteOn([60, NaN, -3, 200, 64][k % 5] === 60 ? [60, 64, 67] : [NaN, -3, 200, 64.5], [4, 0, 99, -1, 2][k % 5], k % 2 === 0, k % 3 === 0);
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

  it('a chord of more notes than it can take plays the first four; none at all is a gate off', () => {
    const s = synth(PURE);
    s.noteOn([48, 50, 52, 53, 55, 57], 6, false, false);
    render(s, 100);
    expect(s.activeVoices).toBe(4);
    s.noteOn([], 0, false, false);
    render(synth(), 1);
    const out = render(s, ms(400));
    expect(peak(out, ms(390))).toBeLessThan(0.02);
  });

  it('eight voices cost a small part of real time', () => {
    const s = synth({ release: 1 });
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
    expect(elapsed).toBeLessThan(250); // one second of sound; it takes a few milliseconds
  });
});
