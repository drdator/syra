/**
 * Tools for writing the built-in demo songs as text: one line per pattern, one line per track
 * of the arrangement, and a few helpers for automation curves. `buildDemo` turns such a
 * description into a valid Song.
 */
import { CHORD_TYPES } from '../chords';
import { createEmptySong, emptyBassPattern, emptyChordPattern, emptyDrumPattern, emptyPcfPattern } from '../factory';
import { KIT_VOICES, MAX_SONG_BARS, MAX_STEPS, PATTERN_COUNT, STEPS_PER_BAR, TRACK_IDS, type DrumId, type TrackId } from '../ids';
import { isRamped, simplifyPoints } from '../automation';
import type { ParamId } from '../params';
import { normalizeSong } from '../serialize';
import type { AutomationEvent, BassPattern, BassStep, ChordPattern, ChordStep, DrumHit, DrumPattern, PcfPattern, Song } from '../types';

const NOTE_OFFSETS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const tokensOf = (text: string) => text.split(/\s+/).filter((t) => t && t !== '|');

/**
 * Bass pattern from 16 space-separated tokens ('|' separators are ignored).
 * Token: '-' for a rest, or a note like A2 / C#3 (scientific pitch, C2 = MIDI 36) followed by
 * optional '^' (accent) and '~' (slide into the next step).
 */
