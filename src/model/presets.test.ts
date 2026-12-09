import { describe, expect, it } from 'vitest';
import { CHORD_MODES, CHORD_RATIOS, CHORD_WAVES } from './chords';
import { BASS_SYNTH_PARAMS, CHANNEL_PARAMS, CHORD_SYNTH_PARAMS, DEVICE_IDS, KIT_VOICES, KIT_VOICE_PARAMS, type DeviceId, type DrumId } from './ids';
import { PARAMS, clampParam, defaultParams, isParamId, type ParamId } from './params';
import { PRESETS, matchPreset, presetGroups, presetParams, type Preset } from './presets';

const each = (fn: (device: DeviceId, preset: Preset, index: number) => void) => {
  for (const device of DEVICE_IDS) PRESETS[device].forEach((p, i) => fn(device, p, i));
};
const named = (device: DeviceId, name: string, group?: string) => PRESETS[device].find((p) => p.name === name && (group === undefined || p.group === group))!;

/** Every control a kit has: its Accent and the knobs of each voice. */
const kitKeys = (d: DrumId) => ['accent', ...KIT_VOICES[d].flatMap((v) => (KIT_VOICE_PARAMS[d] as Record<string, readonly string[]>)[v].map((p) => `${v}.${p}`))];

describe('presets', () => {
  it('every instrument has a few, each name once in its group, and short enough for the menu', () => {
    for (const device of DEVICE_IDS) {
      // The sound of the sampler is its samples: it has no presets.
      if (device === 'sampler') {
        expect(PRESETS[device]).toEqual([]);
        continue;
      }
      expect(PRESETS[device].length, device).toBeGreaterThanOrEqual(5);
      const names = PRESETS[device].map((p) => `${p.group ?? ''}/${p.name}`);
      expect(new Set(names).size, device).toBe(names.length);
      for (const p of PRESETS[device]) expect(p.name.length, p.name).toBeLessThanOrEqual(8);
    }
    // The two basses are the same synth and share a list; each kit has its own voices and list.
    expect(PRESETS.bass2).toBe(PRESETS.bass1);
    expect(PRESETS.drumB).not.toBe(PRESETS.drumA);
  });

  it('a preset sets the controls that make the sound: all of them, and the same ones as the others', () => {
    const keys: Record<DeviceId, string[]> = {
      // Not Tune: the pitch of the bass belongs to the song.
      bass1: BASS_SYNTH_PARAMS.filter((p) => p !== 'tune'),
      bass2: BASS_SYNTH_PARAMS.filter((p) => p !== 'tune'),
      drumA: kitKeys('drumA'),
      drumB: kitKeys('drumB'),
      chord: [...CHORD_SYNTH_PARAMS],
      // The sampler has no presets (its sound is its recordings): its knobs are what settings.ts copies.
      sampler: kitKeys('sampler'),
    };
    each((device, p) => {
      expect(Object.keys(p.values).sort(), `${device} ${p.name}`).toEqual([...keys[device]].sort());
      // Nothing of the channel strip.
      for (const c of CHANNEL_PARAMS) expect(Object.keys(p.values), `${device} ${p.name}`).not.toContain(c);
    });
    // Between them, the instruments' presets cover every control that is not a mixer's or an effect's.
    const covered = new Set(DEVICE_IDS.flatMap((d) => keys[d].map((k) => `${d}.${k}`)));
    const left = PARAMS.map((p) => p.id as string).filter(
      (id) => DEVICE_IDS.some((d) => id.startsWith(`${d}.`)) && !covered.has(id) && !CHANNEL_PARAMS.some((c) => id.endsWith(`.${c}`) && id.split('.').length === 2),
    );
    // The arpeggiator is not a sound either: how the chords are played belongs to the song too.
    expect(left.sort()).toEqual(['bass1.tune', 'bass2.tune', 'chord.arp', 'chord.arpRate']);
  });

  it('every value is a legal setting of its control', () => {
    each((device, p) => {
      const values = presetParams(device, p);
      expect(Object.keys(values)).toHaveLength(Object.keys(p.values).length);
      for (const [id, v] of Object.entries(values) as [ParamId, number][]) {
        expect(isParamId(id), id).toBe(true);
        expect(id.startsWith(`${device}.`), id).toBe(true);
        // In range and on a position already: setting it changes nothing about it.
        expect(clampParam(id, v), `${device} ${p.name} ${id}`).toBe(v);
      }
    });
  });

  it('the first preset of every instrument is what an empty song starts with', () => {
    const defaults = defaultParams();
    for (const device of DEVICE_IDS) expect(matchPreset(device, defaults), device).toBe(device === 'sampler' ? -1 : 0);
    expect(PRESETS.bass1[0].name).toBe('Classic');
    expect(PRESETS.drumA[0].name).toBe('Classic');
    expect(PRESETS.drumB[0].name).toBe('Classic');
    expect(PRESETS.chord[0]).toMatchObject({ name: 'E-Piano', group: 'FM' });
  });

  it('finds the preset the controls are on, and none once one of them has been turned', () => {
    each((device, p, i) => {
      const params = { ...defaultParams(), ...presetParams(device, p) };
      // No two presets of an instrument are the same settings, so there is one answer.
      expect(matchPreset(device, params), `${device} ${p.name}`).toBe(i);
      // What a preset does not set does not count: the channel strip, a bass's Tune, the others.
      const elsewhere: Partial<Record<ParamId, number>> = { [`${device}.level`]: 0.2, [`${device}.mute`]: 1, 'bass1.tune': 0.1, 'bass2.tune': 0.9, 'master.level': 0.3 };
      expect(matchPreset(device, { ...params, ...elsewhere }), `${device} ${p.name}`).toBe(i);
      for (const id of Object.keys(presetParams(device, p)) as ParamId[]) {
        const spec = PARAMS.find((s) => s.id === id)!;
        const turned = spec.kind === 'knob' ? (params[id] + 0.013) % 1 : (params[id] + 1) % spec.options!.length;
        expect(matchPreset(device, { ...params, [id]: turned }), `${device} ${p.name} ${id}`).not.toBe(i);
      }
    });
    for (const device of DEVICE_IDS) expect(matchPreset(device, {})).toBe(-1);
    // One bass on a preset says nothing about the other.
    const params = { ...defaultParams(), ...presetParams('bass1', named('bass1', 'Acid')) };
    expect(PRESETS.bass1[matchPreset('bass1', params)].name).toBe('Acid');
    expect(PRESETS.bass2[matchPreset('bass2', params)].name).toBe('Classic');
  });

  it("the menu lists the chord synth's by mode, and the others in one list", () => {
    const chord = presetGroups('chord');
    expect(chord.map((g) => g.label)).toEqual(CHORD_MODES.map((m) => m.name));
    chord.forEach((g, mode) => {
      expect(g.presets.length, String(g.label)).toBeGreaterThanOrEqual(6);
      for (const p of g.presets) {
        expect(PRESETS.chord[p.index].name).toBe(p.name);
        expect(PRESETS.chord[p.index].values.mode).toBe(mode);
      }
    });
    for (const device of ['bass1', 'bass2', 'drumA', 'drumB'] as const) {
      const groups = presetGroups(device);
      expect(groups.map((g) => g.label), device).toEqual([null]);
      expect(groups[0].presets).toEqual(PRESETS[device].map((p, index) => ({ index, name: p.name })));
    }
    for (const device of DEVICE_IDS) expect(presetGroups(device).flatMap((g) => g.presets)).toHaveLength(PRESETS[device].length);
  });

  it('the basses have sounds with no resonance at all among theirs, of both waves', () => {
    const clean = PRESETS.bass1.filter((p) => p.values.reso === 0);
    expect(clean.map((p) => p.name)).toEqual(['Warm', 'Pluck', 'Sub']);
    expect(new Set(clean.map((p) => p.values.wave)).size).toBe(2);
    // The rest ring, from a little to a lot.
    expect(PRESETS.bass1.filter((p) => p.values.reso >= 0.7).length).toBeGreaterThanOrEqual(2);
  });

  it('is written with the wave, the ratio and the voices by name', () => {
    expect(named('bass1', 'Acid').values.wave).toBe(0);
    expect(named('bass1', 'Round').values).toMatchObject({ wave: 1, cutoff: 0.08, slide: 0.55 });
    expect(CHORD_RATIOS[named('chord', 'Bell').values.ratio]).toBe(3.5);
    expect(CHORD_RATIOS[named('chord', 'Deep', 'FM').values.ratio]).toBe(0.5);
    expect(CHORD_WAVES[named('chord', 'Pad', 'VA').values.ratio]).toBe('PWM');
    expect(CHORD_WAVES[named('chord', 'Rave').values.ratio]).toBe('Fifth');
    // A kit says what it moves; the rest of it is as the registry has it.
    const boom = named('drumA', 'Boom').values;
    const classic = named('drumA', 'Classic').values;
    expect(boom['bd.decay']).toBeGreaterThan(classic['bd.decay']);
    expect(boom['cy.decay']).toBe(classic['cy.decay']);
    expect(named('drumB', 'Techno').values).toMatchObject({ 'bd.level': 1, 'bd.attack': 0.7, 'ch.decay': 0.3 });
  });
});
