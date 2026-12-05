/**
 * Patterns as text, one token per step, for writing patterns by hand (the demo songs) and for
 * reading and writing them over the agent link. A pattern of n tokens has length n (1..16).
 *
 *   bass   'A2^ - C3~ -'   a note in scientific pitch (C2 = MIDI 36, range C1..C4), '^' accent,
 *                          '~' slide into the next step; '-' a rest
 *   chord  'A3:min7^ - -'  root (C3 = MIDI 48, range C2..C5) ':' chord id (CHORD_TYPES), '^' accent,
 *                          '~' tie into the next step; '-' a rest
 *   drums  { bd: 'x...X...' } one row per voice: '.' none, 'x' hit, 'X' accented hit
 *   pcf    'x...x...'      'x' a trigger, '.' none
 * '|' tokens and spaces in rows are ignored, so bars can be grouped for reading.
 */
import { CHORD_TYPES } from './chords';
import { emptyBassPattern, emptyChordPattern, emptyDrumPattern, emptyPcfPattern } from './factory';
import { KIT_VOICES, MAX_STEPS, type DrumId } from './ids';
import type { BassPattern, BassStep, ChordPattern, ChordStep, DrumHit, DrumPattern, PcfPattern } from './types';

const NOTE_OFFSETS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const tokensOf = (text: string) => text.split(/\s+/).filter((t) => t && t !== '|');

function checkLength(n: number, what: string) {
  if (n < 1 || n > MAX_STEPS) throw new Error(`${what} needs 1 to ${MAX_STEPS} steps, got ${n}`);
}

/** MIDI note of a pitch like A2 or C#3, or NaN. */
function midiOf(letter: string, sharp: string, octave: string): number {
  return 12 * (Number(octave) + 1) + NOTE_OFFSETS[letter] + (sharp ? 1 : 0);
}

const pitchName = (midi: number) => `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;

export function parseBass(text: string): BassPattern {
  const tokens = tokensOf(text);
  checkLength(tokens.length, 'a bass line');
  const p = emptyBassPattern();
  p.length = tokens.length;
  tokens.forEach((tok, i) => {
    if (tok === '-') return;
    const m = /^([A-G])(#?)(\d)([~^]*)$/.exec(tok);
    if (!m) throw new Error(`bad bass token ${tok}`);
    const midi = midiOf(m[1], m[2], m[3]);
    if (midi < 24 || midi > 60) throw new Error(`bass note out of range (C1..C4): ${tok}`);
    const oct = (midi < 36 ? -1 : midi > 48 ? 1 : 0) as BassStep['oct'];
    p.steps[i] = { note: midi - 36 - 12 * oct, oct, gate: true, accent: m[4].includes('^'), slide: m[4].includes('~') };
  });
  return p;
}

export function formatBass(p: BassPattern): string {
  return p.steps
    .slice(0, p.length)
    .map((s) => (s.gate ? `${pitchName(36 + s.note + 12 * s.oct)}${s.accent ? '^' : ''}${s.slide ? '~' : ''}` : '-'))
    .join(' ');
}

export function parseChords(text: string): ChordPattern {
  const tokens = tokensOf(text);
  checkLength(tokens.length, 'a chord line');
  const p = emptyChordPattern();
  p.length = tokens.length;
  tokens.forEach((tok, i) => {
    if (tok === '-') return;
    const m = /^([A-G])(#?)(\d):([a-z0-9]+)([~^]*)$/.exec(tok);
    if (!m) throw new Error(`bad chord token ${tok}`);
    const midi = midiOf(m[1], m[2], m[3]);
    if (midi < 36 || midi > 72) throw new Error(`chord root out of range (C2..C5): ${tok}`);
    const chord = CHORD_TYPES.findIndex((c) => c.id === m[4]);
    if (chord < 0) throw new Error(`unknown chord ${m[4]} in ${tok} (known: ${CHORD_TYPES.map((c) => c.id).join(', ')})`);
    const oct = (midi < 48 ? -1 : midi > 60 ? 1 : 0) as ChordStep['oct'];
    p.steps[i] = { note: midi - 48 - 12 * oct, oct, chord, gate: true, accent: m[5].includes('^'), tie: m[5].includes('~') };
  });
  return p;
}

export function formatChords(p: ChordPattern): string {
  return p.steps
    .slice(0, p.length)
    .map((s) =>
      s.gate ? `${pitchName(48 + s.note + 12 * s.oct)}:${CHORD_TYPES[s.chord].id}${s.accent ? '^' : ''}${s.tie ? '~' : ''}` : '-',
    )
    .join(' ');
}

/** Drum pattern from rows keyed by voice name. All rows have the same number of steps. */
export function parseDrums(kit: DrumId, rows: Partial<Record<string, string>>): DrumPattern {
  const p = emptyDrumPattern(kit);
  let length = 0;
  for (const [voice, row] of Object.entries(rows)) {
    const v = (KIT_VOICES[kit] as readonly string[]).indexOf(voice);
    if (v < 0) throw new Error(`unknown ${kit} voice ${voice} (known: ${KIT_VOICES[kit].join(', ')})`);
    const cells = (row ?? '').replace(/[\s|]/g, '');
    checkLength(cells.length, `drum row ${voice}`);
    if (length && cells.length !== length) throw new Error(`drum rows differ in length (${voice} has ${cells.length}, not ${length})`);
    length = cells.length;
    const bad = [...cells].find((c) => c !== '.' && c !== 'x' && c !== 'X');
    if (bad) throw new Error(`bad drum cell '${bad}' in row ${voice}`);
    p.rows[v] = Array.from({ length: MAX_STEPS }, (_, i) => (cells[i] === 'X' ? 2 : cells[i] === 'x' ? 1 : 0) as DrumHit);
  }
  if (!length) throw new Error('a drum pattern needs at least one row');
  p.length = length;
  return p;
}

/** The rows that have a hit in them. */
export function formatDrums(kit: DrumId, p: DrumPattern): Record<string, string> {
  const out: Record<string, string> = {};
  KIT_VOICES[kit].forEach((voice, v) => {
    const row = p.rows[v].slice(0, p.length);
    if (row.some((h) => h > 0)) out[voice] = row.map((h) => (h === 2 ? 'X' : h === 1 ? 'x' : '.')).join('');
  });
  return out;
}

export function parsePcf(row: string): PcfPattern {
  const cells = row.replace(/[\s|]/g, '');
  checkLength(cells.length, 'a filter row');
  const bad = [...cells].find((c) => c !== '.' && c !== 'x');
  if (bad) throw new Error(`bad filter cell '${bad}'`);
  const p = emptyPcfPattern();
  p.length = cells.length;
  p.steps = Array.from({ length: MAX_STEPS }, (_, i) => cells[i] === 'x');
  return p;
}

export function formatPcf(p: PcfPattern): string {
  return p.steps
    .slice(0, p.length)
    .map((on) => (on ? 'x' : '.'))
    .join('');
}
