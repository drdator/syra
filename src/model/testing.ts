/** Test helpers shared by model and app tests (not exported from the model index). */
import { CHORD_COUNT } from './chords';
import { KIT_VOICES, MAX_STEPS, PATTERN_COUNT, TRACK_IDS } from './ids';
import { PARAMS, paramMax } from './params';
import type { BassStep, ChordStep, DrumHit, Song } from './types';
import { createEmptySong } from './factory';
import { normalizeSong } from './serialize';

/** Deterministic PRNG (mulberry32) returning [0, 1). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random but valid (normalized) song exercising every field. */
export function randomSong(rnd: () => number): Song {
  const s = createEmptySong();
  const int = (n: number) => Math.floor(rnd() * n);
  s.name = `Song ${int(1000)}`;
  s.tempo = 40 + rnd() * 210;
  s.shuffle = rnd();
  for (const p of PARAMS) if (rnd() < 0.3) s.params[p.id] = p.kind === 'knob' ? rnd() : int(paramMax(p) + 1);
  for (const t of TRACK_IDS) {
    for (let i = 0; i < PATTERN_COUNT; i++) {
      if (rnd() < 0.7) continue;
      const pat = s.patterns[t][i] as any;
      pat.length = 1 + int(MAX_STEPS);
      if (t === 'bass1' || t === 'bass2') {
        pat.steps = Array.from({ length: MAX_STEPS }, (): BassStep => ({
          note: int(13), oct: (int(3) - 1) as BassStep['oct'], gate: rnd() < 0.5, accent: rnd() < 0.3, slide: rnd() < 0.2,
        }));
      } else if (t === 'chord') {
        pat.steps = Array.from({ length: MAX_STEPS }, (): ChordStep => ({
          note: int(13), oct: (int(3) - 1) as ChordStep['oct'], chord: int(CHORD_COUNT), gate: rnd() < 0.5, accent: rnd() < 0.3, tie: rnd() < 0.3,
        }));
      } else if (t === 'drumA' || t === 'drumB' || t === 'sampler') {
        pat.rows = KIT_VOICES[t].map(() => Array.from({ length: MAX_STEPS }, () => int(3) as DrumHit));
      } else pat.steps = Array.from({ length: MAX_STEPS }, () => rnd() < 0.4);
    }
    s.selected[t] = int(PATTERN_COUNT);
  }
  const len = 1 + int(64);
  s.arrangement.length = len;
  for (const t of TRACK_IDS) s.arrangement.tracks[t] = Array.from({ length: len }, () => int(PATTERN_COUNT + 1) - 1);
  const start = int(len);
  s.arrangement.loop = { enabled: rnd() < 0.5, start, end: start + 1 + int(len - start) };
  const events: any[] = [];
  for (let k = 0; k < 40; k++) {
    const p = PARAMS[int(PARAMS.length)];
    events.push({ t: rnd() * len * 16, p: p.id, v: p.kind === 'knob' ? rnd() : int(paramMax(p) + 1) });
  }
  s.automation = events;
  s.tempoMap = Array.from({ length: int(3) * 2 }, () => ({ t: rnd() * len * 16, bpm: 60 + int(140) }));
  s.arrangement.sections = Array.from({ length: int(4) }, (_, k) => ({ start: int(len), mode: rnd() < 0.5 ? 'loop' : 'once', name: `part ${k}` }));
  return normalizeSong(s);
}
