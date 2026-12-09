import { describe, expect, it } from 'vitest';
import {
  CHORD_ARPS,
  CHORD_ARP_RATES,
  CHORD_ARP_RATE_DEFAULT,
  CHORD_COUNT,
  CHORD_MODES,
  CHORD_MODE_ANALOG,
  CHORD_MODE_FM,
  CHORD_RATIOS,
  CHORD_TYPES,
  CHORD_WAVES,
  DEFAULT_CHORD,
  MAX_CHORD_NOTES,
  chordMode,
  chordNotes,
  chordRoot,
} from './chords';
import { createDemoSong, DEMO_SONGS } from './demo';
import { createEmptySong, emptyChordPattern, emptyChordStep } from './factory';
import { CHORD_BASE_NOTE, DEVICE_IDS, MAX_STEPS, PATTERN_COUNT, TRACK_IDS } from './ids';
import { clearPattern, clonePattern, isPatternEmpty, randomChordPattern, randomizePattern, shiftPattern, transposeChord } from './ops';
import { COMP_TARGETS, PARAMS, PCF_TARGETS, clampParam, defaultParams, paramIndex } from './params';
import { PRESETS } from './presets';
import { SongFormatError, normalizeSong, songFromJson, songProblems, songToJson } from './serialize';
import { decodeShare, encodeShare } from './share';
import { seeded } from './testing';
import type { ChordPattern, ChordStep } from './types';

const deepFreeze = <T>(x: T): T => {
  if (x && typeof x === 'object') {
    Object.values(x).forEach(deepFreeze);
    Object.freeze(x);
  }
  return x;
};

const step = (note: number, chord = DEFAULT_CHORD, more: Partial<ChordStep> = {}): ChordStep => ({ note, oct: 0, chord, gate: true, accent: false, tie: false, ...more });

/** Chords on the first `n` steps: roots 0, 1, 2, ... */
function numbered(n: number, length = MAX_STEPS): ChordPattern {
  const p = emptyChordPattern();
  p.length = length;
  for (let i = 0; i < n; i++) p.steps[i] = step(i % 13, i % CHORD_COUNT, { accent: i % 3 === 0, tie: i % 4 === 1 });
  return p;
}

