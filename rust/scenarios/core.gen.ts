/**
 * Scenarios for the whole engine (rust/tests/core.rs). See rust/TESTING.md.
 *
 *  - the param registry of the app (src/model/params.ts), which the engine's own must match,
 *    and the knob curves the app shows in real units (src/model/curves.ts), likewise;
 *  - offline renders: the demo songs (what the WAV export produces), and songs with a tempo track
 *    and with channel filters;
 *  - the arpeggiator: songs with it on, each beside the same song with it off and every chord
 *    written out as the one note it is to strike, which must render the very same samples;
 *  - drum rolls: songs with rolled hits, each beside the same song at as many times the tempo
 *    with every hit of a roll written out as a hit of its own, which must render the very same
 *    samples; and songs with hits that have a chance, beside the same songs without it;
 *  - the sampler: songs with recordings on its pads (their audio in the song, as the engine is
 *    given it), played with accents, rolls and chances, the pads' knobs set and swept;
 *  - "live" sessions: lists of protocol messages and process() calls, as an AudioWorklet gets
 *    them. Some of them play the arrangement's sections live: latched knobs and tempo, hold,
 *    advance and skip, a tempo track, and several messages in one batch.
 *
 * Run: npx vitest run --config rust/scenarios/vitest.config.ts core.gen
 */
import { describe, expect, it } from 'vitest';
import { CHORD_ARPS, CHORD_ARP_RATES, CHORD_COUNT, CHORD_TYPES, chordRoot } from '../../src/model/chords';
import { decaySecondsFor, duckDepthFor, duckReleaseBeatsFor, filterHzFor, filterPositionFor, rt60For, slideTauFor } from '../../src/model/curves';
import { DEMO_SONGS } from '../../src/model/demo';
import { createEmptySong, emptyChordStep } from '../../src/model/factory';
import { CHORD_BASE_NOTE, KIT_VOICES, MAX_STEPS, PAD_COUNT, PAD_IDS, PATTERN_COUNT, TRACK_IDS } from '../../src/model/ids';
import { PARAMS, PARAM_COUNT, paramMax } from '../../src/model/params';
import { drumPattern, rollAt } from '../../src/model/rolls';
import { pcmToBase64 } from '../../src/model/samples';
import type { AnyPattern, Arrangement, AutomationEvent, ChordPattern, ChordStep, DrumHit, DrumPattern, Section, Song, TempoPoint } from '../../src/model/types';
import { scenarioRng, writeJson } from './write';

// ---------------------------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------------------------

