import { For, Show } from 'solid-js';
import type { ParamId } from '../../model/params';
import { MidiTag } from '../midi';
import { createParamControl } from './paramControl';

export type KnobSize = 'sm' | 'md' | 'lg';

const DIM: Record<KnobSize, number> = { sm: 30, md: 38, lg: 50 };
const SWEEP = 270;

/**
 * A rotary control for a 'knob' param (or a stepped 'select' param such as delay.steps). What it
 * does with a drag, the wheel and the keys is in paramControl.ts.
 */
export function Knob(props: { id: ParamId; size?: KnobSize; label?: string }) {
  const c = createParamControl(props.id);
  const { spec, stepped, max, names, pos, text, showValue } = c;
  const size = () => DIM[props.size ?? 'md'];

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
        dragging: c.dragging(),
        automated: c.automated(),
        stepped,
      }}
      role="slider"
      tabIndex={0}
      data-param={props.id}
      aria-label={names.name(props.id)}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={c.value()}
      aria-valuetext={text()}
      title={c.title()}
      onPointerDown={c.onPointerDown}
      onPointerMove={c.onPointerMove}
      onPointerUp={c.onPointerEnd}
      onPointerCancel={c.onPointerEnd}
      onLostPointerCapture={c.onPointerEnd}
      on:wheel={{ handleEvent: c.onWheel, passive: false }}
      onDblClick={c.reset}
      onKeyDown={c.onKeyDown}
      onContextMenu={c.onContextMenu}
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
      <Show when={c.automated()}>
        <span class="auto-mark" aria-hidden="true" />
      </Show>
      <span class="knob-label" classList={{ 'is-value': showValue() }}>
        {showValue() ? text() : (props.label ?? names.label(props.id))}
      </span>
      <MidiTag target={props.id} />
    </div>
  );
}