describe('chord types', () => {
  it('songs store a chord by its position in the list, so the list only grows at its end', () => {
    expect(CHORD_TYPES.slice(0, 13).map((c) => c.id)).toEqual(['maj', 'min', 'maj7', 'min7', 'dom7', 'sus2', 'sus4', 'min9', 'maj9', 'dim', 'fifth', 'note', 'octave']);
    expect(CHORD_TYPES[DEFAULT_CHORD].id).toBe('min7');
    expect(CHORD_COUNT).toBe(CHORD_TYPES.length);
    // The same goes for the ratios (the `chord.ratio` param stores the position).
    expect(CHORD_RATIOS.slice(0, 8)).toEqual([0.5, 1, 2, 3, 3.5, 4, 5, 7]);
  });

  it('every chord starts on its root, rises, and is no more than the synth can play', () => {
    for (const c of CHORD_TYPES) {
      expect(c.notes[0], c.id).toBe(0);
      expect(c.notes.length, c.id).toBeGreaterThanOrEqual(1);
      expect(c.notes.length, c.id).toBeLessThanOrEqual(MAX_CHORD_NOTES);
      for (let i = 1; i < c.notes.length; i++) expect(c.notes[i], c.id).toBeGreaterThan(c.notes[i - 1]);
      // The highest root (C5) plus the top of the chord is still a MIDI note.
      expect(CHORD_BASE_NOTE + 24 + c.notes[c.notes.length - 1], c.id).toBeLessThanOrEqual(127);
      expect(c.name.length, c.id).toBeGreaterThan(0);
      // The short name has to fit a step cell.
      expect(c.short.length, c.id).toBeGreaterThanOrEqual(1);
      expect(c.short.length, c.id).toBeLessThanOrEqual(3);
    }
    for (const key of ['id', 'name', 'short'] as const) expect(new Set(CHORD_TYPES.map((c) => c[key])).size, key).toBe(CHORD_COUNT);
  });

  it('the intervals are the ones the names promise', () => {
    const of = (id: string) => CHORD_TYPES.find((c) => c.id === id)!.notes;
    expect(of('maj')).toEqual([0, 4, 7]);
    expect(of('min')).toEqual([0, 3, 7]);
    expect(of('maj7')).toEqual([0, 4, 7, 11]);
    expect(of('min7')).toEqual([0, 3, 7, 10]);
    expect(of('dom7')).toEqual([0, 4, 7, 10]);
    expect(of('sus2')).toEqual([0, 2, 7]);
    expect(of('sus4')).toEqual([0, 5, 7]);
    expect(of('dim')).toEqual([0, 3, 6]);
    // The ninths leave the fifth out to stay within four notes.
    expect(of('min9')).toEqual([0, 3, 10, 14]);
    expect(of('maj9')).toEqual([0, 4, 11, 14]);
    expect(of('fifth')).toEqual([0, 7, 12]);
    expect(of('note')).toEqual([0]);
    // Two notes for the arpeggiator to leap between.
    expect(of('octave')).toEqual([0, 12]);
    expect(CHORD_TYPES.find((c) => c.id === 'octave')).toMatchObject({ name: 'Octave', short: '8' });
  });

  it('chordRoot: note and octave above C3', () => {
    expect(CHORD_BASE_NOTE).toBe(48);
    expect(chordRoot({ note: 0, oct: 0 })).toBe(48);
    expect(chordRoot({ note: 9, oct: -1 })).toBe(45);
    expect(chordRoot({ note: 12, oct: 1 })).toBe(72);
    expect(chordRoot({ note: 12, oct: 0 })).toBe(chordRoot({ note: 0, oct: 1 }));
  });

  it('chordNotes writes the MIDI notes and says how many; an unknown chord is the default one', () => {
    const out = new Uint8Array(MAX_CHORD_NOTES);
    expect(chordNotes(57, 3, out)).toBe(4);
    expect(Array.from(out)).toEqual([57, 60, 64, 67]);
    expect(chordNotes(60, 0, out)).toBe(3);
    expect(Array.from(out.subarray(0, 3))).toEqual([60, 64, 67]);
    expect(chordNotes(72, 11, out)).toBe(1);
    expect(out[0]).toBe(72);
    for (const bad of [99, -1, 1.5, NaN]) {
      expect(chordNotes(48, bad, out), String(bad)).toBe(4);
      expect(Array.from(out), String(bad)).toEqual([48, 51, 55, 58]);
    }
  });

  it('every ratio is a whole number of half cycles, which the synth relies on', () => {
    for (const r of CHORD_RATIOS) expect(Number.isInteger(r * 2), String(r)).toBe(true);
    const spec = PARAMS[paramIndex('chord.ratio')];
    expect(spec.kind).toBe('select');
    expect(spec.options).toEqual(CHORD_RATIOS.map(String));
    expect(CHORD_RATIOS[spec.def]).toBe(1);
  });
});