describe('core scenarios: registry', () => {
  it('writes the param table', () => {
    writeJson(
      'core_params',
      PARAMS.map((p) => ({ id: p.id, kind: p.kind, def: p.def, max: paramMax(p) })),
    );
  });

  it('writes the knob curves', () => {
    // Every hundredth of the knob's travel (exact in JSON to the digits written), and past its ends.
    const knobs = [-0.5, ...Array.from({ length: 101 }, (_, i) => i / 100), 1.5];
    const positions = Array.from({ length: 81 }, (_, i) => (i - 40) / 40);
    writeJson('core_curves', {
      knobs,
      positions,
      decaySeconds: knobs.map(decaySecondsFor),
      slideTau: knobs.map(slideTauFor),
      rt60: knobs.map(rt60For),
      filterPosition: knobs.map(filterPositionFor),
      filterHz: positions.map(filterHzFor),
      duckDepth: knobs.map(duckDepthFor),
      duckReleaseBeats: knobs.map(duckReleaseBeatsFor),
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Offline renders
// ---------------------------------------------------------------------------------------------

interface Render {
  name: string;
  song: string;
  patternMode: boolean;
  /** null = not given (the default). */
  bars: number | null;
  tail: number | null;
  sampleRate: number;
}

describe('core scenarios: offline renders', () => {
  it('the demo songs, a tempo track, channel filters', () => {
    const index: Render[] = [];
    const render = (name: string, songName: string, _song: Song, patternMode: boolean, bars: number | null, tail: number | null, sampleRate: number) => {
      index.push({ name, song: songName, patternMode, bars, tail, sampleRate });
    };
    DEMO_SONGS.forEach((demo, k) => {
      const id = demo.id.replace(/-/g, '_');
      const songName = `core_song_${id}`;
      const song = demo.create();
      writeJson(songName, song);
      // The whole song, as the WAV export renders it.
      render(`core_render_song_${id}`, songName, song, false, null, null, k % 2 === 0 ? 44100 : 48000);
      // Pattern mode: the selected patterns, a few bars.
      render(`core_render_pattern_${id}`, songName, song, true, k === 0 ? null : 2 + k, k === 1 ? 0 : 1.5, k % 2 === 0 ? 48000 : 44100);
    });
    // One at 96 kHz, and one with the loop on (a render plays the arrangement once all the same).
    const hi = DEMO_SONGS[1].create();
    hi.arrangement.length = 6;
    hi.arrangement.loop = { enabled: true, start: 1, end: 3 };
    writeJson('core_song_hi', hi);
    render('core_render_song_hi', 'core_song_hi', hi, false, null, 1, 96000);
    // One with a tempo track: ramps, a jump, a point between two steps, and sections (which a render plays through).
    const tm = DEMO_SONGS[0].create();
    tm.arrangement.length = 5;
    tm.arrangement.sections = [
      { start: 0, mode: 'loop', name: 'a' },
      { start: 2, mode: 'once', name: 'b' },
    ];
    tm.tempoMap = [
      { t: 0, bpm: tm.tempo },
      { t: 16, bpm: tm.tempo },
      { t: 32, bpm: 171.3 },
      { t: 32, bpm: 90 },
      { t: 50.5, bpm: 140 },
      { t: 70, bpm: 61.25 },
    ];
    writeJson('core_song_tempo', tm);
    render('core_render_song_tempo', 'core_song_tempo', tm, false, null, 1, 44100);
    render('core_render_pattern_tempo', 'core_song_tempo', tm, true, 3, 0.5, 48000);
    // One with the channel filters: a low-pass and a high-pass that stay, one that sits inside the
    // dead zone, and two swept by automation (a ramp through the middle, and jumps from end to end).
    const fl = DEMO_SONGS[2].create();
    fl.arrangement.length = Math.min(fl.arrangement.length, 6);
    fl.params['bass1.filter'] = 0.22;
    fl.params['drumA.filter'] = 0.71;
    fl.params['bass2.filter'] = 0.515;
    fl.automation = [
      ...fl.automation.filter((e) => !e.p.endsWith('.filter')),
      { t: 0, p: 'chord.filter', v: 0 },
      { t: 40, p: 'chord.filter', v: 1 },
      { t: 64.5, p: 'chord.filter', v: 0.5 },
      { t: 0, p: 'drumB.filter', v: 0.5 },
      { t: 16, p: 'drumB.filter', v: 0.5 },
      { t: 16, p: 'drumB.filter', v: 1 },
      { t: 24, p: 'drumB.filter', v: 1 },
      { t: 24, p: 'drumB.filter', v: 0 },
      { t: 48, p: 'drumB.filter', v: 0.3 },
      { t: 48, p: 'drumB.filter', v: 0.5 },
    ].sort((a, b) => a.t - b.t);
    writeJson('core_song_filter', fl);
    render('core_render_song_filter', 'core_song_filter', fl, false, null, 1, 44100);
    render('core_render_pattern_filter', 'core_song_filter', fl, true, 2, 0.5, 48000);
    writeJson('core_renders', index);
  });
});

// ---------------------------------------------------------------------------------------------
// The arpeggiator
// ---------------------------------------------------------------------------------------------
//
// With chord.arp on, the notes of a chord are struck one at a time, chord.arpRate apart. Which
// note and when is said here a second time (the engine's own words are in
// rust/src/engine/chords.rs, song_state.rs and synth_core.rs), by writing every one of them out
// as a step with the chord "Single note" on it. The engine must render the two songs to the very
// same samples.
//
// At a note a step the notes are written on the steps of the chords. At another rate they are
// written into a song that many times faster or slower, whose steps are as long as the time from
// one note of the arpeggiator to the next.

type Rnd = () => number;
const int = (rnd: Rnd, n: number) => Math.floor(rnd() * n);
const pick = <T>(rnd: Rnd, list: readonly T[]): T => list[int(rnd, list.length)];

type Arp = (typeof CHORD_ARPS)[number];
type Rate = (typeof CHORD_ARP_RATES)[number];
const NOTE_CHORD = CHORD_TYPES.findIndex((c) => c.id === 'note');
/** The lowest and the highest note a chord step can be given as its root. */
const LOWEST = CHORD_BASE_NOTE - 12;
const HIGHEST = CHORD_BASE_NOTE + 24;
/** Places in a pattern and in the song are counted in sixths of a step: every rate is a whole number of them. */
const STEP = 6;
/** The time from one note to the next at a rate, in sixths of a step: a rate is that part of a bar. */
const apart = (rate: Rate) => {
  const [a, b] = rate.split('/').map(Number);
  return (MAX_STEPS * STEP * a) / b;
};

/** The whole number Random draws for a place in the song (the integer hash called lowbias32). */
function placeHash(place: number): number {
  let x = place >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return x >>> 0;
}

/**
 * The steps before `at` that play its chord in a row, first to last: back to the start of the
 * pattern, or to the last step with another chord. Rests are passed over.
 */
function rowBefore(p: ChordPattern, at: number): number[] {
  const row: number[] = [];
  for (let j = at - 1; j >= 0; j--) {
    const s = p.steps[j];
    if (!s.gate) continue;
    if (chordRoot(s) !== chordRoot(p.steps[at]) || s.chord !== p.steps[at].chord) break;
    row.unshift(j);
  }
  return row;
}

/**
 * The notes the arpeggiator strikes in step `at` of a pattern when it is step `songStep` of the
 * song: how far into the step each is struck (in sixths of it), and which note of the chord it
 * is (0 is the lowest).
 */
function strikes(arp: Arp, rate: Rate, p: ChordPattern, at: number, songStep: number): { sixth: number; index: number }[] {
  const count = CHORD_TYPES[p.steps[at].chord].notes.length;
  // Where every note of the row is struck, as a place in the pattern: steps that follow each
  // other keep time from the first of them, and a step after a rest starts on time.
  const row = [...rowBefore(p, at), at];
  const places: number[] = [];
  let first = row[0];
  row.forEach((j, n) => {
    if (n > 0 && row[n - 1] !== j - 1) first = j;
    for (let place = STEP * j; place < STEP * (j + 1); place++) if ((place - STEP * first) % apart(rate) === 0) places.push(place);
  });
  // The walk through the chord, a note on for each of them.
  const up = Array.from({ length: count }, (_, i) => i);
  // Up-Down goes back down between the ends: 0 1 2 3 2 1.
  const round = arp === 'Up' ? up : arp === 'Down' ? [...up].reverse() : [...up, ...up.slice(1, -1).reverse()];
  const out: { sixth: number; index: number }[] = [];
  let note = -1;
  places.forEach((place, turn) => {
    if (count < 2) note = 0;
    else if (arp === 'Random') {
      // The first of the row is any note, each one after it any of the others.
      const h = placeHash(STEP * (songStep - at) + place);
      note = note < 0 ? h % count : (note + 1 + (h % (count - 1))) % count;
    } else note = round[turn % round.length];
    if (place >= STEP * at) out.push({ sixth: place - STEP * at, index: note });
  });
  return out;
}

/** Note `index` of the chord of a step, written out: a step with that note alone, and the step's accent and tie. */
function single(s: ChordStep, index: number): ChordStep {
  const midi = chordRoot(s) + CHORD_TYPES[s.chord].notes[index];
  const oct = midi < CHORD_BASE_NOTE ? -1 : midi < CHORD_BASE_NOTE + 12 ? 0 : 1;
  return { note: midi - CHORD_BASE_NOTE - 12 * oct, oct, chord: NOTE_CHORD, gate: true, accent: s.accent, tie: s.tie };
}

/** Step `at` of a pattern as the arpeggiator plays it at a note a step: its chord written out as the one note it strikes. */
function struck(arp: Arp, p: ChordPattern, at: number, songStep: number): ChordStep {
  const s = p.steps[at];
  if (!s.gate) return { ...s };
  const notes = strikes(arp, '1/16', p, at, songStep);
  expect(notes.map((n) => n.sixth)).toEqual([0]);
  return single(s, notes[0].index);
}

/**
 * A chord pattern for the arpeggiator: a few chords, each for some steps in a row with rests
 * among them, any step tied or accented. No note of a chord is above what a step can be given
 * as its root (so it can be written out), and a root is spelled any way it can be (C3 is the
 * C of the octave below raised an octave, too): the same chord all the same.
 *
 * `grid` is for a song whose notes are to be written out in another tempo, where a step is the
 * time between two notes: a chord then only starts where such a step does (every `grid` steps;
 * the first of them `offset` steps before the pattern, for a bar that starts between two), after
 * a rest or after another chord.
 */
function arpPattern(rnd: Rnd, length: number, grid = 1, offset = 0): ChordPattern {
  const chord = () => {
    const type = int(rnd, CHORD_COUNT);
    const top = Math.max(...CHORD_TYPES[type].notes);
    return { root: LOWEST + int(rnd, HIGHEST - top - LOWEST + 1), type };
  };
  const spelled = (root: number) => pick(rnd, ([-1, 0, 1] as const).map((oct) => ({ note: root - CHORD_BASE_NOTE - 12 * oct, oct })).filter((x) => x.note >= 0 && x.note <= 12));
  let now = chord();
  const steps: ChordStep[] = [];
  for (let i = 0; i < MAX_STEPS; i++) {
    const onGrid = (i + offset) % grid === 0;
    if (i > 0 && onGrid && rnd() < 0.2 * grid) now = chord();
    const starts = onGrid || (i > 0 && steps[i - 1].gate);
    steps.push({ ...spelled(now.root), chord: now.type, gate: starts && rnd() < 0.8, accent: rnd() < 0.25, tie: rnd() < 0.35 });
  }
  return { length, steps };
}

/** A song with nothing but chords in it, and the arpeggiator on. */
function arpSong(rnd: Rnd, arp: Arp): Song {
  const song = createEmptySong();
  song.tempo = 96 + int(rnd, 70);
  song.shuffle = rnd() < 0.4 ? Math.round(rnd() * 100) / 100 : 0;
  song.params['chord.arp'] = CHORD_ARPS.indexOf(arp);
  song.params['chord.mode'] = int(rnd, 2);
  song.params['chord.release'] = pick(rnd, [0.1, 0.45, 0.7]);
  song.params['chord.attack'] = pick(rnd, [0, 0.1, 0.3]);
  return song;
}

interface ArpRender {
  name: string;
  /** The song with the arpeggiator on; the same with it off and the notes written out; the same with it off. */
  on: string;
  notes: string;
  off: string;
  patternMode: boolean;
  bars: number;
  tail: number;
  sampleRate: number;
}

describe('core scenarios: the arpeggiator', () => {
  it('songs with the arpeggiator on, and the same songs with its notes written out', () => {
    const index: ArpRender[] = [];
    const write = (name: string, on: Song, notes: Song, patternMode: boolean, bars: number, sampleRate: number) => {
      const off: Song = { ...on, params: { ...on.params, 'chord.arp': 0 } };
      writeJson(`${name}_on`, on);
      writeJson(`${name}_notes`, notes);
      writeJson(`${name}_off`, off);
      index.push({ name, on: `${name}_on`, notes: `${name}_notes`, off: `${name}_off`, patternMode, bars, tail: 1, sampleRate });
    };
    const copy = (song: Song): Song => JSON.parse(JSON.stringify(song)) as Song;
    const id = (arp: Arp) => arp.toLowerCase().replace(/-/g, '_');
    /** Bars of four patterns of these lengths, a silent bar now and then. */
    const arrange = (rnd: Rnd, song: Song, bars: number, lengths: number[], grid = 1) => {
      lengths.forEach((length, i) => {
        song.patterns.chord[i] = arpPattern(rnd, length, grid);
      });
      song.arrangement.length = bars;
      for (const t of TRACK_IDS) song.arrangement.tracks[t] = new Array<number>(bars).fill(0);
      song.arrangement.tracks.chord = Array.from({ length: bars }, (_, bar) => (bar > 0 && rnd() < 0.12 ? -1 : int(rnd, lengths.length)));
      song.arrangement.loop = { enabled: false, start: 0, end: bars };
    };

    // A note a step, in song mode: patterns of several lengths (a short one starts over inside the
    // bar). The notes take a pattern for each bar, written out over the whole bar: Random is other
    // notes in every bar.
    CHORD_ARPS.slice(1).forEach((arp, k) => {
      for (const n of [0, 1]) {
        const rnd = scenarioRng(0xa49 + 131 * k + 17 * n);
        const on = arpSong(rnd, arp);
        const bars = n === 0 ? 6 : 9;
        arrange(rnd, on, bars, [MAX_STEPS, MAX_STEPS, 1 + int(rnd, MAX_STEPS), pick(rnd, [3, 5, 7, 12])]);
        const notes = copy(on);
        notes.params['chord.arp'] = 0;
        on.arrangement.tracks.chord.forEach((source, bar) => {
          if (source < 0) return;
          const p = on.patterns.chord[source];
          notes.patterns.chord[bar] = {
            length: MAX_STEPS,
            steps: Array.from({ length: MAX_STEPS }, (_, pos) => struck(arp, p, pos % p.length, bar * MAX_STEPS + pos)),
          };
          notes.arrangement.tracks.chord[bar] = bar;
        });
        write(`core_arp_song_${id(arp)}_${n}`, on, notes, false, bars, (k + n) % 2 === 0 ? 48000 : 44100);
      }
    });

    // A note a step, in pattern mode: the selected pattern goes around at its own length, and so
    // do its notes. Random counts the steps since Play, so its notes are written out for the first
    // time around.
    CHORD_ARPS.slice(1).forEach((arp, k) => {
      const rnd = scenarioRng(0xb07 + 211 * k);
      const on = arpSong(rnd, arp);
      const length = arp === 'Random' ? MAX_STEPS : [7, 12, MAX_STEPS][k];
      const p = arpPattern(rnd, length);
      on.patterns.chord[5] = p;
      on.selected.chord = 5;
      const notes = copy(on);
      notes.params['chord.arp'] = 0;
      notes.patterns.chord[5] = { length, steps: p.steps.map((s, at) => (at < length ? struck(arp, p, at, at) : { ...s })) };
      write(`core_arp_pattern_${id(arp)}`, on, notes, true, arp === 'Random' ? 1 : 3, k % 2 === 0 ? 44100 : 48000);
    });

    // The other rates. The song is at 120 BPM and 48 kHz, where a step is 6000 frames and the
    // time between two notes a whole number of them at every rate; it has no shuffle. Its notes
    // are written out in a song at the tempo where that time is a step: 1/8 at half the tempo,
    // 1/32 at twice, the triplets at 90 and 180, the dotted eighth at 40, which is as slow as a
    // song goes (so the quarter notes are played at 160). The bars are as many as make a whole
    // number of bars there.
    (['1/8', '1/12', '1/24', '1/32', '1/4', '3/16'] as const).forEach((rate, k) => {
      const every = apart(rate);
      // A chord starts every `grid` steps at the closest: where a step of the other song starts.
      const grid = [1, 2, 3, 4].find((g) => (g * STEP) % every === 0)!;
      for (const arp of ['Random', (['Up', 'Down', 'Up-Down', 'Up', 'Down', 'Up-Down'] as const)[k]] as const) {
        const rnd = scenarioRng(0xc11 + 97 * k + (arp === 'Random' ? 0 : 7));
        const on = arpSong(rnd, arp);
        const bars = rate === '1/4' ? 16 : rate === '3/16' ? 9 : 8;
        on.tempo = rate === '1/4' ? 160 : 120;
        on.shuffle = 0;
        on.params['chord.arpRate'] = CHORD_ARP_RATES.indexOf(rate);
        if (MAX_STEPS % grid === 0) {
          // Patterns that start over inside the bar do so where a step of the other song starts.
          arrange(rnd, on, bars, [MAX_STEPS, MAX_STEPS, 12, 8], grid);
        } else {
          // Three steps to a note: a bar starts on a step of the other song one time in three, so
          // each bar takes one of the patterns made for where it starts, and none starts over.
          for (let from = 0; from < grid; from++) for (const n of [0, 1]) on.patterns.chord[2 * from + n] = arpPattern(rnd, MAX_STEPS, grid, from);
          on.arrangement.length = bars;
          for (const t of TRACK_IDS) on.arrangement.tracks[t] = new Array<number>(bars).fill(0);
          on.arrangement.tracks.chord = Array.from({ length: bars }, (_, bar) => (bar > 0 && rnd() < 0.12 ? -1 : 2 * ((bar * MAX_STEPS) % grid) + int(rnd, 2)));
          on.arrangement.loop = { enabled: false, start: 0, end: bars };
        }
        // A tied note is held until the next one, or until a rest: a rest the other song has no
        // step for (it comes between two notes) would let go of it earlier there. Not tied, then.
        // The end of the pattern is such a rest when the bar after it starts between two.
        const same = (a: ChordStep, b: ChordStep) => chordRoot(a) === chordRoot(b) && a.chord === b.chord;
        for (const p of on.patterns.chord.filter((x) => x.steps.some((y) => y.gate))) {
          for (let rest = 1; rest <= p.length; rest++) {
            if ((rest < p.length && p.steps[rest].gate) || !p.steps[rest - 1].gate) continue;
            // The steps that follow each other up to the rest, and the last of them with a note in it.
            let first = rest - 1;
            while (first > 0 && p.steps[first - 1].gate && same(p.steps[first - 1], p.steps[first])) first--;
            let last = rest - 1;
            while (strikes(arp, rate, p, last, last).length === 0) last--;
            if ((STEP * (rest - first)) % every !== 0) p.steps[last].tie = false;
          }
        }
        // Every note of the song, in the step of the other song it falls on.
        const slots: ChordStep[] = Array.from({ length: (bars * MAX_STEPS * STEP) / every }, emptyChordStep);
        on.arrangement.tracks.chord.forEach((source, bar) => {
          if (source < 0) return;
          const p = on.patterns.chord[source];
          for (let pos = 0; pos < MAX_STEPS; pos++) {
            const at = pos % p.length;
            if (!p.steps[at].gate) continue;
            const songStep = bar * MAX_STEPS + pos;
            for (const n of strikes(arp, rate, p, at, songStep)) {
              const slot = (STEP * songStep + n.sixth) / every;
              expect(Number.isInteger(slot), `${rate} ${arp}: a note between two steps of the other song`).toBe(true);
              slots[slot] = single(p.steps[at], n.index);
            }
          }
        });
        expect(slots.filter((x) => x.gate).length, `${rate} ${arp}: next to no notes`).toBeGreaterThan(slots.length / 4);
        const notes = copy(on);
        notes.tempo = (on.tempo * STEP) / every;
        notes.params['chord.arp'] = 0;
        const theirs = slots.length / MAX_STEPS;
        expect(Number.isInteger(theirs) && Number.isInteger(notes.tempo) && notes.tempo >= 40, `${rate}: ${theirs} bars at ${notes.tempo}`).toBe(true);
        notes.arrangement.length = theirs;
        for (const t of TRACK_IDS) notes.arrangement.tracks[t] = new Array<number>(theirs).fill(0);
        notes.arrangement.loop = { enabled: false, start: 0, end: theirs };
        for (let bar = 0; bar < theirs; bar++) {
          notes.patterns.chord[bar] = { length: MAX_STEPS, steps: slots.slice(bar * MAX_STEPS, (bar + 1) * MAX_STEPS) };
          notes.arrangement.tracks.chord[bar] = bar;
        }
        write(`core_arp_rate_${rate.startsWith('1/') ? rate.slice(2) : rate.replace('/', '_')}_${id(arp)}`, on, notes, false, bars, 48000);
      }
    });
    writeJson('core_arps', index);
  });
});

// ---------------------------------------------------------------------------------------------
// Drum rolls and chances
// ---------------------------------------------------------------------------------------------
//
// A hit rolled into n plays n times, evenly over its step. That is said a second time here, by a
// song at n times the tempo in which each of those hits is a hit of its own: a step of the first
// song is n steps of the second, and a bar of it n bars. The two must render the same samples.
// The tempos are picked so that a step of either song is a number of frames that a float holds
// exactly (at 44.1 and at 48 kHz): then the two songs agree on the frame of every hit.

interface RollRender {
  name: string;
  /** The song with rolls; the same at `roll` times the tempo with the hits written out; the same without the rolls. */
  on: string;
  notes: string;
  off: string;
  roll: number;
  patternMode: boolean;
  bars: number;
  tail: number;
  sampleRate: number;
}

interface ChanceRender {
  name: string;
  /** The song with chances; the same with every hit sure. */
  on: string;
  sure: string;
  patternMode: boolean;
  bars: number;
  tail: number;
  sampleRate: number;
}

const DRUM_KITS = ['drumA', 'drumB'] as const;

/** A song with nothing but drums in it, and nothing in its sound that goes by the tempo. */
function drumSong(tempo: number, bars: number): Song {
  const song = createEmptySong();
  song.tempo = tempo;
  song.shuffle = 0;
  for (const d of DRUM_KITS) {
    song.params[`${d}.delaySend`] = 0;
    song.params[`${d}.duck`] = 0;
    song.params[`${d}.reverbSend`] = 0.3;
  }
  song.arrangement.length = bars;
  for (const t of TRACK_IDS) song.arrangement.tracks[t] = new Array<number>(bars).fill(-1);
  song.arrangement.loop = { enabled: false, start: 0, end: bars };
  return song;
}

/** A drum pattern with hits here and there, some of them accented. */
function drumRows(rnd: Rnd, kit: (typeof DRUM_KITS)[number], density: number): DrumHit[][] {
  return KIT_VOICES[kit].map(() => Array.from({ length: MAX_STEPS }, () => (rnd() < density ? (rnd() < 0.3 ? 2 : 1) : 0) as DrumHit));
}

describe('core scenarios: drum rolls and chances', () => {
  it('songs with rolls beside the same songs with the hits written out, and songs with chances', () => {
    const rolls: RollRender[] = [];
    // Tempos at which a step, and a step of the song n times as fast, are whole or binary
    // fractions of frames at both sample rates.
    [
      { roll: 2, tempo: 120 },
      { roll: 3, tempo: 50 },
      { roll: 4, tempo: 60 },
    ].forEach(({ roll, tempo }, k) => {
      for (const n of [0, 1]) {
        const rnd = scenarioRng(0xd70 + 53 * k + 11 * n);
        const bars = 2 + n;
        const sources = 2;
        const on = drumSong(tempo, bars);
        for (const d of DRUM_KITS) {
          for (let i = 0; i < sources; i++) {
            const rows = drumRows(rnd, d, 0.16);
            // Half of the hits are rolled; the others are the one hit.
            on.patterns[d][i] = drumPattern(MAX_STEPS, rows, rows.map((row) => row.map((h) => (h && rnd() < 0.5 ? roll : 1))));
          }
          on.arrangement.tracks[d] = Array.from({ length: bars }, () => int(rnd, sources));
        }
        expect(DRUM_KITS.some((d) => on.patterns[d].some((p) => p.rolls)), 'a roll in the song').toBe(true);

        // The same, at `roll` times the tempo: step `m` of a bar's `roll` bars is hit `m % roll`
        // of step `m / roll` of the bar.
        const notes = drumSong(tempo * roll, bars * roll);
        for (const d of DRUM_KITS) {
          on.arrangement.tracks[d].forEach((source, bar) => {
            const p = on.patterns[d][source];
            for (let j = 0; j < roll; j++) {
              const rows = p.rows.map((row, v) =>
                Array.from({ length: MAX_STEPS }, (_, pos) => {
                  const m = j * MAX_STEPS + pos;
                  const step = Math.floor(m / roll);
                  return (m % roll < rollAt(p, v, step) ? row[step] : 0) as DrumHit;
                }),
              );
              notes.patterns[d][bar * roll + j] = { length: MAX_STEPS, rows };
              notes.arrangement.tracks[d][bar * roll + j] = bar * roll + j;
            }
          });
        }
        expect(bars * roll, 'a pattern for every bar of the faster song').toBeLessThanOrEqual(PATTERN_COUNT);
        const off: Song = JSON.parse(JSON.stringify(on)) as Song;
        for (const d of DRUM_KITS) for (const p of off.patterns[d]) delete (p as DrumPattern).rolls;

        const name = `core_roll_${roll}_${n}`;
        writeJson(`${name}_on`, on);
        writeJson(`${name}_notes`, notes);
        writeJson(`${name}_off`, off);
        rolls.push({ name, on: `${name}_on`, notes: `${name}_notes`, off: `${name}_off`, roll, patternMode: false, bars, tail: 1, sampleRate: (k + n) % 2 === 0 ? 48000 : 44100 });
      }
    });
    writeJson('core_rolls', rolls);

    // Chances: a closed hat on every step and a few other voices, each hit with its chance. In
    // song mode and in pattern mode (where the pattern goes round and no round is the same).
    const chances: ChanceRender[] = [];
    [25, 50, 75].forEach((percent, k) => {
      for (const patternMode of [false, true]) {
        const rnd = scenarioRng(0xc4a + 29 * k + (patternMode ? 7 : 0));
        const bars = 4;
        const on = drumSong(126 + 3 * k, bars);
        for (const d of DRUM_KITS) {
          const rows = drumRows(rnd, d, 0.1);
          rows[KIT_VOICES[d].indexOf('ch')] = new Array<DrumHit>(MAX_STEPS).fill(1);
          // A third of the hits roll as well: a roll plays whole or not at all.
          const p = drumPattern(
            patternMode ? 13 : MAX_STEPS,
            rows,
            rows.map((row) => row.map((h) => (h && rnd() < 0.33 ? 2 + int(rnd, 3) : 1))),
            rows.map((row) => row.map((h) => (h ? percent : 100))),
          );
          on.patterns[d][3] = p;
          on.selected[d] = 3;
          on.arrangement.tracks[d] = new Array<number>(bars).fill(3);
        }
        const sure: Song = JSON.parse(JSON.stringify(on)) as Song;
        for (const d of DRUM_KITS) for (const p of sure.patterns[d]) delete (p as DrumPattern).chance;
        const name = `core_chance_${percent}_${patternMode ? 'pattern' : 'song'}`;
        writeJson(`${name}_on`, on);
        writeJson(`${name}_sure`, sure);
        chances.push({ name, on: `${name}_on`, sure: `${name}_sure`, patternMode, bars, tail: 1, sampleRate: k % 2 === 0 ? 44100 : 48000 });
      }
    });
    writeJson('core_chances', chances);
  });
});

// ---------------------------------------------------------------------------------------------
// The sampler
// ---------------------------------------------------------------------------------------------

/** A recording for a pad, as the engine is given one: 16-bit frames at `rate`, in base64. */
function recording(rnd: Rnd, kind: 'thump' | 'noise' | 'tone', rate: number, seconds: number): { id: string; rate: number; data: string } {
  const frames = Math.round(seconds * rate);
  const pcm = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    const t = i / rate;
    const v =
      kind === 'thump'
        ? Math.sin(2 * Math.PI * (45 * t + 30 * (1 - Math.exp(-t * 40)))) * Math.exp(-t * 9)
        : kind === 'noise'
          ? (2 * rnd() - 1) * Math.exp(-t * 30)
          : (0.6 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 331 * t)) * Math.min(1, t * 200);
    // Twelve bits, as the app keeps them.
    pcm[i] = Math.max(-2048, Math.min(2047, Math.round(v * 0.9 * 2047))) << 4;
  }
  return { id: `${kind}-${rate}`, rate, data: pcmToBase64(pcm) };
}

describe('core scenarios: the sampler', () => {
  it('songs with recordings on the pads', () => {
    const index: Render[] = [];
    [0, 1, 2].forEach((k) => {
      const rnd = scenarioRng(0x5a3 + 17 * k);
      const bars = 3;
      const song = drumSong(118 + 9 * k, bars) as Song & { samples?: unknown[] };
      song.params['sampler.delaySend'] = k === 1 ? 0.4 : 0;
      song.params['sampler.reverbSend'] = 0.25;
      song.params['sampler.duck'] = 0;
      // Three pads with a recording each, at the app's rate and at two others; one pad that is
      // named and has no audio, which is silent; the rest empty.
      const samples: unknown[] = new Array(PAD_COUNT).fill(null);
      samples[0] = recording(rnd, 'thump', 26040, 0.4);
      samples[2] = recording(rnd, 'noise', 11025, 0.25);
      samples[5] = recording(rnd, 'tone', 44100, 0.6);
      samples[6] = { id: 'nowhere', rate: 26040 };
      song.samples = samples;
      for (let i = 0; i < 2; i++) {
        const rows = PAD_IDS.map((_, v) => Array.from({ length: MAX_STEPS }, (_, s) => (rnd() < (v === 0 ? 0.3 : 0.18) || (v === 0 && s % 8 === 0) ? (rnd() < 0.3 ? 2 : 1) : 0) as DrumHit));
        song.patterns.sampler[i] = drumPattern(
          k === 2 ? 11 : MAX_STEPS,
          rows,
          rows.map((row) => row.map((h) => (h && rnd() < 0.25 ? 2 + int(rnd, 3) : 1))),
          rows.map((row) => row.map((h) => (h && k > 0 && rnd() < 0.3 ? 50 : 100))),
        );
      }
      song.arrangement.tracks.sampler = Array.from({ length: bars }, (_, b) => b % 2);
      song.params['sampler.accent'] = 0.3 + 0.3 * k;
      song.params['sampler.p1.tune'] = [0.5, 0.35, 0.8][k];
      song.params['sampler.p1.decay'] = [1, 0.6, 0.3][k];
      song.params['sampler.p3.level'] = 0.6;
      song.params['sampler.p3.start'] = [0, 0.2, 0.9][k];
      song.params['sampler.p6.tune'] = [0.5, 1, 0][k];
      song.params['sampler.p6.decay'] = [0.5, 1, 0.8][k];
      song.params['sampler.p6.start'] = k === 1 ? 1 : 0;
      if (k > 0) {
        // The knobs of a pad swept while it plays: from the next hit on, but the level, which is heard at once.
        song.automation = [
          { t: 0, p: 'sampler.p6.tune', v: 0.2 },
          { t: 30, p: 'sampler.p6.tune', v: 0.9 },
          { t: 4, p: 'sampler.p1.level', v: 1 },
          { t: 20, p: 'sampler.p1.level', v: 0.2 },
          { t: 20.5, p: 'sampler.p3.decay', v: 0.1 },
        ].sort((a, b) => a.t - b.t) as AutomationEvent[];
      }
      const name = `core_song_sampler_${k}`;
      writeJson(name, song);
      index.push({ name: `core_render_sampler_${k}`, song: name, patternMode: k === 2, bars: k === 2 ? 4 : null, tail: 1, sampleRate: k % 2 === 0 ? 44100 : 48000 });
    });
    writeJson('core_samplers', index);
  });
});

// ---------------------------------------------------------------------------------------------
// Live sessions
// ---------------------------------------------------------------------------------------------

/** A message to the engine (as JSON, the way it is given one), or a call for `n` frames. */
type Op = { op: 'm'; m: unknown } | { op: 'p'; n: number };

function writeSession(name: string, sampleRate: number, ops: Op[]): void {
  let frames = 0;
  for (const o of ops) if (o.op === 'p') frames += o.n;
  writeJson(name, { sampleRate, frames, ops });
}

/** Values that survive JSON as themselves, with the ends of the range now and then. */
const knob = (rnd: Rnd) => pick(rnd, [0, 1, rnd(), rnd(), rnd(), rnd(), -0.3, 1.7, 0.5]);

function randomPattern(rnd: Rnd, track: number): AnyPattern {
  const length = rnd() < 0.5 ? MAX_STEPS : 1 + int(rnd, MAX_STEPS);
  const id = TRACK_IDS[track];
  if (id === 'bass1' || id === 'bass2') {
    return {
      length,
      steps: Array.from({ length: MAX_STEPS }, () => ({
        note: int(rnd, 13),
        oct: pick(rnd, [-1, 0, 0, 1] as const),
        gate: rnd() < 0.6,
        accent: rnd() < 0.3,
        slide: rnd() < 0.3,
      })),
    };
  }
  if (id === 'drumA' || id === 'drumB') {
    return {
      length,
      rows: KIT_VOICES[id].map(() => Array.from({ length: MAX_STEPS }, () => (rnd() < 0.2 ? pick(rnd, [1, 2] as const) : 0))),
    };
  }
  if (id === 'sampler') {
    const rows = PAD_IDS.map(() => Array.from({ length: MAX_STEPS }, () => (rnd() < 0.2 ? pick(rnd, [1, 2] as const) : 0) as DrumHit));
    return drumPattern(
      length,
      rows,
      rnd() < 0.5 ? rows.map((row) => row.map((h) => (h && rnd() < 0.3 ? 2 + int(rnd, 3) : 1))) : undefined,
      rnd() < 0.3 ? rows.map((row) => row.map((h) => (h && rnd() < 0.4 ? pick(rnd, [25, 50, 75]) : 100))) : undefined,
    );
  }
  if (id === 'chord') {
    return {
      length,
      steps: Array.from({ length: MAX_STEPS }, () => ({
        note: int(rnd, 13),
        oct: pick(rnd, [-1, 0, 0, 1] as const),
        chord: int(rnd, CHORD_COUNT),
        gate: rnd() < 0.4,
        accent: rnd() < 0.3,
        tie: rnd() < 0.3,
      })),
    };
  }
  return { length, steps: Array.from({ length: MAX_STEPS }, () => rnd() < 0.3) };
}

/** Sections over `length` bars: none, a few, or one at every bar; now and then nothing before the first. */
function randomSections(rnd: Rnd, length: number): Section[] {
  const sections: Section[] = [];
  const density = pick(rnd, [0, 0.2, 0.4, 0.4, 0.7, 1]);
  for (let bar = 0; bar < length; bar++) {
    if ((bar === 0 && rnd() < 0.5) || rnd() < density) sections.push({ start: bar, mode: rnd() < 0.65 ? 'loop' : 'once', name: `s${bar}` });
  }
  return sections;
}

function randomArrangement(rnd: Rnd, sections = false): Arrangement {
  const length = 1 + int(rnd, 6);
  const tracks = {} as Arrangement['tracks'];
  for (const t of TRACK_IDS) tracks[t] = Array.from({ length }, () => (rnd() < 0.15 ? -1 : int(rnd, 4)));
  const start = int(rnd, length);
  const loop = { enabled: rnd() < 0.6, start, end: start + 1 + int(rnd, length - start) };
  return { length, tracks, loop, sections: sections ? randomSections(rnd, length) : [] };
}

/** A tempo track over `steps` steps: ramps, jumps (two points at one time), points between steps. */
function randomTempoMap(rnd: Rnd, steps: number, base: number): TempoPoint[] {
  if (rnd() < 0.15) return [];
  const bpm = () => pick(rnd, [40, 250, 40 + Math.round(rnd() * 2100) / 10, 60 + Math.round(rnd() * 120), 30, 300]);
  const points: TempoPoint[] = [{ t: 0, bpm: rnd() < 0.7 ? base : bpm() }];
  let t = 0;
  for (let k = int(rnd, 7); k > 0 && t < steps; k--) {
    t += rnd() < 0.2 ? 0 : rnd() < 0.6 ? 1 + int(rnd, 24) : Math.round(rnd() * 24 * 1000) / 1000;
    points.push({ t, bpm: bpm() });
  }
  return points;
}

function randomAutomation(rnd: Rnd, steps: number): AutomationEvent[] {
  const events: AutomationEvent[] = [];
  const count = 1 + int(rnd, 5);
  for (let k = 0; k < count; k++) {
    const spec = PARAMS[int(rnd, PARAM_COUNT)];
    const points = 2 + int(rnd, 5);
    events.push({ t: 0, p: spec.id, v: spec.kind === 'knob' ? rnd() : int(rnd, paramMax(spec) + 1) });
    for (let j = 1; j < points; j++) {
      // Whole steps, fractions of a step, and now and then two points at the same time (a jump).
      const t = rnd() < 0.5 ? int(rnd, steps) : Math.round(rnd() * steps * 1000) / 1000;
      events.push({ t, p: spec.id, v: spec.kind === 'knob' ? rnd() : int(rnd, paramMax(spec) + 1) });
      if (rnd() < 0.2) events.push({ t, p: spec.id, v: spec.kind === 'knob' ? rnd() : 0 });
    }
  }
  // Sorted by time, as the store sends it; now and then not, which the engine must cope with.
  return rnd() < 0.85 ? events.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map((x) => x.e) : events;
}

/** Messages no well-behaved caller sends: the engine must shrug them off. */
function garbage(rnd: Rnd): unknown {
  return pick(rnd, [
    { t: 'zzz' },
    {},
    7,
    'play',
    [1, 2],
    { t: 'p', i: 3.5, v: 1 },
    { t: 'p', i: -1, v: 1 },
    { t: 'p', i: PARAM_COUNT, v: 1 },
    { t: 'p', i: 1, v: 'x' },
    { t: 'p', i: 'bass1.cutoff', v: 0.9 },
    { t: 'p', i: 'no.such.param', v: 0.9 },
    { t: 'pq', i: 'drumA.mute', v: 1 },
    { t: 'tempo', v: null },
    { t: 'tempo', v: 10 },
    { t: 'tempo', v: 400 },
    { t: 'shuffle', v: 3 },
    { t: 'shuffle', v: -1 },
    { t: 'pat', track: 9, index: 0, pattern: randomPattern(rnd, 0) },
    { t: 'pat', track: 'bass2', index: 1, pattern: randomPattern(rnd, 1) },
    { t: 'pat', track: 0, index: 1.5, pattern: randomPattern(rnd, 0) },
    { t: 'pat', track: 0, index: 0, pattern: null },
    { t: 'pat', track: 2, index: 0, pattern: { length: 99, rows: [[1, 2, 3, 'x', null, -1], 'row', null] } },
    { t: 'pat', track: 5, index: 0, pattern: { length: 0, steps: [{ note: 40, oct: 5, chord: 99, gate: true }, null, 3] } },
    { t: 'pat', track: 1, index: 0, pattern: { steps: [{ note: 'c', gate: 1, accent: true, slide: true }, { gate: true, note: 3.6 }] } },
    { t: 'pat', track: 4, index: 0, pattern: { length: 3.4, steps: [true, 1, 'yes', false, true] } },
    { t: 'sample' },
    { t: 'sample', pad: 8, sample: { id: 'a', rate: 26040, data: 'AAAA' } },
    { t: 'sample', pad: 1.5, sample: { id: 'a', rate: 26040, data: 'AAAA' } },
    { t: 'sample', pad: 0, sample: { id: 'a', rate: 12, data: 'AAAA' } },
    { t: 'sample', pad: 0, sample: { id: 'a', rate: 26040, data: '!!! not base64 !!!' } },
    { t: 'sample', pad: 0, sample: { id: 'a', rate: 26040, data: 'AA' } },
    { t: 'sample', pad: 0, sample: { id: 7, rate: 'fast', data: 12 } },
    { t: 'sample', pad: 2, sample: 'kick' },
    { t: 'drum', device: 2, voice: 8, accent: true },
    { t: 'drum', device: 3, voice: 0, accent: false },
    { t: 'sel', track: 1, index: 'x' },
    { t: 'sel', track: 7, index: 1 },
    { t: 'sel', track: 0, index: 99 },
    { t: 'mode', mode: 'sideways' },
    { t: 'arr', arrangement: null },
    { t: 'arr', arrangement: { length: 3, tracks: { bass1: [0, 99, -7], drumA: 'x' }, loop: { enabled: true, start: 9, end: 0 } } },
    { t: 'auto', events: 'none' },
    { t: 'pl', i: 'x', v: 1 },
    { t: 'pl', i: 2, v: 'x' },
    { t: 'pl', i: 'bass1.cutoff', v: 0.2 },
    { t: 'pl', i: PARAM_COUNT, v: 0 },
    { t: 'pl', i: 4, v: 7 },
    { t: 'live' },
    { t: 'live', on: 1 },
    { t: 'hold', on: 'yes' },
    { t: 'adv' },
    { t: 'tm', p: 'x' },
    { t: 'tm' },
    { t: 'tm', p: [{ t: 5, bpm: 100 }, { t: 1, bpm: 90 }, { t: 'x', bpm: 100 }, null, 7, { t: 8, bpm: 900 }, { t: 9, bpm: 1 }, { t: 9 }, { t: 9.5, bpm: 133.3 }] },
    { t: 'lt', v: 'x' },
    { t: 'lt' },
    { t: 'lt', v: 1000 },
    { t: 'lt', v: 3 },
    { t: 'batch', ms: 'x' },
    { t: 'batch', ms: [] },
    { t: 'batch', ms: [{ t: 'tempo', v: 100 }, 7, null, 'x', { t: 'batch', ms: [{ t: 'shuffle', v: 0.2 }, { t: 'zzz' }] }, { t: 'p', i: 3, v: 0.9 }] },
    { t: 'arr', arrangement: { length: 4, tracks: {}, loop: {}, sections: [{ start: 2, mode: 'once' }, { start: 1 }, null, 5, 'x', { start: 2.4, mode: 'loop' }, { start: 99, mode: 'weird' }, { start: 3 }] } },
    { t: 'arr', arrangement: { length: 4, tracks: { bass1: [0, 1, 0, 1] }, sections: 'x' } },
    { t: 'auto', events: [{ t: -1, p: 'bass1.cutoff', v: 1 }, { t: 2, p: 'nope', v: 1 }, { t: 1, p: 'bass1.cutoff', v: 5 }, null, { t: 0, p: 'bass1.cutoff' }] },
    { t: 'play' },
    { t: 'play', bar: 2.6 },
    { t: 'play', bar: 'x' },
    { t: 'play', bar: -4 },
    { t: 'play', bar: 9999 },
    { t: 'drum', device: 'drumB', voice: 0, accent: true },
    { t: 'drum', device: 2, voice: 0, accent: true },
    { t: 'drum', device: 0, voice: 11, accent: true },
    { t: 'drum', device: 0, voice: 1.5, accent: true },
    { t: 'drum', device: 0, voice: 0, accent: 1 },
    { t: 'bass', device: 'bass2', note: 40, accent: false },
    { t: 'bass', device: 0, note: 60.4, accent: true },
    { t: 'bass', device: 0, note: 'c', accent: true },
    { t: 'bass', device: 0, note: 500, accent: true },
    { t: 'chord', note: 60, type: 99, accent: false },
    { t: 'chord', note: 'x', type: 0, accent: false },
    { t: 'chord', note: 200, type: 3.4, accent: true },
    { t: 'load', song: { tempo: 'fast', patterns: { bass1: 'x', drumA: [null, 5] }, params: { 'bass1.cutoff': 'high', 'master.level': 0.6 } } },
  ]);
}

/** One random session, `seconds` long. */
function session(seed: number, sampleRate: number, seconds: number, opts: { garbage?: boolean; blocks?: 'web' | 'mixed'; live?: boolean } = {}): Op[] {
  const rnd = scenarioRng(seed);
  const ops: Op[] = [];
  const total = Math.round(seconds * sampleRate);
  let frames = 0;
  const msg = (m: unknown) => ops.push({ op: 'm', m });
  const run = (n: number) => {
    ops.push({ op: 'p', n });
    frames += n;
  };
  // A few blocks before anything is loaded, as the app does while it starts.
  for (let k = int(rnd, 4); k > 0; k--) run(128);
  const song: Song & { samples?: unknown[] } = DEMO_SONGS[seed % DEMO_SONGS.length].create();
  if (rnd() < 0.5) song.arrangement.loop = { enabled: true, start: 1, end: 3 };
  // Recordings for the sampler's pads, short ones. Most sessions start with a few of them on
  // their pads and with the pads played; all of them put some on and take some off as they go.
  const recordings = [recording(rnd, 'thump', 26040, 0.12), recording(rnd, 'noise', 8000, 0.1), recording(rnd, 'tone', 22050, 0.15)];
  if (rnd() < 0.7) {
    song.samples = PAD_IDS.map(() => (rnd() < 0.5 ? pick(rnd, recordings) : null));
    const sampler = TRACK_IDS.indexOf('sampler');
    for (let i = 0; i < 2; i++) song.patterns.sampler[i] = randomPattern(rnd, sampler) as DrumPattern;
    song.arrangement.tracks.sampler = song.arrangement.tracks.sampler.map(() => int(rnd, 3) - 1);
  }
  if (opts.live) {
    // A short song cut into sections, so playback comes to their ends often.
    song.arrangement.length = 2 + int(rnd, 7);
    song.arrangement.sections = randomSections(rnd, song.arrangement.length);
    if (rnd() < 0.6) song.tempoMap = randomTempoMap(rnd, song.arrangement.length * MAX_STEPS, song.tempo);
    if (rnd() < 0.7) song.automation = randomAutomation(rnd, song.arrangement.length * MAX_STEPS);
  }
  msg({ t: 'load', song });
  msg({ t: 'mode', mode: rnd() < (opts.live ? 0.9 : 0.5) ? 'song' : 'pattern' });
  if (opts.live) {
    if (rnd() < 0.85) msg({ t: 'live', on: true });
    if (rnd() < 0.5) msg({ t: 'hold', on: true });
  }
  msg({ t: 'play', bar: int(rnd, 4) });
  const songSteps = song.arrangement.length * MAX_STEPS;
  /** One message of live playing. */
  const liveMsg = (): unknown => {
    const r = rnd();
    // A knob that has automation is the one worth taking by hand; any other now and then.
    const auto = song.automation.length > 0 && rnd() < 0.7 ? PARAMS.findIndex((p) => p.id === pick(rnd, song.automation).p) : int(rnd, PARAM_COUNT);
    if (r < 0.22) return { t: 'pl', i: auto, v: rnd() < 0.2 ? int(rnd, 8) : knob(rnd) };
    if (r < 0.3) return { t: 'unlatch' };
    if (r < 0.38) return { t: 'live', on: rnd() < 0.75 };
    if (r < 0.46) return { t: 'hold', on: rnd() < 0.6 };
    if (r < 0.56) return { t: 'adv', on: rnd() < 0.85 };
    if (r < 0.64) return { t: 'skip' };
    if (r < 0.72) return { t: 'tm', p: randomTempoMap(rnd, songSteps, song.tempo) };
    if (r < 0.8) return { t: 'lt', v: 40 + Math.round(rnd() * 2100) / 10 };
    if (r < 0.88) return { t: 'arr', arrangement: randomArrangement(rnd, true) };
    if (r < 0.93) return { t: 'auto', events: randomAutomation(rnd, rnd() < 0.5 ? 32 : songSteps) };
    // New sections the way the app appends them: everything in one piece.
    const track = int(rnd, TRACK_IDS.length);
    return {
      t: 'batch',
      ms: [
        { t: 'tempo', v: 60 + int(rnd, 120) },
        { t: 'tm', p: randomTempoMap(rnd, songSteps, song.tempo) },
        { t: 'p', i: int(rnd, PARAM_COUNT), v: knob(rnd) },
        { t: 'pat', track, index: int(rnd, 4), pattern: randomPattern(rnd, track) },
        { t: 'arr', arrangement: randomArrangement(rnd, true) },
        { t: 'auto', events: randomAutomation(rnd, songSteps) },
      ],
    };
  };
  while (frames < total) {
    if (opts.live && rnd() < 0.3) {
      msg(liveMsg());
      continue;
    }
    const r = rnd();
    if (r < 0.5) {
      // Mostly render quanta, as in a browser; otherwise any size at all.
      const n = opts.blocks === 'web' || rnd() < 0.7 ? 128 : pick(rnd, [0, 1, 2, 7, 64, 127, 129, 256, 500, 1024, 3000, 1 + int(rnd, 5000)]);
      for (let k = 1 + int(rnd, opts.blocks === 'web' ? 60 : 30); k > 0; k--) run(n);
    } else if (r < 0.62) msg({ t: 'p', i: int(rnd, PARAM_COUNT), v: rnd() < 0.2 ? int(rnd, 8) : knob(rnd) });
    else if (r < 0.68) msg({ t: 'pq', i: int(rnd, PARAM_COUNT), v: rnd() < 0.2 ? int(rnd, 8) : knob(rnd) });
    else if (r < 0.71) msg({ t: 'tempo', v: 40 + Math.round(rnd() * 2100) / 10 });
    else if (r < 0.73) msg({ t: 'shuffle', v: rnd() < 0.3 ? 0 : rnd() });
    else if (r < 0.78) {
      const track = int(rnd, TRACK_IDS.length);
      msg({ t: 'pat', track, index: rnd() < 0.7 ? int(rnd, 4) : int(rnd, PATTERN_COUNT), pattern: randomPattern(rnd, track) });
    } else if (r < 0.82) msg({ t: 'sel', track: int(rnd, TRACK_IDS.length), index: rnd() < 0.7 ? int(rnd, 4) : int(rnd, PATTERN_COUNT) });
    else if (r < 0.835) msg({ t: 'mode', mode: rnd() < 0.5 ? 'song' : 'pattern' });
    else if (r < 0.85) msg({ t: 'arr', arrangement: randomArrangement(rnd) });
    else if (r < 0.87) msg({ t: 'auto', events: randomAutomation(rnd, rnd() < 0.5 ? 32 : songSteps) });
    else if (r < 0.9) msg({ t: 'play', bar: int(rnd, 6) });
    else if (r < 0.915) msg({ t: 'stop' });
    else if (r < 0.94) msg({ t: 'drum', device: int(rnd, 2), voice: int(rnd, 11), accent: rnd() < 0.4 });
    else if (r < 0.95) msg({ t: 'drum', device: 2, voice: int(rnd, PAD_COUNT), accent: rnd() < 0.4 });
    else if (r < 0.965) msg({ t: 'bass', device: int(rnd, 2), note: 24 + int(rnd, 40), accent: rnd() < 0.4 });
    else if (r < 0.975) msg({ t: 'chord', note: 36 + int(rnd, 40), type: int(rnd, CHORD_COUNT), accent: rnd() < 0.4 });
    else if (r < 0.985) {
      // A recording on a pad, or off it; or the pad told again what it has, by its name alone.
      const rec = pick(rnd, recordings);
      const how = rnd();
      msg({ t: 'sample', pad: int(rnd, PAD_COUNT), sample: how < 0.6 ? rec : how < 0.8 ? { id: rec.id, rate: rec.rate } : null });
    }
    else if (opts.garbage) msg(garbage(rnd));
    else msg({ t: 'load', song: DEMO_SONGS[int(rnd, DEMO_SONGS.length)].create() });
  }
  return ops;
}

describe('core scenarios: live sessions', () => {
  it('a demo song played the way the app does', () => {
    // Load, song mode, play from the top, in render quanta; stop, then pattern mode with edits.
    const song = DEMO_SONGS[0].create();
    const ops: Op[] = [];
    const run = (blocks: number) => {
      for (let k = 0; k < blocks; k++) ops.push({ op: 'p', n: 128 });
    };
    run(10);
    ops.push({ op: 'm', m: { t: 'load', song } }, { op: 'm', m: { t: 'mode', mode: 'song' } }, { op: 'm', m: { t: 'play', bar: 0 } });
    run(3000); // 8 seconds
    ops.push({ op: 'm', m: { t: 'stop' } });
    run(400);
    ops.push({ op: 'm', m: { t: 'mode', mode: 'pattern' } }, { op: 'm', m: { t: 'play', bar: 0 } });
    run(1500);
    ops.push({ op: 'm', m: { t: 'pq', i: PARAMS.findIndex((p) => p.id === 'drumA.mute'), v: 1 } });
    ops.push({ op: 'm', m: { t: 'sel', track: 0, index: 1 } });
    run(1500);
    ops.push({ op: 'm', m: { t: 'stop' } });
    run(800);
    writeSession('core_live_app', 48000, ops);
  });

  it('a set of sections played live', () => {
    const song = DEMO_SONGS[0].create();
    const cutoff = PARAMS.findIndex((p) => p.id === 'bass1.cutoff');
    const reso = PARAMS.findIndex((p) => p.id === 'bass1.reso');
    const wave = PARAMS.findIndex((p) => p.id === 'bass1.wave');
    song.arrangement.length = 6;
    song.arrangement.loop = { enabled: true, start: 1, end: 2 }; // ignored while live
    song.arrangement.sections = [
      { start: 1, mode: 'loop', name: 'groove' },
      { start: 2, mode: 'once', name: 'fill' },
      { start: 3, mode: 'loop', name: 'peak' },
      { start: 5, mode: 'loop', name: 'out' },
    ];
    song.automation = [
      { t: 0, p: 'bass1.cutoff', v: 0.2 },
      { t: 16, p: 'bass1.cutoff', v: 0.9 },
      { t: 30.5, p: 'bass1.cutoff', v: 0.3 },
      { t: 32, p: 'bass1.wave', v: 1 },
      { t: 48, p: 'bass1.cutoff', v: 0.75 },
      { t: 48, p: 'bass1.reso', v: 0.1 },
      { t: 70, p: 'bass1.reso', v: 0.95 },
      { t: 80, p: 'bass1.wave', v: 0 },
      { t: 80, p: 'bass1.cutoff', v: 0.4 },
    ];
    song.tempoMap = [
      { t: 0, bpm: song.tempo },
      { t: 48, bpm: song.tempo },
      { t: 64, bpm: song.tempo + 22.5 },
      { t: 80, bpm: song.tempo - 30 },
    ];
    const ops: Op[] = [];
    const m = (x: unknown) => ops.push({ op: 'm', m: x });
    const run = (blocks: number) => {
      for (let k = 0; k < blocks; k++) ops.push({ op: 'p', n: 128 });
    };
    // About 0.12 s a step at this tempo: 700 blocks is roughly a bar.
    run(5);
    m({ t: 'load', song });
    m({ t: 'mode', mode: 'song' });
    m({ t: 'live', on: true });
    m({ t: 'hold', on: true });
    m({ t: 'play', bar: 0 });
    run(1500); // the bar before the first section, then "groove", which is held
    m({ t: 'pl', i: cutoff, v: 0.05 }); // a knob taken by hand stays there while the section repeats
    run(900);
    m({ t: 'lt', v: 150 }); // the player's tempo: a glide, then held
    run(900);
    m({ t: 'adv', on: true }); // on into "fill" (once) and "peak": knobs and tempo glide onto them
    run(1800);
    m({ t: 'pl', i: reso, v: 0.5 });
    m({ t: 'pl', i: wave, v: 1 });
    run(700);
    m({ t: 'unlatch' });
    run(500);
    m({ t: 'skip' }); // to "out" at the next bar line; nothing after it, so it repeats
    run(1400);
    m({ t: 'hold', on: false });
    // Two sections appended in one piece while the last one plays.
    const longer = JSON.parse(JSON.stringify(song.arrangement)) as Arrangement;
    longer.length = 8;
    longer.sections.push({ start: 6, mode: 'once', name: 'more' }, { start: 7, mode: 'loop', name: 'end' });
    m({
      t: 'batch',
      ms: [
        { t: 'tm', p: [...song.tempoMap, { t: 96, bpm: 118 }, { t: 112, bpm: 96.5 }] },
        { t: 'arr', arrangement: longer },
        { t: 'auto', events: [...song.automation, { t: 96, p: 'bass1.cutoff', v: 1 }, { t: 120, p: 'bass1.cutoff', v: 0 }] },
      ],
    });
    run(2200);
    m({ t: 'live', on: false }); // mid-glide: the knobs arrive at once, and the song runs out
    run(1600);
    m({ t: 'stop' });
    run(600);
    writeSession('core_live_set', 48000, ops);
  });

  it('the arpeggiator switched while the music plays', () => {
    // Blue Hour has chords from its first bar: short ones, apart from each other. Its second chord
    // pattern is given a chord held for ten steps too, tied all the way, for the rates to play.
    // In song mode the arpeggiator and its rate are automated (a menu jumps from value to value,
    // here between two steps too); in pattern mode they are set by hand, to values off their
    // lists as well, and once queued for when the pattern starts over.
    const song = DEMO_SONGS[2].create();
    const held = song.patterns.chord[1];
    const chord = held.steps.find((x) => x.gate)!;
    for (let i = 3; i < 13; i++) held.steps[i] = { ...chord, accent: i === 8, tie: i < 12 };
    song.selected.chord = 1;
    const arp = PARAMS.findIndex((p) => p.id === 'chord.arp');
    const rate = PARAMS.findIndex((p) => p.id === 'chord.arpRate');
    const at = (r: Rate) => CHORD_ARP_RATES.indexOf(r);
    const events: AutomationEvent[] = [
      { t: 0, p: 'chord.arp', v: 0 },
      { t: 16, p: 'chord.arp', v: 1 },
      { t: 32, p: 'chord.arp', v: 3 },
      { t: 40, p: 'chord.arp', v: 4 },
      { t: 56.5, p: 'chord.arp', v: 2 },
      { t: 72, p: 'chord.arp', v: 0 },
      { t: 0, p: 'chord.arpRate', v: at('1/16') },
      { t: 16, p: 'chord.arpRate', v: at('1/32') },
      { t: 24, p: 'chord.arpRate', v: at('1/8') },
      { t: 32, p: 'chord.arpRate', v: at('1/12') },
      { t: 48, p: 'chord.arpRate', v: at('1/24') },
      { t: 60.25, p: 'chord.arpRate', v: at('1/32') },
      { t: 72, p: 'chord.arpRate', v: at('1/16') },
    ];
    song.automation = [...song.automation, ...events].map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map((x) => x.e);
    const ops: Op[] = [];
    const m = (x: unknown) => ops.push({ op: 'm', m: x });
    const run = (blocks: number) => {
      for (let k = 0; k < blocks; k++) ops.push({ op: 'p', n: 128 });
    };
    // About 0.12 s a step at this tempo: 740 blocks is roughly a bar.
    run(8);
    m({ t: 'load', song });
    m({ t: 'mode', mode: 'song' });
    m({ t: 'play', bar: 0 });
    // Five bars: off; up, two notes a step and then one every two; up and down then random, in
    // triplets; random and then down from between two steps, in faster triplets and then two a
    // step from inside a step; off.
    run(3700);
    m({ t: 'p', i: arp, v: 1 }); // by hand, after the last point of its automation
    m({ t: 'p', i: rate, v: at('1/8') });
    run(700);
    m({ t: 'stop' });
    run(300);
    m({ t: 'mode', mode: 'pattern' });
    m({ t: 'play', bar: 0 });
    m({ t: 'p', i: arp, v: 4 });
    m({ t: 'p', i: rate, v: at('1/24') });
    run(1500);
    m({ t: 'pq', i: arp, v: 2 }); // waits for the chord pattern to start over
    m({ t: 'pq', i: rate, v: at('3/16') });
    run(1500);
    m({ t: 'p', i: arp, v: 9 }); // past the end of the list: the last one
    m({ t: 'p', i: rate, v: 9 });
    run(300);
    m({ t: 'p', i: arp, v: -3 }); // off, with a note of the arpeggiator still to come in the step
    run(300);
    m({ t: 'p', i: arp, v: 2.5 }); // between two: rounded
    m({ t: 'p', i: rate, v: -3 }); // before the start of the list: the first one, a note every four steps
    run(700);
    m({ t: 'p', i: rate, v: at('1/32') });
    run(410);
    m({ t: 'stop' }); // inside a step
    run(600);
    writeSession('core_live_arp', 48000, ops);
  });

  it('random sessions', () => {
    const index: string[] = ['core_live_app', 'core_live_set', 'core_live_arp'];
    const plan: [number, number, number, { garbage?: boolean; blocks?: 'web' | 'mixed' }][] = [
      [1, 48000, 10, { blocks: 'web' }],
      [2, 44100, 10, { blocks: 'web' }],
      [3, 48000, 12, {}],
      [4, 44100, 12, {}],
      [5, 48000, 12, { garbage: true }],
      [6, 44100, 12, { garbage: true }],
      [7, 96000, 6, { garbage: true }],
      [8, 48000, 15, {}],
      [9, 48000, 15, { garbage: true }],
      [10, 44100, 15, { garbage: true }],
      [11, 22050, 10, { garbage: true }],
      [12, 48000, 20, { garbage: true }],
      [13, 48000, 15, { live: true, blocks: 'web' }],
      [14, 44100, 15, { live: true }],
      [15, 48000, 15, { live: true, garbage: true }],
      [16, 44100, 15, { live: true, garbage: true }],
      [17, 96000, 8, { live: true, garbage: true }],
      [18, 48000, 20, { live: true }],
      [19, 48000, 20, { live: true, garbage: true }],
      [20, 44100, 20, { live: true, garbage: true }],
    ];
    for (const [seed, sampleRate, seconds, opts] of plan) {
      const name = `core_live_${seed}`;
      writeSession(name, sampleRate, session(seed * 7919, sampleRate, seconds, opts));
      index.push(name);
    }
    writeJson('core_live', index);
  });
});
