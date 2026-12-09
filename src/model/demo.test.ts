import { describe, expect, it } from 'vitest';
import { STEPS_PER_BAR, TRACK_IDS } from './ids';
import { normalizeSong, songProblems } from './serialize';
import { DEMO_SONGS, createDemoSong } from './demo';
import { bar, bassLine, buildDemo, demoAutomation, drumBeat, heldChord, pcfTriggers, ramp, set, wobble, type DemoSpec } from './demos/build';
import type { ParamId } from './params';
import { isPatternEmpty } from './ops';
import { valueAt } from './automation';
import { PARAMS } from './params';
import { decodeShare, encodeShare } from './share';

/** The tracks a demo plays: all but the sampler, which has nothing on its pads in a song that is built in. */
const PLAYED = TRACK_IDS.filter((t) => t !== 'sampler');

describe('demo songs', () => {
  it('there are several, each with its own id, name and a few words on its style', () => {
    expect(DEMO_SONGS.length).toBeGreaterThanOrEqual(4);
    for (const key of ['id', 'name', 'style'] as const) expect(new Set(DEMO_SONGS.map((d) => d[key])).size, key).toBe(DEMO_SONGS.length);
    for (const d of DEMO_SONGS) {
      expect(d.id).toMatch(/^[a-z][a-z-]*$/);
      const song = d.create();
      expect(song.name).toBe(`${d.name} (demo)`);
      // The menu says what tempo to expect.
      expect(d.style.endsWith(` · ${song.tempo}`), d.id).toBe(true);
    }
    // Ids are what a menu item asks for; they stay.
    expect(DEMO_SONGS.map((d) => d.id).slice(0, 4)).toEqual(['night-shift', 'voltage', 'blue-hour', 'low-orbit']);
  });

  it('createDemoSong gives the one asked for, and the first one otherwise', () => {
    for (const d of DEMO_SONGS) expect(createDemoSong(d.id)).toEqual(d.create());
    expect(createDemoSong()).toEqual(DEMO_SONGS[0].create());
    expect(createDemoSong('no-such-song')).toEqual(DEMO_SONGS[0].create());
    expect(createDemoSong(undefined)).toEqual(DEMO_SONGS[0].create());
  });

  for (const d of DEMO_SONGS) {
    describe(d.name, () => {
      const song = d.create();

      it('is a valid song, the same every time, and a fresh copy every time', () => {
        expect(songProblems(song)).toEqual([]);
        expect(normalizeSong(song)).toEqual(song);
        expect(d.create()).toEqual(song);
        expect(d.create()).not.toBe(song);
        expect(d.create().patterns).not.toBe(song.patterns);
      });

      it('is a whole track: a minute or so, at a dance tempo, using every instrument', () => {
        expect(song.tempo).toBeGreaterThanOrEqual(110);
        expect(song.tempo).toBeLessThanOrEqual(150);
        expect(song.arrangement.length).toBeGreaterThanOrEqual(24);
        expect(song.arrangement.length % 4).toBe(0);
        const seconds = (song.arrangement.length * 4 * 60) / song.tempo;
        expect(seconds).toBeGreaterThan(45);
        expect(seconds).toBeLessThan(120);
        for (const t of PLAYED) {
          const bars = song.arrangement.tracks[t].filter((p) => p >= 0).length;
          expect(bars, t).toBeGreaterThanOrEqual(8);
        }
        // Somewhere it all plays at once, and somewhere the beat drops out.
        const playing = (b: number) => PLAYED.filter((t) => song.arrangement.tracks[t][b] >= 0).length;
        const counts = Array.from({ length: song.arrangement.length }, (_, b) => playing(b));
        expect(Math.max(...counts)).toBe(PLAYED.length);
        expect(Math.min(...counts)).toBeLessThanOrEqual(4);
        // It does not start with everything: there is somewhere to go.
        expect(counts[0]).toBeLessThanOrEqual(3);
      });

      it('plays only patterns that have something in them, in the song and in pattern mode', () => {
        for (const t of PLAYED) {
          for (const p of new Set(song.arrangement.tracks[t])) if (p >= 0) expect(isPatternEmpty(song.patterns[t][p]), `${t} ${p}`).toBe(false);
          // Pattern mode plays the selected patterns: all tracks but the sampler have one that sounds.
          expect(isPatternEmpty(song.patterns[t][song.selected[t]]), `selected ${t}`).toBe(false);
          // And no pattern was written that the song never plays.
          song.patterns[t].forEach((p, i) => {
            if (!isPatternEmpty(p)) expect(song.arrangement.tracks[t].includes(i), `${t} ${i} is used`).toBe(true);
          });
        }
      });

      it('moves its knobs over time, and has the inserts and sends in use', () => {
        const automated = new Set(song.automation.map((e) => e.p));
        expect(automated.size).toBeGreaterThanOrEqual(3);
        expect(song.automation.length).toBeGreaterThan(15);
        expect(song.params['pcf.target']).toBeGreaterThan(0);
        expect(song.params['comp.target']).toBeGreaterThan(0);
        const sends = (name: string) => ['bass1', 'bass2', 'drumA', 'drumB', 'chord'].reduce((a, dev) => a + song.params[`${dev}.${name}` as keyof typeof song.params], 0);
        expect(sends('delaySend')).toBeGreaterThan(0.3);
        expect(sends('reverbSend')).toBeGreaterThan(0.5);
        // Nothing is left muted or soloed.
        for (const p of PARAMS) if (/\.(mute|solo)$/.test(p.id)) expect(song.params[p.id], p.id).toBe(0);
      });

      it('fits in a share link', async () => {
        const link = await encodeShare(song);
        expect(link.length).toBeLessThan(4000);
        expect(await decodeShare(link)).toEqual(song);
      });
    });
  }
});

