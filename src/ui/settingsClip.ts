/**
 * Copy and paste of settings in the interface: the sound of an instrument, a mixer channel, the
 * filter or an effect (the groups of model/settings.ts). There are no buttons for it. The preset
 * menu of an instrument ends with the two entries for its sound, and with a keyboard Ctrl or
 * Cmd + C and V work on whatever group the pointer is over (or, failing that, the one the
 * keyboard focus is in). A part of the page says which group it belongs to with `data-settings`.
 */
import type { AppStore } from '../app/types';
import type { DeviceId } from '../model/ids';
import { isSettingsGroup, settingsKind, type SettingsGroup, type SettingsKind } from '../model/settings';
import { TRACK_LABELS } from './ctx';
import { isTyping } from './format';

const UNIT_NAMES: Record<string, string> = { pcf: 'Filter', delay: 'Delay', reverb: 'Reverb', dist: 'Distortion', comp: 'Compressor', duck: 'Ducker' };

/** What an instrument's own settings are called: a kit for a drum machine, else a sound. */
export const soundWord = (device: DeviceId) => (device === 'drumA' || device === 'drumB' ? 'kit' : 'sound');

/** A group as it reads in a sentence: 'the sound of Bass 1', 'the Chords mixer channel', 'the Delay settings'. */
export function groupName(group: SettingsGroup): string {
  if (group.endsWith('.channel')) return `the ${TRACK_LABELS[group.slice(0, -'.channel'.length) as DeviceId]} mixer channel`;
  if (group in UNIT_NAMES) return `the ${UNIT_NAMES[group]} settings`;
  const device = group as DeviceId;
  return soundWord(device) === 'kit' ? `the ${TRACK_LABELS[device]} kit` : `the sound of ${TRACK_LABELS[device]}`;
}

/** What has to be copied before something can be pasted into a group of this kind. */
const NEEDED: Record<SettingsKind, string> = {
  bass: 'the sound of a bass',
  drumA: 'the Drum A kit',
  drumB: 'the Drum B kit',
  chord: 'the sound of Chords',
  sampler: 'the knobs of the Sampler',
  channel: 'a mixer channel',
  pcf: 'the Filter settings',
  delay: 'the Delay settings',
  reverb: 'the Reverb settings',
  dist: 'the Distortion settings',
  comp: 'the Compressor settings',
  duck: 'the Ducker settings',
};

/** Whether the copied settings fit `group`. */
export const canPasteSettings = (store: AppStore, group: SettingsGroup) => store.state.settingsClip === settingsKind(group);

export function copyGroup(store: AppStore, group: SettingsGroup) {
  store.actions.copySettings(group);
  store.actions.notify('info', `Copied ${groupName(group)}.`);
}

export function pasteGroup(store: AppStore, group: SettingsGroup) {
  if (!canPasteSettings(store, group)) {
    store.actions.notify('info', `Nothing to paste here: copy ${NEEDED[settingsKind(group)]} first.`);
    return;
  }
  store.actions.pasteSettings(group);
  store.actions.notify('info', `Pasted into ${groupName(group)}.`);
}

/** The group an element belongs to: the nearest `data-settings` around it. */
function groupOf(el: Element | null): SettingsGroup | null {
  const name = el?.closest<HTMLElement>('[data-settings]')?.dataset.settings;
  return isSettingsGroup(name) ? name : null;
}

/**
 * Ctrl or Cmd + C and V on the group under the pointer. Text that is being typed or is selected
 * is left to the browser, and so is a key press with no group to act on. Returns what stops it.
 */
export function watchSettingsKeys(store: AppStore): () => void {
  let under: Element | null = null;
  const onOver = (e: PointerEvent) => {
    under = e.target instanceof Element ? e.target : null;
  };
  const onKey = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.repeat || e.defaultPrevented) return;
    const key = e.key.toLowerCase();
    if (key !== 'c' && key !== 'v') return;
    if (isTyping(e)) return;
    if (key === 'c' && window.getSelection()?.toString()) return;
    const group = groupOf(under?.isConnected ? under : null) ?? groupOf(document.activeElement);
    if (!group) return;
    e.preventDefault();
    if (key === 'c') copyGroup(store, group);
    else pasteGroup(store, group);
  };
  window.addEventListener('pointerover', onOver, true);
  window.addEventListener('keydown', onKey);
  return () => {
    window.removeEventListener('pointerover', onOver, true);
    window.removeEventListener('keydown', onKey);
  };
}
