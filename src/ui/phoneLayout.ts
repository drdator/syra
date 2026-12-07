/**
 * Whether the screen has the phone layout: a phone on its side (the same query as in
 * styles.css). The layout is the stylesheet's; this is for the few controls that are in another
 * place of the page there. A matter of the screen, not of the song, so it lives here and not in
 * the store.
 */
import { createSignal } from 'solid-js';

export const PHONE_LAYOUT = '(orientation: landscape) and (max-height: 500px)';

const [phoneLayout, setPhoneLayout] = createSignal(typeof window !== 'undefined' && !!window.matchMedia?.(PHONE_LAYOUT).matches);

/** Whether the screen has the phone layout now. */
export { phoneLayout };

/** Follow the screen into the phone layout and out of it. Returns the undo. */
export function watchPhoneLayout(): () => void {
  const query = window.matchMedia?.(PHONE_LAYOUT);
  if (!query) return () => {};
  const onChange = () => setPhoneLayout(query.matches);
  onChange();
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}
