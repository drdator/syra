/**
 * The keyboard down the side of a bass or chord roll. Press a key to hear that note (or chord);
 * keep the button down and slide to play each key you pass, like a glissando.
 */
import { For, onCleanup, onMount } from 'solid-js';
import { NOTE_NAMES } from '../../model/ids';

/** Note rows top to bottom: the high C first. */
export const ROLL_NOTES = Array.from({ length: 13 }, (_, i) => 12 - i);
const BLACK = new Set([1, 3, 6, 8, 10]);

export function RollKeys(props: { track: string; onPlay: (note: number) => void }) {
  let down = false;
  onMount(() => {
    const up = () => (down = false);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    onCleanup(() => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    });
  });

  return (
    <For each={ROLL_NOTES}>
      {(n) => (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          class="roll-key"
          classList={{ black: BLACK.has(n % 12), c: n % 12 === 0 }}
          data-track={props.track}
          data-key={n}
          title={`Hear ${NOTE_NAMES[n]}${n === 12 ? ' (high)' : ''}`}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            down = true;
            // Touch captures the pointer to this key; let go so the keys slid over hear it.
            const el = e.currentTarget;
            if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
            props.onPlay(n);
          }}
          onPointerEnter={() => {
            if (down) props.onPlay(n);
          }}
        >
          {NOTE_NAMES[n]}
          {n === 12 ? '′' : ''}
        </button>
      )}
    </For>
  );
}
