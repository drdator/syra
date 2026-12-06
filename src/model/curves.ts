/**
 * What some knobs mean in real units: the engine's own curves, written out here for the panel's
 * readouts (ui/format.ts) and for converting old songs. The engine has them in Rust (the function
 * named at each one); rust/tests/core.rs holds the two together.
 */

const clamp01 = (v: number) => (v > 0 ? (v < 1 ? v : 1) : 0); // NaN -> 0

/**
 * A bass synth's Decay knob (0..1) as the time its filter envelope takes to fall to 5 %, in
 * seconds: 20 ms at 0, 200 ms at the centre, 2 s at 1. (`decay_seconds_for`, dsp/bass/bass_voice.rs)
 */
export function decaySecondsFor(knob: number): number {
  return 0.02 * Math.pow(2.0 / 0.02, clamp01(knob));
}

/**
 * A bass synth's Slide knob as the time constant of the glide, in seconds: 5 ms at 0, 30 ms at
 * the centre, 180 ms at 1. (`slide_tau_for`, dsp/bass/bass_voice.rs)
 */
export function slideTauFor(knob: number): number {
  return 0.03 * Math.pow(6, 2 * clamp01(knob) - 1);
}

/**
 * The reverb's Decay knob as the time its tail takes to fade by 60 dB, in seconds: 0.3 to 10.
 * (`rt60_for`, dsp/fx/reverb.rs)
 */
export function rt60For(decay: number): number {
  return 0.3 * Math.pow(10 / 0.3, clamp01(decay));
}

/** How far from the centre, on each side, a channel's Filter knob does nothing. */
export const FILTER_DEAD = 0.02;

/**
 * A channel's Filter knob (0..1) as a position: 0 = off, -1..0 the low-pass, 0..1 the high-pass.
 * NaN = off. (`filter_position_for`, engine/channel_filter.rs)
 */
export function filterPositionFor(knob: number): number {
  if (!(knob === knob)) return 0;
  const d = knob - 0.5;
  const a = ((d < 0 ? -d : d) - FILTER_DEAD) / (0.5 - FILTER_DEAD);
  // Not above a rounding error either: 0.48 and 0.52, the edges of the zone, are off.
  if (!(a > 1e-9)) return 0;
  const p = a > 1 ? 1 : a;
  return d < 0 ? -p : p;
}

/**
 * The cutoff in Hz at a position (see filterPositionFor); its sign says which filter. The
 * low-pass goes from 20 kHz down to 100 Hz, the high-pass from 20 Hz up to 8 kHz.
 * (`filter_hz_for`, engine/channel_filter.rs)
 */
export function filterHzFor(position: number): number {
  return position < 0 ? 20000 * Math.pow(100 / 20000, -position) : 20 * Math.pow(8000 / 20, position);
}

/**
 * How far a Duck knob pulls a channel down on the beat: 0 = not at all, 1 = to silence. The gain
 * on the beat is 1 - depth = (1 - knob)^2: half-way is -12 dB, three quarters -24 dB.
 * (`duck_depth_for`, engine/ducker.rs)
 */
export function duckDepthFor(knob: number): number {
  const v = clamp01(knob);
  return v * (2 - v);
}

/**
 * The ducker's Release knob as a part of the beat: 0.1 at 0, 0.7 at the centre, 2 at 1,
 * exponential on each side. (`duck_release_beats_for`, engine/ducker.rs)
 */
export function duckReleaseBeatsFor(knob: number): number {
  const v = knob === knob ? clamp01(knob) : 0.5; // NaN -> the centre
  if (v === 0.5) return 0.7;
  return v < 0.5 ? 0.7 * Math.pow(0.1 / 0.7, 1 - 2 * v) : 0.7 * Math.pow(2 / 0.7, 2 * v - 1);
}
