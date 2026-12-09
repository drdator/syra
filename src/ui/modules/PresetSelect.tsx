import { For, Show, createMemo } from 'solid-js';
import type { DeviceId } from '../../model/ids';
import { PRESETS, matchPreset, presetGroups, presetParams } from '../../model/presets';
import { TRACK_LABELS, useStore } from '../ctx';
import { canPasteSettings, copyGroup, pasteGroup, soundWord } from '../settingsClip';

/** What a preset of each instrument sets, for the tooltip. */
const SETS: Record<DeviceId, string> = {
  bass1: 'a sound to start from. It sets the knobs of this bass (all but Tune)',
  bass2: 'a sound to start from. It sets the knobs of this bass (all but Tune)',
  drumA: 'a kit to start from. It sets the knobs of every voice, and Accent',
  drumB: 'a kit to start from. It sets the knobs of every voice, and Accent',
  chord: 'a sound to start from. It sets the mode and the seven controls after it',
  sampler: 'the knobs of every pad, and Accent',
};

/**
 * The preset menu in the head of an instrument: sounds to start from. It shows the preset the
 * controls are on, and "Custom" once one of them has been turned. Picking one is one undo step.
 *
 * Its last two entries are not presets: they copy what a preset sets, as it is now, and paste
 * what was copied (from this instrument or one of its kind, in this window or another).
 */
export function PresetSelect(props: { device: DeviceId }) {
  const store = useStore();
  const { state, actions } = store;
  const device = props.device;
  const word = soundWord(device);
  const groups = presetGroups(device);
  const current = createMemo(() => matchPreset(device, state.live));
  const options = (presets: { index: number; name: string }[]) => (
    <For each={presets}>
      {(p) => (
        <option value={String(p.index)} selected={p.index === current()}>
          {p.name}
        </option>
      )}
    </For>
  );
  return (
    <label class="pselect head-preset" title={`Preset: ${SETS[device]}, and leaves the mixer as it is`}>
      <span class="pselect-box">
        <select
          data-preset={device}
          aria-label={`${TRACK_LABELS[device]} preset`}
          value={String(current())}
          onChange={(e) => {
            const select = e.currentTarget;
            if (select.value === 'copy' || select.value === 'paste') {
              if (select.value === 'copy') copyGroup(store, device);
              else pasteGroup(store, device);
              // They are things to do, not things to be on: the menu goes back to what the controls are.
              select.value = String(current());
              return;
            }
            const preset = PRESETS[device][Number(select.value)];
            if (preset) actions.setParams(presetParams(device, preset));
          }}
        >
          {/* Never chosen, only shown: what the menu reads when the controls are on no preset. */}
          <option value="-1" disabled selected={current() === -1}>
            Custom
          </option>
          <For each={groups}>
            {(g) => (
              <Show when={g.label} fallback={options(g.presets)}>
                <optgroup label={g.label!}>{options(g.presets)}</optgroup>
              </Show>
            )}
          </For>
          <hr />
          <option value="copy" data-op="copy">
            Copy {word}
          </option>
          <option value="paste" data-op="paste" disabled={!canPasteSettings(store, device)}>
            Paste {word}
          </option>
        </select>
      </span>
    </label>
  );
}
