/**
 * What a MIDI message can be mapped to:
 *  - a param, by its id (`bass1.cutoff`): every knob, fader, switch and menu;
 *  - a button of the transport, as `@<action>`;
 *  - a pattern of a track, as `pattern:<track>:<index>`: the pattern buttons.
 */
import { PATTERN_COUNT, TRACK_IDS, type TrackId } from '../model/ids';
import { isParamId, type ParamId } from '../model/params';

export const MIDI_ACTIONS = ['play', 'pattern-mode', 'song-mode', 'record', 'live'] as const;
export type MidiAction = (typeof MIDI_ACTIONS)[number];

export type MidiTarget = ParamId | `@${MidiAction}` | `pattern:${TrackId}:${number}`;

export type ParsedTarget =
  | { type: 'param'; id: ParamId }
  | { type: 'action'; action: MidiAction }
  | { type: 'pattern'; track: TrackId; index: number };

export const actionTarget = (action: MidiAction): MidiTarget => `@${action}`;
export const patternTarget = (track: TrackId, index: number): MidiTarget => `pattern:${track}:${index}`;

/** A target taken apart, or null if it names nothing that exists. */
export function parseTarget(target: unknown): ParsedTarget | null {
  if (typeof target !== 'string') return null;
  if (target.startsWith('@')) {
    const action = target.slice(1) as MidiAction;
    return MIDI_ACTIONS.includes(action) ? { type: 'action', action } : null;
  }
  if (target.startsWith('pattern:')) {
    const [, track, index] = target.split(':');
    const i = Number(index);
    if (!(TRACK_IDS as readonly string[]).includes(track) || !/^\d+$/.test(index ?? '') || i >= PATTERN_COUNT) return null;
    return { type: 'pattern', track: track as TrackId, index: i };
  }
  return isParamId(target) ? { type: 'param', id: target } : null;
}

export function isMidiTarget(target: unknown): target is MidiTarget {
  return parseTarget(target) !== null;
}
