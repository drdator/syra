/**
 * ChordSynth: the polyphonic synth of the chord track.
 *
 * It has one sound engine per mode (CHORD_MODES): FM (FmChord: two sines, one bending the other)
 * and Analog (AnalogChord: sawtooth and pulse waves through a low-pass filter). Each engine has
 * eight voices of its own and plays chords the same way (ChordEngine): all the notes at once, and
 * the tail of the last chord sounds on under the next.
 *
 * The controls keep their job in every mode, and every engine hears all of them: the selector
 * (`ratio`: the FM ratio, the analog wave), how bright a note is struck (`fm`: the FM index, the
 * filter's cutoff), how fast it mellows (`decay`), Attack, Release, Detune and Accent.
 *
 * Mode only counts for the chords struck after it was changed. A chord that is held goes on in
 * the engine it was struck in until it is let go or the next chord comes, and its tail rings out
 * there, under the first chord of the new mode. So changing mode never cuts or clicks.
 */
import { CHORD_MODES, CHORD_MODE_FM } from '../../model/chords';
import type { ChordSynthParam } from '../../model/ids';
import type { ChordSynthDsp } from '../types';
import { AnalogChord } from './AnalogChord';
import type { ChordEngine } from './ChordEngine';
import { FmChord } from './FmChord';

export { CHORD_VOICES, chordAttackSecondsFor, chordDecaySecondsFor, chordDetuneCentsFor, chordReleaseSecondsFor } from './ChordEngine';
export { chordIndexFor } from './FmChord';
export { chordCutoffHzFor, chordEnvOctavesFor } from './AnalogChord';

export class ChordSynth implements ChordSynthDsp {
  /** In CHORD_MODES order. */
  private readonly engines: readonly ChordEngine[];
  private mode = CHORD_MODE_FM;

  constructor(sampleRate: number) {
    this.engines = [new FmChord(sampleRate), new AnalogChord(sampleRate)];
    if (this.engines.length !== CHORD_MODES.length) throw new Error('ChordSynth: one engine per mode in CHORD_MODES');
  }

  setParam(name: ChordSynthParam, value: number): void {
    if (name === 'mode') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      const m = Math.round(value);
      this.mode = m < 0 ? 0 : m >= this.engines.length ? this.engines.length - 1 : m;
      return;
    }
    for (let m = 0; m < this.engines.length; m++) this.engines[m].setParam(name, value);
  }

  noteOn(notes: ArrayLike<number>, count: number, accent: boolean, legato: boolean): void {
    // What another engine still holds was struck before the mode changed: the new chord takes over.
    for (let m = 0; m < this.engines.length; m++) if (m !== this.mode) this.engines[m].noteOff();
    this.engines[this.mode].noteOn(notes, count, accent, legato);
  }

  noteOff(): void {
    for (let m = 0; m < this.engines.length; m++) this.engines[m].noteOff();
  }

  process(out: Float32Array, from: number, to: number): void {
    if (to <= from) return;
    out.fill(0, from, to);
    for (let m = 0; m < this.engines.length; m++) this.engines[m].render(out, from, to);
  }

  reset(): void {
    for (let m = 0; m < this.engines.length; m++) this.engines[m].reset();
  }

  /** Number of voices that are making sound, in all engines (for tests and meters). */
  get activeVoices(): number {
    let n = 0;
    for (let m = 0; m < this.engines.length; m++) n += this.engines[m].activeVoices;
    return n;
  }
}
