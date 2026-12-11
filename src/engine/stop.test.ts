/**
 * What a stop by hand does to the drums: the kits fade out instead of ringing on.
 */
import { describe, expect, it } from 'vitest';
import { plainSong } from './MessageEngine';
import { song as emptySong } from './test/songs';
import { LiveCore, peakOf } from './test/wasm';

const FS = 48000;
const ms = (n: number) => Math.round((n / 1000) * FS);

/** A long cymbal on a kit, then (with `stop`) a stop 200 ms later; the left channel from the hit. */
function cymbal(device: 0 | 1, stop: boolean, hitAgainAt?: number): Float32Array {
  const core = new LiveCore(FS).start(plainSong(emptySong(120)), 'pattern');
  const voice = device === 0 ? 8 : 7;
  core.send({ t: 'drum', device, voice, accent: false });
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  const out = new Float32Array(ms(600));
  for (let done = 0; done < out.length; done += 128) {
    if (stop && done === Math.floor(ms(200) / 128) * 128) core.send({ t: 'stop' });
    if (hitAgainAt !== undefined && done === Math.floor(ms(hitAgainAt) / 128) * 128) core.send({ t: 'drum', device, voice, accent: false });
    core.process(L, R);
    out.set(L.subarray(0, Math.min(128, out.length - done)), done);
  }
  core.dispose();
  return out;
}

describe('a stop by hand', () => {
  for (const device of [0, 1] as const) {
    it(`fades out what Drum ${'AB'[device]} plays within 50 ms, and a hit after it sounds in full`, () => {
      const at = Math.floor(ms(200) / 128) * 128;
      const ringing = cymbal(device, false);
      const level = peakOf(ringing, at - ms(5), at);
      // Left alone, the cymbal rings on.
      expect(peakOf(ringing, at + ms(60), at + ms(100))).toBeGreaterThan(0.3 * level);

      const stopped = cymbal(device, true);
      // As it was up to the stop, then down from where it was: no cut.
      expect(peakOf(stopped, 0, at)).toBe(peakOf(ringing, 0, at));
      expect(peakOf(stopped, at, at + ms(3))).toBeGreaterThan(0.7 * level);
      expect(peakOf(stopped, at + ms(25), at + ms(30))).toBeLessThan(0.6 * level);
      // (What the mix does after the kit lets a trace of it go on a little.)
      expect(peakOf(stopped, at + ms(51), stopped.length)).toBeLessThan(0.01 * level);

      // Hit again once it has faded out, and while it fades: heard as loud as the first hit.
      const first = peakOf(ringing, 0, ms(100));
      const block = (t: number) => Math.floor(ms(t) / 128) * 128;
      const later = cymbal(device, true, 400);
      expect(peakOf(later, block(400), block(400) + ms(100))).toBeGreaterThan(0.8 * first);
      const during = cymbal(device, true, 220);
      expect(peakOf(during, block(220), block(220) + ms(100))).toBeGreaterThan(0.8 * first);
    });
  }
});
