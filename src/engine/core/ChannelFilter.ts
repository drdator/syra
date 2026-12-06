/**
 * The filter of a mixer channel: one knob, off in the middle, a low-pass to the left and a
 * high-pass to the right (the `<device>.filter` param).
 *
 *   knob     0 ........ 0.48 | 0.5 | 0.52 ........ 1
 *            low-pass        | off |        high-pass
 *            100 Hz .. 20 kHz       20 Hz .. 8 kHz
 *
 * Around the centre the knob does nothing (FILTER_DEAD on each side), so the middle is easy to
 * find. There the channel is not touched at all: a song from before the knob existed renders the
 * same, sample for sample. From the edge of that zone the knob is a position, 0 to 1 on its side
 * (filterPositionFor gives it a sign: below 0 the low-pass, above 0 the high-pass), and the
 * cutoff runs over equal ratios for equal travel (filterHzFor):
 *
 *   low-pass : 20 kHz * 0.005^position   (0 / 0.25 / 0.5 / 0.75 / 1 = 20 k / 5.3 k / 1.4 k / 376 / 100 Hz)
 *   high-pass: 20 Hz * 400^position      (0 / 0.25 / 0.5 / 0.75 / 1 = 20 / 89 / 400 / 1.8 k / 8 k Hz)
 *
 * Filter: a trapezoidal-integrated state-variable filter (Zavalishin's topology-preserving
 * transform), 12 dB per octave, with no resonance (Q = 0.707, the flattest passband). It stays
 * stable however fast its cutoff moves. Its two outputs come from the same state: the low-pass,
 * and the high-pass as input - k * band - low.
 *
 * No clicks: the position glides (a 15 ms one-pole, advanced per sample, so the output does not
 * depend on how the caller chunks its calls). Over the first tenth of a side (FILTER_EDGE) the
 * filtered signal is faded in over the dry one, so leaving the centre starts from the untouched
 * signal; the state is cleared whenever the filter starts on a side.
 */
import { smoothCoef } from '../../dsp/util';

/** How far from the centre, on each side, the knob does nothing. */
export const FILTER_DEAD = 0.02;
/** The part of a side over which the filtered signal fades in. */
export const FILTER_EDGE = 0.1;
const LP_TOP_HZ = 20000;
const LP_RATIO = 100 / 20000;
const HP_BOTTOM_HZ = 20;
const HP_RATIO = 8000 / 20;
const SMOOTH_SECONDS = 0.015;
/** 1 / Q for Q = 1 / sqrt(2): no resonant peak. */
const K = Math.SQRT2;

/** The knob (0..1) as a position: 0 = off, -1..0 the low-pass, 0..1 the high-pass. NaN = off. */
export function filterPositionFor(knob: number): number {
  if (!(knob === knob)) return 0;
  const d = knob - 0.5;
  const a = ((d < 0 ? -d : d) - FILTER_DEAD) / (0.5 - FILTER_DEAD);
  // Not above a rounding error either: 0.48 and 0.52, the edges of the zone, are off.
  if (!(a > 1e-9)) return 0;
  const p = a > 1 ? 1 : a;
  return d < 0 ? -p : p;
}

/** The cutoff in Hz at a position (see filterPositionFor); its sign says which filter. */
export function filterHzFor(position: number): number {
  return position < 0 ? LP_TOP_HZ * Math.pow(LP_RATIO, -position) : HP_BOTTOM_HZ * Math.pow(HP_RATIO, position);
}

export class ChannelFilter {
  /** Where the knob says to be, and where the glide is. */
  private target = 0;
  private pos = 0;
  /** The position the coefficients below were made for. */
  private cPos = 0;
  private a1 = 0;
  private a2 = 0;
  private a3 = 0;
  /** How much of the filtered signal is heard, 0..1. */
  private mix = 0;
  private ic1 = 0;
  private ic2 = 0;
  private readonly smooth: number;
  private readonly piOverFs: number;
  private readonly maxHz: number;

  constructor(sampleRate: number) {
    this.smooth = smoothCoef(SMOOTH_SECONDS, sampleRate);
    this.piOverFs = Math.PI / sampleRate;
    this.maxHz = Math.min(0.45 * sampleRate, 20000);
  }

  /** The knob, 0..1 (0.5 = off). */
  set(knob: number): void {
    this.target = filterPositionFor(knob);
  }

  /** True while the channel is not touched: the knob is in the middle and the glide has arrived. */
  get off(): boolean {
    return this.pos === 0 && this.target === 0;
  }

  /** Jump to where the knob is, with a cleared state (a fresh render starts settled). */
  settle(): void {
    this.pos = this.target;
    this.cPos = 0;
    this.ic1 = 0;
    this.ic2 = 0;
  }

  /** Process mono in place. */
  process(buf: Float32Array, from: number, to: number): void {
    const target = this.target;
    let pos = this.pos;
    if (pos === 0 && target === 0) return;
    const c = this.smooth;
    let cPos = this.cPos;
    let a1 = this.a1;
    let a2 = this.a2;
    let a3 = this.a3;
    let mix = this.mix;
    let ic1 = this.ic1;
    let ic2 = this.ic2;
    for (let i = from; i < to; i++) {
      if (pos !== target) {
        pos += (target - pos) * c;
        if (target - pos < 1e-6 && pos - target < 1e-6) pos = target;
      }
      if (pos !== cPos) {
        // Starting on a side (from the centre or from the other side): from a cleared state.
        if (!(pos * cPos > 0)) {
          ic1 = 0;
          ic2 = 0;
        }
        cPos = pos;
        if (pos !== 0) {
          const a = pos < 0 ? -pos : pos;
          let hz = filterHzFor(pos);
          if (hz > this.maxHz) hz = this.maxHz;
          const g = Math.tan(hz * this.piOverFs);
          a1 = 1 / (1 + g * (g + K));
          a2 = g * a1;
          a3 = g * a2;
          const u = a / FILTER_EDGE;
          mix = u < 1 ? u * u * (3 - 2 * u) : 1;
        }
      }
      if (pos === 0) continue;

      let x = buf[i];
      if (!(x === x) || x > 1e6 || x < -1e6) x = 0;
      const v3 = x - ic2;
      const v1 = a1 * ic1 + a2 * v3;
      const v2 = ic2 + a2 * ic1 + a3 * v3;
      ic1 = 2 * v1 - ic1;
      ic2 = 2 * v2 - ic2;
      if (ic1 < 1e-20 && ic1 > -1e-20) ic1 = 0;
      if (ic2 < 1e-20 && ic2 > -1e-20) ic2 = 0;
      const y = pos < 0 ? v2 : x - K * v1 - v2;
      buf[i] = mix < 1 ? x + mix * (y - x) : y;
    }
    this.pos = pos;
    this.cPos = cPos;
    this.a1 = a1;
    this.a2 = a2;
    this.a3 = a3;
    this.mix = mix;
    this.ic1 = ic1;
    this.ic2 = ic2;
  }
}
