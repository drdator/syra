/**
 * Sample-accurate step clock.
 *
 * Time is measured in absolute frames (a double holding an integer count of frames rendered
 * since the core was created). The unshuffled grid time of clock step n is
 *
 *     grid(n) = anchorTime + (n - anchorStep) * stepSamples
 *
 * computed by multiplication from an anchor, never by repeated addition, so there is no
 * accumulated drift however long playback runs. A tempo change while running re-anchors the
 * grid so the phase within the current step is kept: if we are a fraction f of the way through
 * the current step, the next step starts after (1 - f) of the NEW step length.
 *
 * Shuffle delays odd steps by shuffle * stepSamples / 3. A step fires at the first whole frame
 * at or after its (shuffled) time; if that frame is already past (e.g. shuffle was reduced
 * inside the swing window) it fires immediately.
 */

/** Absorbs floating point noise so that exact integer times land on themselves. */
const EPS = 1e-6;

export function ceilFrame(t: number): number {
  return Math.ceil(t - EPS) + 0; // + 0 turns -0 into 0
}

export class StepClock {
  stepSamples: number;
  shuffle = 0;
  private anchorStep = 0;
  private anchorTime = 0;
  /** Clock index of the next step to fire (steps since start). */
  next = 0;

  constructor(
    readonly sampleRate: number,
    tempo: number,
  ) {
    this.stepSamples = StepClock.samplesPerStep(sampleRate, tempo);
  }

  static samplesPerStep(sampleRate: number, tempo: number): number {
    return (sampleRate * 60) / tempo / 4;
  }

  start(now: number): void {
    this.anchorStep = 0;
    this.anchorTime = now;
    this.next = 0;
  }

  grid(n: number): number {
    return this.anchorTime + (n - this.anchorStep) * this.stepSamples;
  }

  fireTime(n: number): number {
    const g = this.grid(n);
    return n & 1 ? g + (this.shuffle * this.stepSamples) / 3 : g;
  }

  /** Frame at which the next step fires, never earlier than `now`. */
  nextFireFrame(now: number): number {
    const f = ceilFrame(this.fireTime(this.next));
    return f < now ? now : f;
  }

  /** Change tempo. When `running`, keep the phase within the current step (see above). */
  setTempo(tempo: number, now: number, running: boolean): void {
    const newStep = StepClock.samplesPerStep(this.sampleRate, tempo);
    if (running && this.next > 0) {
      const prevGrid = this.grid(this.next - 1);
      const f = (now - prevGrid) / this.stepSamples;
      this.anchorTime = now + (1 - f) * newStep;
      this.anchorStep = this.next;
    }
    this.stepSamples = newStep;
  }

  advance(): void {
    this.next++;
  }
}
