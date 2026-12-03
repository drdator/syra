import { describe, expect, it } from 'vitest';
import { DEMO_SONGS } from '../model/demo';
import { DEVICE_IDS, TRACK_IDS } from '../model/ids';
import type { Song } from '../model/types';
import { SynthCore } from './core/SynthCore';

const FS = 48000;

/** Play `bars` bars through the real engine and report what came out. */
function play(song: Song, mode: 'song' | 'pattern', fromBar: number, bars: number) {
  const core = new SynthCore(FS);
  core.loadSong(song);
  core.setMode(mode);
  core.settle();
  core.play(fromBar);
  const frames = Math.round((bars * 16 * FS * 60) / (song.tempo * 4));
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  const devices = new Array<number>(DEVICE_IDS.length).fill(0);
  let peak = 0;
  let finite = true;
  let power = 0;
  for (let done = 0; done < frames; done += 128) {
    core.process(L, R, 128);
    while (core.positions.shift());
    core.applied.count = 0;
    for (let i = 0; i < 128; i++) {
      const m = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (!Number.isFinite(m)) finite = false;
      else if (m > peak) peak = m;
      power += (L[i] * L[i] + R[i] * R[i]) / 2;
    }
    const meters = core.takeMeters();
    if (meters) for (let d = 0; d < devices.length; d++) devices[d] = Math.max(devices[d], meters[d]);
  }
  return { finite, peak, devices, rmsDb: 10 * Math.log10(power / frames) };
}

/** The first bar in which every track plays. */
const fullBar = (song: Song) => {
  for (let b = 0; b < song.arrangement.length; b++) if (TRACK_IDS.every((t) => song.arrangement.tracks[t][b] >= 0)) return b;
  throw new Error('no bar with every track');
};

describe('the demo songs through the real engine', () => {
  for (const d of DEMO_SONGS) {
    it(`${d.name}: its full section is clean, as loud as a finished track, and every instrument is in it`, () => {
      const song = d.create();
      const out = play(song, 'song', fullBar(song), 4);
      expect(out.finite).toBe(true);
      // Up against the limiter's ceiling, never over it.
      expect(out.peak).toBeLessThanOrEqual(1);
      expect(out.peak).toBeGreaterThan(0.8);
      // About as loud as the others, so that switching between them is no jump.
      expect(out.rmsDb).toBeGreaterThan(-16.5);
      expect(out.rmsDb).toBeLessThan(-12.5);
      out.devices.forEach((level, i) => expect(level, DEVICE_IDS[i]).toBeGreaterThan(0.03));
    });

    it(`${d.name}: pattern mode plays the same kind of groove from the knobs as they are saved`, () => {
      const song = d.create();
      const out = play(song, 'pattern', 0, 2);
      expect(out.finite).toBe(true);
      expect(out.peak).toBeLessThanOrEqual(1);
      expect(out.rmsDb).toBeGreaterThan(-16.5);
      expect(out.rmsDb).toBeLessThan(-12.5);
      out.devices.forEach((level, i) => expect(level, DEVICE_IDS[i]).toBeGreaterThan(0.03));
    });
  }
});
