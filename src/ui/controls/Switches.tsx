import { For, Show, type JSX } from 'solid-js';
import { paramSpec, type ParamId } from '../../model/params';
import { useStore } from '../ctx';
import { formatParam, paramName } from '../format';
import { followParam } from '../laneFocus';
import { MidiTag } from '../midi';
import { touchDevice } from '../touchDevice';
import { openParamMenu } from './paramMenu';

/**
 * A two-state param.
 *  - 'switch' params (Dist, Mute, Solo, Triplet): one button that carries its own name and a lamp; it
 *    looks pressed and the lamp is lit when on, so the state does not rest on colour alone.
 *  - 2-option 'select' params (wave, filter mode): both options are printed side by side and the
 *    current one is raised, with the param's name underneath like a knob label.
 *
 * With `queue`, a Shift-click while playing does not switch at once: the change waits until the
 * instrument's pattern ends, and the lamp blinks until then. A second Shift-click takes it back.
 * On a phone or tablet, where there is no Shift, every tap on such a switch waits like that (and
 * switches at once when nothing plays): there a change in time with the music is the one wanted.
 *
 * With `exclusive` (Mute and Solo), an Option-click (Alt) works the same switch of every instrument
 * at once, as in Logic Pro: on a switch that is off it turns this one on and all the others off; on
 * one that is on it turns them all off. With Shift as well, those changes wait like a Shift-click.
 * On the other switches an Alt-click clears recorded automation, as it does on a knob.
 */
export function ParamToggle(props: {
  id: ParamId;
  label?: string;
  names?: [string, string];
  /** Shown in place of the two names (which stay as the accessible name and tooltip). */
  icons?: [JSX.Element, JSX.Element];
  title?: string;
  queue?: boolean;
  exclusive?: boolean;
}) {
  const { state, actions } = useStore();
  const spec = paramSpec(props.id);
  const value = () => Math.round(state.live[props.id] ?? spec.def);
  const on = () => value() === 1;
  /** The value a waiting change will bring, if one waits. */
  const queued = () => state.queued[props.id];
  const isChoice = spec.kind === 'select';
  const names = (): [string, string] => props.names ?? (isChoice ? [spec.options![0], spec.options![1]] : ['Off', 'On']);
  const label = () => props.label ?? spec.label;
  /** Whether this click is to wait for the end of the pattern. */
  const waits = (e: MouseEvent) => !!props.queue && (e.shiftKey || touchDevice());

  const button = (
    <button
      type="button"
      class={isChoice ? 'choice' : 'tgl'}
      classList={{ on: on(), queued: queued() !== undefined, automated: !!state.automated[props.id] }}
      data-param={props.id}
      role="switch"
      aria-checked={on()}
      aria-label={isChoice ? `${paramName(props.id)}: ${names()[value()]}` : paramName(props.id)}
      title={
        `${props.title ?? paramName(props.id)} (${isChoice ? names()[value()] : formatParam(props.id, value()).toLowerCase()}` +
        `${queued() !== undefined ? `, turns ${formatParam(props.id, queued()!).toLowerCase()} when the pattern ends` : ''})` +
        `${props.queue ? (touchDevice() ? '\nWhile playing it switches when the pattern ends' : '\nShift-click to switch when the pattern ends') : ''}` +
        `${props.exclusive ? `\nOption-click (Alt) for this one only; on a lit one, to turn them all off` : ''}`
      }
      onClick={(e) => {
        followParam(props.id);
        if (e.altKey && props.exclusive) {
          actions.exclusiveSwitch(props.id, waits(e));
          return;
        }
        if (e.altKey) {
          if (state.automated[props.id]) actions.clearAutomation(props.id);
          return;
        }
        if (waits(e)) {
          // Flip where the switch is heading, so a second Shift-click (or tap) takes the wait back.
          actions.queueParam(props.id, (queued() ?? value()) === 1 ? 0 : 1);
          return;
        }
        actions.setParam(props.id, on() ? 0 : 1);
      }}
      onContextMenu={(e) => openParamMenu(props.id, e)}
    >
      <Show
        when={isChoice}
        fallback={
          <>
            <span class="lamp" aria-hidden="true" />
            <span class="tgl-name">{label()}</span>
          </>
        }
      >
        <span class="choice-opt" classList={{ sel: !on(), icon: !!props.icons }} aria-hidden="true">
          {props.icons ? props.icons[0] : names()[0]}
        </span>
        <span class="choice-opt" classList={{ sel: on(), icon: !!props.icons }} aria-hidden="true">
          {props.icons ? props.icons[1] : names()[1]}
        </span>
      </Show>
      <Show when={state.automated[props.id]}>
        <span class="auto-mark" aria-hidden="true" />
      </Show>
      <MidiTag target={props.id} />
    </button>
  );

  return (
    <Show when={isChoice} fallback={button}>
      <span class="ctl">
        {button}
        <span class="ctl-label" aria-hidden="true">
          {label()}
        </span>
      </span>
    </Show>
  );
}

/** A select param with several options, as a compact native dropdown with its name underneath. */
export function ParamSelect(props: { id: ParamId; label?: string; optionLabels?: readonly string[]; title?: string }) {
  const { state, actions } = useStore();
  const spec = paramSpec(props.id);
  const value = () => Math.round(state.live[props.id] ?? spec.def);
  return (
    <label class="ctl pselect" classList={{ automated: !!state.automated[props.id] }} title={props.title}>
      <span class="pselect-box">
        <select
          data-param={props.id}
          aria-label={paramName(props.id)}
          value={String(value())}
          onChange={(e) => {
            followParam(props.id);
            actions.setParam(props.id, Number(e.currentTarget.value));
          }}
          onContextMenu={(e) => openParamMenu(props.id, e)}
        >
          <For each={spec.options}>
            {(opt, i) => (
              <option value={String(i())} selected={i() === value()}>
                {props.optionLabels?.[i()] ?? opt}
              </option>
            )}
          </For>
        </select>
      </span>
      <span class="ctl-label">{props.label ?? spec.label}</span>
      <Show when={state.automated[props.id]}>
        <span class="auto-mark" aria-hidden="true" />
      </Show>
      <MidiTag target={props.id} />
    </label>
  );
}
