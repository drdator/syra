import { onCleanup, onMount } from 'solid-js';

/**
 * Painting in a bass or chord roll with the mouse: keep the button down and move across the steps.
 *   among the notes         draws: every step crossed takes the note of the row the pointer is
 *                           on. Started on a note that is there, it erases instead.
 *   along a row of settings the first step is switched, and the steps crossed are set the same,
 *                           whatever row the pointer strays into.
 *   the right button        erases the notes, or switches the setting off.
 *   with Option (Alt)       repeats the step it started on, whole, on every step crossed. From
 *                           the list of a step in the Chord row, which a press alone opens, it
 *                           repeats that chord only: the chords crossed become of its kind, on
 *                           the notes they have, and a step with no chord is left without.
 * A drag is one undo step. A finger does not paint: moved across the roll it scrolls, and its
 * tap is a click, as is a key press on a cell.
 */
export interface RollEdits<F extends string, S> {
  /** The note on a step, or null where there is none. */
  note(step: number): number | null;
  /** Put a note on a step. */
  draw(step: number, note: number): void;
  /** Take the note of a step away. */
  erase(step: number): void;
  /** Play a step, to hear what was drawn. */
  hear(step: number): void;
  flag(step: number, flag: F): boolean;
  setFlag(step: number, flag: F, on: boolean): void;
  /** A step as it is, and that step written onto another. */
  read(step: number): S;
  write(step: number, from: S): void;
  /**
   * Where the roll has a row of lists (the chords): the chord of a step for a drag from its list
   * to paint with, or null where the step has none; and that chord given to another step.
   */
  chord?: { from(step: number): number | null; paint(step: number, chord: number): void };
  /** Around the edits of one drag. */
  begin(): void;
  end(): void;
}

type Stroke<F, S> =
  | { kind: 'draw'; step: number; note: number }
  | { kind: 'erase'; step: number }
  | { kind: 'flag'; step: number; flag: F; on: boolean }
  | { kind: 'copy'; step: number; from: S }
  | { kind: 'chord'; step: number; chord: number };

export function createRollPainter<F extends string, S>(edits: RollEdits<F, S>) {
  let stroke: Stroke<F, S> | null = null;
  let roll: HTMLElement | null = null;
  /** Whether the last press was dealt with here: the click that follows it is not one more edit. */
  let pressed = false;

  const stop = () => {
    if (!stroke) return;
    stroke = null;
    roll = null;
    edits.end();
  };
  onMount(() => {
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    onCleanup(() => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
      stop();
    });
  });

  /** The cell of a step the event is on: a note, a setting or the list of its chord. */
  const cellOf = (e: Event) => {
    const cell = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-step]') ?? null;
    return cell && Number.isInteger(Number(cell.dataset.step)) ? cell : null;
  };

  return {
    /** Call from the pointerdown of the columns of the roll. */
    down(e: PointerEvent, cols: HTMLElement) {
      pressed = false;
      if (e.pointerType === 'touch') return;
      // Ctrl-click is the right button of a Mac with one.
      const second = e.button === 2 || (e.button === 0 && e.ctrlKey);
      if (e.button !== 0 && !second) return;
      const cell = cellOf(e);
      const flag = cell?.dataset.flag as F | undefined;
      const note = cell?.dataset.note;
      if (!cell) return;
      const step = Number(cell.dataset.step);
      if (flag === undefined && note === undefined) {
        // The list of a step. A press opens it, which is not for here; with Option it stays shut
        // (see hold) and the chord of the step is painted along the row.
        const chord = e.altKey && !second && cell.dataset.chord !== undefined ? (edits.chord?.from(step) ?? null) : null;
        if (chord === null) return;
        stop();
        roll = cols;
        edits.begin();
        stroke = { kind: 'chord', step, chord };
        return;
      }
      stop();
      pressed = true;
      roll = cols;
      edits.begin();
      if (e.altKey && !second) {
        stroke = { kind: 'copy', step, from: edits.read(step) };
      } else if (flag !== undefined) {
        const on = !second && !edits.flag(step, flag);
        edits.setFlag(step, flag, on);
        stroke = { kind: 'flag', step, flag, on };
      } else if (second || edits.note(step) === Number(note)) {
        edits.erase(step);
        stroke = { kind: 'erase', step };
      } else {
        edits.draw(step, Number(note));
        edits.hear(step);
        stroke = { kind: 'draw', step, note: Number(note) };
      }
    },

    /** Call from the pointerover of the columns of the roll. */
    over(e: PointerEvent) {
      const s = stroke;
      if (!s || !roll) return;
      // The button was let go where nothing heard it.
      if (e.buttons === 0) return stop();
      const cell = cellOf(e);
      if (!cell || !roll.contains(cell)) return;
      const step = Number(cell.dataset.step);
      // A fast drag skips cells: the steps between the last one and this are painted too.
      const far = Math.abs(step - s.step);
      const dir = Math.sign(step - s.step);
      if (s.kind === 'draw') {
        if (cell.dataset.note === undefined) return;
        const note = Number(cell.dataset.note);
        if (far === 0 && note === s.note) return;
        // On the line from the last note to this one. In the same step, the note moves.
        for (let k = Math.min(1, far); k <= far; k++) edits.draw(s.step + dir * k, far === 0 ? note : Math.round(s.note + ((note - s.note) * k) / far));
        if (note !== s.note) edits.hear(step);
        s.note = note;
      } else {
        for (let k = 1; k <= far; k++) {
          const at = s.step + dir * k;
          if (s.kind === 'erase') edits.erase(at);
          else if (s.kind === 'flag') edits.setFlag(at, s.flag, s.on);
          else if (s.kind === 'chord') edits.chord?.paint(at, s.chord);
          else edits.write(at, s.from);
        }
      }
      s.step = step;
    },

    /**
     * Call from the mousedown of the columns of the roll: with Option, the list of a step is not
     * opened by the press (it is what opens one), so that a drag can start there.
     */
    hold(e: MouseEvent) {
      if (e.altKey && e.button === 0 && (e.target as HTMLElement | null)?.closest?.('[data-chord]')) e.preventDefault();
    },

    /** Whether a click on a cell was painted already, when the button went down. */
    took: (e: MouseEvent) => pressed && e.detail !== 0,
  };
}
