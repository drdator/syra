/**
 * Routing state of one insert effect (a distortion, the pattern filter or the compressor).
 *
 * `want` is where the params say the unit should sit (a target index, -1 = nowhere); `cur` is
 * where it actually sits. A change never jumps: the unit's wet/dry mix ramps down to dry on the
 * old target (still processing it), then the unit is reset, moved to the new target and ramped
 * back up from dry. The ramp is an integer sample counter `pos` in 0..len, mix = pos / len, so
 * the switch moment is an exact frame the core can schedule as an event; that keeps output
 * independent of how process() calls are chunked.
 */
export class InsertSlot {
  cur = -1;
  want = -1;
  pos = 0;
  readonly invLen: number;

  constructor(readonly len: number) {
    this.invLen = 1 / len;
  }

  /**
   * Apply a pending switch whose fade-out has finished. Returns true when the unit has just
   * entered the signal path (the caller must reset it).
   */
  transition(): boolean {
    if (this.cur !== this.want && this.pos === 0) {
      this.cur = this.want;
      return this.cur >= 0;
    }
    return false;
  }

  /** Frames until the fade-out of a pending switch completes, or Infinity. */
  framesToSwitch(): number {
    return this.cur !== this.want && this.cur >= 0 ? this.pos : Infinity;
  }

  /** Fully wet and staying there: the unit can process in place with no blend. */
  steady(): boolean {
    return this.cur === this.want && this.pos === this.len;
  }

  /** Snap to the target state (no ramp). Returns true if the unit is now in the path. */
  settle(): boolean {
    this.cur = this.want;
    this.pos = this.cur >= 0 ? this.len : 0;
    return this.cur >= 0;
  }
}
