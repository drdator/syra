/**
 * Fixed-capacity FIFO of position records, pre-allocated so the audio thread never allocates
 * to report a position. The caller (worklet, renderer, test) drains it after process().
 * If it is not drained and fills up, the oldest records are overwritten (the newest position
 * is always the most useful one).
 */
import { TRACK_IDS } from '../../model/ids';

export interface PositionRecord {
  /** Absolute frame at which this position took effect. */
  frame: number;
  playing: boolean;
  /** 0 = pattern, 1 = song */
  mode: number;
  step: number;
  /** The tempo playing, bpm. */
  tempo: number;
  /** Bars cut off the front of the arrangement so far (see SynthCore.shiftBack). */
  trimmed: number;
  /** Active pattern per track, TRACK_IDS order, -1 = silent. */
  readonly active: Int16Array;
}

export class PositionQueue {
  private readonly slots: PositionRecord[];
  private head = 0;
  private count = 0;
  /** Number of records overwritten because the queue was full (diagnostics). */
  dropped = 0;

  constructor(readonly capacity = 64) {
    this.slots = Array.from({ length: capacity }, () => ({
      frame: 0,
      playing: false,
      mode: 0,
      step: 0,
      tempo: 120,
      trimmed: 0,
      active: new Int16Array(TRACK_IDS.length),
    }));
  }

  get size(): number {
    return this.count;
  }

  /** Reserve the next slot for writing. */
  push(): PositionRecord {
    if (this.count === this.capacity) {
      this.head = (this.head + 1) % this.capacity;
      this.count--;
      this.dropped++;
    }
    const slot = this.slots[(this.head + this.count) % this.capacity];
    this.count++;
    return slot;
  }

  /** Oldest record, or null if empty. The returned object is reused: copy what you need. */
  shift(): PositionRecord | null {
    if (this.count === 0) return null;
    const slot = this.slots[this.head];
    this.head = (this.head + 1) % this.capacity;
    this.count--;
    return slot;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }
}
