/**
 * Constructors for empty documents and patterns. Shared by every layer.
 * CONTRACT FILE (written up front so all layers have fixtures): extend, don't change behavior.
 */
import { DEFAULT_CHORD } from './chords';
import { KIT_VOICES, MAX_STEPS, PATTERN_COUNT, TRACK_IDS, type DrumId, type TrackId } from './ids';
import { defaultParams } from './params';
import {
  SONG_VERSION,
  type AnyPattern,
  type BassPattern,
  type BassStep,
  type ChordPattern,
  type ChordStep,
  type DrumHit,
  type DrumPattern,
  type PcfPattern,
  type Song,
} from './types';

export const DEFAULT_TEMPO = 126;
export const DEFAULT_SONG_BARS = 16;

export function emptyBassStep(): BassStep {
  return { note: 0, oct: 0, gate: false, accent: false, slide: false };
}

export function emptyBassPattern(): BassPattern {
  return { length: MAX_STEPS, steps: Array.from({ length: MAX_STEPS }, emptyBassStep) };
}

export function emptyChordStep(): ChordStep {
  return { note: 0, oct: 0, chord: DEFAULT_CHORD, gate: false, accent: false, tie: false };
}

export function emptyChordPattern(): ChordPattern {
  return { length: MAX_STEPS, steps: Array.from({ length: MAX_STEPS }, emptyChordStep) };
}

export function emptyDrumPattern(kit: DrumId): DrumPattern {
  return {
    length: MAX_STEPS,
    rows: KIT_VOICES[kit].map(() => new Array<DrumHit>(MAX_STEPS).fill(0)),
  };
}

export function emptyPcfPattern(): PcfPattern {
  return { length: MAX_STEPS, steps: new Array<boolean>(MAX_STEPS).fill(false) };
}

export function emptyPattern(track: TrackId): AnyPattern {
  if (track === 'bass1' || track === 'bass2') return emptyBassPattern();
  if (track === 'drumA' || track === 'drumB' || track === 'sampler') return emptyDrumPattern(track);
  if (track === 'chord') return emptyChordPattern();
  return emptyPcfPattern();
}

function perTrack<T>(make: (track: TrackId) => T): Record<TrackId, T> {
  const out = {} as Record<TrackId, T>;
  for (const t of TRACK_IDS) out[t] = make(t);
  return out;
}

/** A silent song: default params, all patterns empty, every bar of the arrangement plays pattern A1. */
export function createEmptySong(): Song {
  const many = <T>(make: () => T): T[] => Array.from({ length: PATTERN_COUNT }, make);
  return {
    version: SONG_VERSION,
    name: 'Untitled',
    tempo: DEFAULT_TEMPO,
    shuffle: 0,
    params: defaultParams(),
    patterns: {
      bass1: many(emptyBassPattern),
      bass2: many(emptyBassPattern),
      drumA: many(() => emptyDrumPattern('drumA')),
      drumB: many(() => emptyDrumPattern('drumB')),
      pcf: many(emptyPcfPattern),
      chord: many(emptyChordPattern),
      sampler: many(() => emptyDrumPattern('sampler')),
    },
    selected: perTrack(() => 0),
    arrangement: {
      length: DEFAULT_SONG_BARS,
      tracks: perTrack(() => new Array<number>(DEFAULT_SONG_BARS).fill(0)),
      loop: { enabled: false, start: 0, end: DEFAULT_SONG_BARS },
      sections: [],
    },
    automation: [],
    tempoMap: [],
  };
}
