/** Songs for the engine's tests: an empty one, and notes and hits written into its patterns. */
import { createEmptySong } from '../../model/factory';
import type { BassPattern, ChordPattern, DrumPattern, PcfPattern, Song } from '../../model/types';

/** A song at the given tempo (silent patterns). */
export function song(tempo = 120): Song {
  const s = createEmptySong();
  s.tempo = tempo;
  return s;
}

export function drum(s: Song, kit: 'drumA' | 'drumB' | 'sampler', pattern: number, voice: number, steps: number[], hit: 1 | 2 = 1): DrumPattern {
  const p = s.patterns[kit][pattern];
  for (const st of steps) p.rows[voice][st] = hit;
  return p;
}

export function bass(
  s: Song,
  dev: 'bass1' | 'bass2',
  pattern: number,
  steps: Record<number, { note?: number; oct?: -1 | 0 | 1; accent?: boolean; slide?: boolean }>,
  length = 16,
): BassPattern {
  const p = s.patterns[dev][pattern];
  p.length = length;
  for (const [k, v] of Object.entries(steps)) {
    const st = p.steps[Number(k)];
    st.gate = true;
    st.note = v.note ?? 0;
    st.oct = v.oct ?? 0;
    st.accent = v.accent ?? false;
    st.slide = v.slide ?? false;
  }
  return p;
}

/** Chords on the given steps of a chord pattern; `chord` is an index into CHORD_TYPES (default 0, major). */
export function chord(
  s: Song,
  pattern: number,
  steps: Record<number, { note?: number; oct?: -1 | 0 | 1; chord?: number; accent?: boolean; tie?: boolean }>,
  length = 16,
): ChordPattern {
  const p = s.patterns.chord[pattern];
  p.length = length;
  for (const [k, v] of Object.entries(steps)) {
    const st = p.steps[Number(k)];
    st.gate = true;
    st.note = v.note ?? 0;
    st.oct = v.oct ?? 0;
    st.chord = v.chord ?? 0;
    st.accent = v.accent ?? false;
    st.tie = v.tie ?? false;
  }
  return p;
}

export function pcf(s: Song, pattern: number, steps: number[]): PcfPattern {
  const p = s.patterns.pcf[pattern];
  for (const st of steps) p.steps[st] = true;
  return p;
}
