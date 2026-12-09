import { describe, expect, it } from 'vitest';
import { createEmptySong } from './factory';
import { PARAM_IDS, type ParamId } from './params';
import { PRESETS, presetParams } from './presets';
import { SETTINGS_GROUPS, copySettings, isSettingsGroup, normalizeSettingsClip, pasteSettings, settingsKind } from './settings';

const params = () => createEmptySong().params;

describe('settings that are copied and pasted as one', () => {
  it('has a group for every sound, channel, and effect, and none for the master', () => {
    expect(SETTINGS_GROUPS).toEqual([
      'bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler',
      'bass1.channel', 'bass2.channel', 'drumA.channel', 'drumB.channel', 'chord.channel', 'sampler.channel',
      'pcf', 'delay', 'reverb', 'dist', 'comp', 'duck',
    ]);
    expect(isSettingsGroup('delay')).toBe(true);
    expect(isSettingsGroup('master')).toBe(false);
    expect(isSettingsGroup(null)).toBe(false);
    expect(SETTINGS_GROUPS.map(settingsKind)).toEqual([
      'bass', 'bass', 'drumA', 'drumB', 'chord', 'sampler',
      'channel', 'channel', 'channel', 'channel', 'channel', 'channel',
      'pcf', 'delay', 'reverb', 'dist', 'comp', 'duck',
    ]);
  });

  it('copies no control twice, and every control of the song but a few', () => {
    const p = params();
    const seen: ParamId[] = [];
    for (const g of SETTINGS_GROUPS) seen.push(...(Object.keys(pasteSettings(g, copySettings(g, p))!) as ParamId[]));
    expect(new Set(seen).size).toBe(seen.length);
    // What no group has: the pitch a bass is tuned to, how the chords are played, what is muted
    // or soloed right now, and the master level.
    const left = PARAM_IDS.filter((id) => !seen.includes(id));
    expect(left).toEqual([
      'bass1.tune', 'bass2.tune', 'chord.arp', 'chord.arpRate',
      'bass1.mute', 'bass1.solo', 'bass2.mute', 'bass2.solo', 'drumA.mute', 'drumA.solo', 'drumB.mute', 'drumB.solo', 'chord.mute', 'chord.solo', 'sampler.mute', 'sampler.solo',
      'master.level',
    ]);
  });

  it('the sound of an instrument is what its presets set', () => {
    const p = { ...params(), ...presetParams('bass1', PRESETS.bass1[3]), 'bass1.tune': 0.9, 'bass1.level': 0.2 };
    const clip = copySettings('bass1', p);
    expect(clip.kind).toBe('bass');
    expect(clip.values).toEqual(PRESETS.bass1[3].values);
    // Into the other bass: its sound, not its tuning or its place in the mix.
    expect(pasteSettings('bass2', clip)).toEqual(presetParams('bass2', PRESETS.bass2[3]));
    for (const g of SETTINGS_GROUPS) if (g !== 'bass1' && g !== 'bass2') expect(pasteSettings(g, clip), g).toBe(null);
    // A kit is its own: the 808's voices are not the 909's.
    const kit = copySettings('drumA', p);
    expect(Object.keys(pasteSettings('drumA', kit)!)).toHaveLength(Object.keys(PRESETS.drumA[0].values).length);
    expect(pasteSettings('drumB', kit)).toBe(null);
  });

  it('a channel goes into any channel, without Mute and Solo', () => {
    const p = { ...params(), 'drumA.level': 0.31, 'drumA.pan': 0.2, 'drumA.filter': 0.7, 'drumA.dist': 1, 'drumA.mute': 1, 'drumA.solo': 1 };
    const clip = copySettings('drumA.channel', p);
    expect(clip).toEqual({ kind: 'channel', values: { level: 0.31, pan: 0.2, filter: 0.7, delaySend: 0, reverbSend: 0, duck: 0, dist: 1 } });
    expect(pasteSettings('chord.channel', clip)).toEqual({
      'chord.level': 0.31, 'chord.pan': 0.2, 'chord.filter': 0.7, 'chord.delaySend': 0, 'chord.reverbSend': 0, 'chord.duck': 0, 'chord.dist': 1,
    });
    expect(pasteSettings('chord', clip)).toBe(null);
    expect(pasteSettings('delay', clip)).toBe(null);
  });

  it('an effect and the filter take what was copied from the same one', () => {
    const p = { ...params(), 'delay.steps': 5, 'delay.triplet': 1, 'delay.feedback': 0.61 };
    const clip = copySettings('delay', p);
    expect(Object.keys(clip.values)).toEqual(['steps', 'triplet', 'feedback', 'pan', 'level']);
    expect(pasteSettings('delay', clip)).toMatchObject({ 'delay.steps': 5, 'delay.triplet': 1, 'delay.feedback': 0.61 });
    expect(pasteSettings('reverb', clip)).toBe(null);
    expect(Object.keys(copySettings('pcf', p).values)).toEqual(['target', 'mode', 'freq', 'q', 'amount', 'decay']);
  });

  it('makes a clip from outside valid, or no clip', () => {
    expect(normalizeSettingsClip({ kind: 'bass', values: { cutoff: 0.3, reso: 'x', tune: 0.9, nope: 1, decay: Infinity } })).toEqual({ kind: 'bass', values: { cutoff: 0.3 } });
    // Out of range is put in range when it is pasted; what the clip lacks is left alone.
    expect(pasteSettings('bass1', { kind: 'bass', values: { cutoff: 7, wave: 0.6 } })).toEqual({ 'bass1.cutoff': 1, 'bass1.wave': 1 });
    for (const bad of [null, 7, 'bass', [], {}, { kind: 'bass' }, { kind: 'bass', values: {} }, { kind: 'bass', values: { nope: 1 } }, { kind: 'master', values: { level: 1 } }]) {
      expect(normalizeSettingsClip(bad), JSON.stringify(bad)).toBe(null);
    }
  });
});
