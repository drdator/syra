import { describe, expect, it } from 'vitest';
import {
  CHANNEL_PARAMS,
  DEVICE_IDS,
  DRUM_IDS,
  DUCK_SOURCES,
  KIT_A_VOICES,
  KIT_B_VOICES,
  MAX_STEPS,
  PARAMS,
  PARAM_IDS,
  PATTERN_COUNT,
  TRACK_IDS,
  clampParam,
  createEmptySong,
  defaultParams,
  isParamId,
  paramIndex,
  paramMax,
  patternName,
} from './index';

describe('param registry', () => {
  it('has unique ids with legal defaults', () => {
    expect(new Set(PARAM_IDS).size).toBe(PARAMS.length);
    for (const p of PARAMS) {
      expect(p.def).toBeGreaterThanOrEqual(0);
      expect(p.def).toBeLessThanOrEqual(paramMax(p));
      if (p.kind === 'select') expect(p.options!.length).toBeGreaterThan(1);
      expect(paramIndex(p.id)).toBe(PARAMS.indexOf(p));
    }
  });

  it('contains the expected ids', () => {
    for (const id of [
      'bass1.cutoff', 'bass2.wave', 'drumA.bd.decay', 'drumA.cb.level', 'drumB.bd.attack',
      'drumB.rd.tune', 'drumA.accent', 'bass1.level', 'drumB.mute', 'bass2.solo', 'delay.steps', 'dist.shape',
      'comp.target', 'pcf.mode', 'master.level', 'bass1.duck', 'drumB.duck', 'chord.duck',
    ]) {
      expect(isParamId(id), id).toBe(true);
    }
    expect(isParamId('drumA.cr.level')).toBe(false);
    expect(isParamId('drumB.cb.level')).toBe(false);
  });

  it('gives every device the whole channel strip, with the beat duck off', () => {
    expect(CHANNEL_PARAMS).toEqual(['level', 'pan', 'delaySend', 'reverbSend', 'dist', 'mute', 'solo', 'duck', 'filter']);
    for (const d of DEVICE_IDS) {
      for (const name of CHANNEL_PARAMS) expect(isParamId(`${d}.${name}`), `${d}.${name}`).toBe(true);
      const duck = PARAMS[paramIndex(`${d}.duck`)];
      expect(duck).toMatchObject({ kind: 'knob', def: 0, label: 'Duck' });
      expect(defaultParams()[`${d}.duck`]).toBe(0);
    }
    expect(isParamId('pcf.duck')).toBe(false);
    expect(isParamId('master.duck')).toBe(false);
    expect(clampParam('bass1.duck', 1.5)).toBe(1);
    expect(clampParam('bass1.duck', NaN)).toBe(0);
  });

  it('lets the duck be set off by the beat or by the bass drum of either drum machine', () => {
    expect(DUCK_SOURCES).toEqual(['beat', 'drumA', 'drumB']);
    // After the beat come the drum machines in their own order: the engine counts on it.
    // (The sampler, the third of DRUM_IDS, has no bass drum to listen for.)
    expect(DUCK_SOURCES.slice(1)).toEqual(DRUM_IDS.slice(0, 2));
    expect(KIT_A_VOICES[0]).toBe('bd');
    expect(KIT_B_VOICES[0]).toBe('bd');
    const spec = PARAMS[paramIndex('duck.source')];
    expect(spec).toMatchObject({ kind: 'select', def: 0, label: 'Trigger' });
    expect(spec.options).toEqual(DUCK_SOURCES);
    expect(defaultParams()['duck.source']).toBe(0);
    expect(clampParam('duck.source', 1.4)).toBe(1);
    expect(clampParam('duck.source', 7)).toBe(2);
    expect(clampParam('duck.source', -1)).toBe(0);
    // Its release and shape: knobs whose centres are how it worked before they existed.
    expect(PARAMS[paramIndex('duck.release')]).toMatchObject({ kind: 'knob', def: 0.5, label: 'Release' });
    // And Amount, which scales every channel's Duck knob: all of it by default.
    expect(PARAMS[paramIndex('duck.amount')]).toMatchObject({ kind: 'knob', def: 1, label: 'Amount' });
    expect(PARAMS[paramIndex('duck.shape')]).toMatchObject({ kind: 'knob', def: 0.5, label: 'Shape', bipolar: true });
  });

  it('clamps and rounds', () => {
    expect(clampParam('bass1.cutoff', 1.5)).toBe(1);
    expect(clampParam('bass1.cutoff', -1)).toBe(0);
    expect(clampParam('bass1.dist', 0.6)).toBe(1);
    expect(clampParam('delay.steps', 99)).toBe(15);
    expect(clampParam('comp.target', 2.4)).toBe(2);
    expect(clampParam('bass1.cutoff', NaN)).toBe(0.4);
  });
});

describe('createEmptySong', () => {
  it('is complete and JSON round-trips', () => {
    const song = createEmptySong();
    expect(Object.keys(song.params).sort()).toEqual(Object.keys(defaultParams()).sort());
    for (const t of TRACK_IDS) {
      expect(song.patterns[t].length).toBe(PATTERN_COUNT);
      expect(song.arrangement.tracks[t].length).toBe(song.arrangement.length);
    }
    expect(song.patterns.bass1[0].steps.length).toBe(MAX_STEPS);
    expect(song.patterns.drumA[0].rows.length).toBe(KIT_A_VOICES.length);
    expect(song.patterns.drumB[0].rows.length).toBe(KIT_B_VOICES.length);
    expect(song.patterns.drumA[0].rows[0].length).toBe(MAX_STEPS);
    expect(JSON.parse(JSON.stringify(song))).toEqual(song);
    // patterns must not share references
    expect(song.patterns.bass1[0]).not.toBe(song.patterns.bass1[1]);
    expect(song.patterns.drumA[0].rows[0]).not.toBe(song.patterns.drumA[0].rows[1]);
  });

  it('names patterns', () => {
    expect(patternName(0)).toBe('A1');
    expect(patternName(31)).toBe('D8');
    expect(patternName(9)).toBe('B2');
  });
});
