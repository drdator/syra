import { For, Show } from 'solid-js';
import { paramSpec, type ParamId } from '../../model/params';
import { useStore } from '../ctx';
import { formatParam, paramName } from '../format';
import { openParamMenu } from './paramMenu';

/**
 * A two-state param.
 *  - 'switch' params (Dist, Mute, Triplet): one button that carries its own name and a lamp; it
 *    looks pressed and the lamp is lit when on, so the state does not rest on colour alone.
 *  - 2-option 'select' params (wave, filter mode): both options are printed side by side and the
 *    current one is raised, with the param's name underneath like a knob label.
 */
export function ParamToggle(props: { id: ParamId; label?: string; names?: [string, string]; title?: string }) {
  const { state, actions } = useStore();
  const spec = paramSpec(props.id);
  const value = () => Math.round(state.live[props.id] ?? spec.def);
  const on = () => value() === 1;
  const isChoice = spec.kind === 'select';
  const names = (): [string, string] => props.names ?? (isChoice ? [spec.options![0], spec.options![1]] : ['Off', 'On']);
  const label = () => props.label ?? spec.label;

  const button = (
    <button
      type="button"
      class={isChoice ? 'choice' : 'tgl'}
      classList={{ on: on(), automated: !!state.automated[props.id] }}
      data-param={props.id}
      role="switch"
      aria-checked={on()}
      aria-label={isChoice ? `${paramName(props.id)}: ${names()[value()]}` : paramName(props.id)}
      title={`${props.title ?? paramName(props.id)} (${isChoice ? names()[value()] : formatParam(props.id, value()).toLowerCase()})`}
      onClick={(e) => {
        if (e.altKey) {
          if (state.automated[props.id]) actions.clearAutomation(props.id);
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
        <span class="choice-opt" classList={{ sel: !on() }} aria-hidden="true">
          {names()[0]}
        </span>
        <span class="choice-opt" classList={{ sel: on() }} aria-hidden="true">
          {names()[1]}
        </span>
      </Show>
      <Show when={state.automated[props.id]}>
        <span class="auto-mark" aria-hidden="true" />
      </Show>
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
          onChange={(e) => actions.setParam(props.id, Number(e.currentTarget.value))}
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
    </label>
  );
}
