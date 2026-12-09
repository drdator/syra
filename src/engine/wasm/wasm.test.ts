/**
 * The WebAssembly build of the engine, driven through the same glue the app uses. (The engine
 * itself is tested in depth in rust/tests; this checks the module as built for the web and the
 * code around it.)
 */
import { describe, expect, it } from 'vitest';
import { CHORD_ARPS, CHORD_ARP_RATES, CHORD_TYPES } from '../../model/chords';
import { DEMO_SONGS } from '../../model/demo';
import { createEmptySong, emptyChordStep } from '../../model/factory';
import { DEVICE_IDS, MAX_STEPS, TRACK_IDS } from '../../model/ids';
import { trimSections } from '../../model/live';
import { PARAM_IDS, paramIndex } from '../../model/params';
import type { ChordPattern, ChordStep, Song } from '../../model/types';
import type { ToWorklet } from '../protocol';
import { LiveCore, peakOf, wasm } from '../test/wasm';
import { WasmCore } from './api';
import { renderSongToFloat } from './render';

const encoder = new TextEncoder();

/** The place of a chord in the list of them. */
const type = (id: string) => CHORD_TYPES.findIndex((c) => c.id === id);
/** A chord pattern with these steps; a step left out is a rest. */
const pattern = (steps: (Partial<ChordStep> | undefined)[]): ChordPattern => ({
  length: MAX_STEPS,
  steps: Array.from({ length: MAX_STEPS }, (_, i) => ({ ...emptyChordStep(), ...(steps[i] ? { gate: true, ...steps[i] } : {}) })),
});
/** Whether two renders are the very same samples. */
const same = (a: Float32Array, b: Float32Array) => Buffer.from(a.buffer).equals(Buffer.from(b.buffer));

