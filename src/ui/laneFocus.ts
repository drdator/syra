/**
 * Which control the automation lane shows. Touching a knob, switch or menu makes the lane follow
 * it; "Show in automation lane" also opens the arrangement and brings the lane into view.
 */
import { createSignal } from 'solid-js';
import type { ParamId } from '../model/params';

const [laneParam, setLaneParam] = createSignal<ParamId | null>(null);
/** Counts the requests to bring the lane into view. */
const [laneReveal, setLaneReveal] = createSignal(0);

export { laneParam, laneReveal };

/** The control the user just touched: the lane shows it (without scrolling anywhere). */
export function followParam(id: ParamId): void {
  setLaneParam(id);
}

/** Show this control in the lane, and bring the lane into view. */
export function showInLane(id: ParamId): void {
  setLaneParam(id);
  setLaneReveal((n) => n + 1);
}

/** Picked in the lane's own menu. */
export function pickLaneParam(id: ParamId): void {
  setLaneParam(id);
}