describe('the modes of the chord synth', () => {
  it('FM comes first: it is what a song from before there was a choice was made with', async () => {
    expect(CHORD_MODES.map((m) => m.id)).toEqual(['fm', 'analog']);
    expect(CHORD_MODES[CHORD_MODE_FM].id).toBe('fm');
    expect(CHORD_MODES[CHORD_MODE_ANALOG].id).toBe('analog');
    const spec = PARAMS[paramIndex('chord.mode')];
    expect(spec).toMatchObject({ kind: 'select', def: 0, label: 'Mode' });
    expect(spec.options).toEqual(['FM', 'VA']);
    expect(defaultParams()['chord.mode']).toBe(0);
    expect(clampParam('chord.mode', 7)).toBe(1);
    expect(clampParam('chord.mode', 0.6)).toBe(1);
    expect(clampParam('chord.mode', NaN)).toBe(0);
    // A song saved without it opens in FM; one saved with it keeps it, in a file and in a link.
    const old = JSON.parse(songToJson(createEmptySong()));
    delete old.params['chord.mode'];
    expect(normalizeSong(old).params['chord.mode']).toBe(0);
    const song = createEmptySong();
    song.params['chord.mode'] = 1;
    expect(songFromJson(songToJson(song)).params['chord.mode']).toBe(1);
    expect((await decodeShare(await encodeShare(song))).params['chord.mode']).toBe(1);
  });

  it('every mode names the selector, its positions and the brightness knob', () => {
    expect(CHORD_MODES[CHORD_MODE_FM]).toMatchObject({ name: 'FM', select: 'Ratio', bright: 'FM' });
    expect(CHORD_MODES[CHORD_MODE_FM].options).toEqual(CHORD_RATIOS.map(String));
    expect(CHORD_MODES[CHORD_MODE_ANALOG]).toMatchObject({ name: 'VA', select: 'Wave', bright: 'Cutoff' });
    expect(CHORD_MODES[CHORD_MODE_ANALOG].options).toEqual(CHORD_WAVES);
    // One name for each position of chord.ratio, whose options they stand in for.
    for (const m of CHORD_MODES) expect(m.options, m.id).toHaveLength(PARAMS[paramIndex('chord.ratio')].options!.length);
    expect(chordMode(0).id).toBe('fm');
    expect(chordMode(1).id).toBe('analog');
    expect(chordMode(0.7).id).toBe('analog');
    for (const bad of [-1, 2, 99, NaN]) expect(chordMode(bad).id, String(bad)).toBe('fm');
  });

  it('the waves are saved by position, and the plain one is where the plain ratio is', () => {
    expect(CHORD_WAVES).toEqual(['Sub', 'Saw', 'Square', 'Pulse', 'PWM', 'Mix', 'Octave', 'Fifth']);
    expect(CHORD_WAVES[PARAMS[paramIndex('chord.ratio')].def]).toBe('Saw');
  });
});

describe('the arpeggiator', () => {
  it('Off comes first: it is what a song from before there was an arpeggiator was made with', async () => {
    // Saved by position, so the list only grows at its end.
    expect(CHORD_ARPS).toEqual(['Off', 'Up', 'Down', 'Up-Down', 'Random']);
    const spec = PARAMS[paramIndex('chord.arp')];
    expect(spec).toMatchObject({ kind: 'select', def: 0, label: 'Arp' });
    expect(spec.options).toEqual(CHORD_ARPS);
    expect(defaultParams()['chord.arp']).toBe(0);
    expect(clampParam('chord.arp', 9)).toBe(4);
    expect(clampParam('chord.arp', 2.6)).toBe(3);
    expect(clampParam('chord.arp', NaN)).toBe(0);
    // A song saved without it plays its chords whole; one saved with it keeps it, in a file and in a link.
    const old = JSON.parse(songToJson(createDemoSong()));
    delete old.params['chord.arp'];
    expect(normalizeSong(old).params['chord.arp']).toBe(0);
    expect(normalizeSong(old)).toEqual(createDemoSong());
    const song = createEmptySong();
    song.params['chord.arp'] = 3;
    expect(songProblems(song)).toEqual([]);
    expect(songFromJson(songToJson(song)).params['chord.arp']).toBe(3);
    expect((await decodeShare(await encodeShare(song))).params['chord.arp']).toBe(3);
  });

  it('plays a note a step until another rate is chosen: what a song from before there were rates was made with', async () => {
    // Saved by position, so the list only grows at its end. As note values, slowest first.
    expect(CHORD_ARP_RATES).toEqual(['1/4', '3/16', '1/8', '1/12', '1/16', '1/24', '1/32']);
    expect(CHORD_ARP_RATES[CHORD_ARP_RATE_DEFAULT]).toBe('1/16');
    const spec = PARAMS[paramIndex('chord.arpRate')];
    expect(spec).toMatchObject({ kind: 'select', def: 4, label: 'Arp Rate' });
    expect(spec.options).toEqual(CHORD_ARP_RATES);
    // Right after the arpeggiator itself.
    expect(paramIndex('chord.arpRate')).toBe(paramIndex('chord.arp') + 1);
    expect(defaultParams()['chord.arpRate']).toBe(4);
    expect(clampParam('chord.arpRate', 9)).toBe(6);
    expect(clampParam('chord.arpRate', -1)).toBe(0);
    expect(clampParam('chord.arpRate', NaN)).toBe(4);
    const old = JSON.parse(songToJson(createDemoSong()));
    delete old.params['chord.arpRate'];
    expect(normalizeSong(old).params['chord.arpRate']).toBe(4);
    expect(normalizeSong(old)).toEqual(createDemoSong());
    const song = createEmptySong();
    song.params['chord.arpRate'] = 1;
    expect(songProblems(song)).toEqual([]);
    expect(songFromJson(songToJson(song)).params['chord.arpRate']).toBe(1);
    expect((await decodeShare(await encodeShare(song))).params['chord.arpRate']).toBe(1);
  });

  it('no demo song or preset turns it on or changes its rate: they sound as they did', () => {
    for (const d of DEMO_SONGS) expect([d.create().params['chord.arp'], d.create().params['chord.arpRate']], d.id).toEqual([0, 4]);
    for (const p of PRESETS.chord) expect(Object.keys(p.values).filter((k) => k.startsWith('arp')), p.name).toEqual([]);
  });
});

