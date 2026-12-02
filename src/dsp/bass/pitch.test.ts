import { describe, expect, it } from 'vitest';
import { midiToHz } from '../util';
import { BassVoice } from './BassVoice';
import { estimatePitch, hzToMidi, render, setParams } from './testing';

/** Clean settings for pitch measurement: open filter, no resonance, no envelope sweep. */
const CLEAN = { cutoff: 1, reso: 0, envmod: 0 };

function measure(fs: number, note: number, params: Record<string, number> = {}): number {
  const v = new BassVoice(fs);
  setParams(v, { ...CLEAN, ...params });
  v.reset();
  const out = render(v, Math.round(fs * 0.6), [{ at: 0, type: 'on', note }]);
  const expected = midiToHz(note + ((params.tune ?? 0.5) - 0.5) * 24);
  return estimatePitch(out, fs, Math.round(fs * 0.2), Math.round(fs * 0.2), expected / 1.25, expected * 1.25);
}

describe('BassVoice pitch', () => {
  for (const fs of [44100, 48000]) {
    for (const note of [24, 31, 36, 45, 48, 60]) {
      it(`note ${note} at ${fs} Hz is within 2 cents`, () => {
        const hz = measure(fs, note);
        const cents = (hzToMidi(hz) - note) * 100;
        expect(Math.abs(cents)).toBeLessThan(2);
      });
    }
  }

  it('A4 (MIDI 69) is 440 Hz at tune = 0.5', () => {
    expect(Math.abs(measure(48000, 57) * 2 - 440)).toBeLessThan(0.5);
  });

  it('tune spans -12..+12 semitones', () => {
    for (const [tune, offset] of [
      [0, -12],
      [0.25, -6],
      [0.75, 6],
      [1, 12],
    ]) {
      const hz = measure(48000, 48, { tune });
      expect(Math.abs(hzToMidi(hz) - (48 + offset)) * 100).toBeLessThan(2);
    }
  });

  it('square wave has the same pitch', () => {
    const hz = measure(48000, 40, { wave: 1 });
    expect(Math.abs(hzToMidi(hz) - 40) * 100).toBeLessThan(2);
  });
});
