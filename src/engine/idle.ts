/**
 * When to let the audio rest. A running AudioContext costs the browser real CPU even when it only
 * renders silence (about 10–15% of a core in Chrome on a Mac), so once the transport has stopped
 * and every tail has died away, the engine suspends it, and resumes it for the next sound.
 */

/** Below this peak (-80 dBFS) a meter counts as silent. */
export const SILENT_PEAK = 1e-4;

/** Meter reports in a row (25 a second) that must be stopped and silent: two seconds. */
export const IDLE_REPORTS = 50;

export class IdleWatch {
  private playing = false;
  private quiet = 0;

  constructor(private readonly reports = IDLE_REPORTS) {}

  /** Whether the transport plays (position reports say so on every step; only a change counts). */
  setPlaying(playing: boolean): void {
    if (playing === this.playing) return;
    this.playing = playing;
    this.quiet = 0;
  }

  /** Start counting again (the audio was just woken). */
  reset(): void {
    this.quiet = 0;
  }

  /**
   * One meter report: device and master peaks. True once the transport has been stopped and
   * every peak silent for `reports` reports in a row; then counting starts over.
   */
  report(peaks: ArrayLike<number>): boolean {
    if (this.playing) {
      this.quiet = 0;
      return false;
    }
    for (let i = 0; i < peaks.length; i++) {
      if (!(peaks[i] < SILENT_PEAK)) {
        this.quiet = 0;
        return false;
      }
    }
    if (++this.quiet < this.reports) return false;
    this.quiet = 0;
    return true;
  }
}