describe('the chord track among the others', () => {
  it('comes last, so what songs and links store about the older tracks still means the same', () => {
    // (Last of what there was then: the sampler came after it, and comes after it.)
    expect(DEVICE_IDS).toEqual(['bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler']);
    expect(TRACK_IDS).toEqual(['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord', 'sampler']);
    expect(COMP_TARGETS).toEqual(['off', 'master', 'bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler']);
    expect(PCF_TARGETS).toEqual(['off', 'bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler']);
  });

  it('has the channel strip of a device, seven controls of its own, its mode and its arpeggiator', () => {
    const ids = PARAMS.map((p) => p.id as string).filter((id) => id.startsWith('chord.'));
    expect(ids.sort()).toEqual(
      ['ratio', 'fm', 'decay', 'attack', 'release', 'detune', 'accent', 'mode', 'arp', 'arpRate', 'level', 'pan', 'mute', 'solo', 'dist', 'delaySend', 'reverbSend', 'duck', 'filter']
        .map((n) => `chord.${n}`)
        .sort(),
    );
    for (const id of ids) {
      const bass = PARAMS.find((p) => p.id === id.replace('chord.', 'bass1.'));
      const mine = PARAMS[paramIndex(id as never)];
      // The strip is the bass's strip: same kinds and defaults.
      if (bass && !['decay', 'accent'].some((n) => id.endsWith(n))) expect([mine.kind, mine.def], id).toEqual([bass.kind, bass.def]);
    }
  });

  it('an empty song has sixteen empty chord patterns', () => {
    const s = createEmptySong();
    expect(s.patterns.chord).toHaveLength(PATTERN_COUNT);
    for (const p of s.patterns.chord) {
      expect(p.length).toBe(MAX_STEPS);
      expect(p.steps).toHaveLength(MAX_STEPS);
      expect(isPatternEmpty(p)).toBe(true);
      expect(p.steps[0]).toEqual(emptyChordStep());
    }
    expect(emptyChordStep()).toEqual({ note: 0, oct: 0, chord: DEFAULT_CHORD, gate: false, accent: false, tie: false });
    expect(s.selected.chord).toBe(0);
    expect(s.arrangement.tracks.chord).toHaveLength(s.arrangement.length);
  });

  it('the demo has a chord part', () => {
    const s = createDemoSong();
    const used = new Set(s.arrangement.tracks.chord.filter((p) => p >= 0));
    expect(used.size).toBeGreaterThanOrEqual(2);
    for (const p of used) expect(isPatternEmpty(s.patterns.chord[p]), `pattern ${p}`).toBe(false);
    // Both ways of playing are in there: short stabs and chords tied over several steps.
    const steps = [...used].flatMap((p) => s.patterns.chord[p].steps);
    expect(steps.some((x) => x.gate && x.tie)).toBe(true);
    expect(steps.some((x) => x.gate && !x.tie)).toBe(true);
    expect(steps.some((x) => x.gate && x.accent)).toBe(true);
    expect(new Set(steps.filter((x) => x.gate).map((x) => x.chord)).size).toBeGreaterThanOrEqual(2);
  });
});

