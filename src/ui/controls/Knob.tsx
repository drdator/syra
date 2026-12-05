import { For, Show, createMemo, createSignal, onCleanup } from 'solid-js';
import { paramMax, paramSpec, type ParamId } from '../../model/params';
import { useParamText, useStore } from '../ctx';
import { clamp } from '../format';
import { followParam } from '../laneFocus';
import { dragAmount } from './drag';
import { openParamMenu } from './paramMenu';

export type KnobSize = 'sm' | 'md' | 'lg';

const DIM: Record<KnobSize, number> = { sm: 30, md: 38, lg: 50 };
const SWEEP = 270;

/**
 * A rotary control for a 'knob' param (or a stepped 'select' param such as delay.steps).
 * Reads state.live, writes through setParam inside begin/endGesture brackets.
 */
export function Knob(props: { id: ParamId; size?: KnobSize; label?: string }) {
  const { state, actions } = useStore();
  const names = useParamText();
  const spec = paramSpec(props.id);
  const stepped = spec.kind === 'select';
  const max = paramMax(spec);
  const size = () => DIM[props.size ?? 'md'];

  const value = () => state.live[props.id] ?? spec.def;
  /** 0..1 position of the pointer. */
  const pos = createMemo(() => (max > 0 ? value() / max : 0));
  const text = createMemo(() => names.text(props.id, value()));

  const [dragging, setDragging] = createSignal(false);
  const [nudged, setNudged] = createSignal(false);
  let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  const flash = () => {
    setNudged(true);
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => setNudged(false), 900);
  };
  onCleanup(() => clearTimeout(nudgeTimer));
  const showValue = () => dragging() || nudged();

  const set = (v: number) => {
    actions.setParam(props.id, stepped ? Math.round(clamp(v, 0, max)) : clamp(v, 0, max));
  };

  // Drag state: an internal float so stepped knobs move smoothly between detents.
  let acc = 0;
  let lastX = 0;
  let lastY = 0;
  let pointerId = -1;

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    if (e.altKey) {
      // Alt-click: clear this control's automation.
      if (state.automated[props.id]) actions.clearAutomation(props.id);
      return;
    }
    e.preventDefault();
    followParam(props.id); // the automation lane shows the knob in hand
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
    actions.beginGesture(props.id);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!dragging() || e.pointerId !== pointerId) return;
    // Upwards turns it up; under a finger, so does to the right.
    const d = dragAmount(e, e.clientX - lastX, lastY - e.clientY);
    lastX = e.clientX;
    lastY = e.clientY;
    const range = stepped ? max : 1;
    const pixels = e.shiftKey ? 900 : 180;
    acc = clamp(acc + (d / pixels) * (stepped ? Math.max(range, 6) : range), 0, max);
    const next = stepped ? Math.round(acc) : acc;
    if (next !== value()) set(next);
  };
  const end = (e: PointerEvent) => {
    if (!dragging() || e.pointerId !== pointerId) return;
    setDragging(false);
    pointerId = -1;
    actions.endGesture(props.id);
  };

  const onWheel = (e: WheelEvent) => {
    followParam(props.id);
    // Only a focused knob takes the wheel. The rack is taller than the screen and full of knobs:
    // if hovering were enough, scrolling the page would silently change whatever is under the
    // pointer.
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
        actions.resetParam(props.id);
        flash();
        e.preventDefault();
        return;
    }
    if (next === null) return;
    e.preventDefault();
    set(next);
    flash();
  };

  // Geometry: a 270 degree track starting bottom-left.
  const r = () => size() / 2 - 2.5;
  const arcLen = () => SWEEP * pos();
  const arcFrom = () => (spec.bipolar ? Math.min(pos(), 0.5) * SWEEP : 0);
  const arcSpan = () => (spec.bipolar ? Math.abs(pos() - 0.5) * SWEEP : arcLen());
  const angle = () => -135 + SWEEP * pos();

  const ticks = stepped ? Array.from({ length: max + 1 }, (_, i) => -135 + (SWEEP * i) / max) : [];

  return (
    <div
      class="knob"
      classList={{
        [`knob-${props.size ?? 'md'}`]: true,
        dragging: dragging(),
        automated: !!state.automated[props.id],
        stepped,
      }}
      role="slider"
      tabIndex={0}
      data-param={props.id}
      aria-label={names.name(props.id)}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value()}
      aria-valuetext={text()}
      title={`${names.name(props.id)}: ${text()}${state.automated[props.id] ? ' (automated; Alt-click or right-click to clear)' : ''}\nDrag up/down, Shift for fine, double-click to reset`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      on:wheel={{ handleEvent: onWheel, passive: false }}
      onDblClick={() => {
        actions.resetParam(props.id);
        flash();
      }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => openParamMenu(props.id, e)}
    >
      <svg
        class="knob-face"
        width={size()}
        height={size()}
        viewBox={`0 0 ${size()} ${size()}`}
        aria-hidden="true"
      >
        <circle
          class="knob-track"
          cx={size() / 2}
          cy={size() / 2}
          r={r()}
          pathLength={360}
          stroke-dasharray={`${SWEEP} 360`}
          transform={`rotate(135 ${size() / 2} ${size() / 2})`}
        />
        <circle
          class="knob-arc"
          cx={size() / 2}
          cy={size() / 2}
          r={r()}
          pathLength={360}
          stroke-dasharray={`${arcSpan()} 360`}
          stroke-dashoffset={-arcFrom()}
          transform={`rotate(135 ${size() / 2} ${size() / 2})`}
        />
        <For each={ticks}>
          {(a) => (
            <line
              class="knob-tick"
              x1={size() / 2}
              y1={1}
              x2={size() / 2}
              y2={3}
              transform={`rotate(${a} ${size() / 2} ${size() / 2})`}
            />
          )}
        </For>
        <Show when={spec.bipolar}>
          <line class="knob-center" x1={size() / 2} y1={0} x2={size() / 2} y2={3.5} />
        </Show>
        <circle class="knob-cap" cx={size() / 2} cy={size() / 2} r={r() - 4} />
        <line
          class="knob-pointer"
          x1={size() / 2}
          y1={size() / 2 - (r() - 4) * 0.35}
          x2={size() / 2}
          y2={size() / 2 - (r() - 6)}
          transform={`rotate(${angle()} ${size() / 2} ${size() / 2})`}
        />
      </svg>
      <Show when={state.automated[props.id]}>
        <span class="auto-mark" aria-hidden="true" />
      </Show>
      <span class="knob-label" classList={{ 'is-value': showValue() }}>
        {showValue() ? text() : (props.label ?? names.label(props.id))}
      </span>
    </div>
  );
}
