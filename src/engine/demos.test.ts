import { describe, expect, it } from 'vitest';
import { DEMO_SONGS } from '../model/demo';
import { DEVICE_IDS, TRACK_IDS } from '../model/ids';
import { PRESETS, presetParams } from '../model/presets';
import type { Song } from '../model/types';
import { LiveCore } from './test/wasm';

const FS = 48000;

/** Play `bars` bars through the engine and report what came out. */
function play(song: Song, mode: 'song' | 'pattern', fromBar: number, bars: number, keep = false) {
  const core = new LiveCore(FS).start(song, mode, fromBar);
  const frames = Math.round((bars * 16 * FS * 60) / (song.tempo * 4));
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  const devices = new Array<number>(DEVICE_IDS.length).fill(0);
  /** The left channel, when it is asked for. */
  const left = new Float32Array(keep ? frames + 128 : 0);
  let peak = 0;
  let finite = true;
  let power = 0;
  for (let done = 0; done < frames; done += 128) {
    core.process(L, R);
    if (keep) left.set(L, done);
    for (let i = 0; i < 128; i++) {
      const m = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (!Number.isFinite(m)) finite = false;
      else if (m > peak) peak = m;
      power += (L[i] * L[i] + R[i] * R[i]) / 2;
    }
    for (const m of core.take()) {
      if (m.t === 'meter') for (let d = 0; d < devices.length; d++) devices[d] = Math.max(devices[d], m.d[d]);
    }
  }
  core.dispose();
  return { finite, peak, devices, left, rmsDb: 10 * Math.log10(power / frames) };
}

/** The first bar in which every track plays (but the sampler: a built-in song has nothing on its pads). */
const fullBar = (song: Song) => {
  for (let b = 0; b < song.arrangement.length; b++) if (TRACK_IDS.every((t) => t === 'sampler' || song.arrangement.tracks[t][b] >= 0)) return b;
  throw new Error('no bar with every track');
};

describe('the demo songs through the engine', () => {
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
      // (All but the sampler: a built-in song has nothing on its pads.)
      out.devices.forEach((level, i) => (DEVICE_IDS[i] === 'sampler' ? expect(level).toBe(0) : expect(level, DEVICE_IDS[i]).toBeGreaterThan(0.03)));
    });

    it(`${d.name}: pattern mode plays the same kind of groove from the knobs as they are saved`, () => {
      const song = d.create();
      const out = play(song, 'pattern', 0, 2);
      expect(out.finite).toBe(true);
      expect(out.peak).toBeLessThanOrEqual(1);
      expect(out.rmsDb).toBeGreaterThan(-16.5);
      expect(out.rmsDb).toBeLessThan(-12.5);
      // (All but the sampler: a built-in song has nothing on its pads.)
      out.devices.forEach((level, i) => (DEVICE_IDS[i] === 'sampler' ? expect(level).toBe(0) : expect(level, DEVICE_IDS[i]).toBeGreaterThan(0.03)));
    });
  }
});

/** The power of what two renders differ by, as a part of the power of the first. */
function apart(a: Float32Array, b: Float32Array) {
  let diff = 0;
  let all = 0;
  for (let i = 0; i < a.length; i++) {
    diff += (a[i] - b[i]) * (a[i] - b[i]);
    all += a[i] * a[i];
  }
  return diff / all;
}

describe('the presets through the engine', () => {
  // What a preset does to a finished song: the first demo, in which every instrument plays.
  const demo = DEMO_SONGS[0];

  for (const device of DEVICE_IDS) {
    for (const preset of PRESETS[device]) {
      const name = [device, preset.group, preset.name].filter(Boolean).join(' ');
      it(`${name}: the instrument is heard, and the song stays clean and about as loud`, () => {
        const song = demo.create();
        Object.assign(song.params, presetParams(device, preset));
        const out = play(song, 'song', fullBar(song), 4);
        expect(out.finite).toBe(true);
        expect(out.peak).toBeLessThanOrEqual(1);
        expect(out.devices[DEVICE_IDS.indexOf(device)]).toBeGreaterThan(0.03);
        expect(out.rmsDb).toBeGreaterThan(-17.5);
        expect(out.rmsDb).toBeLessThan(-11.5);
      });
    }

    it(`${device}: no two of its presets sound the same`, () => {
      const renders = PRESETS[device].map((preset) => {
        const song = demo.create();
        Object.assign(song.params, presetParams(device, preset));
        for (const d of DEVICE_IDS) if (d !== device) song.params[`${d}.mute`] = 1;
        return play(song, 'song', fullBar(song), 2, true).left;
      });
      for (let i = 0; i < renders.length; i++) {
        for (let j = i + 1; j < renders.length; j++) {
          expect(apart(renders[i], renders[j]), `${PRESETS[device][i].name} and ${PRESETS[device][j].name}`).toBeGreaterThan(0.02);
        }
      }
    });
  }

  it('the two modes of the chord synth are two sounds: the same song comes out different in each', () => {
    const chords = DEVICE_IDS.indexOf('chord');
    const [fm, va, again] = [0, 1, 1].map((mode) => {
      const song = demo.create();
      song.params['chord.mode'] = mode;
      for (const d of DEVICE_IDS) if (d !== 'chord') song.params[`${d}.mute`] = 1;
      return play(song, 'song', fullBar(song), 2, true);
    });
    for (const out of [fm, va]) expect(out.devices[chords]).toBeGreaterThan(0.03);
    expect(apart(fm.left, va.left)).toBeGreaterThan(0.5);
    // And a mode is the same sound every time.
    expect(apart(va.left, again.left)).toBe(0);
  });
});
