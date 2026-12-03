import { describe, expect, it } from 'vitest';
import { decaySecondsFor } from '../dsp/bass/BassVoice';
import { MAX_SONG_BARS, MAX_STEPS, PATTERN_COUNT, TRACK_IDS } from './ids';
import { PARAM_IDS, defaultParams } from './params';
import { createEmptySong } from './factory';
import { SongFormatError, normalizeSong, songFromJson, songProblems, songToJson } from './serialize';
import { createDemoSong } from './demo';
import { randomSong, seeded } from './testing';

describe('normalizeSong', () => {
  it('accepts valid songs unchanged and is idempotent', () => {
    const empty = createEmptySong();
    expect(normalizeSong(empty)).toEqual(empty);
    const demo = createDemoSong();
    expect(normalizeSong(demo)).toEqual(demo);
    const rnd = seeded(11);
    for (let i = 0; i < 20; i++) {
      const s = randomSong(rnd);
      expect(songProblems(s)).toEqual([]);
      expect(normalizeSong(s)).toEqual(s);
      expect(normalizeSong(JSON.parse(JSON.stringify(s)))).toEqual(s);
    }
  });

  it('does not mutate its input', () => {
    const s = createDemoSong();
    const before = JSON.stringify(s);
    normalizeSong(s);
    expect(JSON.stringify(s)).toBe(before);
  });

  it('throws SongFormatError only for non-songs', () => {
    for (const bad of [null, undefined, 1, 'x', [], [1], true, { version: 3 }, { version: 0 }, { name: 'x' }, { version: '1' }]) {
      expect(() => normalizeSong(bad)).toThrow(SongFormatError);
    }
  });

  it('fills a minimal song with defaults', () => {
    const s = normalizeSong({ version: 1 });
    expect(songProblems(s)).toEqual([]);
    expect(s.params).toEqual(defaultParams());
    expect(s.arrangement.length).toBe(16);
    expect(s.patterns.drumB).toHaveLength(PATTERN_COUNT);
  });

  it('repairs partial and hostile fields', () => {
    const s = normalizeSong({
      version: 1,
      name: 42,
      tempo: 9999,
      shuffle: -3,
      params: { 'bass1.cutoff': 7, 'bass1.wave': 0.7, 'nope.nope': 1, 'delay.steps': 'x', __proto__: { evil: 1 } },
      patterns: {
        bass1: [{ length: 99, steps: [{ note: 40, oct: 7, gate: 'yes', accent: 1, slide: true }] }],
        drumA: [{ length: 0, rows: [[3, -1, 1.6, true, null]] }],
        pcf: 'nope',
      },
      selected: { bass1: 99, drumB: -4 },
      arrangement: { length: 4.4, tracks: { bass1: [1, 99, 'x'], drumA: [0, 0, 0, 0, 0, 0] }, loop: { enabled: 1, start: 9, end: -2 } },
      automation: [
        { t: 5, p: 'bass1.cutoff', v: 3 },
        { t: 1, p: 'bass1.cutoff', v: 0.2 },
        { t: 0, p: 'bass1.reso', v: 0.1 },
        { t: -1, p: 'bass1.reso', v: 0.5 },
        { t: 1e9, p: 'bass1.reso', v: 0.5 },
        { t: 2, p: 'bogus', v: 0.5 },
        { t: NaN, p: 'bass1.reso', v: 0.5 },
        'junk',
      ],
      extra: 'dropped',
    });
    expect(songProblems(s)).toEqual([]);
    expect(s.name).toBe('Untitled');
    expect(s.tempo).toBe(250);
    expect(s.shuffle).toBe(0);
    expect(s.params['bass1.cutoff']).toBe(1);
    expect(s.params['bass1.wave']).toBe(1);
    expect(s.params['delay.steps']).toBe(2);
    expect('nope.nope' in s.params).toBe(false);
    expect(s.patterns.bass1[0].length).toBe(MAX_STEPS);
    expect(s.patterns.bass1[0].steps[0]).toEqual({ note: 12, oct: 1, gate: false, accent: true, slide: true });
    expect(s.patterns.drumA[0].length).toBe(1);
    expect(s.patterns.drumA[0].rows[0].slice(0, 5)).toEqual([2, 0, 2, 1, 0]);
    expect(s.selected.bass1).toBe(PATTERN_COUNT - 1);
    expect(s.selected.drumB).toBe(0);
    expect(s.arrangement.length).toBe(4);
    expect(s.arrangement.tracks.bass1).toEqual([1, PATTERN_COUNT - 1, -1, -1]);
    expect(s.arrangement.tracks.drumA).toEqual([0, 0, 0, 0]);
    expect(s.arrangement.tracks.pcf).toEqual([0, 0, 0, 0]);
    expect(s.arrangement.loop).toEqual({ enabled: true, start: 3, end: 4 });
    expect(s.automation).toEqual([
      { t: 0, p: 'bass1.cutoff', v: 1 },
      { t: 0, p: 'bass1.reso', v: s.params['bass1.reso'] },
      { t: 1, p: 'bass1.cutoff', v: 0.2 },
      { t: 5, p: 'bass1.cutoff', v: 1 },
    ]);
    expect(Object.keys(s).sort()).toEqual(Object.keys(createEmptySong()).sort());
  });

  it('infers the arrangement length from the tracks when missing', () => {
    const s = normalizeSong({ version: 1, arrangement: { tracks: { bass1: new Array(40).fill(2) } } });
    expect(s.arrangement.length).toBe(40);
    expect(s.arrangement.loop.end).toBe(40);
    const big = normalizeSong({ version: 1, arrangement: { length: 1e6 } });
    expect(big.arrangement.length).toBe(MAX_SONG_BARS);
  });

  it('property: random mutations never yield an invalid song', () => {
    const rnd = seeded(2024);
    const junk = [null, -1, 1e12, NaN, Infinity, 'str', true, [], {}, [1, 2, 3], { version: 1 }, 0.5, -0];
    const base = JSON.parse(JSON.stringify(createDemoSong()));
    const paths: (string | number)[][] = [];
    const walk = (x: any, path: (string | number)[]) => {
      paths.push(path);
      if (x && typeof x === 'object' && paths.length < 20000) {
        for (const k of Object.keys(x)) walk(x[k], [...path, Array.isArray(x) ? Number(k) : k]);
      }
    };
    walk(base, []);
    for (let i = 0; i < 400; i++) {
      const s = JSON.parse(JSON.stringify(base));
      const n = 1 + Math.floor(rnd() * 5);
      for (let k = 0; k < n; k++) {
        const path = paths[1 + Math.floor(rnd() * (paths.length - 1))];
        let target = s;
        for (let j = 0; j < path.length - 1 && target && typeof target === 'object'; j++) target = target[path[j]];
        if (!target || typeof target !== 'object') continue;
        const key = path[path.length - 1];
        if (rnd() < 0.15) delete target[key];
        else target[key] = junk[Math.floor(rnd() * junk.length)];
      }
      let out;
      try {
        out = normalizeSong(s);
      } catch (err) {
        expect(err).toBeInstanceOf(SongFormatError);
        continue;
      }
      expect(songProblems(out)).toEqual([]);
      expect(normalizeSong(out)).toEqual(out);
    }
  });
});

