import { describe, expect, it } from 'vitest';
import {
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
      'comp.target', 'pcf.mode', 'master.level',
    ]) {
      expect(isParamId(id), id).toBe(true);
    }
    expect(isParamId('drumA.cr.level')).toBe(false);
    expect(isParamId('drumB.cb.level')).toBe(false);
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
