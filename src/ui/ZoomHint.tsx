/**
 * On a phone, Safari can zoom a site (its page menu, 50%–300%), and remembers that per site. A page
 * cannot undo it, and zoomed out the phone sees the desktop layout; so say how to set it back.
 * Opened from the Home Screen there is no page zoom, and this never shows.
 */
import { Show, createSignal, onCleanup, onMount } from 'solid-js';

export interface Viewport {
  /** The device's screen in its own points (unaffected by page zoom). */
  screenW: number;
  screenH: number;
  /** The page's window in CSS pixels (page zoom scales these). */
  innerW: number;
  innerH: number;
  touch: boolean;
}

/** The page zoom on a phone (0.5 for 50%), or null when it is about 100% or this is no phone. */
export function phoneZoom(v: Viewport): number | null {
  const short = Math.min(v.screenW, v.screenH);
  const long = Math.max(v.screenW, v.screenH);
  if (!v.touch || !short || short > 500 || !v.innerW) return null;
  const across = v.innerW > v.innerH ? long : short;
  const zoom = across / v.innerW;
  // A wide margin: without zoom the window can still be a little narrower than the screen (the
  // sides beside the camera in landscape).
  return Math.abs(zoom - 1) > 0.2 ? zoom : null;
}

const current = (): number | null =>
  typeof window === 'undefined'
    ? null
    : phoneZoom({
        screenW: screen.width,
        screenH: screen.height,
        innerW: innerWidth,
        innerH: innerHeight,
        touch: navigator.maxTouchPoints > 0,
      });

export function ZoomHint() {
  const [zoom, setZoom] = createSignal<number | null>(null);
  onMount(() => {
    const check = () => setZoom(current());
    check();
    window.addEventListener('resize', check);
    onCleanup(() => window.removeEventListener('resize', check));
  });
  return (
    <Show when={zoom()}>
      {(z) => (
        <p class="zoom-hint" role="status">
          Safari is showing this page at about {Math.round((z() * 100) / 5) * 5}%. Set it back to 100% in the
          menu at the left of the address bar, or add SYRA to your Home Screen to use it full screen.
        </p>
      )}
    </Show>
  );
}
