/**
 * The ducker: a fake side chain.
 *
 * The sequencer triggers one envelope, shared by all channels: on every beat (quarter note), or
 * on every bass drum hit of one of the drum machines (the `duck.source` param). It says how
 * ducked the mix is, from 0 (not at all) to 1 (as far as it goes):
 *
 *     1 |  _
 *       | / \_
 *       |/    \_
 *       |       \__
 *     0 +----------\_____________  -> time
 *       ^ trigger  ^ release (default 70 % of a beat)
 *
 *   attack : DUCK_ATTACK_SECONDS up to 1, from wherever the envelope was (no click when a
 *            trigger arrives before the last one has let go: bass drums a step apart, or a tempo jump);
 *   release: back to 0 over a part of a beat at the tempo of the trigger (`duck.release`,
 *            duckReleaseBeatsFor), along a curve picked by `duck.shape` (releaseCurve):
 *              shape 0   : eases back from the moment it is down (a soft pump);
 *              shape 0.5 : a smoothstep (the default): its flat start holds the duck for the length of
 *                          a kick drum's body, and by the off-beat only about a fifth of it is left;
 *              shape 1   : stays down most of the way, then snaps back (a hard side-chain compressor).
 *            Release and shape are taken at a trigger and kept until the next one, so turning
 *            them never makes a dip jump.
 *
 * A channel multiplies its signal by 1 - depth * envelope, where depth comes from its Duck knob
 * (duckDepthFor). The envelope is a function of whole frames since the trigger only, so the
 * output does not depend on how the caller chunks its calls.
 */

export const DUCK_ATTACK_SECONDS = 0.005;
/** The release at the knob's centre (its default), as a part of the beat. */
export const DUCK_RELEASE_BEATS = 0.7;
/** The release at the ends of its knob, as parts of the beat. */
export const DUCK_RELEASE_MIN_BEATS = 0.1;
export const DUCK_RELEASE_MAX_BEATS = 2;

const clamp01 = (v: number) => (v > 0 ? (v < 1 ? v : 1) : 0); // NaN -> 0

/**
 * How far the Duck knob pulls a channel down on the beat: 0 = not at all, 1 = to silence.
 * The gain on the beat is 1 - depth = (1 - knob)^2: half-way is -12 dB, three quarters -24 dB.
 */
export function duckDepthFor(knob: number): number {
  const v = clamp01(knob);
  return v * (2 - v);
}

/**
 * The Release knob as a part of the beat: 0.1 at 0, 0.7 at the centre, 2 at 1, exponential on
 * each side. Longer than a beat, a duck that is set off on every beat never quite comes back up.
 */
export function duckReleaseBeatsFor(knob: number): number {
  const v = knob === knob ? clamp01(knob) : 0.5; // NaN -> the centre
  if (v === 0.5) return DUCK_RELEASE_BEATS;
  return v < 0.5
    ? DUCK_RELEASE_BEATS * Math.pow(DUCK_RELEASE_MIN_BEATS / DUCK_RELEASE_BEATS, 1 - 2 * v)
    : DUCK_RELEASE_BEATS * Math.pow(DUCK_RELEASE_MAX_BEATS / DUCK_RELEASE_BEATS, 2 * v - 1);
}

/**
 * How far back up the release has come, 0..1, a part x (0..1) of the way through it, for the
 * Shape knob s. Between the three curves of the ends and the centre it blends linearly, so every
 * shape rises steadily from 0 to 1.
 */
export function releaseCurve(x: number, s: number): number {
  const smooth = x * x * (3 - 2 * x);
  if (s === 0.5) return smooth;
  if (s < 0.5) {
    const y = 1 - x;
    const ease = 1 - y * y * y; // back up fast at first, then gently
    return ease + (smooth - ease) * 2 * s;
  }
  const x2 = x * x;
  const hold = x2 * x2; // stays down, then snaps back
  return smooth + (hold - smooth) * (2 * s - 1);
}

export class Ducker {
  private readonly attack: number;
  /** Release length in frames. */
  private len = 1;
  /** Frames since the trigger; attack + len or more = at rest. */
  private pos: number;
  /** The envelope's value when it was triggered. */
  private from = 0;
  /** Release (in beats) and shape for the next trigger. */
  private releaseBeats = DUCK_RELEASE_BEATS;
  private nextShape = 0.5;
  /** The shape of the release under way. */
  private shape = 0.5;

  constructor(sampleRate: number) {
    this.attack = Math.max(1, Math.round(DUCK_ATTACK_SECONDS * sampleRate));
    this.pos = this.attack + this.len;
  }

  /** True while the envelope is not at rest. */
  get active(): boolean {
    return this.pos < this.attack + this.len;
  }

  /** The Release knob (0..1); used from the next trigger on. */
  setRelease(knob: number): void {
    this.releaseBeats = duckReleaseBeatsFor(knob);
  }

  /** The Shape knob (0..1); used from the next trigger on. */
  setShape(knob: number): void {
    this.nextShape = knob === knob ? clamp01(knob) : 0.5;
  }

  /** Start the envelope at the next frame. `beatFrames` is the length of a beat at the current tempo. */
  trigger(beatFrames: number): void {
    this.from = this.valueAt(this.pos - 1);
    const len = Math.round(this.releaseBeats * beatFrames);
    this.len = len >= 1 ? len : 1; // NaN -> 1
    this.shape = this.nextShape;
    this.pos = 0;
  }

  /** Back to rest at once (a fresh render). */
  reset(): void {
    this.from = 0;
    this.pos = this.attack + this.len;
  }

  /** Write the envelope for frames a .. b - 1 and move on. Returns false if it is all zeros. */
  render(out: Float32Array, a: number, b: number): boolean {
    const end = this.attack + this.len;
    let pos = this.pos;
    if (pos >= end) {
      out.fill(0, a, b);
      return false;
    }
    const attack = this.attack;
    const from = this.from;
    const up = 1 - from;
    const invA = 1 / attack;
    const invL = 1 / this.len;
    const s = this.shape;
    for (let j = a; j < b; j++) {
      if (pos < attack) {
        const u = (pos + 1) * invA;
        out[j] = from + up * u * u * (3 - 2 * u);
      } else if (pos < end) {
        out[j] = 1 - releaseCurve((pos - attack + 1) * invL, s);
      } else {
        out[j] = 0;
      }
      pos++;
    }
    this.pos = pos < end ? pos : end;
    return true;
  }

  /** Move on by n frames without writing anything. */
  skip(n: number): void {
    const end = this.attack + this.len;
    const pos = this.pos + n;
    this.pos = pos < end ? pos : end;
  }

  /** The envelope `pos` frames after the trigger (before it: the value it started from). */
  private valueAt(pos: number): number {
    if (pos < 0) return this.from;
    if (pos < this.attack) {
      const u = (pos + 1) / this.attack;
      return this.from + (1 - this.from) * u * u * (3 - 2 * u);
    }
    if (pos >= this.attack + this.len) return 0;
    return 1 - releaseCurve((pos - this.attack + 1) / this.len, this.shape);
  }
}
