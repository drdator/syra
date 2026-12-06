import { Show } from 'solid-js';
import type { ParamId } from '../../model/params';
import { MidiTag } from '../midi';
import { createParamControl } from './paramControl';

/**
 * An upright fader for a 'knob' param: the mixer board's level control. It does what a knob does
 * (paramControl.ts), with a cap that slides along a rail: a drag moves the cap by as much as the
 * pointer goes (five times finer with Shift), from where it is; a press on the rail away from the
 * cap does not make it jump. What it is set to is always shown under it.
 */
export function Fader(props: { id: ParamId }) {
  let rail: HTMLDivElement | undefined;
  const c = createParamControl(props.id, {
    // The whole range is the rail's length (the knob's 180 px where there is no layout to measure).
    pixels: () => rail?.clientHeight ?? 0,
    // Up and down only, also under a finger: the cap stays under it.
    amount: (_e, _dx, dy) => dy,
  });
  const { spec, max, names } = c;
  const percent = (v: number) => `${(max > 0 ? v / max : 0) * 100}%`;

  return (
    <div
      class="fader"
      classList={{ dragging: c.dragging(), automated: c.automated() }}
      role="slider"
      aria-orientation="vertical"
      tabIndex={0}
      data-param={props.id}
      aria-label={names.name(props.id)}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={c.value()}
      aria-valuetext={c.text()}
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
      {/* The rail is as long as the cap's travel: the cap's middle goes from its foot to its top. */}
      <div ref={rail} class="fader-rail" aria-hidden="true">
        <div class="fader-slot" />
        <div class="fader-fill" style={{ transform: `scaleY(${c.pos()})` }} />
        {/* Where a double-click puts it. */}
        <div class="fader-mark" style={{ bottom: percent(spec.def) }} />
        <div class="fader-cap" style={{ bottom: percent(c.value()) }} />
      </div>
      <Show when={c.automated()}>
        <span class="auto-mark" aria-hidden="true" />
      </Show>
      <span class="fader-value">{c.text()}</span>
      <MidiTag target={props.id} />
    </div>
  );
}
