import { describe, expect, it } from 'vitest';
import { DUCK_ATTACK_SECONDS, DUCK_RELEASE_BEATS, Ducker, duckDepthFor, duckReleaseBeatsFor, releaseCurve } from './Ducker';

const FS = 48000;
const ATTACK = Math.round(DUCK_ATTACK_SECONDS * FS);
const BEAT = 24000; // 120 bpm
const RELEASE = Math.round(DUCK_RELEASE_BEATS * BEAT);

function take(d: Ducker, n: number, chunk = n): Float32Array {
  const out = new Float32Array(n);
  for (let a = 0; a < n; a += chunk) d.render(out, a, Math.min(n, a + chunk));
  return out;
}

describe('duckDepthFor', () => {
  it('goes from nothing to silence, with -12 dB half-way', () => {
    expect(duckDepthFor(0)).toBe(0);
    expect(duckDepthFor(1)).toBe(1);
    expect(20 * Math.log10(1 - duckDepthFor(0.5))).toBeCloseTo(-12.04, 2);
    expect(20 * Math.log10(1 - duckDepthFor(0.75))).toBeCloseTo(-24.08, 2);
    for (let v = 0; v < 1; v += 0.01) expect(duckDepthFor(v + 0.01)).toBeGreaterThan(duckDepthFor(v));
  });

  it('survives values that are not a knob position', () => {
    expect(duckDepthFor(-3)).toBe(0);
    expect(duckDepthFor(7)).toBe(1);
    expect(duckDepthFor(NaN)).toBe(0);
    expect(duckDepthFor(Infinity)).toBe(1);
  });
});