describe('writing a demo', () => {
  const spec = (): DemoSpec => ({
    name: 'Test',
    tempo: 118,
    shuffle: 0.1,
    params: { 'bass1.cutoff': 0.5 },
    patterns: {
      bass1: [bassLine('C2 - - - | - - - - | G2^~ C3 - - | - - - -')],
      bass2: [bassLine('- - - - | C1 - - - | - - - - | - - - -')],
      drumA: [drumBeat('drumA', { bd: 'x...x...x...x...' })],
      drumB: [drumBeat('drumB', { ch: 'x.x.x.x.x.x.x.x.' })],
      pcf: [pcfTriggers('x...x...x...x...')],
      chord: [heldChord('C3:min7'), heldChord('F3:maj', 4, true)],
    },
    arrangement: { bass1: '1 0', bass2: '0 1', drumA: '1 1', drumB: '0 1', pcf: '1 1', chord: '1 2' },
    selected: { bass1: 1, bass2: 1, drumA: 1, drumB: 1, pcf: 1, chord: 2 },
    automation: [set('bass1.cutoff', bar(1), 0.8), set('bass1.reso', 4, 0.2)],
  });

  it('buildDemo makes a valid song from the description', () => {
    const s = buildDemo(spec());
    expect(songProblems(s)).toEqual([]);
    expect([s.name, s.tempo, s.shuffle]).toEqual(['Test', 118, 0.1]);
    expect(s.params['bass1.cutoff']).toBe(0.5);
    expect(s.arrangement.length).toBe(2);
    // Pattern numbers are written as on the panel: 1 is the first, 0 is silence.
    expect(s.arrangement.tracks.bass1).toEqual([0, -1]);
    expect(s.arrangement.tracks.chord).toEqual([0, 1]);
    expect(s.arrangement.loop).toEqual({ enabled: false, start: 0, end: 2 });
    expect(s.selected.chord).toBe(1);
    expect(s.patterns.bass1[0].steps[8]).toEqual({ note: 7, oct: 0, gate: true, accent: true, slide: true });
    expect(isPatternEmpty(s.patterns.bass1[1])).toBe(true);
    // Automation is put in order and anchored at the start with each knob's own value; a set
    // is a jump, so it gets the value it arrives with at the same time.
    expect(s.automation).toEqual([
      { t: 0, p: 'bass1.cutoff', v: 0.5 },
      { t: 0, p: 'bass1.reso', v: s.params['bass1.reso'] },
      { t: 4, p: 'bass1.reso', v: s.params['bass1.reso'] },
      { t: 4, p: 'bass1.reso', v: 0.2 },
      { t: 16, p: 'bass1.cutoff', v: 0.5 },
      { t: 16, p: 'bass1.cutoff', v: 0.8 },
    ]);
  });

  it('buildDemo refuses a description that does not add up', () => {
    const bad = (edit: (s: DemoSpec) => void) => {
      const s = spec();
      edit(s);
      return () => buildDemo(s);
    };
    expect(bad(() => {})).not.toThrow();
    expect(bad((s) => (s.arrangement.bass1 = '1 0 1'))).toThrow(/arrangement/);
    expect(bad((s) => (s.arrangement.chord = '1 3'))).toThrow(/arrangement/);
    expect(bad((s) => (s.selected.chord = 3))).toThrow(/selection/);
    expect(bad((s) => (s.selected.pcf = 0))).toThrow(/selection/);
    expect(bad((s) => (s.automation = [set('bass1.cutoff', bar(2), 0.1)]))).toThrow(/outside the song/);
    expect(() => bassLine('C2 - -')).toThrow(/16 steps/);
    expect(() => bassLine(`${'- '.repeat(15)}H2`)).toThrow(/bad bass token/);
    expect(() => pcfTriggers('x...')).toThrow(/16 steps/);
  });

  it('heldChord holds for the steps asked, tied into the next bar only when it fills the bar', () => {
    const whole = heldChord('C3:min7');
    expect(whole.steps.every((x) => x.gate && x.tie)).toBe(true);
    const part = heldChord('F3:maj', 4, true);
    expect(part.steps.map((x) => x.gate)).toEqual([true, true, true, true, ...new Array(12).fill(false)]);
    expect(part.steps.slice(0, 4).map((x) => x.tie)).toEqual([true, true, true, false]);
    expect(part.steps.map((x) => x.accent).filter(Boolean)).toHaveLength(1);
    const most = heldChord('C3:min7', 15);
    expect(most.steps[14]).toMatchObject({ gate: true, tie: false });
    expect(most.steps[15].gate).toBe(false);
  });

  it('ramp, wobble and set write automation points', () => {
    expect(bar(3)).toBe(48);
    expect(set('bass1.cutoff', 5, 0.12345)).toEqual({ t: 5, p: 'bass1.cutoff', v: 0.123, jump: true });
    expect(ramp('bass1.cutoff', 0, 16, 0, 1).map((e) => [e.t, e.v, !!e.jump])).toEqual([[0, 0, true], [16, 1, false]]);
    const w = wobble('bass1.cutoff', 0, 16, 0.5, 0.1, 16, 4);
    expect(w.map((e) => e.t)).toEqual([0, 4, 8, 12, 16]);
    expect(w.map((e) => e.v)).toEqual([0.5, 0.6, 0.5, 0.4, 0.5]);
  });

  it('demoAutomation: jumps get the value they arrive with, ramps glide, straight lines lose their middle', () => {
    const params = { 'bass1.cutoff': 0.2, 'bass1.wave': 0 } as Record<ParamId, number>;
    const out = demoAutomation(
      [
        ...ramp('bass1.cutoff', 32, 64, 0.4, 0.8), // jump to 0.4 at 32, then glide
        set('bass1.cutoff', 16, 0.3), // jump at 16 (given out of order)
        { t: 48, p: 'bass1.cutoff', v: 0.6 }, // on the line: left out
        set('bass1.cutoff', 80, 0.8), // already there: nothing
        set('bass1.wave', 8, 1), // a switch just changes
      ],
      params,
    );
    const pts = (p: ParamId) => out.filter((e) => e.p === p).map((e) => [e.t, e.v]);
    expect(pts('bass1.cutoff')).toEqual([[0, 0.2], [16, 0.2], [16, 0.3], [32, 0.3], [32, 0.4], [64, 0.8]]);
    expect(pts('bass1.wave')).toEqual([[0, 0], [8, 1]]);
    // set at t = 0 sets where the song starts.
    expect(demoAutomation([set('bass1.cutoff', 0, 0.5), set('bass1.cutoff', 4, 0.1)], params).map((e) => [e.t, e.v])).toEqual([[0, 0.5], [4, 0.5], [4, 0.1]]);
  });
});

