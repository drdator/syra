import { createMemo, createSignal, onCleanup } from 'solid-js';
import { paramMax, paramSpec, type ParamId } from '../../model/params';
import { useParamText, useStore } from '../ctx';
import { clamp } from '../format';
import { followParam } from '../laneFocus';
import { dragAmount } from './drag';
import { openParamMenu } from './paramMenu';

/**
 * What a control for a continuous param does, whatever it looks like (a knob, a fader): it reads
 * state.live, writes through setParam inside begin/endGesture brackets, and takes a drag, the
 * wheel (when focused), the keys, a double-click (reset), Alt-click (clear its automation) and
 * the right-click menu. Also for a stepped 'select' param such as delay.steps.
 *
 * A drag is relative: the control moves by as much as the pointer does, from where it is, so a
 * press alone changes nothing.
 */
export function createParamControl(
  id: ParamId,
  opts: {
    /** How many pixels the pointer goes for the whole range (without Shift). Default 180. */
    pixels?: () => number;
    /** A move of the pointer as pixels upwards. Default: dragAmount (a finger also counts sideways). */
    amount?: (e: PointerEvent, dx: number, dy: number) => number;
  } = {},
) {
  const { state, actions } = useStore();
  const names = useParamText();
  const spec = paramSpec(id);
  const stepped = spec.kind === 'select';
  const max = paramMax(spec);

  const value = () => state.live[id] ?? spec.def;
  /** 0..1 position of the control. */
  const pos = createMemo(() => (max > 0 ? value() / max : 0));
  const text = createMemo(() => names.text(id, value()));
  const automated = () => !!state.automated[id];

  const [dragging, setDragging] = createSignal(false);
  const [nudged, setNudged] = createSignal(false);
  let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  const flash = () => {
    setNudged(true);
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => setNudged(false), 900);
  };
  onCleanup(() => clearTimeout(nudgeTimer));
  /** True while the control is in hand, and for a moment after a nudge by wheel or key. */
  const showValue = () => dragging() || nudged();

  const set = (v: number) => {
    actions.setParam(id, stepped ? Math.round(clamp(v, 0, max)) : clamp(v, 0, max));
  };
  const reset = () => {
    actions.resetParam(id);
    flash();
  };

  // Drag state: an internal float so stepped controls move smoothly between detents.
  let acc = 0;
  let lastX = 0;
  let lastY = 0;
  let pointerId = -1;

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    if (e.altKey) {
      // Alt-click: clear this control's automation.
      if (state.automated[id]) actions.clearAutomation(id);
      return;
    }
    e.preventDefault();
    followParam(id); // the automation lane shows the control in hand
    const el = e.currentTarget as HTMLElement;
    el.focus({ preventScroll: true });
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom / synthetic events */
    }
    pointerId = e.pointerId;
    acc = value();
    lastX = e.clientX;
    lastY = e.clientY;
    setDragging(true);
    actions.beginGesture(id);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!dragging() || e.pointerId !== pointerId) return;
    const d = (opts.amount ?? dragAmount)(e, e.clientX - lastX, lastY - e.clientY);
    lastX = e.clientX;
    lastY = e.clientY;
    const range = stepped ? max : 1;
    const whole = opts.pixels?.() || 180;
    const pixels = e.shiftKey ? whole * 5 : whole;
    acc = clamp(acc + (d / pixels) * (stepped ? Math.max(range, 6) : range), 0, max);
    const next = stepped ? Math.round(acc) : acc;
    if (next !== value()) set(next);
  };
  const onPointerEnd = (e: PointerEvent) => {
    if (!dragging() || e.pointerId !== pointerId) return;
    setDragging(false);
    pointerId = -1;
    actions.endGesture(id);
  };

  const onWheel = (e: WheelEvent) => {
    followParam(id);
    // Only a focused control takes the wheel. The rack is taller than the screen and full of
    // knobs: if hovering were enough, scrolling the page would silently change whatever is under
    // the pointer.
    if (document.activeElement !== e.currentTarget) return;
    e.preventDefault();
    const dir = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
    if (!dir) return;
    set(value() + dir * (stepped ? 1 : e.shiftKey ? 0.005 : 0.02));
    flash();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const small = stepped ? 1 : e.shiftKey ? 0.002 : 0.01;
    const big = stepped ? 4 : 0.1;
    let next: number | null = null;
    switch (e.key) {
      case 'ArrowUp':
      case 'ArrowRight':
        next = value() + small;
        break;
      case 'ArrowDown':
      case 'ArrowLeft':
        next = value() - small;
        break;
      case 'PageUp':
        next = value() + big;
        break;
      case 'PageDown':
        next = value() - big;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = max;
        break;
      case 'Delete':
      case 'Backspace':
        reset();
        e.preventDefault();
        return;
    }
    if (next === null) return;
    e.preventDefault();
    set(next);
    flash();
  };

  const onContextMenu = (e: MouseEvent) => openParamMenu(id, e);

  /** The control's tooltip: its name and value, whether it is automated, and how to work it. */
  const title = () =>
    `${names.name(id)}: ${text()}${automated() ? ' (automated; Alt-click or right-click to clear)' : ''}\nDrag up/down, Shift for fine, double-click to reset`;

  return {
    spec,
    stepped,
    max,
    names,
    value,
    pos,
    text,
    automated,
    dragging,
    showValue,
    title,
    reset,
    onPointerDown,
    onPointerMove,
    onPointerEnd,
    onWheel,
    onKeyDown,
    onContextMenu,
  };
}