describe('the WebAssembly engine', () => {
  it('renders every demo song: loud, clean, and the same every time', async () => {
    for (const [k, demo] of DEMO_SONGS.entries()) {
      const song = demo.create();
      // Song mode cut down to a few bars; pattern mode with the defaults.
      song.arrangement.length = 4;
      const options = k % 2 === 0 ? ({ mode: 'song', tailSeconds: 1, sampleRate: 48000 } as const) : ({ mode: 'pattern', bars: 2 } as const);
      const first = await renderSongToFloat(wasm, song, options, 0);
      const again = await renderSongToFloat(wasm, song, options, 0);
      expect(first.sampleRate).toBe(k % 2 === 0 ? 48000 : 44100);
      expect(first.left.every(Number.isFinite) && first.right.every(Number.isFinite)).toBe(true);
      expect(peakOf(first.left), demo.name).toBeGreaterThan(0.1);
      expect(peakOf(first.left), demo.name).toBeLessThanOrEqual(1);
      expect(Buffer.from(again.left.buffer).equals(Buffer.from(first.left.buffer)), demo.name).toBe(true);
      expect(Buffer.from(again.right.buffer).equals(Buffer.from(first.right.buffer)), demo.name).toBe(true);
    }
  });

  it('plays the arpeggiator: a chord a step at a time, the very samples of its notes written out', async () => {
    const song = (arp: (typeof CHORD_ARPS)[number], steps: Partial<ChordStep>[]) => {
      const s = createEmptySong();
      s.params['chord.arp'] = CHORD_ARPS.indexOf(arp);
      s.patterns.chord[0] = pattern(steps);
      return s;
    };
    const render = (s: Song) => renderSongToFloat(wasm, s, { mode: 'pattern', bars: 1, tailSeconds: 0.5 }, 0);

    // A minor (A3 C4 E4) on five steps, the fourth tied into the fifth and a rest among them; then
    // F major (F3 A3 C4) on three, one accented.
    const am = { note: 9, oct: 0, chord: type('min') } as const;
    const f = { note: 5, oct: 0, chord: type('maj') } as const;
    const chords = [am, am, undefined, am, { ...am, tie: true }, am, f, { ...f, accent: true }, f] as Partial<ChordStep>[];
    // The same steps with one note on each.
    const note = type('note');
    const [F3, A3, C4, E4] = [{ note: 5, oct: 0 }, { note: 9, oct: 0 }, { note: 0, oct: 1 }, { note: 4, oct: 1 }].map((n) => ({ ...n, chord: note }));
    const written = (notes: { note: number; oct: number; chord: number }[]) => {
      const out = [...notes] as (Partial<ChordStep> | undefined)[];
      out.splice(2, 0, undefined);
      out[4] = { ...out[4], tie: true };
      out[7] = { ...out[7], accent: true };
      return out as Partial<ChordStep>[];
    };
    const walks: [(typeof CHORD_ARPS)[number], { note: number; oct: number; chord: number }[]][] = [
      // Every chord from its lowest note, the rest passed over...
      ['Up', [A3, C4, E4, A3, C4, F3, A3, C4]],
      // ...or from its highest...
      ['Down', [E4, C4, A3, E4, C4, C4, A3, F3]],
      // ...or up and back down between the ends.
      ['Up-Down', [A3, C4, E4, C4, A3, F3, A3, C4]],
    ];
    const whole = await render(song('Off', chords));
    expect(peakOf(whole.left)).toBeGreaterThan(0.05);
    for (const [arp, notes] of walks) {
      const played = await render(song(arp, chords));
      const expected = await render(song('Off', written(notes)));
      expect(same(played.left, expected.left) && same(played.right, expected.right), arp).toBe(true);
      expect(same(played.left, whole.left), arp).toBe(false);
    }
    // Random is some note of the chord on every step, never the one before it, and the same ones
    // every time; a single note has nowhere to go.
    const random = await render(song('Random', chords));
    expect(same(random.left, (await render(song('Random', chords))).left)).toBe(true);
    for (const [arp, notes] of walks) expect(same(random.left, (await render(song('Off', written(notes)))).left), arp).toBe(false);
    const single = written(walks[0][1]);
    expect(same((await render(song('Random', single))).left, (await render(song('Off', single))).left)).toBe(true);
  });

  it('plays the arpeggiator at other rates: notes that far apart while the steps of a chord follow each other', async () => {
    // At 120 BPM and 48 kHz a step is 6000 frames, and the time from one note to the next a whole
    // number of frames at every rate. A song of `bars` bars with these chord steps in its first.
    const song = (tempo: number, bars: number, steps: (Partial<ChordStep> | undefined)[], params: Partial<Song['params']> = {}) => {
      const s = createEmptySong();
      s.tempo = tempo;
      Object.assign(s.params, params);
      s.patterns.chord[0] = pattern(steps);
      s.arrangement.length = bars;
      for (const t of TRACK_IDS) s.arrangement.tracks[t] = new Array<number>(bars).fill(1);
      s.arrangement.tracks.chord[0] = 0;
      s.arrangement.loop = { enabled: false, start: 0, end: bars };
      return s;
    };
    const render = (s: Song) => renderSongToFloat(wasm, s, { mode: 'song', tailSeconds: 0.5, sampleRate: 48000 }, 0);
    // Single notes, written as "A3~ C4^ -": ~ tied, ^ accented, - a rest.
    const NOTES: Record<string, Pick<ChordStep, 'note' | 'oct'>> = { A3: { note: 9, oct: 0 }, C4: { note: 0, oct: 1 }, E4: { note: 4, oct: 1 } };
    const written = (notes: string): (Partial<ChordStep> | undefined)[] =>
      notes.split(' ').map((n) => (n === '-' ? undefined : { ...NOTES[n.slice(0, 2)], chord: type('note'), tie: n.endsWith('~'), accent: n.endsWith('^') }));
    const arp = (rate: (typeof CHORD_ARP_RATES)[number]) => ({ 'chord.arp': CHORD_ARPS.indexOf('Up'), 'chord.arpRate': CHORD_ARP_RATES.indexOf(rate) });

    // A minor (A3 C4 E4) on eight steps in a row: the first two tied, the fifth accented.
    const am: Partial<ChordStep> = { note: 9, oct: 0, chord: type('min') };
    const held = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ ...am, tie: i < 2, accent: i === 4 }));
    const played = async (rate: (typeof CHORD_ARP_RATES)[number], tempo = 120, bars = 4) => render(song(tempo, bars, held, arp(rate)));
    // The same notes in a song as much faster or slower as makes its steps the time between two
    // notes, and as long: a note takes the tie and the accent of the step it is struck in. (A
    // song is no slower than 40 BPM, so the slow rates are played faster, or for fewer bars.)
    const rates: [(typeof CHORD_ARP_RATES)[number], [number, number], [number, number], string][] = [
      // Every fourth step: steps 1 and 5.
      ['1/4', [160, 4], [40, 1], 'A3~ C4^'],
      // Every third: steps 1, 4 and 7.
      ['3/16', [120, 3], [40, 1], 'A3~ C4 E4'],
      // Every other step: steps 1, 3, 5 and 7.
      ['1/8', [120, 4], [60, 2], 'A3~ C4 E4^ A3'],
      // Three in the time of four steps.
      ['1/12', [120, 4], [90, 3], 'A3~ C4~ E4 A3^ C4 E4'],
      // Three in the time of two.
      ['1/24', [120, 4], [180, 6], 'A3~ C4~ E4~ A3 C4 E4 A3^ C4^ E4 A3 C4 E4'],
      // Two a step.
      ['1/32', [120, 4], [240, 8], 'A3~ C4~ E4~ A3~ C4 E4 A3 C4 E4^ A3^ C4 E4 A3 C4 E4 A3'],
    ];
    expect(rates.map((r) => r[0])).toEqual(CHORD_ARP_RATES.filter((r) => r !== '1/16'));
    const step = await played('1/16');
    expect(same(step.left, (await render(song(120, 4, written('A3~ C4~ E4 A3 C4^ E4 A3 C4')))).left)).toBe(true);
    for (const [rate, [tempo, bars], [theirTempo, theirBars], notes] of rates) {
      const a = await played(rate, tempo, bars);
      const b = await render(song(theirTempo, theirBars, written(notes)));
      expect(a.left.length, rate).toBe(b.left.length);
      expect(same(a.left, b.left) && same(a.right, b.right), rate).toBe(true);
      expect(same(a.left, (await played('1/16', tempo, bars)).left), rate).toBe(false);
    }

    // Steps 1 and 2, a rest, steps 4 to 7, at 1/8: a step after a rest starts on time, so the notes
    // are on steps 1, 4 and 6, a step long each (a tied note lasts until the rest after it), and
    // the walk through the chord goes on over the rest.
    const apart = [am, am, undefined, am, am, am, am];
    const a = await render(song(120, 2, apart, arp('1/8')));
    const b = await render(song(120, 2, written('A3~ - - C4~ - E4~ -')));
    expect(same(a.left, b.left) && same(a.right, b.right)).toBe(true);
    // Chords apart from each other are a note each at 1/8, as at 1/16 but twice as long.
    const stabs = [am, undefined, undefined, am, undefined, undefined, am];
    const c = await render(song(120, 2, stabs, arp('1/8')));
    expect(same(c.left, (await render(song(120, 2, written('A3~ - - C4~ - - E4~')))).left)).toBe(true);
    expect(same(c.left, (await render(song(120, 2, stabs, arp('1/16')))).left)).toBe(false);
  });

  it('the octave chord is a note and the same note an octave up: the arpeggiator leaps between the two', async () => {
    const song = (arp: (typeof CHORD_ARPS)[number], steps: Partial<ChordStep>[]) => {
      const s = createEmptySong();
      s.params['chord.arp'] = CHORD_ARPS.indexOf(arp);
      s.patterns.chord[0] = pattern(steps);
      return s;
    };
    const render = async (arp: (typeof CHORD_ARPS)[number], steps: Partial<ChordStep>[]) =>
      (await renderSongToFloat(wasm, song(arp, steps), { mode: 'pattern', bars: 1, tailSeconds: 0.5 }, 0)).left;
    // A3 as an octave on six steps, and the two notes of it by themselves.
    const octaves = [0, 1, 2, 3, 4, 5].map((i): Partial<ChordStep> => ({ note: 9, oct: 0, chord: type('octave'), accent: i === 3 }));
    const low: Partial<ChordStep> = { note: 9, oct: 0, chord: type('note') };
    const high: Partial<ChordStep> = { note: 9, oct: 1, chord: type('note') };
    const leaps = (first: Partial<ChordStep>, second: Partial<ChordStep>) => octaves.map((o, i) => ({ ...(i % 2 === 0 ? first : second), accent: o.accent }));

    const up = await render('Up', octaves);
    const down = await render('Down', octaves);
    expect(same(up, await render('Off', leaps(low, high)))).toBe(true);
    expect(same(down, await render('Off', leaps(high, low)))).toBe(true);
    // Up and down is the same leap, and so is Random, which never plays a note twice in a row:
    // it only chooses which of the two comes first.
    expect(same(await render('Up-Down', octaves), up)).toBe(true);
    const random = await render('Random', octaves);
    expect(same(random, up) || same(random, down)).toBe(true);
    // Without the arpeggiator both notes sound at once: neither of them alone.
    const both = await render('Off', octaves);
    expect(peakOf(both)).toBeGreaterThan(0.05);
    expect(same(both, await render('Off', leaps(low, low)))).toBe(false);
    expect(same(both, await render('Off', leaps(high, high)))).toBe(false);
    expect(same(both, up)).toBe(false);
  });

  it('reports progress and yields while rendering', async () => {
    const song = DEMO_SONGS[0].create();
    const seen: number[] = [];
    const audio = await renderSongToFloat(wasm, song, { mode: 'pattern', bars: 1, tailSeconds: 0, onProgress: (f) => seen.push(f) }, 1);
    expect(seen[0]).toBe(0);
    expect(seen[seen.length - 1]).toBe(1);
    expect(seen.every((f, i) => i === 0 || f >= seen[i - 1])).toBe(true);
    // One bar at 130 BPM and 44.1 kHz.
    expect(audio.left.length).toBe(Math.ceil((16 * 44100 * 60) / song.tempo / 4 - 1e-6));
  });

  it('takes the protocol messages, plays, and reports positions, meters and queued changes', () => {
    const song = DEMO_SONGS[1].create();
    const core = new LiveCore(48000);
    const mute = paramIndex('drumA.mute');
    core.send({ t: 'load', song });
    core.send({ t: 'mode', mode: 'song' });
    core.send({ t: 'play', bar: 1 });

    const blocks = 1500; // 4 seconds
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    let loudest = 0;
    let afterStop = 0;
    for (let b = 0; b < blocks; b++) {
      if (b === 300) {
        core.send({ t: 'pq', i: mute, v: 1 });
        core.send({ t: 'p', i: paramIndex('bass1.cutoff'), v: 0.83 });
      }
      if (b === 1200) core.send({ t: 'stop' });
      core.process(L, R);
      loudest = Math.max(loudest, peakOf(L), peakOf(R));
      if (b >= 1400) afterStop = Math.max(afterStop, peakOf(L), peakOf(R));
    }
    const reports = core.take();
    core.dispose();
    expect(loudest).toBeGreaterThan(0.1);
    expect(loudest).toBeLessThanOrEqual(1);
    // Half a second after stop there is only what rings on.
    expect(afterStop).toBeLessThan(loudest / 2);

    const pos = reports.filter((m) => m.t === 'pos');
    expect(pos[0]).toMatchObject({ playing: true, mode: 'song', step: 16, bpm: song.tempo });
    expect(pos[0].a.length).toBe(TRACK_IDS.length);
    // A report per step while it plays, in order; the last one says it stopped.
    const playing = pos.filter((m) => m.playing).map((m) => m.step);
    expect(playing.length).toBeGreaterThan(20);
    expect(playing.every((s, i) => i === 0 || s === playing[i - 1] + 1)).toBe(true);
    expect(pos[pos.length - 1].playing).toBe(false);
    expect(pos.filter((m) => !m.playing).length).toBe(1);

    // The queued mute was applied once, at the end of its track's pattern: reported back.
    expect(reports.filter((m) => m.t === 'pq').map((m) => [PARAM_IDS[m.i], m.v])).toEqual([['drumA.mute', 1]]);

    // About 25 meter reports a second.
    const meters = reports.filter((m) => m.t === 'meter');
    expect(meters.length).toBeGreaterThan(90);
    expect(meters.length).toBeLessThan(110);
    expect(meters[10].d.length).toBe(DEVICE_IDS.length);
    expect(meters[10].m.length).toBe(2);
    expect(Math.max(...meters.map((m) => Math.max(...m.m)))).toBeCloseTo(loudest, 5);
    expect(reports.some((m) => m.t === 'error')).toBe(false);
  });

  it('goes to another bar at the next bar line when asked to locate', () => {
    const song = DEMO_SONGS[0].create();
    song.arrangement.length = 8;
    song.arrangement.loop = { enabled: true, start: 0, end: 2 };
    song.params['bass1.cutoff'] = 0.2;
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 80, p: 'bass1.cutoff', v: 0.7 },
    ];
    const core = new LiveCore(44100);
    core.send({ t: 'load', song });
    core.send({ t: 'mode', mode: 'song' });
    // Stopped, there is nothing to go to: it is not kept for later.
    core.send({ t: 'loc', bar: 3 });
    core.send({ t: 'play', bar: 0 });
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    const steps = (): number[] => core.take().flatMap((m) => (m.t === 'pos' && m.playing ? [m.step] : []));
    const run = (until: (seen: number[]) => boolean): number[] => {
      const seen: number[] = [];
      for (let b = 0; b < 4000 && !until(seen); b++) {
        core.process(L, R);
        seen.push(...steps());
      }
      return seen;
    };
    // In the middle of bar 1: go to bar 5. The bar plays to its end first, and the loop (which
    // ends there) does not take playback back to the start.
    const first = run((seen) => seen.includes(5));
    expect(first).toEqual([0, 1, 2, 3, 4, 5]);
    core.send({ t: 'loc', bar: 6 });
    core.send({ t: 'loc', bar: 5 }); // the later one counts
    const second = run((seen) => seen.includes(83));
    expect(second).toEqual([...Array.from({ length: 10 }, (_, i) => 6 + i), 80, 81, 82, 83]);
    // Only once: after bar 5 comes bar 6. Back to an earlier bar works the same way.
    core.send({ t: 'loc', bar: 1 });
    const third = run((seen) => seen.includes(18));
    expect(third).toEqual([...Array.from({ length: 12 }, (_, i) => 84 + i), 16, 17, 18]);
    // Inside the loop again, the loop is back in charge.
    const fourth = run((seen) => seen.includes(1));
    expect(fourth).toEqual([...Array.from({ length: 13 }, (_, i) => 19 + i), 0, 1]);
    // Starting over drops one that waits.
    core.send({ t: 'loc', bar: 7 });
    core.send({ t: 'play', bar: 0 });
    const fifth = run((seen) => seen.includes(17));
    expect(fifth.slice(-3)).toEqual([15, 16, 17]);
    expect(core.take().some((m) => m.t === 'error')).toBe(false);
    core.dispose();
  });

  it('plays sections live, with a tempo track and the analog chords', () => {
    const song = DEMO_SONGS[0].create();
    song.arrangement.length = 4;
    song.arrangement.sections = [
      { start: 0, mode: 'loop', name: 'a' },
      { start: 2, mode: 'loop', name: 'b' },
    ];
    song.params['chord.mode'] = 1;
    song.params['bass1.cutoff'] = 0.2;
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 24, p: 'bass1.cutoff', v: 0.9 },
      { t: 32, p: 'bass1.cutoff', v: 0.4 },
    ];
    song.tempoMap = [
      { t: 0, bpm: song.tempo },
      { t: 32, bpm: song.tempo + 20 },
    ];
    const core = new LiveCore(44100);
    const cutoff = paramIndex('bass1.cutoff');
    const script: Record<number, ToWorklet[]> = {
      0: [{ t: 'load', song }, { t: 'mode', mode: 'song' }, { t: 'live', on: true }, { t: 'hold', on: true }, { t: 'play', bar: 0 }],
      200: [{ t: 'chord', note: 57, type: 2, accent: true }],
      900: [{ t: 'pl', i: cutoff, v: 0.05 }],
      1500: [{ t: 'lt', v: 96 }],
      2100: [{ t: 'adv', on: true }],
      2900: [{ t: 'unlatch' }, { t: 'p', i: paramIndex('chord.ratio'), v: 4 }],
      3300: [{ t: 'batch', ms: [{ t: 'tm', p: [{ t: 0, bpm: 150 }, { t: 48, bpm: 110 }] }, { t: 'p', i: paramIndex('chord.mode'), v: 0 }] }],
      3700: [{ t: 'chord', note: 60, type: 5, accent: false }, { t: 'hold', on: false }, { t: 'skip' }],
      4300: [{ t: 'live', on: false }],
      4700: [{ t: 'stop' }],
    };
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    let loudest = 0;
    for (let b = 0; b < 5000; b++) {
      for (const m of script[b] ?? []) core.send(m);
      core.process(L, R);
      loudest = Math.max(loudest, peakOf(L), peakOf(R));
    }
    const reports = core.take();
    core.dispose();
    expect(loudest).toBeGreaterThan(0.1);
    expect(loudest).toBeLessThanOrEqual(1);
    expect(reports.some((m) => m.t === 'error')).toBe(false);
    const positions = reports.filter((m) => m.t === 'pos');
    const steps = positions.map((p) => p.step);
    // Held, the first section came round again; let go, playback went on into the second.
    expect(steps.filter((s) => s === 0).length).toBeGreaterThan(1);
    expect(steps).toContain(32);
    // The player's tempo was reached by a glide, and the tempo track took over again later.
    expect(positions.some((p) => p.bpm === 96)).toBe(true);
    expect(new Set(positions.map((p) => p.bpm)).size).toBeGreaterThan(20);
    expect(positions[positions.length - 1]).toMatchObject({ playing: false, bpm: song.tempo });
  });

  describe('cutting what has played off the front (a rolling live set)', () => {
    /** Two sections, with knob and tempo points on the line between them. */
    function twoSections(): Song {
      const song = DEMO_SONGS[0].create();
      song.arrangement.length = 6;
      song.arrangement.loop = { enabled: false, start: 0, end: 6 };
      song.arrangement.sections = [
        { start: 0, mode: 'once', name: 'a' },
        { start: 2, mode: 'loop', name: 'b' },
      ];
      song.params['bass1.cutoff'] = 0.2;
      song.automation = [
        { t: 0, p: 'bass1.cutoff', v: 0.2 },
        { t: 24, p: 'bass1.cutoff', v: 0.9 },
        { t: 32, p: 'bass1.cutoff', v: 0.4 },
        { t: 72, p: 'bass1.cutoff', v: 0.8 },
      ];
      song.tempoMap = [
        { t: 0, bpm: song.tempo },
        { t: 32, bpm: song.tempo + 12 },
        { t: 64, bpm: song.tempo - 6 },
      ];
      return song;
    }

    /** What the store sends when playback has entered section `upTo`: the cut, then the shorter song. */
    function cut(song: Song, upTo: number): ToWorklet {
      const r = trimSections(song, upTo);
      return {
        t: 'batch',
        ms: [
          { t: 'shift', bars: r.bars },
          { t: 'tempo', v: r.song.tempo },
          { t: 'tm', p: r.song.tempoMap },
          ...r.freed.map((f) => ({ t: 'pat' as const, track: TRACK_IDS.indexOf(f.track), index: f.index, pattern: r.song.patterns[f.track][f.index] })),
          { t: 'arr', arrangement: r.song.arrangement },
          { t: 'auto', events: r.song.automation },
        ],
      };
    }

    /** Play the song live for `blocks` blocks; `onPosition` may answer a position with messages. */
    function play(song: Song, blocks: number, onPosition: (pos: Extract<ReturnType<LiveCore['take']>[number], { t: 'pos' }>) => ToWorklet[]) {
      const core = new LiveCore(44100);
      for (const m of [{ t: 'load', song }, { t: 'mode', mode: 'song' }, { t: 'live', on: true }, { t: 'play', bar: 0 }] as ToWorklet[]) core.send(m);
      const left = new Float32Array(blocks * 128);
      const right = new Float32Array(blocks * 128);
      const positions: { step: number; trimmed: number; block: number; bpm: number; a: number[] }[] = [];
      for (let b = 0; b < blocks; b++) {
        core.process(left.subarray(b * 128, (b + 1) * 128), right.subarray(b * 128, (b + 1) * 128));
        for (const m of core.take()) {
          expect(m.t).not.toBe('error');
          if (m.t !== 'pos' || !m.playing) continue;
          positions.push({ step: m.step, trimmed: m.trimmed, block: b, bpm: m.bpm, a: m.a });
          for (const answer of onPosition(m)) core.send(answer);
        }
      }
      core.dispose();
      return { left, right, positions };
    }

    it('is not heard: the same samples, the same steps at the same time, two bars earlier', () => {
      const song = twoSections();
      const blocks = 6000; // about 17 s: section a, then b more than once round
      const whole = play(song, blocks, () => []);
      let done = false;
      const rolled = play(song, blocks, (pos) => {
        if (done || pos.step < 32) return [];
        done = true;
        return [cut(song, 1)];
      });
      expect(done).toBe(true);
      expect(peakOf(whole.left)).toBeGreaterThan(0.1);
      expect(Buffer.from(rolled.left.buffer).equals(Buffer.from(whole.left.buffer))).toBe(true);
      expect(Buffer.from(rolled.right.buffer).equals(Buffer.from(whole.right.buffer))).toBe(true);

      // Step for step: the same block, tempo and patterns; the cut steps count from section b.
      expect(rolled.positions.length).toBe(whole.positions.length);
      expect(whole.positions.filter((p) => p.step === 32).length).toBeGreaterThan(1);
      for (const [i, p] of rolled.positions.entries()) {
        const w = whole.positions[i];
        // The report that set the cut off was made before it.
        const before = w.step < 32 || (w.step === 32 && i === whole.positions.findIndex((x) => x.step === 32));
        expect(p).toEqual({ ...w, step: before ? w.step : w.step - 32, trimmed: before ? 0 : 2 });
      }
    });

    it('moves a locate that waits with the song, and counts the bars cut until the next song', () => {
      const song = twoSections();
      let sent = 0;
      const run = play(song, 2400, (pos) => {
        // In section b (bars 2 to 5): ask for bar 4, and cut in the same breath.
        if (sent === 0 && pos.step === 33) {
          sent = 1;
          return [{ t: 'loc', bar: 4 }, cut(song, 1)];
        }
        // Ignored: not a whole number of bars, or more than a song can hold.
        if (sent === 1 && pos.step === 5) {
          sent = 2;
          return [{ t: 'shift', bars: 0.5 }, { t: 'shift', bars: -1 }, { t: 'shift', bars: 1e9 }, { t: 'shift', bars: 'x' as never }, { t: 'shift' } as never];
        }
        if (sent === 2 && pos.step === 40) {
          sent = 3;
          return [{ t: 'load', song }];
        }
        return [];
      });
      const steps = run.positions.map((p) => p.step);
      // Bar 2 (now bar 0) plays out, then playback is in what was bar 4: bar 2 of the shorter song.
      const at = steps.indexOf(33);
      expect(steps.slice(at, at + 17)).toEqual([33, ...Array.from({ length: 14 }, (_, i) => 2 + i), 32, 33]);
      expect(run.positions.slice(at + 1, at + 17).every((p) => p.trimmed === 2)).toBe(true);
      expect(sent).toBe(3);
      expect(run.positions[run.positions.length - 1].trimmed).toBe(0);
    });
  });

  it('copes with messages and blocks of any size, and with garbage', () => {
    const core = new WasmCore(wasm, 44100);
    expect(core.message(encoder.encode('{not json'))).toBe(false);
    expect(core.message(encoder.encode('{"t":"nope"}'))).toBe(true);
    // A song far larger than the first scratch block, then blocks larger than a render quantum.
    const song = DEMO_SONGS[2].create();
    expect(core.message(encoder.encode(JSON.stringify({ t: 'load', song })))).toBe(true);
    core.message(encoder.encode(JSON.stringify({ t: 'play', bar: 0 })));
    let loudest = 0;
    for (const n of [128, 1, 4096, 300, 20000, 128]) {
      const l = new Float32Array(n);
      const r = new Float32Array(n);
      core.process(l, r);
      loudest = Math.max(loudest, peakOf(l), peakOf(r));
      expect(l.every(Number.isFinite)).toBe(true);
    }
    expect(loudest).toBeGreaterThan(0.05);
    expect(() => new WasmCore(wasm, 0)).toThrow();
  });
});
