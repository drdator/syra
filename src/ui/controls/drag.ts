/**
 * How far a drag has turned a control up, in pixels (negative: down), given how far the pointer
 * went to the right (`dx`) and upwards (`dy`).
 *
 * Upwards always counts. Under a finger (or a pencil) to the right counts as well, and the two add
 * up, so a drag on a slant works too: on a phone held sideways a thumb moves more easily along the
 * screen than up it. A mouse turns a control up and down only, as it always has.
 */
export function dragAmount(e: PointerEvent, dx: number, dy: number): number {
  return e.pointerType === 'touch' || e.pointerType === 'pen' ? dx + dy : dy;
}
