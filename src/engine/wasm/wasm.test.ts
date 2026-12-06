/**
 * The WebAssembly build of the engine, driven through the same glue the app uses. (The engine
 * itself is tested in depth in rust/tests; this checks the module as built for the web and the
 * code around it.)
 */
import { describe, expect, it } from 'vitest';
import { DEMO_SONGS } from '../../model/demo';
import { TRACK_IDS } from '../../model/ids';
import { trimSections } from '../../model/live';
import { PARAM_IDS, paramIndex } from '../../model/params';
import type { Song } from '../../model/types';
import type { ToWorklet } from '../protocol';
import { LiveCore, peakOf, wasm } from '../test/wasm';
import { WasmCore } from './api';
import { renderSongToFloat } from './render';

const encoder = new TextEncoder();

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
    expect(pos[0].a.length).toBe(6);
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
    expect(meters[10].d.length).toBe(5);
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
