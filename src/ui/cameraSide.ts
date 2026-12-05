/**
 * Which side the camera is on when a phone is held sideways. iOS keeps both sides of the screen
 * clear by the width of the camera housing, though the housing sits on one side only. Knowing the
 * side lets the layout use the room on the other one (see "the side away from the camera" in
 * styles.css).
 */
import { createSignal } from 'solid-js';

export type CameraSide = 'left' | 'right';

/**
 * From what the browser says about the screen: the orientation's name where it has one, else the
 * old `window.orientation` angle. Turned a quarter anticlockwise ("landscape-primary", 90) the top
 * of the phone, with its camera, is on the left; turned clockwise it is on the right.
 */
export function cameraSideOf(type: string | undefined, legacyAngle: unknown): CameraSide | null {
  if (type === 'landscape-primary') return 'left';
  if (type === 'landscape-secondary') return 'right';
  // A name that is not a landscape one: upright.
  if (type !== undefined) return null;
  if (legacyAngle === 90) return 'left';
  if (legacyAngle === -90) return 'right';
  return null;
}

const [cameraSide, setCameraSide] = createSignal<CameraSide | null>(null);

/** The camera's side, or null when the screen is upright or does not say. */
export { cameraSide };

/** Keep `cameraSide` up to date while the app is on screen. Returns the undo. */
export function watchCameraSide(): () => void {
  const orientation = window.screen?.orientation;
  const read = () => setCameraSide(cameraSideOf(orientation?.type, window.orientation));
  read();
  orientation?.addEventListener?.('change', read);
  window.addEventListener?.('orientationchange', read);
  return () => {
    orientation?.removeEventListener?.('change', read);
    window.removeEventListener?.('orientationchange', read);
  };
}
