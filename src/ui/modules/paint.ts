import { onCleanup, onMount } from 'solid-js';

/**
 * Click-drag painting across step cells. Pointer down on a cell decides the value; moving over
 * further cells (same grid) applies the same value. Implicit touch capture is released so that
 * pointerover fires on the cells a finger slides across.
 */
export function createPainter<V>(apply: (cell: HTMLElement, value: V) => void) {
  let value: V | null = null;
  let owner: HTMLElement | null = null;

  const stop = () => {
    value = null;
    owner = null;
  };
  onMount(() => {
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    onCleanup(() => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    });
  });

  return {
    /** Call from the cell's pointerdown after applying the first value. */
    start(e: PointerEvent, v: V, grid: HTMLElement) {
      value = v;
      owner = grid;
      const el = e.target as HTMLElement;
      if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
    },
    /** Call from the grid's pointerover. */
    over(e: PointerEvent) {
      if (value === null || !owner) return;
      const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-paint]');
      if (!cell || !owner.contains(cell)) return;
      apply(cell, value);
    },
  };
}
