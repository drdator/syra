/**
 * Settings that are copied and pasted as one: the sound of an instrument, a mixer channel, the
 * pattern filter, an effect.
 *
 * A group is a set of controls with a common prefix ('bass1', 'delay'). Its kind says where its
 * values fit: the sound of a bass goes into either bass and a channel into any channel, while a
 * kit, the chord synth, the filter and each effect have controls of their own and only take what
 * was copied from the same place (in this song or another).
 *
 * The sound of an instrument is what a preset of it sets (see presets.ts): not its Tune, not the
 * arpeggiator, not its place in the mix. A channel is its strip without Mute and Solo, which say
 * what is heard right now rather than how the channel is set up.
 */
import { CHANNEL_PARAMS, DEVICE_IDS, type DeviceId } from './ids';
import { PARAM_IDS, clampParam, isParamId, type ParamId } from './params';
import { PRESETS } from './presets';

const UNITS = ['pcf', 'delay', 'reverb', 'dist', 'comp', 'duck'] as const;
type Unit = (typeof UNITS)[number];

/** The controls of a mixer channel that are copied, by their name within it. */
export const CHANNEL_SETTINGS = ['level', 'pan', 'filter', 'delaySend', 'reverbSend', 'duck', 'dist'] as const;

/** What can be copied: an instrument's sound, its channel, the pattern filter or an effect. */
export type SettingsGroup = DeviceId | `${DeviceId}.channel` | Unit;
/** Where copied settings fit: groups of the same kind have the same controls. */
export type SettingsKind = 'bass' | 'drumA' | 'drumB' | 'chord' | 'sampler' | 'channel' | Unit;
/** Copied settings: the kind of group they came from, and the values by control name within it. */
export interface SettingsClip {
  kind: SettingsKind;
  values: Record<string, number>;
}

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [...DEVICE_IDS, ...DEVICE_IDS.map((d) => `${d}.channel` as const), ...UNITS];

export function isSettingsGroup(x: unknown): x is SettingsGroup {
  return typeof x === 'string' && (SETTINGS_GROUPS as readonly string[]).includes(x);
}

const channelOf = (group: SettingsGroup): DeviceId | null => (group.endsWith('.channel') ? (group.slice(0, -'.channel'.length) as DeviceId) : null);

export function settingsKind(group: SettingsGroup): SettingsKind {
  if (channelOf(group)) return 'channel';
  return group === 'bass1' || group === 'bass2' ? 'bass' : (group as SettingsKind);
}

/** The controls of a group, each by its name within the group and its id. */
function controls(group: SettingsGroup): [string, ParamId][] {
  const channel = channelOf(group);
  if (channel) return CHANNEL_SETTINGS.map((name) => [name, `${channel}.${name}` as ParamId]);
  if ((DEVICE_IDS as readonly string[]).includes(group)) {
    // Every preset of an instrument sets the same controls: the ones that make its sound.
    const preset = PRESETS[group as DeviceId][0];
    if (preset) return Object.keys(preset.values).map((name) => [name, `${group}.${name}` as ParamId]);
    // The sampler has no presets: its controls are all that are not its channel's.
    const own = `${group}.`;
    return PARAM_IDS.filter((id) => id.startsWith(own) && !(CHANNEL_PARAMS as readonly string[]).includes(id.slice(own.length))).map((id) => [id.slice(own.length), id]);
  }
  const prefix = `${group}.`;
  return PARAM_IDS.filter((id) => id.startsWith(prefix)).map((id) => [id.slice(prefix.length), id]);
}

/** The settings of `group` as they are in `params`. */
export function copySettings(group: SettingsGroup, params: Readonly<Partial<Record<ParamId, number>>>): SettingsClip {
  const values: Record<string, number> = {};
  for (const [name, id] of controls(group)) {
    const v = params[id];
    if (typeof v === 'number') values[name] = v;
  }
  return { kind: settingsKind(group), values };
}

/**
 * What pasting `clip` into `group` sets, or null when it does not fit there. Only controls the
 * group has are set, each within its range; one the clip has no value for is left as it is.
 */
export function pasteSettings(group: SettingsGroup, clip: SettingsClip): Partial<Record<ParamId, number>> | null {
  if (clip.kind !== settingsKind(group)) return null;
  const out: Partial<Record<ParamId, number>> = {};
  for (const [name, id] of controls(group)) {
    const v = clip.values[name];
    if (typeof v === 'number' && Number.isFinite(v) && isParamId(id)) out[id] = clampParam(id, v);
  }
  return out;
}

/** A clip from anything (one that came from outside the app: another window, another version), or null. */
export function normalizeSettingsClip(x: unknown): SettingsClip | null {
  if (typeof x !== 'object' || x === null) return null;
  const { kind, values } = x as { kind?: unknown; values?: unknown };
  const group = SETTINGS_GROUPS.find((g) => settingsKind(g) === kind);
  if (!group || typeof values !== 'object' || values === null) return null;
  const out: Record<string, number> = {};
  for (const [name] of controls(group)) {
    const v = (values as Record<string, unknown>)[name];
    if (typeof v === 'number' && Number.isFinite(v)) out[name] = v;
  }
  return Object.keys(out).length ? { kind: settingsKind(group), values: out } : null;
}