describe('chord pattern tools', () => {
  it('clear empties it and keeps the length; the original is not touched', () => {
    const p = deepFreeze(numbered(9, 11));
    const c = clearPattern('chord', p);
    expect(c.length).toBe(11);
    expect(isPatternEmpty(c)).toBe(true);
    expect(c.steps.every((s) => s.chord === DEFAULT_CHORD && s.note === 0 && !s.tie && !s.accent)).toBe(true);
    expect(isPatternEmpty(p)).toBe(false);
  });

  it('a pattern is empty when no step is on, whatever else the steps hold', () => {
    const p = emptyChordPattern();
    p.steps[3] = step(7, 2, { gate: false, accent: true, tie: true });
    expect(isPatternEmpty(p)).toBe(true);
    p.steps[15].gate = true;
    expect(isPatternEmpty(p)).toBe(false);
  });

  it('clone is a deep copy', () => {
    const p = numbered(5, 7);
    const c = clonePattern(p);
    expect(c).toEqual(p);
    c.steps[0].chord = 9;
    c.steps[1].tie = !c.steps[1].tie;
    expect(p).toEqual(numbered(5, 7));
  });

  it('shift moves whole steps, chord and all, within the length', () => {
    const p = deepFreeze(numbered(5, 5));
    const left = shiftPattern(p, -1);
    expect(left.steps.slice(0, 5)).toEqual([p.steps[1], p.steps[2], p.steps[3], p.steps[4], p.steps[0]]);
    expect(left.steps.slice(5)).toEqual(p.steps.slice(5));
    expect(shiftPattern(left, 1)).toEqual(p);
  });

  it('transpose moves the roots and leaves the chords as they are', () => {
    const p = deepFreeze(numbered(13));
    const up = transposeChord(p, 1);
    expect(up.length).toBe(p.length);
    const pitch = (s: ChordStep) => s.note + 12 * s.oct;
    up.steps.forEach((s, i) => {
      expect(pitch(s), `step ${i}`).toBe(pitch(p.steps[i]) + 1);
      expect({ ...s, note: 0, oct: 0 }, `step ${i}`).toEqual({ ...p.steps[i], note: 0, oct: 0 });
    });
    expect(transposeChord(up, -1).steps.map(pitch)).toEqual(p.steps.map(pitch));
    // An octave is twelve of them; at the end of the range a step stays put.
    expect(transposeChord(p, 12).steps[0]).toMatchObject({ note: 12, oct: 0 });
    const top = emptyChordPattern();
    top.steps[0] = step(12, 1, { oct: 1 });
    expect(transposeChord(top, 1).steps[0]).toEqual(top.steps[0]);
  });

  it('random patterns are valid chords in a key, the same for the same dice', () => {
    expect(randomChordPattern(seeded(5))).toEqual(randomChordPattern(seeded(5)));
    expect(randomizePattern('chord', numbered(4, 12), seeded(5)).length).toBe(12);
    const rnd = seeded(11);
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const p = randomChordPattern(rnd);
      const song = createEmptySong();
      song.patterns.chord[0] = p;
      expect(songProblems(song)).toEqual([]);
      expect(normalizeSong(song).patterns.chord[0]).toEqual(p);
      const on = p.steps.filter((s) => s.gate);
      expect(on.length).toBeGreaterThanOrEqual(3);
      expect(on.length).toBeLessThanOrEqual(12);
      // At most two different chords in a bar, and their roots within an octave.
      const kinds = new Set(p.steps.map((s) => `${s.note + 12 * s.oct}:${s.chord}`));
      expect(kinds.size).toBeLessThanOrEqual(2);
      const roots = p.steps.map((s) => s.note + 12 * s.oct);
      expect(Math.max(...roots) - Math.min(...roots)).toBeLessThan(12);
      // A tie always leads to a step that is on (within the bar or around to its start).
      p.steps.forEach((s, k) => {
        if (s.gate && s.tie) expect(p.steps[(k + 1) % MAX_STEPS].gate, `tie at ${k}`).toBe(true);
        if (!s.gate) expect(s.tie || s.accent, `rest at ${k}`).toBe(false);
      });
      seen.add(JSON.stringify(p.steps.map((s) => [s.gate, s.tie])));
    }
    expect(seen.size).toBeGreaterThan(4); // several figures come up
  });
});

