import { Show, createSignal, type JSX } from 'solid-js';
import { clamp } from '../format';
import { Minus, Plus } from '../icons';
import { dragAmount } from './drag';

interface StepperProps {
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  label: string;
  /** Visible caption before the value (defaults to label). */
  caption?: string;
  title?: string;
  /** Display transform (e.g. 0-based bar -> 1-based). */
  display?: (v: number) => string;
  attrs?: JSX.HTMLAttributes<HTMLDivElement> & Record<string, unknown>;
  class?: string;
}

/** A compact integer spin control: [-] value [+], with keyboard and wheel. */
export function Stepper(props: StepperProps) {
  const set = (v: number) => {
    const n = clamp(Math.round(v), props.min, props.max);
    if (n !== props.value) props.onChange(n);
  };
  return (
    <div
      class={`stepper ${props.class ?? ''}`}
      role="spinbutton"
      tabIndex={0}
      aria-label={props.label}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      aria-valuenow={props.value}
      title={props.title ?? props.label}
      {...props.attrs}
      onKeyDown={(e) => {
        const map: Record<string, number> = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 4, PageDown: -4 };
        if (e.key in map) {
          e.preventDefault();
          set(props.value + map[e.key]);
        } else if (e.key === 'Home') {
          e.preventDefault();
          set(props.min);
        } else if (e.key === 'End') {
          e.preventDefault();
          set(props.max);
        }
      }}
      on:wheel={{
        passive: false,
        handleEvent: (e: WheelEvent) => {
          // Focused only, so scrolling the page never changes a value by accident.
          if (document.activeElement !== e.currentTarget) return;
          e.preventDefault();
          if (e.deltaY) set(props.value + (e.deltaY < 0 ? 1 : -1));
        },
      }}
    >
      <span class="stepper-caption">{props.caption ?? props.label}</span>
      <button type="button" tabIndex={-1} aria-hidden="true" class="stepper-btn" disabled={props.value <= props.min} onClick={() => set(props.value - 1)}>
        <Minus />
      </button>
      <span class="stepper-value">{props.display ? props.display(props.value) : props.value}</span>
      <button type="button" tabIndex={-1} aria-hidden="true" class="stepper-btn" disabled={props.value >= props.max} onClick={() => set(props.value + 1)}>
        <Plus />
      </button>
    </div>
  );
}

interface ScrubProps {
  value: number;
  min: number;
  max: number;
  /** Units per pixel of drag (upwards; under a finger, to the right as well). */
  perPixel: number;
  /** Keyboard / wheel increment. */
  step: number;
  /** Increment with Shift held. */
  fine: number;
  onChange: (v: number) => void;
  format: (v: number) => string;
  /** Parse typed text into a value; NaN to reject. */
  parse: (s: string) => number;
  label: string;
  caption: string;
  unit?: string;
  title?: string;
  attrs?: Record<string, unknown>;
}

/**
 * A large numeric readout you can drag, wheel, arrow or type into (tempo, shuffle).
 *
 * It keeps one width whatever value it shows, so nothing beside it moves while the value is
 * dragged: the widest value it can show takes up the room, unseen, behind the one it shows.
 */
export function NumberScrub(props: ScrubProps) {
  const [editing, setEditing] = createSignal(false);
  let startX = 0;
  let startY = 0;
  let startV = 0;
  let pid = -1;
  let moved = false;
  const set = (v: number) => props.onChange(clamp(v, props.min, props.max));
  /** The longest text a value takes (digits are all one width in the readout's type). */
  const widest = () => {
    const a = props.format(props.min);
    const b = props.format(props.max);
    return a.length > b.length ? a : b;
  };

  const commit = (text: string) => {
    const v = props.parse(text);
    if (Number.isFinite(v)) set(v);
    setEditing(false);
  };

  return (
    <div
      class="scrub"
      classList={{ editing: editing() }}
      role="spinbutton"
      tabIndex={editing() ? -1 : 0}
      aria-label={props.label}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      aria-valuenow={props.value}
      aria-valuetext={props.format(props.value) + (props.unit ? ` ${props.unit}` : '')}
      title={props.title ?? `${props.label}: drag, scroll or type (double-click or Enter)`}
      {...props.attrs}
      onPointerDown={(e) => {
        if (editing() || e.button !== 0) return;
        e.preventDefault();
        (e.currentTarget as HTMLElement).focus({ preventScroll: true });
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          /* synthetic */
        }
        pid = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        startV = props.value;
        moved = false;
      }}
      onPointerMove={(e) => {
        if (e.pointerId !== pid) return;
        const d = dragAmount(e, e.clientX - startX, startY - e.clientY);
        if (Math.abs(d) > 2) moved = true;
        if (!moved) return;
        set(startV + d * (e.shiftKey ? props.perPixel / 5 : props.perPixel));
      }}
      onPointerUp={(e) => {
        if (e.pointerId !== pid) return;
        pid = -1;
      }}
      onPointerCancel={() => (pid = -1)}
      onDblClick={() => setEditing(true)}
      onKeyDown={(e) => {
        if (editing()) return;
        const step = e.shiftKey ? props.fine : props.step;
        if (e.key === 'ArrowUp') set(props.value + step);
        else if (e.key === 'ArrowDown') set(props.value - step);
        else if (e.key === 'PageUp') set(props.value + step * 10);
        else if (e.key === 'PageDown') set(props.value - step * 10);
        else if (e.key === 'Enter') setEditing(true);
        else return;
        e.preventDefault();
      }}
      on:wheel={{
        passive: false,
        handleEvent: (e: WheelEvent) => {
          if (editing() || document.activeElement !== e.currentTarget) return;
          e.preventDefault();
          if (e.deltaY) set(props.value + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? props.fine : props.step));
        },
      }}
    >
      <span class="scrub-caption">{props.caption}</span>
      <Show
        when={editing()}
        fallback={
          <span class="scrub-value keeps-width">
            <span class="room" aria-hidden="true">
              {widest()}
              <Show when={props.unit}>
                <small>{props.unit}</small>
              </Show>
            </span>
            <span class="scrub-shown">
              {props.format(props.value)}
              <Show when={props.unit}>
                <small>{props.unit}</small>
              </Show>
            </span>
          </span>
        }
      >
        <input
          class="scrub-input"
          type="text"
          inputMode="decimal"
          aria-label={props.label}
          value={props.format(props.value)}
          ref={(el) => queueMicrotask(() => {
            el.focus();
            el.select();
          })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit(e.currentTarget.value);
            else if (e.key === 'Escape') setEditing(false);
            e.stopPropagation();
          }}
          onBlur={(e) => commit(e.currentTarget.value)}
        />
      </Show>
    </div>
  );
}
