/**
 * The pattern editors over the whole width of the screen (the phone layout only): the knobs step
 * aside and an instrument's page is its steps, for working on the notes. The transport bar and the
 * instrument tabs stay, and the mode stays on from one instrument to the next. A matter of the
 * screen, not of the song, so it lives here and not in the store.
 */
import { createSignal } from 'solid-js';

const [editorsFull, setEditorsFull] = createSignal(false);

/** Whether the editors have the whole width. */
export { editorsFull };

export function toggleEditorsFull(): void {
  setEditorsFull((on) => !on);
}

export function closeEditorsFull(): void {
  setEditorsFull(false);
}

/** The phone layout (the same query as in styles.css): the only one with full-screen editors. */
const PHONE_LAYOUT = '(orientation: landscape) and (max-height: 500px)';

/**
 * Leave the mode when the screen leaves the phone layout (the phone is turned upright, a window is
 * made larger): the other layouts have no button to get out of it. Returns the undo.
 */
export function closeEditorsFullOutsidePhoneLayout(): () => void {
  const query = window.matchMedia?.(PHONE_LAYOUT);
  if (!query) return () => {};
  const onChange = () => {
    if (!query.matches) closeEditorsFull();
  };
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}