describe('chords in saved songs', () => {
  it('round-trips through JSON', () => {
    const s = createEmptySong();
    s.patterns.chord[3] = numbered(16, 13);
    s.selected.chord = 3;
    s.params['chord.ratio'] = 6;
    s.params['chord.fm'] = 0.8;
    expect(songFromJson(songToJson(s))).toEqual(s);
    expect(songProblems(s)).toEqual([]);
  });

  it('a song saved before the chord track existed opens with it empty', () => {
    for (const version of [1, 2]) {
      const old = JSON.parse(songToJson(createDemoSong()));
      old.version = version;
      delete old.patterns.chord;
      delete old.arrangement.tracks.chord;
      delete old.selected.chord;
      for (const k of Object.keys(old.params)) if (k.startsWith('chord.')) delete old.params[k];
      const s = songFromJson(JSON.stringify(old));
      expect(songProblems(s)).toEqual([]);
      expect(s.patterns.chord).toHaveLength(PATTERN_COUNT);
      expect(s.patterns.chord.every(isPatternEmpty)).toBe(true);
      expect(s.selected.chord).toBe(0);
      expect(s.arrangement.tracks.chord).toHaveLength(s.arrangement.length);
      expect(s.params['chord.fm']).toBe(PARAMS[paramIndex('chord.fm')].def);
      expect(s.params['chord.mute']).toBe(0);
      // The rest of the song is what it was.
      const demo = createDemoSong();
      expect(s.patterns.bass1).toEqual(demo.patterns.bass1);
      expect(s.patterns.drumB).toEqual(demo.patterns.drumB);
      expect(s.arrangement.tracks.pcf).toEqual(demo.arrangement.tracks.pcf);
      expect(s.params['comp.target']).toBe(demo.params['comp.target']);
    }
  });

  it('repairs chord steps: values are clamped, a chord it does not know becomes the default', () => {
    const raw = JSON.parse(songToJson(createEmptySong()));
    raw.patterns.chord[0] = {
      length: 99,
      steps: [
        { note: 40, oct: -9, chord: 99, gate: 1, accent: 'yes', tie: true },
        { note: -3, oct: 1.4, chord: 2.5, gate: true },
        { note: 5, oct: 1, chord: CHORD_COUNT - 1, gate: true, accent: true, tie: false, slide: true },
        null,
        'x',
      ],
    };
    raw.patterns.chord[1] = 'nope';
    raw.patterns.chord.length = 3;
    const s = normalizeSong(raw);
    expect(songProblems(s)).toEqual([]);
    const p = s.patterns.chord[0];
    expect(p.length).toBe(MAX_STEPS);
    expect(p.steps).toHaveLength(MAX_STEPS);
    // (1 counts as true, as it does for every switch in a song file.)
    expect(p.steps[0]).toEqual({ note: 12, oct: -1, chord: DEFAULT_CHORD, gate: true, accent: false, tie: true });
    expect(p.steps[1]).toEqual({ note: 0, oct: 1, chord: DEFAULT_CHORD, gate: true, accent: false, tie: false });
    expect(p.steps[2]).toEqual({ note: 5, oct: 1, chord: CHORD_COUNT - 1, gate: true, accent: true, tie: false });
    expect(p.steps[3]).toEqual(emptyChordStep());
    expect(p.steps[4]).toEqual(emptyChordStep());
    expect(s.patterns.chord).toHaveLength(PATTERN_COUNT);
    expect(isPatternEmpty(s.patterns.chord[1])).toBe(true);
  });

  it('songProblems names what is wrong with a chord step', () => {
    const s = createEmptySong() as unknown as { patterns: { chord: { steps: Record<string, unknown>[] }[] } };
    s.patterns.chord[2].steps[5] = { note: 3, oct: 0, chord: CHORD_COUNT, gate: true, accent: false, tie: false };
    s.patterns.chord[2].steps[6] = { note: 3, oct: 0, chord: 1, gate: true, accent: false, slide: false };
    const problems = songProblems(s);
    expect(problems.length).toBeGreaterThanOrEqual(2);
    expect(problems.every((p) => p.includes('chord'))).toBe(true);
  });
});