describe('JSON', () => {
  it('round-trips empty, demo and random songs', () => {
    const rnd = seeded(5);
    for (const s of [createEmptySong(), createDemoSong(), randomSong(rnd), randomSong(rnd)]) {
      expect(songFromJson(songToJson(s))).toEqual(s);
      expect(songFromJson(songToJson(s, true))).toEqual(s);
    }
    expect(songToJson(createEmptySong(), true)).toContain('\n  ');
  });

  it('rejects garbage text with SongFormatError', () => {
    for (const t of ['', '{', 'null', '[]', '{"version":4}', 'hello']) expect(() => songFromJson(t)).toThrow(SongFormatError);
  });

  it('opens songs saved before the reverb existed: the new params take their defaults', () => {
    const old = JSON.parse(songToJson(createDemoSong()));
    const reverbKeys = Object.keys(old.params).filter((k) => k.startsWith('reverb.') || k.endsWith('.reverbSend'));
    expect(reverbKeys).toHaveLength(9);
    for (const k of reverbKeys) delete old.params[k];
    const s = songFromJson(JSON.stringify(old));
    expect(songProblems(s)).toEqual([]);
    const defaults = defaultParams();
    for (const k of reverbKeys) expect(s.params[k as keyof typeof s.params], k).toBe(defaults[k as keyof typeof defaults]);
    expect(s.params['bass1.reverbSend']).toBe(0); // old songs stay dry
    expect(s.params['bass1.cutoff']).toBe(createDemoSong().params['bass1.cutoff']);
  });

  it('opens songs saved before the Slide knob existed with the classic slide time', () => {
    const old = JSON.parse(songToJson(createDemoSong()));
    delete old.params['bass1.slide'];
    delete old.params['bass2.slide'];
    const s = songFromJson(JSON.stringify(old));
    expect(songProblems(s)).toEqual([]);
    expect(s.params['bass1.slide']).toBe(0.5);
    expect(s.params['bass2.slide']).toBe(0.5);
  });

  it('version 1 songs keep their bass decay times: the old knob range is the upper half of the new one', () => {
    const v1Seconds = (knob: number) => 0.2 * Math.pow(10, knob); // the curve version 1 values were made for
    const old = JSON.parse(songToJson(createDemoSong()));
    old.version = 1;
    old.params['bass1.decay'] = 0.38;
    old.params['bass2.decay'] = 0;
    old.params['drumA.bd.decay'] = 0.38; // other decays are not touched
    old.automation = [
      { t: 0, p: 'bass2.decay', v: 0 },
      { t: 4, p: 'bass2.decay', v: 1 },
      { t: 8, p: 'bass2.decay', v: 0.25 },
      { t: 8, p: 'drumA.bd.decay', v: 0.25 },
    ];
    const s = songFromJson(JSON.stringify(old));
    expect(songProblems(s)).toEqual([]);
    expect(s.version).toBe(2);
    expect(decaySecondsFor(s.params['bass1.decay'])).toBeCloseTo(v1Seconds(0.38), 9);
    expect(decaySecondsFor(s.params['bass2.decay'])).toBeCloseTo(0.2, 9);
    expect(s.params['drumA.bd.decay']).toBe(0.38);
    const auto = s.automation.filter((e) => e.p === 'bass2.decay');
    expect(auto.map((e) => e.t)).toEqual([0, 4, 8]);
    expect(decaySecondsFor(auto[0].v)).toBeCloseTo(0.2, 9);
    expect(decaySecondsFor(auto[1].v)).toBeCloseTo(2, 9);
    expect(decaySecondsFor(auto[2].v)).toBeCloseTo(v1Seconds(0.25), 9);
    expect(s.automation.find((e) => e.p === 'drumA.bd.decay' && e.t === 8)!.v).toBe(0.25);

    // A version 1 song without the value had the old default, and the new default is the same time.
    delete old.params['bass1.decay'];
    const d = songFromJson(JSON.stringify(old));
    expect(d.params['bass1.decay']).toBe(defaultParams()['bass1.decay']);
    expect(decaySecondsFor(d.params['bass1.decay'])).toBeCloseTo(v1Seconds(0.4), 9);

    // Saved again it is a version 2 song, and is not converted a second time.
    expect(songFromJson(songToJson(s))).toEqual(s);
  });

  it('opens songs saved before the Solo switches existed with nothing soloed', () => {
    const old = JSON.parse(songToJson(createDemoSong()));
    const soloKeys = Object.keys(old.params).filter((k) => k.endsWith('.solo'));
    expect(soloKeys).toHaveLength(5);
    for (const k of soloKeys) delete old.params[k];
    const s = songFromJson(JSON.stringify(old));
    expect(songProblems(s)).toEqual([]);
    for (const k of soloKeys) expect(s.params[k as keyof typeof s.params], k).toBe(0);
  });

  it('every param and track is present after normalize', () => {
    const s = songFromJson('{"version":1}');
    expect(Object.keys(s.params)).toHaveLength(PARAM_IDS.length);
    for (const t of TRACK_IDS) expect(s.arrangement.tracks[t]).toHaveLength(s.arrangement.length);
  });
});