describe('the default demo song', () => {
  const song = createDemoSong();

  it('is valid and passes normalizeSong unchanged', () => {
    expect(songProblems(song)).toEqual([]);
    expect(normalizeSong(song)).toEqual(song);
    expect(createDemoSong()).toEqual(song); // deterministic, fresh copies
    expect(createDemoSong()).not.toBe(song);
  });

  it('is an acid track of the intended shape', () => {
    expect(song.tempo).toBeGreaterThanOrEqual(126);
    expect(song.tempo).toBeLessThanOrEqual(132);
    expect(song.arrangement.length).toBeGreaterThanOrEqual(24);
    expect(song.arrangement.length).toBeLessThanOrEqual(32);
    const nonEmpty = (t: (typeof TRACK_IDS)[number]) => song.patterns[t].filter((p) => !isPatternEmpty(p)).length;
    expect(nonEmpty('bass1')).toBeGreaterThanOrEqual(3);
    expect(nonEmpty('bass2')).toBeGreaterThanOrEqual(1);
    expect(nonEmpty('drumA')).toBeGreaterThanOrEqual(3);
    expect(nonEmpty('drumB')).toBeGreaterThanOrEqual(2);
    expect(nonEmpty('pcf')).toBeGreaterThanOrEqual(1);
    const accents = song.patterns.bass1[0].steps.filter((s) => s.gate && s.accent).length;
    const slides = song.patterns.bass1[0].steps.filter((s) => s.gate && s.slide).length;
    expect(accents).toBeGreaterThan(1);
    expect(slides).toBeGreaterThan(1);
    expect(song.params['bass1.delaySend']).toBeGreaterThan(0);
    expect(song.params['bass1.dist'] + song.params['bass2.dist'] + song.params['drumA.dist'] + song.params['drumB.dist']).toBeGreaterThan(0);
  });

  it('arrangement references only non-empty patterns and builds up', () => {
    for (const t of PLAYED) {
      for (const p of song.arrangement.tracks[t]) if (p >= 0) expect(isPatternEmpty(song.patterns[t][p]), `${t} ${p}`).toBe(false);
    }
    // Intro has no second bass; peak has every track; breakdown drops the kick.
    expect(song.arrangement.tracks.bass2[0]).toBe(-1);
    expect(PLAYED.every((t) => song.arrangement.tracks[t][18] >= 0)).toBe(true);
    expect(song.arrangement.tracks.drumA[25]).toBe(-1);
    // Selected patterns (pattern mode) are not empty either.
    for (const t of PLAYED) expect(isPatternEmpty(song.patterns[t][song.selected[t]])).toBe(false);
  });

  it('automates the cutoff sweep and the resonance', () => {
    const cut = (bar: number) => valueAt(song.automation, 'bass1.cutoff', bar * STEPS_PER_BAR, song.params['bass1.cutoff']);
    expect(cut(0)).toBe(song.params['bass1.cutoff']);
    expect(cut(8)).toBeGreaterThan(cut(0));
    expect(cut(16)).toBeGreaterThan(cut(8));
    const reso = (bar: number) => valueAt(song.automation, 'bass1.reso', bar * STEPS_PER_BAR, song.params['bass1.reso']);
    expect(reso(27)).toBeGreaterThan(reso(23));
    expect(new Set(song.automation.map((e) => e.p))).toEqual(new Set(['bass1.cutoff', 'bass1.reso', 'bass1.envmod']));
  });
});