describe('chords in share links', () => {
  const encodeRaw = async (format: string, obj: unknown) => {
    const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    return format + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };

  it('round-trips every chord, octave and flag', async () => {
    const s = createEmptySong();
    let k = 0;
    for (let pattern = 0; pattern < 4; pattern++) {
      const p = s.patterns.chord[pattern * 5];
      p.length = 16 - pattern * 3;
      for (let i = 0; i < MAX_STEPS; i++, k++) {
        p.steps[i] = { note: k % 13, oct: ((k % 3) - 1) as ChordStep['oct'], chord: k % CHORD_COUNT, gate: k % 2 === 0, accent: k % 5 === 0, tie: k % 7 === 0 };
      }
    }
    s.selected.chord = 15;
    s.arrangement.tracks.chord = s.arrangement.tracks.chord.map((_, bar) => (bar % 3 === 0 ? -1 : (bar * 5) % 16));
    expect(await decodeShare(await encodeShare(s))).toEqual(s);
  });

  it('keeps the chord of a rest and an odd length of an empty pattern', async () => {
    const s = createEmptySong();
    s.patterns.chord[2].steps[9] = { note: 4, oct: 1, chord: 8, gate: false, accent: false, tie: false };
    s.patterns.chord[7].length = 5;
    expect(await decodeShare(await encodeShare(s))).toEqual(s);
  });

  it('costs an empty song nothing and a chord pattern a few dozen characters', async () => {
    const empty = createEmptySong();
    const base = (await encodeShare(empty)).length;
    expect(base).toBeLessThan(300);
    empty.patterns.chord[0] = randomChordPattern(seeded(3));
    expect((await encodeShare(empty)).length - base).toBeLessThan(90);
  });

  it('a link made before the chord track existed opens with it empty, in either format', async () => {
    for (const format of ['1', '2']) {
      // Five rows in the arrangement and five selections: the tracks of that time.
      const link = await encodeRaw(format, { l: 2, a: [[1, 2], [0, 1, 3, 1], [2, 2], [-1, 2], [4, 2]], sel: [1, 2, 3, 4, 5], b1: [[1, null, 39, 40]] });
      const s = await decodeShare(link);
      expect(songProblems(s)).toEqual([]);
      expect(s.arrangement.tracks.bass1).toEqual([1, 1]);
      expect(s.arrangement.tracks.bass2).toEqual([0, 3]);
      expect(s.arrangement.tracks.pcf).toEqual([4, 4]);
      expect(s.arrangement.tracks.chord).toEqual([0, 0]);
      expect(s.selected.pcf).toBe(5);
      expect(s.selected.chord).toBe(0);
      expect(s.patterns.chord.every(isPatternEmpty)).toBe(true);
      expect(s.patterns.bass1[1].steps[0].gate).toBe(true);
    }
  });

  it('a chord from a later version of the list plays as the default; junk is a rest', async () => {
    const packed = (chord: number) => 3 + 13 + 39 + 312 * chord; // note 3, octave 0, on
    const link = await encodeRaw('2', { ch: [[0, null, packed(1), packed(200), packed(9999), -5, 'x', 1.5, null], [99, null, packed(1)], 'junk', [1]] });
    const s = await decodeShare(link);
    expect(songProblems(s)).toEqual([]);
    const steps = s.patterns.chord[0].steps;
    expect(steps[0]).toEqual({ note: 3, oct: 0, chord: 1, gate: true, accent: false, tie: false });
    expect(steps[1]).toEqual({ note: 3, oct: 0, chord: DEFAULT_CHORD, gate: true, accent: false, tie: false });
    for (let i = 2; i < 7; i++) expect(steps[i], `step ${i}`).toEqual(emptyChordStep());
    await expect(decodeShare(await encodeRaw('2', [1, 2]))).rejects.toBeInstanceOf(SongFormatError);
  });
});