describe('Ducker', () => {
  it('is at rest until it is triggered', () => {
    const d = new Ducker(FS);
    expect(d.active).toBe(false);
    const out = new Float32Array(64).fill(9);
    expect(d.render(out, 8, 56)).toBe(false);
    expect(Array.from(out.subarray(8, 56)).every((v) => v === 0)).toBe(true);
    // Only the range asked for is written.
    expect(out[7]).toBe(9);
    expect(out[56]).toBe(9);
  });

  it('goes all the way down within the attack, then lets go over 70 % of the beat', () => {
    const d = new Ducker(FS);
    d.trigger(BEAT);
    expect(d.active).toBe(true);
    const e = take(d, BEAT);
    // Attack: a smooth rise without a jump, complete after 5 ms.
    expect(e[0]).toBeGreaterThan(0);
    expect(e[0]).toBeLessThan(0.001);
    for (let i = 1; i < ATTACK; i++) expect(e[i]).toBeGreaterThan(e[i - 1]);
    expect(e[ATTACK - 1]).toBe(1);
    // Release: never rises, has no step, and ends exactly at zero.
    let maxStep = 0;
    for (let i = ATTACK; i < BEAT; i++) {
      expect(e[i]).toBeLessThanOrEqual(e[i - 1]);
      maxStep = Math.max(maxStep, e[i - 1] - e[i]);
    }
    expect(maxStep).toBeLessThan(2 / RELEASE);
    expect(e[ATTACK + RELEASE - 2]).toBeGreaterThan(0);
    expect(e[ATTACK + RELEASE - 1]).toBe(0);
    expect(e[BEAT - 1]).toBe(0);
    expect(d.active).toBe(false);
  });

  it('holds the duck through a kick drum and is mostly back by the off-beat', () => {
    const d = new Ducker(FS);
    d.trigger(BEAT);
    const e = take(d, BEAT);
    const at = (ms: number) => e[Math.round((ms / 1000) * FS)];
    expect(at(30)).toBeGreaterThan(0.95); // 30 ms in: still down
    expect(at(60)).toBeGreaterThan(0.85);
    expect(e[BEAT / 4]).toBeGreaterThan(0.6); // the sixteenth after the beat is clearly ducked
    expect(e[BEAT / 4]).toBeLessThan(0.8);
    expect(e[BEAT / 2]).toBeLessThan(0.25); // the off-beat is almost free
    expect(e[(3 * BEAT) / 4]).toBe(0); // the last sixteenth is free
  });

  it('follows the tempo: the release is a part of the beat, the attack is not', () => {
    const slow = new Ducker(FS);
    const fast = new Ducker(FS);
    slow.trigger(2 * BEAT);
    fast.trigger(BEAT / 2);
    const s = take(slow, 2 * BEAT);
    const f = take(fast, BEAT / 2);
    expect(s[ATTACK - 1]).toBe(1);
    expect(f[ATTACK - 1]).toBe(1);
    for (const part of [0.1, 0.25, 0.5, 0.65]) {
      expect(s[ATTACK + Math.round(part * 2 * BEAT)]).toBeCloseTo(f[ATTACK + Math.round((part * BEAT) / 2)], 3);
    }
  });

  it('a beat that arrives early starts from where the envelope is: no jump', () => {
    const d = new Ducker(FS);
    d.trigger(BEAT);
    const first = take(d, 9000); // partly released
    const before = first[8999];
    expect(before).toBeGreaterThan(0.3);
    expect(before).toBeLessThan(0.9);
    d.trigger(BEAT);
    const e = take(d, BEAT);
    expect(Math.abs(e[0] - before)).toBeLessThan(0.001);
    for (let i = 1; i < ATTACK; i++) expect(e[i]).toBeGreaterThanOrEqual(e[i - 1]);
    expect(e[ATTACK - 1]).toBe(1);
    // Two triggers on the same frame are one.
    d.trigger(BEAT);
    d.trigger(BEAT);
    const again = take(d, BEAT);
    expect(Array.from(again)).toEqual(Array.from(take(triggered(), BEAT)));
  });

  it('does not depend on how the calls are cut up, and skipping moves on like rendering', () => {
    const whole = take(triggered(), BEAT + 500);
    for (const chunk of [1, 7, 128, 1000]) expect(Array.from(take(triggered(), BEAT + 500, chunk)), `chunk ${chunk}`).toEqual(Array.from(whole));
    const d = triggered();
    d.skip(3000);
    const rest = take(d, 2000);
    expect(Array.from(rest)).toEqual(Array.from(whole.subarray(3000, 5000)));
    d.skip(10 * BEAT);
    expect(d.active).toBe(false);
    d.skip(Number.MAX_SAFE_INTEGER);
    expect(take(d, 4)[3]).toBe(0);
  });

  it('reset brings it to rest, and a beat of no length does no harm', () => {
    const d = triggered();
    take(d, 1000);
    d.reset();
    expect(d.active).toBe(false);
    expect(take(d, 8)[0]).toBe(0);
    for (const beat of [0, -5, NaN, 1e-9]) {
      d.trigger(beat);
      const e = take(d, ATTACK + 4);
      expect(e.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
      expect(e[ATTACK - 1]).toBe(1);
      expect(e[ATTACK + 3]).toBe(0);
    }
  });

  it('works at other sample rates', () => {
    for (const fs of [22050, 44100, 96000]) {
      const d = new Ducker(fs);
      d.trigger(fs / 2);
      const e = take(d, fs / 2);
      const attack = Math.round(DUCK_ATTACK_SECONDS * fs);
      expect(e[attack - 1]).toBe(1);
      expect(e[attack + Math.round(DUCK_RELEASE_BEATS * (fs / 2)) - 1]).toBe(0);
      expect(e[Math.round(fs / 4)]).toBeLessThan(0.25);
    }
  });
});

function triggered(): Ducker {
  const d = new Ducker(FS);
  d.trigger(BEAT);
  return d;
}

describe('duckReleaseBeatsFor', () => {
  it('goes from a tenth of a beat to two beats, with the old 0.7 in the centre', () => {
    expect(duckReleaseBeatsFor(0)).toBeCloseTo(0.1, 12);
    expect(duckReleaseBeatsFor(0.5)).toBe(DUCK_RELEASE_BEATS);
    expect(duckReleaseBeatsFor(1)).toBeCloseTo(2, 12);
    for (let v = 0; v < 1; v += 0.01) expect(duckReleaseBeatsFor(v + 0.01)).toBeGreaterThan(duckReleaseBeatsFor(v));
    // No jump at the centre, where the two halves meet.
    expect(duckReleaseBeatsFor(0.4999999)).toBeCloseTo(0.7, 5);
    expect(duckReleaseBeatsFor(0.5000001)).toBeCloseTo(0.7, 5);
    expect(duckReleaseBeatsFor(-1)).toBeCloseTo(0.1, 12);
    expect(duckReleaseBeatsFor(5)).toBeCloseTo(2, 12);
    expect(duckReleaseBeatsFor(NaN)).toBe(DUCK_RELEASE_BEATS);
  });
});

describe('releaseCurve', () => {
  const xs = Array.from({ length: 201 }, (_, i) => i / 200);

  it('every shape rises steadily from 0 to 1, and the centre is the smoothstep', () => {
    for (const s of [0, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 1]) {
      expect(releaseCurve(0, s), `shape ${s}`).toBeCloseTo(0, 12);
      expect(releaseCurve(1, s), `shape ${s}`).toBeCloseTo(1, 12);
      for (let i = 1; i < xs.length; i++) expect(releaseCurve(xs[i], s)).toBeGreaterThanOrEqual(releaseCurve(xs[i - 1], s));
    }
    for (const x of xs) expect(releaseCurve(x, 0.5)).toBe(x * x * (3 - 2 * x));
  });

  it('soft is back up early, hard stays down long; the knob moves between them steadily', () => {
    // A quarter of the way through the release:
    expect(releaseCurve(0.25, 0)).toBeGreaterThan(0.55); // soft: more than half way back
    expect(releaseCurve(0.25, 0.5)).toBeCloseTo(0.156, 3);
    expect(releaseCurve(0.25, 1)).toBeLessThan(0.01); // hard: still all but fully down
    // Three quarters of the way:
    expect(releaseCurve(0.75, 0)).toBeGreaterThan(0.98);
    expect(releaseCurve(0.75, 1)).toBeLessThan(0.33);
    for (const x of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      for (let s = 0; s < 1; s += 0.05) expect(releaseCurve(x, s + 0.05)).toBeLessThanOrEqual(releaseCurve(x, s) + 1e-12);
    }
  });
});

describe('Ducker release and shape', () => {
  it('at the knobs\' centres it is exactly what it was before them', () => {
    const plain = triggered();
    const set = new Ducker(FS);
    set.setRelease(0.5);
    set.setShape(0.5);
    set.trigger(BEAT);
    expect(Array.from(take(set, BEAT))).toEqual(Array.from(take(plain, BEAT)));
  });

  it('Release sets how long it takes to come back up', () => {
    for (const [knob, beats] of [[0, 0.1], [0.25, 0.7 * Math.sqrt(0.1 / 0.7)], [1, 2]] as const) {
      const d = new Ducker(FS);
      d.setRelease(knob);
      d.trigger(BEAT);
      const len = Math.round(beats * BEAT);
      const e = take(d, ATTACK + len + 10);
      expect(e[ATTACK + len - 2], `knob ${knob}`).toBeGreaterThan(0);
      expect(e[ATTACK + len - 1], `knob ${knob}`).toBe(0);
    }
  });

  it('a release longer than the beat is carried into the next trigger without a jump', () => {
    const d = new Ducker(FS);
    d.setRelease(1); // two beats
    d.trigger(BEAT);
    const first = take(d, BEAT);
    expect(first[BEAT - 1]).toBeGreaterThan(0.5); // far from back up when the next beat comes
    d.trigger(BEAT);
    const second = take(d, BEAT);
    expect(Math.abs(second[0] - first[BEAT - 1])).toBeLessThan(0.001);
    expect(second[ATTACK - 1]).toBe(1);
  });

  it('Shape sets the curve: soft is up early, hard is down late', () => {
    const run = (shape: number) => {
      const d = new Ducker(FS);
      d.setShape(shape);
      d.trigger(BEAT);
      return take(d, BEAT);
    };
    const soft = run(0);
    const mid = run(0.5);
    const hard = run(1);
    const quarter = ATTACK + Math.round(0.25 * 0.7 * BEAT);
    expect(soft[quarter]).toBeLessThan(0.45);
    expect(mid[quarter]).toBeCloseTo(1 - 0.156, 2);
    expect(hard[quarter]).toBeGreaterThan(0.99);
    // All of them are all the way down after the attack and back up at the same moment.
    for (const e of [soft, hard]) {
      expect(e[ATTACK - 1]).toBe(1);
      expect(e[ATTACK + RELEASE - 1]).toBe(0);
    }
    // And none of them clicks.
    for (const e of [soft, mid, hard]) {
      let maxStep = 0;
      for (let i = ATTACK; i < BEAT; i++) maxStep = Math.max(maxStep, Math.abs(e[i] - e[i - 1]));
      expect(maxStep).toBeLessThan(5 / RELEASE);
    }
  });

  it('turning the knobs changes the next dip, not the one under way', () => {
    const d = triggered();
    const head = take(d, 3000);
    d.setRelease(1);
    d.setShape(1);
    const rest = take(d, BEAT - 3000);
    const whole = take(triggered(), BEAT);
    expect([...head, ...rest]).toEqual(Array.from(whole));
    d.trigger(BEAT);
    const next = take(d, 2 * BEAT);
    expect(next[ATTACK + RELEASE]).toBeGreaterThan(0.9); // hard and two beats long now
  });

  it('survives values that are not a knob position', () => {
    for (const v of [NaN, -3, 7, Infinity, -Infinity]) {
      const d = new Ducker(FS);
      d.setRelease(v);
      d.setShape(v);
      d.trigger(BEAT);
      const e = take(d, 3 * BEAT);
      expect(e.every((x) => Number.isFinite(x) && x >= 0 && x <= 1), String(v)).toBe(true);
      expect(e[3 * BEAT - 1]).toBe(0);
    }
  });

  it('does not depend on how the calls are cut up, at any setting', () => {
    for (const [r, s] of [[0, 0], [1, 1], [0.3, 0.8]]) {
      const make = () => {
        const d = new Ducker(FS);
        d.setRelease(r);
        d.setShape(s);
        d.trigger(BEAT);
        return d;
      };
      const whole = take(make(), 2 * BEAT);
      for (const chunk of [1, 77, 128]) expect(Array.from(take(make(), 2 * BEAT, chunk))).toEqual(Array.from(whole));
    }
  });
});
