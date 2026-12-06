/**
 * Whether this is a device worked with fingers: a phone or a tablet (its main pointer is coarse),
 * also with a keyboard or a mouse attached. There is no Shift to hold there, so what a Shift-click
 * does on a computer has to be the plain tap or stay out of reach.
 */
export function touchDevice(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
}