export function bassLine(text: string): BassPattern {
  const tokens = tokensOf(text);
  if (tokens.length !== MAX_STEPS) throw new Error(`bassLine needs ${MAX_STEPS} steps, got ${tokens.length}`);
  const p = emptyBassPattern();
  tokens.forEach((tok, i) => {
    if (tok === '-') return;
    const m = /^([A-G])(#?)(\d)([~^]*)$/.exec(tok);
    if (!m) throw new Error(`bad bass token ${tok}`);
    const midi = 12 * (Number(m[3]) + 1) + NOTE_OFFSETS[m[1]] + (m[2] ? 1 : 0);
    if (midi < 24 || midi > 60) throw new Error(`note out of range ${tok}`);
    const oct = (midi < 36 ? -1 : midi > 48 ? 1 : 0) as BassStep['oct'];
    p.steps[i] = { note: midi - 36 - 12 * oct, oct, gate: true, accent: m[4].includes('^'), slide: m[4].includes('~') };
  });
  return p;
}

/**
 * Chord pattern from 16 space-separated tokens ('|' separators are ignored).
 * Token: '-' for a rest, or root:chord like A3:min7 (scientific pitch, C3 = MIDI 48; the chord is
 * a CHORD_TYPES id) followed by optional '^' (accent) and '~' (tie into the next step).
 */
export function chordLine(text: string): ChordPattern {
  const tokens = tokensOf(text);
  if (tokens.length !== MAX_STEPS) throw new Error(`chordLine needs ${MAX_STEPS} steps, got ${tokens.length}`);
  const p = emptyChordPattern();
  tokens.forEach((tok, i) => {
    if (tok === '-') return;
    const m = /^([A-G])(#?)(\d):([a-z0-9]+)([~^]*)$/.exec(tok);
    if (!m) throw new Error(`bad chord token ${tok}`);
    const midi = 12 * (Number(m[3]) + 1) + NOTE_OFFSETS[m[1]] + (m[2] ? 1 : 0);
    if (midi < 36 || midi > 72) throw new Error(`root out of range ${tok}`);
    const chord = CHORD_TYPES.findIndex((c) => c.id === m[4]);
    if (chord < 0) throw new Error(`unknown chord ${tok}`);
    const oct = (midi < 48 ? -1 : midi > 60 ? 1 : 0) as ChordStep['oct'];
    p.steps[i] = { note: midi - 48 - 12 * oct, oct, chord, gate: true, accent: m[5].includes('^'), tie: m[5].includes('~') };
  });
  return p;
}

/** One chord held for `steps` steps from the start of the bar (16 = the whole bar, tied into the next). */
export function heldChord(chord: string, steps = MAX_STEPS, accent = false): ChordPattern {
  const n = Math.max(1, Math.min(MAX_STEPS, steps));
  const cells = Array.from({ length: MAX_STEPS }, (_, i) => {
    if (i >= n) return '-';
    // The last step of a chord that fills the bar ties on, into whatever the next bar starts with.
    const tie = i < n - 1 || n === MAX_STEPS;
    return `${chord}${i === 0 && accent ? '^' : ''}${tie ? '~' : ''}`;
  });
  return chordLine(cells.join(' '));
}

/** Drum pattern from rows keyed by voice name: '.' = none, 'x' = hit, 'X' = accented hit. */
export function drumBeat(kit: DrumId, rows: Partial<Record<string, string>>): DrumPattern {
  const p = emptyDrumPattern(kit);
  for (const [voice, row] of Object.entries(rows)) {
    const v = (KIT_VOICES[kit] as readonly string[]).indexOf(voice);
    if (v < 0 || !row) throw new Error(`unknown voice ${voice}`);
    const cells = row.replace(/\s/g, '');
    if (cells.length !== MAX_STEPS) throw new Error(`row ${voice} needs ${MAX_STEPS} steps`);
    p.rows[v] = [...cells].map((c) => (c === 'X' ? 2 : c === 'x' ? 1 : 0) as DrumHit);
  }
  return p;
}

/** Pattern-filter triggers: 'x' = trigger, anything else = none (spaces are ignored). */
export function pcfTriggers(row: string): PcfPattern {
  const cells = row.replace(/\s/g, '');
  if (cells.length !== MAX_STEPS) throw new Error(`pcf row needs ${MAX_STEPS} steps`);
  const p = emptyPcfPattern();
  p.steps = [...cells].map((c) => c === 'x');
  return p;
}

// --- automation ----------------------------------------------------------------------------

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** The step a bar starts on. */
export const bar = (b: number) => b * STEPS_PER_BAR;

/** A demo's automation point; `jump` = the value changes at once there (see buildDemo). */
export type DemoEvent = AutomationEvent & { jump?: true };

/** `p` jumps to `v` at step `t`, and holds it until its next point. */
export const set = (p: ParamId, t: number, v: number): DemoEvent => ({ t, p, v: r3(v), jump: true });

/** `p` jumps to `v0` at t0 and glides in a straight line to `v1` at t1. */
export function ramp(p: ParamId, t0: number, t1: number, v0: number, v1: number): DemoEvent[] {
  return [set(p, t0, v0), { t: t1, p, v: r3(v1) }];
}

/**
 * `p` swinging around `centre` by `depth` with a period of `period` steps, from t0 up to t1: from
 * `centre` at t0, through a point every `every` steps, back to `centre` at t1.
 */
export function wobble(p: ParamId, t0: number, t1: number, centre: number, depth: number, period: number, every = 2): DemoEvent[] {
  const out: DemoEvent[] = [set(p, t0, centre)];
  for (let t = t0 + every; t < t1; t += every) out.push({ t, p, v: r3(centre + depth * Math.sin((2 * Math.PI * (t - t0)) / period)) });
  out.push({ t: t1, p, v: r3(centre) });
  return out;
}

/**
 * Song automation from demo points: a knob glides from point to point, so a jump gets a point
 * just before it, at the same time, with the value it arrives with. Points on a straight line
 * are left out.
 */
export function demoAutomation(points: readonly DemoEvent[], params: Record<ParamId, number>): AutomationEvent[] {
  const sorted = points.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map((x) => x.e);
  const byParam = new Map<ParamId, AutomationEvent[]>();
  for (const e of sorted) {
    let l = byParam.get(e.p);
    if (!l) byParam.set(e.p, (l = [{ t: 0, p: e.p, v: params[e.p] }]));
    const prev = l[l.length - 1];
    if (e.t === 0) {
      l[0] = { t: 0, p: e.p, v: e.v };
      continue;
    }
    if (e.jump && isRamped(e.p)) {
      // The value it arrives with: where the curve so far is at e.t (it holds after its last point).
      if (prev.v === e.v) continue;
      if (prev.t !== e.t) l.push({ t: e.t, p: e.p, v: prev.v });
    }
    l.push({ t: e.t, p: e.p, v: e.v });
  }
  const out: AutomationEvent[] = [];
  for (const l of byParam.values()) out.push(...simplifyPoints(l, 1e-6));
  return out;
}

// --- songs ---------------------------------------------------------------------------------

export interface DemoSpec {
  name: string;
  tempo: number;
  shuffle: number;
  /** Every knob that is not at its default. */
  params: Partial<Record<ParamId, number>>;
  /** The patterns of each track, from slot A1 on. */
  patterns: {
    bass1?: BassPattern[];
    bass2?: BassPattern[];
    drumA?: DrumPattern[];
    drumB?: DrumPattern[];
    pcf?: PcfPattern[];
    chord?: ChordPattern[];
  };
  /** Bar by bar, the pattern number as on the panel (1 = A1), 0 for silence. All tracks alike in length. */
  arrangement: Record<TrackId, string>;
  /** What pattern mode plays (pattern numbers as above): the song's full groove. */
  selected: Record<TrackId, number>;
  /** Automation points in any order; times in steps (see `bar`). */
  automation?: DemoEvent[];
}

export function buildDemo(spec: DemoSpec): Song {
  const song = createEmptySong();
  song.name = spec.name;
  song.tempo = spec.tempo;
  song.shuffle = spec.shuffle;
  Object.assign(song.params, spec.params);

  for (const t of TRACK_IDS) {
    const list = spec.patterns[t] ?? [];
    if (list.length > PATTERN_COUNT) throw new Error(`${spec.name}: too many ${t} patterns`);
    list.forEach((p, i) => ((song.patterns[t] as unknown[])[i] = structuredClone(p)));
  }

  const rows = TRACK_IDS.map((t) => spec.arrangement[t].split(/\s+/).filter((x) => x && x !== '|').map((x) => Number(x) - 1));
  const length = rows[0].length;
  if (length < 1 || length > MAX_SONG_BARS) throw new Error(`${spec.name}: bad arrangement length ${length}`);
  song.arrangement.length = length;
  TRACK_IDS.forEach((t, k) => {
    const cells = rows[k];
    const count = (spec.patterns[t] ?? []).length;
    if (cells.length !== length || cells.some((c) => !Number.isInteger(c) || c < -1 || c >= count)) {
      throw new Error(`${spec.name}: arrangement for ${t} is malformed`);
    }
    song.arrangement.tracks[t] = cells;
  });
  song.arrangement.loop = { enabled: false, start: 0, end: length };

  for (const t of TRACK_IDS) {
    const n = spec.selected[t] - 1;
    if (!Number.isInteger(n) || n < 0 || n >= (spec.patterns[t] ?? []).length) throw new Error(`${spec.name}: bad selection for ${t}`);
    song.selected[t] = n;
  }

  const end = bar(length);
  for (const e of spec.automation ?? []) if (!(e.t >= 0 && e.t < end)) throw new Error(`${spec.name}: automation of ${e.p} at step ${e.t} is outside the song`);
  song.automation = demoAutomation(spec.automation ?? [], song.params);
  // Canonical ordering, the t = 0 anchors, and a final validity guarantee.
  return normalizeSong(song);
}
